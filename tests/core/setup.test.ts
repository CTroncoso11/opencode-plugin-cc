import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { setup, SERVER_PROBE_TIMEOUT } from "../../plugins/opencode/src/core/commands/setup.ts";
import { exitCodeOf, OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { makeWorld, MISSING_DIR, run, WORKSPACE } from "./fakes.ts";

const parse = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join("\n"));

test("setup reports a missing OpenCode without probing the service", async () => {
  const { layer } = makeWorld({ serverRunning: Effect.die("must not probe") });
  const out = await run(setup(["--json"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(parse(out.stdout), { installed: false, version: null, serverRunning: false, providers: [], reviewGate: false });
});

test("setup reads the version and probes the service at the same time", async () => {
  const slow = <A>(value: A) => Effect.as(Effect.sleep("1 second"), value);
  const { layer } = makeWorld({
    opencodeBinary: "/bin/opencode",
    version: slow({ stdout: "opencode v2.6.3\n", stderr: "", exitCode: 0 }),
    serverRunning: slow(true),
    providers: Effect.succeed(["anthropic", "openai"]),
    states: { [WORKSPACE]: { config: { reviewGate: true } } },
  });
  const out = await run(setup(["--json"]), layer, TestClock.adjust("1 second"));
  assert.deepEqual(parse(out.stdout), {
    installed: true, version: "opencode v2.6.3", serverRunning: true, providers: ["anthropic", "openai"], reviewGate: true,
  });
});

test("setup gives up on a service that does not answer", async () => {
  const { layer } = makeWorld({ opencodeBinary: "/bin/opencode", serverRunning: Effect.never });
  const out = await run(setup(["--json"]), layer, TestClock.adjust(SERVER_PROBE_TIMEOUT));
  assert.deepEqual(parse(out.stdout), {
    installed: true, version: "opencode v2.6.3", serverRunning: false, providers: [], reviewGate: false,
  });
});

test("setup lists no providers when the service fails to answer for them", async () => {
  const { layer } = makeWorld({
    opencodeBinary: "/bin/opencode",
    serverRunning: Effect.succeed(true),
    providers: Effect.fail(new OpenCodeError({ message: "boom" })),
  });
  const out = await run(setup([]), layer);
  assert.match(out.stdout.join("\n"), /Providers\*\*: None configured/);
  assert.match(out.stdout.join("\n"), /Server Running\*\*: Yes/);
});

test("setup turns the review gate on and off for the workspace", async () => {
  const { layer, recorder } = makeWorld();
  await run(setup(["--enable-review-gate", "--cwd", "/work/other"]), layer);
  assert.deepEqual(recorder.configs.get("/work/other"), { reviewGate: true });
  const out = await run(setup(["--disable-review-gate", "--workspace=/work/other"]), layer);
  assert.deepEqual(recorder.configs.get("/work/other"), { reviewGate: false });
  assert.match(out.stdout.join("\n"), /Review Gate\*\*: Disabled/);
});

for (const [argv, code] of [
  [["--model", "x"], 3],
  [["--json=yes"], 3],
  [["--cwd"], 3],
  [["--cwd", MISSING_DIR], 3],
] as const) {
  test(`setup ${argv.join(" ")} is a usage error`, async () => {
    const { layer } = makeWorld();
    const out = await run(Effect.exit(setup(argv)), layer);
    assert.ok(Exit.isFailure(out.value));
    const failure = Exit.findErrorOption(out.value);
    assert.equal(failure._tag === "Some" ? exitCodeOf(failure.value) : undefined, code);
  });
}
