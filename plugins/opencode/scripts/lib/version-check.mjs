// Compare the OpenCode server version with the bundled @opencode/client.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./fs.mjs";

const CLIENT_PACKAGE = "@opencode/client";

/**
 * The version of the @opencode/client package: set by the build in a bundle,
 * else read from node_modules.
 * @returns {string|null}
 */
export function bundledClientVersion() {
  if (typeof __OPENCODE_CLIENT_VERSION__ === "string") return __OPENCODE_CLIENT_VERSION__;
  try {
    let dir = path.dirname(fileURLToPath(import.meta.resolve(CLIENT_PACKAGE)));
    while (dir !== path.dirname(dir)) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) {
        const pkg = readJson(file);
        if (pkg?.name === CLIENT_PACKAGE) return pkg.version ?? null;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Not resolvable: report unknown.
  }
  return null;
}

/**
 * @param {string|null|undefined} version - "2.6.3", "v2.6.3" or "opencode 2.6.3-beta"
 * @returns {[number, number, number]|null}
 */
export function parseVersion(version) {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/**
 * A warning when the server is a newer minor or major release than the client.
 * @param {string|null|undefined} serverVersion
 * @param {string|null|undefined} clientVersion
 * @returns {string|null}
 */
export function versionWarning(serverVersion, clientVersion) {
  const server = parseVersion(serverVersion);
  const client = parseVersion(clientVersion);
  if (!server || !client) return null;
  if (server[0] > client[0]) {
    return `OpenCode server ${serverVersion} is a newer major release than the bundled ${CLIENT_PACKAGE} ${clientVersion}; `
      + `the plugin cannot use it. Update the plugin, or run an OpenCode ${client[0]}.x server.`;
  }
  if (server[0] < client[0] || server[1] <= client[1]) return null;
  return `OpenCode server ${serverVersion} is newer than the bundled ${CLIENT_PACKAGE} ${clientVersion}. `
    + "New server features may be missing or behave differently; update the plugin.";
}

/**
 * Compare a server version with the bundled client.
 * @param {string|null|undefined} serverVersion
 * @returns {{ serverVersion: string|null, clientVersion: string|null, warning: string|null }}
 */
export function compareServerVersion(serverVersion) {
  const clientVersion = bundledClientVersion();
  return { serverVersion: serverVersion ?? null, clientVersion, warning: versionWarning(serverVersion, clientVersion) };
}
