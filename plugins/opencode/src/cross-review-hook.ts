#!/usr/bin/env node

// Cross-review hook for the OpenCode companion (setting `crossReview`).
//   PostToolUse (Bash, Agent): after a companion call or an OpenCode subagent
//     returns, add the review instruction to Claude's context.
//   Stop: when a finished job was not reviewed yet, keep Claude working once.
// Each job is announced once. A hook never fails the session.

import process from "node:process";
import { Console, Effect, Layer, Option } from "effect";
import { attempt } from "./core/errors.ts";
import { runHook } from "./core/hook-main.ts";
import { readHookInput, type HookInput } from "./lib/hook-input.ts";
import type { JsonRecord } from "./lib/json.ts";

const event = process.argv[2];
const COMPANION_CALL = /(?:opencode[^\s"'`]*|CLAUDE_PLUGIN_ROOT\}?)[\\/]scripts[\\/]run\.sh\b|opencode-companion\.(?:mjs|ts)\b/;
const MSYS_DRIVE = /^\/([a-zA-Z])(?:\/|$)/;
const CWD_ARGUMENT = /(?:--cwd|--workspace)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|`([^`]+)`|(\S+))|^\s*cwd:\s*(.+?)\s*$/gm;

/** The tool call ran the companion or one of its subagents. */
export function isCompanionCall(input: Pick<HookInput, "tool_name" | "tool_input">): boolean {
  const tool = input.tool_input ?? {};
  if (input.tool_name === "Bash") return COMPANION_CALL.test(String(tool["command"] ?? ""));
  return /^(?:opencode:)?opencode-/.test(String(tool["subagent_type"] ?? ""));
}

/**
 * Folders named with --cwd / --workspace (or a `cwd:` line) in a tool call.
 * On Windows a Git Bash path such as /d/repo becomes D:/repo, as Git Bash
 * converts it for the companion.
 */
export function cwdArguments(toolInput: JsonRecord = {}, { windows = process.platform === "win32" }: { readonly windows?: boolean } = {}): string[] {
  const text = [toolInput["command"], toolInput["prompt"]].filter((value) => typeof value === "string").join("\n");
  return [...text.matchAll(CWD_ARGUMENT)].map((m) => {
    const folder = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "").replace(/\\/g, "/");
    return windows ? folder.replace(MSYS_DRIVE, (_, drive: string) => `${drive.toUpperCase()}:/`) : folder;
  });
}

const program = Effect.gen(function* () {
  if (event !== "PostToolUse" && event !== "Stop") return;
  const input = yield* attempt(readHookInput);
  if (event === "PostToolUse" && (input.agent_id || !isCompanionCall(input))) return;

  const { resolveWorkspace } = yield* Effect.promise(() => import("./core/services/Workspace.ts"));
  const { GitLive } = yield* Effect.promise(() => import("./core/services/Git.ts"));
  const { crossReviewMessage } = yield* Effect.promise(() => import("./lib/cross-review.ts"));
  const { claimCrossReviews } = yield* Effect.promise(() => import("./core/cross-review.ts"));
  const folders = [
    ...(event === "PostToolUse" ? cwdArguments(input.tool_input) : []),
    input.cwd, process.env["CLAUDE_PROJECT_DIR"],
  ].filter((folder): folder is string => Boolean(folder));
  const workspaces = new Set<string>();
  for (const folder of folders) {
    // A folder that no longer exists has nothing to review.
    const workspace = yield* Effect.option(resolveWorkspace(folder).pipe(Effect.provide(GitLive)));
    if (Option.isSome(workspace)) workspaces.add(workspace.value);
  }
  const claimed = yield* Effect.forEach([...workspaces], (workspace) => claimCrossReviews(workspace, { sessionId: input.session_id }));
  const entries = claimed.flat();
  if (entries.length === 0) return;

  const message = crossReviewMessage(entries);
  const output = event === "Stop"
    ? { decision: "block", reason: message }
    : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message } };
  yield* Console.log(JSON.stringify(output));
}).pipe(Effect.provide(Layer.unwrap(Effect.promise(() => import("./core/services/StateStore.ts").then((m) => m.StateStoreWithLock)))));

/** Run as a script, not when a test imports the helpers. */
const isEntry = import.meta.main === true || /cross-review-hook\.(?:mjs|ts)$/.test(process.argv[1] ?? "");

if (isEntry) {
  void runHook(program, (message) => {
    process.stderr.write(`opencode cross-review hook: ${message}\n`);
  });
}
