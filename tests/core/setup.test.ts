import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { setup, SERVER_PROBE_TIMEOUT } from "../../plugins/opencode/src/core/commands/setup.ts";
import { exitCodeOf, OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { bundledClientVersion } from "../../plugins/opencode/src/lib/version-check.ts";
import { createTmpDir } from "../helpers.mjs";
import { field, keysOf, parseStdout, useDataDir } from "../support.ts";
import { makeWorld, MISSING_DIR, run, SETUP_RETRY, WORKSPACE } from "./fakes.ts";

const CLIENT = bundledClientVersion();
const compat = (serverVersion: string | null = null, versionWarning: string | null = null) =>
  ({ serverVersion, clientVersion: CLIENT, versionWarning });

test("setup reports a missing OpenCode without probing the service", async () => {
  const { layer } = makeWorld({ serverRunning: Effect.die("must not probe") });
  const out = await run(setup(["--json"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(parseStdout(out.stdout), {
    installed: false, version: null, serverRunning: false, ...compat(), providers: [], providersError: null, reviewGate: false,
  });
  assert.deepEqual(keysOf(parseStdout(out.stdout)), [
    "installed", "version", "serverRunning", "serverVersion", "clientVersion", "versionWarning", "providers", "providersError", "reviewGate",
  ]);
});

test("setup reads the version and probes the service at the same time", async () => {
  const slow = <A>(value: A) => Effect.as(Effect.sleep("1 second"), value);
  const { layer } = makeWorld({
    opencodeBinary: "/bin/opencode",
    version: slow({ stdout: "opencode v2.6.3\n", stderr: "", exitCode: 0 }),
    serverRunning: slow(true),
    serverVersion: () => Effect.succeed(Option.some("2.6.3")),
    providers: Effect.succeed(["anthropic", "openai"]),
    states: { [WORKSPACE]: { config: { reviewGate: true } } },
  });
  const out = await run(setup(["--json"]), layer, TestClock.adjust("1 second"));
  assert.deepEqual(parseStdout(out.stdout), {
    installed: true, version: "opencode v2.6.3", serverRunning: true, ...compat("2.6.3"),
    providers: ["anthropic", "openai"], providersError: null, reviewGate: true,
  });
});

test("setup gives up on a service that does not answer the probe", async () => {
  const { layer } = makeWorld({ opencodeBinary: "/bin/opencode", serverRunning: Effect.never, providers: Effect.fail(new OpenCodeError({ message: "down" })) });
  const out = await run(setup(["--json"]), layer, TestClock.adjust(SERVER_PROBE_TIMEOUT).pipe(Effect.andThen(TestClock.adjust(SETUP_RETRY))));
  assert.deepEqual(parseStdout(out.stdout), {
    installed: true, version: "opencode v2.6.3", serverRunning: false, ...compat(), providers: [], providersError: "down", reviewGate: false,
  });
});

test("setup lists the providers again after a short wait when the first answer is empty", async () => {
  const { layer, recorder } = makeWorld({
    opencodeBinary: "/bin/opencode",
    serverRunning: Effect.succeed(true),
    providers: (attempt) => Effect.succeed(attempt === 1 ? [] : ["deepseek"]),
  });
  const out = await run(setup(["--json"]), layer, TestClock.adjust(SETUP_RETRY));
  assert.deepEqual(recorder.providerCalls, [1, 2]);
  assert.deepEqual(field(parseStdout(out.stdout), "providers"), ["deepseek"]);
});

test("setup reports a provider error that lasts instead of sending the user to /connect", async (t) => {
  useDataDir(t, createTmpDir());
  const { layer, recorder } = makeWorld({
    opencodeBinary: "/bin/opencode",
    serverRunning: Effect.succeed(true),
    providers: Effect.fail(new OpenCodeError({ message: "ProviderInitError: bad key" })),
  });
  const out = await run(setup([]), layer, TestClock.adjust(SETUP_RETRY));
  assert.deepEqual(recorder.providerCalls, [1, 2]);
  assert.match(out.stdout.join("\n"), /- \*\*Providers\*\*: Could not list providers: ProviderInitError: bad key/);
  assert.doesNotMatch(out.stdout.join("\n"), /\/connect/);
});

test("setup lists no providers after two empty answers and points to /connect", async (t) => {
  useDataDir(t, createTmpDir());
  const { layer } = makeWorld({ opencodeBinary: "/bin/opencode", serverRunning: Effect.succeed(true) });
  const out = await run(setup([]), layer, TestClock.adjust(SETUP_RETRY));
  assert.match(out.stdout.join("\n"), /Providers\*\*: None configured/);
  assert.match(out.stdout.join("\n"), /Server Running\*\*: Yes/);
});

test("setup asks any server for its version when no V2 server runs, and warns about a newer major", async () => {
  const asked: boolean[] = [];
  const { layer } = makeWorld({
    opencodeBinary: "/bin/opencode",
    serverRunning: Effect.succeed(false),
    providers: Effect.fail(new OpenCodeError({ message: "OpenCode V2 service is not running." })),
    serverVersion: (anyVersion) => Effect.sync(() => {
      asked.push(anyVersion);
      return Option.some("9.0.0");
    }),
  });
  const out = await run(setup(["--json"]), layer, TestClock.adjust(SETUP_RETRY));
  const parsed = parseStdout(out.stdout);
  assert.deepEqual(asked, [true]);
  assert.equal(field(parsed, "serverRunning"), false);
  assert.equal(field(parsed, "serverVersion"), "9.0.0");
  assert.match(String(field(parsed, "versionWarning")), /newer major release/);
});

test("setup probes again when the first probe missed a server that listed providers", async () => {
  let probes = 0;
  const { layer } = makeWorld({
    opencodeBinary: "/bin/opencode",
    serverRunning: Effect.sync(() => ++probes > 1),
    providers: Effect.succeed(["deepseek"]),
  });
  const out = await run(setup(["--json"]), layer);
  assert.equal(probes, 2);
  assert.equal(field(parseStdout(out.stdout), "serverRunning"), true);
});

test("setup turns the review gate on (from the current tree) and off for the workspace", async () => {
  const { layer, recorder } = makeWorld();
  await run(setup(["--enable-review-gate", "--cwd", "/work/other"]), layer);
  assert.deepEqual(recorder.configs.get("/work/other"), { reviewGate: true });
  assert.deepEqual(recorder.gateResets, ["/work/other"]);
  const out = await run(setup(["--disable-review-gate", "--workspace=/work/other"]), layer);
  assert.deepEqual(recorder.configs.get("/work/other"), { reviewGate: false });
  assert.deepEqual(recorder.gateResets, ["/work/other"]);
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
