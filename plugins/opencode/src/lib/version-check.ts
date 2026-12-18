// Compare the OpenCode server version with the bundled @opencode/client.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./fs.ts";
import { isRecord } from "./json.ts";

declare const __OPENCODE_CLIENT_VERSION__: string | undefined;

const CLIENT_PACKAGE = "@opencode/client";

export type Version = readonly [number, number, number];

export interface VersionCompat {
  readonly serverVersion: string | null;
  readonly clientVersion: string | null;
  readonly warning: string | null;
}

/** The version of the @opencode/client package: set by the build in a bundle, else read from node_modules. */
export function bundledClientVersion(resolve: () => string = () => import.meta.resolve(CLIENT_PACKAGE)): string | null {
  if (typeof __OPENCODE_CLIENT_VERSION__ === "string") return __OPENCODE_CLIENT_VERSION__;
  try {
    let dir = path.dirname(fileURLToPath(resolve()));
    while (dir !== path.dirname(dir)) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) {
        const pkg = readJson(file);
        if (isRecord(pkg) && pkg["name"] === CLIENT_PACKAGE) return typeof pkg["version"] === "string" ? pkg["version"] : null;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Not resolvable: report unknown.
  }
  return null;
}

/** "2.6.3", "v2.6.3" or "opencode 2.6.3-beta" as [major, minor, patch]. */
export function parseVersion(version: string | null | undefined): Version | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** The command that updates OpenCode. */
export const UPDATE_COMMAND = "opencode upgrade";

/** Negative when `a` is older than `b`, 0 when equal, positive when newer. */
export function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** A warning when the server is a newer or an older minor or major release than the client. */
export function versionWarning(serverVersion: string | null | undefined, clientVersion: string | null | undefined): string | null {
  const server = parseVersion(serverVersion);
  const client = parseVersion(clientVersion);
  if (!server || !client) return null;
  if (server[0] > client[0]) {
    return `OpenCode server ${serverVersion} is a newer major release than the bundled ${CLIENT_PACKAGE} ${clientVersion}; `
      + `the plugin cannot use it. Update the plugin, or run an OpenCode ${client[0]}.x server.`;
  }
  if (server[0] < client[0] || server[1] < client[1]) {
    return `OpenCode server ${serverVersion} is older than the bundled ${CLIENT_PACKAGE} ${clientVersion}. `
      + `Some features need a newer server; update OpenCode: ${UPDATE_COMMAND}`;
  }
  if (server[1] === client[1]) return null;
  return `OpenCode server ${serverVersion} is newer than the bundled ${CLIENT_PACKAGE} ${clientVersion}. `
    + "New server features may be missing or behave differently; update the plugin.";
}

/** Compare a server version with the bundled client. */
export function compareServerVersion(serverVersion: string | null | undefined): VersionCompat {
  const clientVersion = bundledClientVersion();
  return { serverVersion: serverVersion ?? null, clientVersion, warning: versionWarning(serverVersion, clientVersion) };
}
