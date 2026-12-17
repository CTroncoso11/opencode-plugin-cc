#!/usr/bin/env node

// Cross-review hook for the OpenCode companion (setting `crossReview`).
//   PostToolUse (Bash, Agent): after a companion call or an OpenCode subagent
//     returns, add the review instruction to Claude's context.
//   Stop: when a finished job was not reviewed yet, keep Claude working once.
// Each job is announced once. A hook never fails the session.

import fs from "node:fs";
import process from "node:process";

const event = process.argv[2];
const COMPANION_CALL = /(?:opencode[^\s"'`]*|CLAUDE_PLUGIN_ROOT\}?)[\\/]scripts[\\/]run\.sh\b|opencode-companion\.mjs/;
const MSYS_DRIVE = /^\/([a-zA-Z])(?:\/|$)/;
const CWD_ARGUMENT = /(?:--cwd|--workspace)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|`([^`]+)`|(\S+))|^\s*cwd:\s*(.+?)\s*$/gm;

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

/**
 * The tool call ran the companion or one of its subagents.
 * @param {object} input
 * @returns {boolean}
 */
export function isCompanionCall(input) {
  const tool = input.tool_input ?? {};
  if (input.tool_name === "Bash") return COMPANION_CALL.test(String(tool.command ?? ""));
  return /^(?:opencode:)?opencode-/.test(String(tool.subagent_type ?? ""));
}

/**
 * Folders named with --cwd / --workspace (or a `cwd:` line) in a tool call.
 * On Windows a Git Bash path such as /d/repo becomes D:/repo, as Git Bash
 * converts it for the companion.
 * @param {object} toolInput
 * @param {{ windows?: boolean }} [opts]
 * @returns {string[]}
 */
export function cwdArguments(toolInput = {}, { windows = process.platform === "win32" } = {}) {
  const text = [toolInput.command, toolInput.prompt].filter((value) => typeof value === "string").join("\n");
  return [...text.matchAll(CWD_ARGUMENT)].map((m) => {
    const folder = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]).replace(/\\/g, "/");
    return windows ? folder.replace(MSYS_DRIVE, (_, drive) => `${drive.toUpperCase()}:/`) : folder;
  });
}

async function main() {
  if (event !== "PostToolUse" && event !== "Stop") return;
  const input = readHookInput();
  if (event === "PostToolUse" && (input.agent_id || !isCompanionCall(input))) return;

  const { resolveWorkspace } = await import("./lib/workspace.mjs");
  const { pendingCrossReviews, crossReviewMessage, markCrossReviewed } = await import("./lib/cross-review.mjs");
  const folders = [
    ...(event === "PostToolUse" ? cwdArguments(input.tool_input) : []),
    input.cwd, process.env.CLAUDE_PROJECT_DIR,
  ].filter(Boolean);
  const workspaces = new Set();
  for (const folder of folders) {
    try {
      workspaces.add(await resolveWorkspace(folder));
    } catch {
      // A folder that no longer exists has nothing to review.
    }
  }
  const entries = [...workspaces].flatMap((workspace) =>
    pendingCrossReviews(workspace, { sessionId: input.session_id }).map((job) => ({ workspace, job })));
  if (entries.length === 0) return;

  const message = crossReviewMessage(entries);
  markCrossReviewed(entries);
  const output = event === "Stop"
    ? { decision: "block", reason: message }
    : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message } };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (import.meta.main ?? process.argv[1]?.endsWith("cross-review-hook.mjs")) {
  main().catch((err) => {
    process.stderr.write(`opencode cross-review hook: ${err instanceof Error ? err.message : String(err)}\n`);
  });
}
