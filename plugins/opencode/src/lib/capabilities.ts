// The server APIs the companion uses and the OpenCode version each needs.
// A call to a missing API fails with "needs OpenCode >= X; update it"; doctor
// lists the APIs the running server lacks. Packs add theirs with
// registerCapability. No Effect import.

import { compareVersions, parseVersion, UPDATE_COMMAND } from "./version-check.ts";

export interface CapabilityInfo {
  readonly name: string;
  /** The first OpenCode version with the API, "major.minor.patch". */
  readonly minVersion: string;
  /** What uses it, as the message names it. */
  readonly label: string;
}

const capabilities = new Map<string, CapabilityInfo>();

/** Register an API and its minimum version, or replace the entry with the same name. */
export function registerCapability(info: CapabilityInfo): void {
  if (!parseVersion(info.minVersion)) throw new TypeError(`Capability ${info.name} needs a version such as 2.6.0, not "${info.minVersion}".`);
  capabilities.set(info.name, info);
}

export function unregisterCapability(name: string): boolean {
  return capabilities.delete(name);
}

export function listCapabilities(): CapabilityInfo[] {
  return [...capabilities.values()];
}

export function capability(name: string): CapabilityInfo | undefined {
  return capabilities.get(name);
}

registerCapability({ name: "sessions", minVersion: "2.0.0", label: "Sessions and prompts" });
registerCapability({ name: "events", minVersion: "2.0.0", label: "The session event stream" });
registerCapability({ name: "backgroundJobs", minVersion: "2.6.0", label: "Background jobs of a session" });
registerCapability({ name: "sessionStats", minVersion: "2.6.0", label: "Server spend (cost)" });
registerCapability({ name: "projects", minVersion: "2.6.0", label: "Spend by project (cost)" });

/** The message of an API the server is too old for. */
export const capabilityMessage = (info: CapabilityInfo, serverVersion: string): string =>
  `${info.label} needs OpenCode >= ${info.minVersion} (the server is ${serverVersion}); update it: ${UPDATE_COMMAND}`;

/** Why the server cannot serve `name`; null when it can, or when its version or the capability is unknown. */
export function capabilityGap(name: string, serverVersion: string | null | undefined): string | null {
  const info = capabilities.get(name);
  const server = parseVersion(serverVersion);
  const needed = info ? parseVersion(info.minVersion) : null;
  if (!info || !server || !needed || !serverVersion) return null;
  return compareVersions(server, needed) < 0 ? capabilityMessage(info, serverVersion) : null;
}

/** The registered APIs a server version lacks; none when the version is unknown. */
export function missingCapabilities(serverVersion: string | null | undefined): CapabilityInfo[] {
  return listCapabilities().filter((info) => capabilityGap(info.name, serverVersion) !== null);
}
