// The JSON a Claude Code hook receives on stdin.

import fs from "node:fs";
import { isRecord, type JsonRecord } from "./json.ts";

/** The hook payload fields the companion reads; other keys pass through. */
export interface HookInput extends JsonRecord {
  readonly session_id?: string;
  readonly cwd?: string;
  readonly transcript_path?: string;
  readonly hook_event_name?: string;
  readonly tool_name?: string;
  readonly tool_input?: JsonRecord;
  readonly agent_id?: string;
  readonly last_assistant_message?: string;
  readonly stop_hook_active?: boolean;
}

const TEXT_FIELDS = ["session_id", "cwd", "transcript_path", "hook_event_name", "tool_name", "agent_id", "last_assistant_message"];

/**
 * Parse a hook payload. A known field of the wrong type is left out; a
 * payload that is not a JSON object is empty. Invalid JSON throws.
 */
export function parseHookInput(raw: string): HookInput {
  const text = raw.trim();
  const value: unknown = text ? JSON.parse(text) : {};
  if (!isRecord(value)) return {};
  const input: JsonRecord = { ...value };
  for (const key of TEXT_FIELDS) {
    if (key in input && typeof input[key] !== "string") delete input[key];
  }
  if ("tool_input" in input && !isRecord(input["tool_input"])) delete input["tool_input"];
  if ("stop_hook_active" in input && typeof input["stop_hook_active"] !== "boolean") delete input["stop_hook_active"];
  return input;
}

export function readHookInput(): HookInput {
  return parseHookInput(fs.readFileSync(0, "utf8"));
}
