// The JSON a Claude Code hook receives on stdin.

import fs from "node:fs";

/** @returns {Record<string, unknown>} */
export function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}
