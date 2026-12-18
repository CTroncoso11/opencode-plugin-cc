import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import { requireCapability } from "../../plugins/opencode/src/core/capabilities.ts";
import { doctor } from "../../plugins/opencode/src/core/commands/doctor.ts";
import {
  capabilityGap, listCapabilities, missingCapabilities, registerCapability, unregisterCapability,
} from "../../plugins/opencode/src/lib/capabilities.ts";
import { field, records } from "../support.ts";
import { makeWorld, run, type World } from "./fakes.ts";

const BASE = listCapabilities().map((info) => info.name);
afterEach(() => {
  for (const info of listCapabilities()) if (!BASE.includes(info.name)) unregisterCapability(info.name);
});

test("a server older than an API's version gets the version and the update command", () => {
  registerCapability({ name: "test-forms", minVersion: "2.7.1", label: "Forms" });
  assert.equal(capabilityGap("test-forms", "2.7.1"), null);
  assert.equal(capabilityGap("test-forms", "2.8.0"), null);
  assert.equal(capabilityGap("test-forms", "2.7.0"), "Forms needs OpenCode >= 2.7.1 (the server is 2.7.0); update it: opencode upgrade");
  assert.equal(capabilityGap("test-forms", null), null, "an unknown version is not blocked");
  assert.equal(capabilityGap("unknown-api", "1.0.0"), null);
  assert.ok(missingCapabilities("2.5.0").some((info) => info.name === "sessionStats"));
  assert.deepEqual(missingCapabilities("2.6.3").filter((info) => BASE.includes(info.name)), []);
  assert.throws(() => registerCapability({ name: "bad", minVersion: "soon", label: "Bad" }), /needs a version/);
});

const withServer = (version: string | null): World => ({
  opencodeBinary: "/bin/opencode",
  serverRunning: Effect.succeed(true),
  endpoint: "http://127.0.0.1:4096",
  serverVersion: () => Effect.succeed(Option.fromNullishOr(version)),
  platform: "win32",
});

test("requireCapability fails with CapabilityMissingError on an older server only", async () => {
  const older = await Effect.runPromise(Effect.exit(requireCapability("sessionStats")).pipe(Effect.provide(makeWorld(withServer("2.5.0")).layer)));
  assert.ok(Exit.isFailure(older));
  const failure = Cause.findErrorOption(older.cause);
  assert.equal(Option.isSome(failure) ? failure.value._tag : null, "CapabilityMissingError");
  assert.match(Option.isSome(failure) ? failure.value.message : "", /needs OpenCode >= 2\.6\.0 \(the server is 2\.5\.0\); update it: opencode upgrade/);
  for (const version of ["2.6.3", null]) {
    const exit = await Effect.runPromise(Effect.exit(requireCapability("sessionStats")).pipe(Effect.provide(makeWorld(withServer(version)).layer)));
    assert.ok(Exit.isSuccess(exit), String(version));
  }
});

test("doctor names the APIs an older server lacks and shows the update command", async () => {
  const out = await run(doctor(["--json"]), makeWorld(withServer("2.5.0")).layer);
  const checks = records(field(JSON.parse(out.stdout.join("\n")), "checks"));
  const client = checks.find((check) => check["name"] === "opencode-client");
  const missing = checks.find((check) => check["name"] === "opencode-capabilities");
  assert.equal(client?.["status"], "WARN");
  assert.equal(client?.["hint"], "Update OpenCode: opencode upgrade");
  assert.equal(missing?.["status"], "WARN");
  assert.match(String(missing?.["detail"]), /OpenCode 2\.5\.0 lacks: .*Server spend \(cost\) \(>= 2\.6\.0\)/);
  assert.equal(missing?.["hint"], "Update OpenCode: opencode upgrade");
});
