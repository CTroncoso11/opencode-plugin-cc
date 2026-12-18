import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Effect, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { route, layer as routeLayer } from "../../plugins/opencode/src/core/commands/route.ts";
import type { LocalServer } from "../../plugins/opencode/src/core/domain/local-server.ts";
import { printLocalServerHint } from "../../plugins/opencode/src/core/local-hint.ts";
import { Settings, SettingsLive } from "../../plugins/opencode/src/core/services/Settings.ts";
import { LocalServers, makeLocalServers } from "../../plugins/opencode/src/core/services/LocalServers.ts";
import { readRoutingStats, recordRoutingOutcome } from "../../plugins/opencode/src/core/services/RoutingStats.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { updateState } from "../../plugins/opencode/src/lib/state.ts";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { field, parseStdout, useDataDir } from "../support.ts";

const LLAMA = { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" };
const OLLAMA = { name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" };

test("local servers: reads the model list of each address that answers", async () => {
  const answers: Record<string, unknown> = {
    [`${LLAMA.baseUrl}/models`]: { data: [{ id: "qwen" }, { id: "gemma" }] },
    [`${OLLAMA.baseUrl}/models`]: { unexpected: true },
  };
  const servers = makeLocalServers((url) => (url in answers ? Promise.resolve(answers[url]) : Promise.reject(new Error("refused"))));
  const found = await Effect.runPromise(servers.detect([LLAMA, OLLAMA, { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" }]));
  assert.deepEqual(found, [{ ...LLAMA, models: ["qwen", "gemma"] }]);
});

test("local servers: a slow server is cut off by the timeout", async () => {
  const hanging = makeLocalServers((_url, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))), 50);
  assert.deepEqual(await Effect.runPromise(hanging.detect([LLAMA])), []);
});

test("routing stats: outcomes add up across writers and survive an unreadable file", async (t) => {
  useDataDir(t, createTmpDir("routing-stats"));
  assert.deepEqual(await readRoutingStats(), { version: 1, models: {} });
  await Promise.all([recordRoutingOutcome("v/a", "fix", true), recordRoutingOutcome("v/a", "fix", false), recordRoutingOutcome("v/b", "docs", true)]);
  const stats = await readRoutingStats();
  assert.deepEqual(stats.models["v/a"], { fix: { ok: 1, failed: 1 } });
  assert.deepEqual(stats.models["v/b"], { docs: { ok: 1, failed: 0 } });
  fs.writeFileSync(path.join(process.env["OPENCODE_COMPANION_DATA"] ?? "", "routing-stats.json"), "{broken");
  assert.deepEqual(await readRoutingStats(), { version: 1, models: {} });
});

interface Ran {
  readonly code: number;
  readonly stdout: string[];
}

function fixture(t: TestContext, servers: ReadonlyArray<LocalServer> = []) {
  const data = createTmpDir("route-data");
  const workspace = createTmpDir("route-workspace");
  useDataDir(t, data);
  t.after(() => cleanupTmpDir(workspace));
  const layer = Layer.mergeAll(routeLayer, Layer.succeed(LocalServers, { detect: () => Effect.succeed(servers) }));
  const exec = (...args: string[]): Promise<Ran> =>
    Effect.runPromise(Effect.gen(function* () {
      const code = yield* route([...args, "--cwd", workspace]).pipe(Effect.catch((failure) => Effect.succeed(exitCodeOf(failure))));
      return { code, stdout: Array.from(yield* TestConsole.logLines, String) };
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))));
  return { workspace, exec };
}

test("route shows the settings, explains a task and lists the recorded rates", async (t) => {
  const { exec } = fixture(t);
  const status = await exec();
  assert.equal(status.code, 0);
  assert.match(status.stdout.join("\n"), /Cheap-first: off[\s\S]*Cheap model: \(unset\)[\s\S]*Disagreement warning: on/);

  const explained = await exec("explain", "fix", "the", "typo", "in", "the", "README", "--json");
  assert.deepEqual(parseStdout(explained.stdout), {
    task: { type: "docs", trivial: true }, model: "(agent default)", tier: "default", reason: "no routing rule applies",
  });
  assert.equal((await exec("explain")).code, 3);
  assert.equal((await exec("nope")).code, 3);

  const empty = await exec("stats");
  assert.match(empty.stdout.join("\n"), /No outcomes recorded yet/);
  await recordRoutingOutcome("v/a", "fix", true);
  assert.match((await exec("stats")).stdout.join("\n"), /\| v\/a \| fix \| 1 \| 0 \| 100% \|/);
});

test("route local explains how to start a server when none answers", async (t) => {
  const { exec } = fixture(t);
  const out = await exec("local");
  assert.equal(out.code, 1);
  assert.match(out.stdout.join("\n"), /No local model server answered[\s\S]*llama-server/);
});

test("route local --configure adds the provider to opencode.json and sets routing.localModel", async (t) => {
  const server: LocalServer = { ...LLAMA, models: ["qwen"] };
  const { exec, workspace } = fixture(t, [server]);
  fs.writeFileSync(path.join(workspace, "opencode.json"), JSON.stringify({ theme: "x", provider: { other: { name: "kept" } } }));

  const preview = await exec("local");
  assert.equal(preview.code, 0);
  assert.match(preview.stdout.join("\n"), /llama\.cpp at http:\/\/127\.0\.0\.1:8080\/v1: qwen[\s\S]*route local --configure/);
  assert.equal(field(JSON.parse(fs.readFileSync(path.join(workspace, "opencode.json"), "utf8")), "provider", "local-llama-cpp"), undefined);

  const done = await exec("local", "--configure", "--json");
  assert.equal(done.code, 0);
  const written: unknown = JSON.parse(fs.readFileSync(path.join(workspace, "opencode.json"), "utf8"));
  assert.deepEqual(written, {
    theme: "x",
    provider: {
      other: { name: "kept" },
      "local-llama-cpp": { npm: "@ai-sdk/openai-compatible", name: "llama.cpp (local)", options: { baseURL: LLAMA.baseUrl }, models: { qwen: { name: "qwen" } } },
    },
  });
  assert.match((await exec()).stdout.join("\n"), /Local model \(\$0 tier, trivial tasks\): local-llama-cpp\/qwen/);
  const explained = await exec("explain", "fix", "the", "typo", "--json");
  assert.deepEqual(parseStdout(explained.stdout), { task: { type: "docs", trivial: true }, model: "local-llama-cpp/qwen", tier: "local", reason: "a trivial task runs on the local model ($0)" });
});

test("route local --configure refuses an opencode.json that is not an object", async (t) => {
  const { exec, workspace } = fixture(t, [{ ...LLAMA, models: ["qwen"] }]);
  fs.writeFileSync(path.join(workspace, "opencode.json"), "[1]");
  assert.equal((await exec("local", "--configure")).code, 3);
  fs.writeFileSync(path.join(workspace, "opencode.json"), "{broken");
  assert.equal((await exec("local", "--configure")).code, 3);
});

test("route compare reports agreement and disagreement of two stored verdicts", async (t) => {
  const { exec, workspace } = fixture(t);
  const verdict = (name: string, text: string, line: number) => ({
    id: `review-${name}`, type: "review", status: "completed", createdAt: "2026-01-01T00:00:00.000Z",
    verdict: { review: { verdict: text, findings: text === "approve" ? [] : [{ file: "a.ts", line, summary: "x" }] }, adversarial: null, disagreement: null, warning: null },
  });
  updateState(workspace, (state) => {
    state.jobs = [verdict("a", "approve", 0), verdict("b", "needs-attention", 4), verdict("c", "approve", 0), { id: "task-none", type: "task", status: "completed" }];
  });
  const same = await exec("compare", "review-a", "review-c");
  assert.equal(same.code, 0);
  assert.match(same.stdout.join("\n"), /The reports agree: approve and approve/);
  const differ = await exec("compare", "review-a", "review-b", "--json");
  assert.equal(differ.code, 1);
  assert.equal(field(parseStdout(differ.stdout), "disagreement", "kind"), "verdict");
  assert.equal((await exec("compare", "review-a", "task-none")).code, 3);
  assert.equal((await exec("compare", "review-a")).code, 3);
  assert.equal((await exec("compare", "review-a", "missing-job")).code, 4);
});

test("setup names a detected local server until routing.localModel is set", async (t) => {
  const data = createTmpDir("hint-data");
  useDataDir(t, data);
  const print = (servers: ReadonlyArray<LocalServer>) =>
    Effect.runPromise(Effect.gen(function* () {
      yield* printLocalServerHint(data);
      return Array.from(yield* TestConsole.logLines, String).join("\n");
    }).pipe(Effect.provide(Layer.mergeAll(SettingsLive, Layer.succeed(LocalServers, { detect: () => Effect.succeed(servers) }), TestConsole.layer))));
  assert.equal(await print([]), "");
  assert.match(await print([{ ...LLAMA, models: ["qwen"] }]), /Local Model Server\*\*: llama\.cpp at http:\/\/127\.0\.0\.1:8080\/v1 \(1 model\)[\s\S]*route local --configure/);
  await Effect.runPromise(Effect.flatMap(Settings, (settings) => settings.set("global", "routing.localModel", "local/x")).pipe(Effect.provide(SettingsLive)));
  assert.equal(await print([{ ...LLAMA, models: ["qwen"] }]), "");
});
