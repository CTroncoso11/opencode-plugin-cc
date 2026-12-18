// Shared helpers for the cost-routing hardening tests.

import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../../../helpers.mjs";
import { useDataDir } from "../../../support.ts";

/** A fresh plugin data dir for one test; the previous value is restored afterwards. */
export function dataDir(t: TestContext): string {
  const dir = createTmpDir("opencode-hardening-data");
  useDataDir(t, dir);
  return dir;
}

/** A temporary workspace folder removed after the test. */
export function tmpWorkspace(t: TestContext): string {
  const dir = createTmpDir("opencode-hardening-ws");
  t.after(() => cleanupTmpDir(dir));
  return dir;
}

/** Set environment variables for one test and restore them afterwards. */
export function useEnv(t: TestContext, values: Readonly<Record<string, string | undefined>>): void {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Point the in-process client at a fixture server. */
export function useFixtureServer(t: TestContext, baseUrl: string): void {
  useEnv(t, {
    OPENCODE_SERVER_URL: baseUrl,
    OPENCODE_SERVER_PASSWORD: "fixture",
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_COMPLETION_POLL_MS: "10",
    OPENCODE_PROMPT_TIMEOUT_MS: "30000",
    OPENCODE_SETTLE_TIMEOUT_MS: "100",
  });
}

/** Write raw text to a file, creating its folder. */
export function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
