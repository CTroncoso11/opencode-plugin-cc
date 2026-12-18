// Is there a newer release of the plugin, and how does the user get it.

import { Schema } from "effect";
import { compareVersions, parseVersion } from "../../lib/version-check.ts";

export const MARKETPLACE_NAME = "ctroncoso-opencode-plugin-cc";
export const PLUGIN_NAME = "opencode";
export const RELEASE_BRANCH = "release";
const DEFAULT_REPOSITORY = "https://github.com/CTroncoso11/opencode-plugin-cc";
const MANIFEST_PATH = "plugins/opencode/.claude-plugin/plugin.json";

const Manifest = Schema.Struct({ version: Schema.String, repository: Schema.optional(Schema.String) });
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));

export interface InstalledPlugin {
  readonly version: string;
  readonly repository: string;
}

/** The version and repository of a plugin.json; none when it has no version. */
export function readManifest(text: string): InstalledPlugin | null {
  const manifest = decodeManifest(text);
  return manifest._tag === "Some" ? { version: manifest.value.version, repository: manifest.value.repository ?? DEFAULT_REPOSITORY } : null;
}

/** Where the plugin.json of the release branch is served. */
export function releaseManifestUrl(repository: string): string {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(repository);
  return `https://raw.githubusercontent.com/${match?.[1] ?? "CTroncoso11/opencode-plugin-cc"}/${RELEASE_BRANCH}/${MANIFEST_PATH}`;
}

export type UpdateState = "up-to-date" | "update-available" | "ahead" | "unknown";

export interface UpdateStatus {
  readonly installed: string;
  readonly latest: string | null;
  readonly state: UpdateState;
}

export function updateStatus(installed: string, latest: string | null): UpdateStatus {
  const from = parseVersion(installed);
  const to = parseVersion(latest);
  if (!from || !to) return { installed, latest, state: "unknown" };
  const order = compareVersions(from, to);
  return { installed, latest, state: order < 0 ? "update-available" : order > 0 ? "ahead" : "up-to-date" };
}

export const UPDATE_STEPS: ReadonlyArray<string> = [
  `/plugin marketplace update ${MARKETPLACE_NAME}`,
  `/plugin update ${PLUGIN_NAME}@${MARKETPLACE_NAME}`,
  "/reload-plugins",
];

export function updateLines({ installed, latest, state }: UpdateStatus, repository: string): string[] {
  const how = [
    "Update the plugin in Claude Code:",
    ...UPDATE_STEPS.map((step) => `  ${step}`),
    `If you added the marketplace pinned to a tag, add it again from the release branch: /plugin marketplace add ${repository.replace(/^https:\/\/github\.com\//, "")}#${RELEASE_BRANCH}`,
  ];
  switch (state) {
    case "update-available":
      return [`A new release exists: ${latest} (installed ${installed}).`, ...how];
    case "up-to-date":
      return [`The plugin is up to date: ${installed}.`];
    case "ahead":
      return [`The installed plugin ${installed} is newer than the release branch (${latest}).`];
    case "unknown":
      return [`Installed plugin ${installed}; the latest version could not be compared (${latest ?? "unknown"}).`, ...how];
  }
}
