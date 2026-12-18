// Team configuration in the repository: budgets and policies everyone who
// works in it follows. The file sits under the user's own settings, which may
// override it, except for the paths it lists in `enforce`: there the team wins.
// Only the settings a team may set are read; the rest (webhooks, billing keys,
// prices) stays with the user, as a cloned repository must not change them.
// Settings that choose which model or provider receives the code (defaultModel,
// routing, crossReview, escalate, gate) are not allowed either: that is data egress.
// parseTeamFile checks the shape by hand: importing the Schema here would add
// Effect to the cold start of every hook, as getConfig reads this file.

import fs from "node:fs";
import path from "node:path";
import type { TeamFile } from "../core/domain/policy.ts";
import { isRecord, isStringArray, type JsonRecord } from "./json.ts";

export const DEFAULT_TEAM_FILE = ".opencode/team.json";

export const TEAM_SETTING_KEYS: ReadonlyArray<string> = [
  "budgets", "limits", "protectedPaths", "reportMode", "estimate", "verify", "stall", "checkpoints", "approvalRules",
];

export interface TeamLayer {
  readonly file: string;
  readonly settings: JsonRecord;
  readonly enforce: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
}

/** The team file of a workspace, as an absolute path; `configFile` is relative to the workspace. */
export const teamFilePath = (workspace: string, configFile?: string): string =>
  path.resolve(workspace, configFile || DEFAULT_TEAM_FILE);


function valueAt(source: JsonRecord, parts: ReadonlyArray<string>): unknown {
  return parts.reduce<unknown>((current, part) => (isRecord(current) && Object.hasOwn(current, part) ? current[part] : undefined), source);
}

/** A copy of `target` with the value at `parts` replaced. */
function withValueAt(target: JsonRecord, parts: ReadonlyArray<string>, value: unknown): JsonRecord {
  const [head, ...rest] = parts;
  if (head === undefined) return target;
  const current = target[head];
  return { ...target, [head]: rest.length === 0 ? value : withValueAt(isRecord(current) ? current : {}, rest, value) };
}

function parseTeamFile(text: string): TeamFile | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "is not valid JSON";
  }
  if (!isRecord(data)) return "must be a JSON object";
  const { settings, enforce } = data;
  if (settings !== undefined && !isRecord(settings)) return "settings must be an object";
  if (enforce !== undefined && !isStringArray(enforce)) return "enforce must be a list of setting paths";
  return { settings: settings ?? {}, enforce: enforce ?? [] };
}

/**
 * The team layer of a workspace, or null when the file does not exist.
 * Never throws: a broken file is a layer with no settings and a problem.
 */
export function readTeamLayer(workspace: string, configFile?: string): TeamLayer | null {
  const file = teamFilePath(workspace, configFile);
  let stamp: string;
  let text: string;
  try {
    const stat = fs.statSync(file, { bigint: true });
    stamp = `${stat.mtimeNs}:${stat.size}`;
    const cached = layerCache.get(file);
    if (cached?.stamp === stamp) return cached.layer;
    text = fs.readFileSync(file, "utf8");
  } catch {
    layerCache.delete(file);
    return null;
  }
  const layer = buildLayer(file, text);
  layerCache.set(file, { stamp, layer });
  return layer;
}

const layerCache = new Map<string, { readonly stamp: string; readonly layer: TeamLayer }>();

// A team rule may only tighten edits: an `allow` rule would come after the
// session's protectedPaths and default edit rules and win over them.
function withoutAllowRules(value: unknown, problems: string[]): unknown {
  if (!Array.isArray(value)) return value;
  return value.filter((rule: unknown) => {
    const allows = isRecord(rule) && rule.action === "allow";
    if (allows) problems.push(`settings.approvalRules: a team file may not allow edits (${String(rule.path)}: allow is ignored)`);
    return !allows;
  });
}

function buildLayer(file: string, text: string): TeamLayer {
  const parsed = parseTeamFile(text);
  if (typeof parsed === "string") return { file, settings: {}, enforce: [], problems: [`${file} ${parsed}`] };
  const problems: string[] = [];
  const settings: JsonRecord = {};
  for (const [key, value] of Object.entries(parsed.settings)) {
    if (key === "approvalRules") settings[key] = withoutAllowRules(value, problems);
    else if (TEAM_SETTING_KEYS.includes(key)) settings[key] = value;
    else problems.push(`settings.${key} is not a setting a team file may set (allowed: ${TEAM_SETTING_KEYS.join(", ")})`);
  }
  const enforce = parsed.enforce.filter((entry) => {
    const known = valueAt(settings, entry.split(".")) !== undefined;
    if (!known) problems.push(`enforce "${entry}" names no value in settings`);
    return known;
  });
  return { file, settings, enforce, problems };
}

/** `merged` with the enforced team values on top. */
export function enforceTeam(merged: JsonRecord, team: TeamLayer): JsonRecord {
  return team.enforce.reduce((out, entry) => {
    const parts = entry.split(".");
    return withValueAt(out, parts, valueAt(team.settings, parts));
  }, merged);
}

/** The enforced paths where `user` has a different value than the team. */
export function overriddenByTeam(user: JsonRecord, team: TeamLayer): string[] {
  return team.enforce.filter((entry) => {
    const parts = entry.split(".");
    const own = valueAt(user, parts);
    return own !== undefined && JSON.stringify(own) !== JSON.stringify(valueAt(team.settings, parts));
  });
}

