import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventSessionId } from "../../../plugins/opencode/src/lib/session-events.ts";

describe("eventSessionId", () => {
  it("reads data.sessionID", () => {
    assert.equal(eventSessionId({ type: "x", data: { sessionID: "a" } }), "a");
  });

  it("reads data.info.sessionID for job events", () => {
    assert.equal(eventSessionId({ type: "experimental.job.updated", data: { info: { sessionID: "b" } } }), "b");
  });

  it("prefers data.sessionID over the job info", () => {
    assert.equal(eventSessionId({ data: { sessionID: "a", info: { sessionID: "b" } } }), "a");
  });

  for (const [name, value] of [
    ["null", null],
    ["a string", "event"],
    ["no data", { type: "x" }],
    ["data that is not an object", { data: 3 }],
    ["info that is not an object", { data: { info: "x" } }],
    ["a session ID that is not a string", { data: { sessionID: 7 } }],
  ] as const) {
    it(`is undefined for ${name}`, () => {
      assert.equal(eventSessionId(value), undefined);
    });
  }
});
