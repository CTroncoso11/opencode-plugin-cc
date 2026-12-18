import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHookInput } from "../../../plugins/opencode/src/lib/hook-input.ts";

describe("parseHookInput", () => {
  it("reads the known fields and passes unknown ones through", () => {
    const raw = JSON.stringify({
      session_id: "s", cwd: "/w", transcript_path: "/t", hook_event_name: "Stop", tool_name: "Bash", agent_id: "a",
      last_assistant_message: "done", tool_input: { command: "ls" }, stop_hook_active: true, extra: [1],
    });
    assert.deepEqual(parseHookInput(raw), JSON.parse(raw));
  });

  it("is empty for empty or whitespace input and for JSON that is not an object", () => {
    for (const raw of ["", "  \n", "[]", "null", "5", "\"text\"", "true"]) assert.deepEqual(parseHookInput(raw), {}, raw);
  });

  it("drops every known field of the wrong type and keeps the rest", () => {
    const parsed = parseHookInput(JSON.stringify({
      session_id: 1, cwd: null, transcript_path: {}, hook_event_name: [], tool_name: false, agent_id: 0,
      last_assistant_message: 9, tool_input: "ls", stop_hook_active: "yes", keep: "me",
    }));
    assert.deepEqual(parsed, { keep: "me" });
  });

  it("drops a tool_input that is an array or null", () => {
    assert.deepEqual(parseHookInput("{\"tool_input\":[1]}"), {});
    assert.deepEqual(parseHookInput("{\"tool_input\":null}"), {});
  });

  it("keeps a false stop_hook_active", () => {
    assert.deepEqual(parseHookInput("{\"stop_hook_active\":false}"), { stop_hook_active: false });
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parseHookInput("{oops"), SyntaxError);
  });
});
