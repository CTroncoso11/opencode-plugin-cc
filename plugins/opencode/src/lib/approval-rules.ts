// Approval rules per path: `approvalRules` turn into OpenCode edit permission
// rules, so an edit under migrations/** or infra/** always waits for an answer.
// The last matching rule wins, as in OpenCode.

import type { ApprovalRule } from "../core/domain/config.ts";
import { expandPathGlob, normalizePathGlob, wildcardMatch, type PermissionRule, type RuleEffect } from "./path-rules.ts";

export interface ApprovalRulesInput {
  readonly rules: ReadonlyArray<ApprovalRule>;
  readonly workspace?: string | undefined;
  readonly root?: string | undefined;
  /** A run limited to some paths (--allow-path): rules that allow are left out, so they cannot lift the limit. */
  readonly scoped?: boolean;
}

/** The edit permission rules of the approval rules, in the order of the settings. */
export function approvalSessionRules({ rules, workspace, root = workspace, scoped = false }: ApprovalRulesInput): PermissionRule[] {
  return rules
    .filter((rule) => !(scoped && rule.action === "allow"))
    .flatMap((rule) => expandPathGlob(normalizePathGlob(rule.path, workspace), root)
      .map((resource): PermissionRule => ({ action: "edit", resource, effect: rule.action })));
}

const sameRule = (a: PermissionRule, b: PermissionRule): boolean =>
  a.action === b.action && a.resource === b.resource && a.effect === b.effect;

/** The session's rules without an earlier run's approval rules, then this run's. */
export function replaceApprovalRules<R extends PermissionRule>(
  current: ReadonlyArray<R>,
  previous: ReadonlyArray<PermissionRule>,
  next: ReadonlyArray<PermissionRule>,
): Array<R | PermissionRule> {
  return [...current.filter((rule) => !previous.some((old) => sameRule(rule, old))), ...next];
}

/** What the rules say about editing a workspace-relative file; null when no rule matches. */
export function approvalFor(file: string, rules: ReadonlyArray<PermissionRule>): RuleEffect | null {
  const target = file.replace(/\\/g, "/");
  return rules.findLast((rule) => rule.action === "edit" && wildcardMatch(rule.resource, target))?.effect ?? null;
}
