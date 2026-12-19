import assert from "node:assert/strict";
import { test } from "node:test";
import { Option } from "effect";
import {
  batchProviderOf, batchUnavailable, createdId, parseResults, parseState, resultsCall, reviewPrompt, statusCall, submitCalls,
} from "../../plugins/opencode/src/core/domain/batch.ts";
import { splitModel } from "../../plugins/opencode/src/core/domain/provider.ts";
import { compare, costCall, keyEnvOf, notAvailable, parseCostPage } from "../../plugins/opencode/src/core/domain/billing.ts";
import { alertKey, periodStart, periodStatus, pruneAlerts } from "../../plugins/opencode/src/core/domain/cost-budget.ts";
import {
  groupRecords, groupsToCsv, parseDimensions, recordOf, weekKey, type LedgerRecord,
} from "../../plugins/opencode/src/core/domain/cost-report.ts";
import { maxCost, outlineOf, probableFiles, totalCost, type DryRunTask } from "../../plugins/opencode/src/core/domain/dry-run.ts";
import type { Estimate } from "../../plugins/opencode/src/core/domain/estimate.ts";
import { candidatesOf, parseAssignments, suggestionsOf } from "../../plugins/opencode/src/core/domain/model-wizard.ts";
import type { ModelPrice } from "../../plugins/opencode/src/core/domain/pricing.ts";
import { valueAt } from "./costs-support.ts";
import { spread } from "../../plugins/opencode/src/core/costs/wizard.ts";

const at = (month: number, day: number, hour = 12) => new Date(2026, month - 1, day, hour).getTime();

const record = (fields: Partial<LedgerRecord> & Pick<LedgerRecord, "atMs">): LedgerRecord => ({
  jobId: "job", command: "task", model: "p/m", repo: "/work/a", costUSD: 1, tokens: 10, ...fields,
});

test("a record needs a readable time; missing fields read as unknown and a bad cost as 0", () => {
  assert.equal(recordOf({ ts: "nope" }), null);
  const found = recordOf({ ts: new Date(at(3, 10)).toISOString(), costUSD: "x", tokens: { input: 5, output: 2 } });
  assert.deepEqual(found, { atMs: at(3, 10), jobId: null, command: "(unknown)", model: "(unknown)", repo: "(unknown)", costUSD: 0, tokens: 7 });
});

test("weeks start on Monday, local time", () => {
  assert.equal(weekKey(at(3, 8)), "2026-03-02");
  assert.equal(weekKey(at(3, 9, 0)), "2026-03-09");
  assert.equal(weekKey(at(3, 15, 23)), "2026-03-09");
});

test("records group by model, command, repo and week, several at once, costliest first", () => {
  const records = [
    record({ atMs: at(3, 9), costUSD: 1, model: "p/a" }),
    record({ atMs: at(3, 11), costUSD: 3, model: "p/b", command: "review" }),
    record({ atMs: at(3, 17), costUSD: 2.5, model: "p/a", repo: "/work/b" }),
  ];
  assert.deepEqual(groupRecords(records, ["model"]).map((g) => [g.keys, g.costUSD, g.jobs]), [[["p/a"], 3.5, 2], [["p/b"], 3, 1]]);
  assert.deepEqual(groupRecords(records, ["command"]).map((g) => [g.keys[0], g.costUSD]), [["task", 3.5], ["review", 3]]);
  assert.deepEqual(groupRecords(records, ["repo"]).map((g) => [g.keys[0], g.costUSD]), [["/work/a", 4], ["/work/b", 2.5]]);
  assert.deepEqual(groupRecords(records, ["week"]).map((g) => [g.keys[0], g.costUSD]), [["2026-03-09", 4], ["2026-03-16", 2.5]]);
  assert.deepEqual(groupRecords(records, ["model", "week"]).map((g) => g.keys.join("|")).sort(), ["p/a|2026-03-09", "p/a|2026-03-16", "p/b|2026-03-09"]);
});

test("CSV has a column per dimension and quotes what needs it", () => {
  const rows = groupRecords([record({ atMs: at(3, 9), model: 'we"ird,model', costUSD: 0.5 })], ["model"]);
  assert.equal(groupsToCsv(rows, ["model"]), 'model,cost_usd,jobs,tokens\n"we""ird,model",0.500000,1,10');
  assert.equal(groupsToCsv([], ["repo", "week"]), "repo,week,cost_usd,jobs,tokens");
});

test("--by reads a list of dimensions and names the first bad one", () => {
  assert.deepEqual(parseDimensions(undefined), ["model"]);
  assert.deepEqual(parseDimensions("week, model,week"), ["week", "model"]);
  assert.match(String(parseDimensions("model,day")), /not "day"/);
  assert.match(String(parseDimensions(",")), /at least one/);
});

test("a budget period starts on the Monday or the first of the month, and alerts fire once per percent", () => {
  assert.equal(periodStart("week", at(3, 12)), new Date(2026, 2, 9).getTime());
  assert.equal(periodStart("month", at(3, 12)), new Date(2026, 2, 1).getTime());
  const start = periodStart("week", at(3, 12));
  const first = periodStatus("week", start, 10, 5.5, [50, 80, 100], []);
  assert.deepEqual([first.reached, first.fresh, Math.round(first.percent)], [[50], [50], 55]);
  const later = periodStatus("week", start, 10, 10.2, [100, 50, 80], [50]);
  assert.deepEqual([later.reached, later.fresh], [[50, 80, 100], [80, 100]]);
  assert.deepEqual(periodStatus("week", start, 10, 1, [50], []).reached, []);
});

test("old alerts are dropped", () => {
  const now = at(6, 1);
  const alerts = { [alertKey("/w", "week", now)]: [50], [alertKey("/w", "month", at(1, 1))]: [100] };
  assert.deepEqual(Object.keys(pruneAlerts(alerts, now)), [alertKey("/w", "week", now)]);
});

test("probable files: a named path beats a name, which beats shared words; lock files and images never show", () => {
  const files = ["src/auth/login.ts", "src/auth/session.ts", "src/ui/Button.tsx", "docs/readme.md", "package-lock.json", "assets/login.png", "src/util.ts"];
  const named = probableFiles("fix src/auth/login.ts crash", files);
  assert.deepEqual([named[0]?.file, named[0]?.reason], ["src/auth/login.ts", "named in the prompt"]);
  assert.ok(named.slice(1).every((f) => f.score < (named[0]?.score ?? 0)));
  assert.equal(probableFiles("the session.ts keeps expiring", files)[0]?.file, "src/auth/session.ts");
  const loose = probableFiles("make the login button bigger", files);
  assert.deepEqual(loose.map((f) => f.file), ["src/auth/login.ts", "src/ui/Button.tsx"]);
  assert.ok(!loose.some((f) => f.file.endsWith(".png") || f.file.endsWith(".json")));
  assert.deepEqual(probableFiles("hello", files), []);
  assert.equal(probableFiles("login session button", files, 2).length, 2);
});

const estimate = (costUSD: number | null): Estimate => ({
  model: "p/m", tokens: { prompt: 1, attachments: 0, context: 0, input: 1, output: 1 }, costUSD, price: null, warnings: [],
});
const planned = (costUSD: number | null, runs = 1, steps: ReadonlyArray<number | null> = []): DryRunTask => ({
  title: "t", estimate: estimate(costUSD), files: [], runs, route: { model: "p/m", profile: null, source: "config", reason: null },
  escalation: steps.map((cost) => ({ ref: "smart", model: "p/big", when: "failure", costUSD: cost })),
});

test("a dry run totals the task costs and is unknown when one has no price", () => {
  assert.equal(totalCost([planned(1), planned(0.5, 2)]), 2);
  assert.equal(totalCost([planned(1), planned(null)]), null);
  assert.equal(totalCost([planned(1, 1, [4, 2])]), 1);
  assert.equal(maxCost([planned(1, 1, [4, 2]), planned(1)]), 8);
  assert.equal(maxCost([planned(1, 1, [null])]), null);
  assert.match(outlineOf("fanout", true, 3)[0] ?? "", /3 tasks/);
  assert.match(outlineOf("best-of", true, 2)[0] ?? "", /2 separate/);
  assert.equal(outlineOf("task", true, 1).length, 3);
});

const price = (model: string, input: number, output: number): ModelPrice => ({ model, input, output, cacheRead: 0, cacheWrite: 0, source: "server" });

test("the wizard lists priced models cheapest first, suggests three profiles and filters", () => {
  const prices = [price("a/big", 10, 40), price("a/mid", 2, 8), price("b/small", 0.1, 0.4), price("b/free", 0, 0), price("a/other", 4, 16)];
  const all = candidatesOf(prices);
  assert.deepEqual(all.map((c) => c.model), ["b/small", "a/mid", "a/other", "a/big"]);
  assert.deepEqual(candidatesOf(prices, { provider: "a" }).map((c) => c.model), ["a/mid", "a/other", "a/big"]);
  assert.deepEqual(candidatesOf(prices, { search: "MID" }).map((c) => c.model), ["a/mid"]);
  assert.deepEqual(suggestionsOf(all).map((s) => [s.profile, s.model]), [["cheap", "b/small"], ["balanced", "a/mid"], ["strong", "a/big"]]);
  assert.deepEqual(suggestionsOf(all.slice(0, 1)).map((s) => s.profile), ["cheap"]);
  assert.deepEqual(suggestionsOf([]), []);
});

test("--apply pairs are checked and spread keeps both ends", () => {
  assert.deepEqual(parseAssignments(["cheap=a/m", "strong=b/n#high"]), [["cheap", "a/m"], ["strong", "b/n#high"]]);
  assert.match(String(parseAssignments(["cheap"])), /needs <profile>=<provider\/model>/);
  assert.match(String(parseAssignments(["bad name=a/m"])), /bad name=a\/m/);
  assert.match(String(parseAssignments(["cheap=model"])), /cheap=model/);
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4), [1, 4, 7, 10]);
  assert.deepEqual(spread([1, 2], 5), [1, 2]);
});

test("batch is available only for a supported provider with its key, when enabled", () => {
  const env = { ANTHROPIC_API_KEY: "k" };
  assert.equal(batchUnavailable("anthropic/claude-x", true, env), undefined);
  assert.match(batchUnavailable("anthropic/claude-x", false, env) ?? "", /batch.enabled/);
  assert.match(batchUnavailable("deepseek/flash", true, env) ?? "", /deepseek has no batch API/);
  assert.match(batchUnavailable("openai/gpt", true, env) ?? "", /OPENAI_API_KEY is not set/);
  assert.equal(batchProviderOf("openai/gpt-5#high"), "openai");
  assert.deepEqual(splitModel("anthropic/claude-x#max"), { provider: "anthropic", id: "claude-x" });
});

test("an Anthropic batch is one JSON call; an OpenAI batch uploads a JSONL file first", async () => {
  const requests = [{ customId: "review-1", title: "t", prompt: reviewPrompt("+x", "auth") }];
  const anthropic = submitCalls({ provider: "anthropic", model: "anthropic/claude-x", requests }, { ANTHROPIC_API_KEY: "sk", ANTHROPIC_BASE_URL: "http://127.0.0.1:9/" });
  assert.equal(anthropic.upload, null);
  const create = anthropic.create("");
  assert.equal(create.url, "http://127.0.0.1:9/v1/messages/batches");
  assert.equal(create.headers["x-api-key"], "sk");
  const body: unknown = JSON.parse(String(create.body));
  assert.equal(valueAt(body, "requests", 0, "custom_id"), "review-1");
  assert.equal(valueAt(body, "requests", 0, "params", "model"), "claude-x");
  assert.match(String(valueAt(body, "requests", 0, "params", "messages", 0, "content")), /Focus: auth[\s\S]*\+x/);

  const openai = submitCalls({ provider: "openai", model: "openai/gpt-x", requests }, { OPENAI_API_KEY: "sk" });
  assert.equal(openai.upload?.url, "https://api.openai.com/v1/files");
  const form = openai.upload?.body;
  assert.ok(form instanceof FormData);
  const file = form.get("file");
  assert.ok(file instanceof Blob);
  const line: unknown = JSON.parse(await file.text());
  assert.deepEqual([valueAt(line, "custom_id"), valueAt(line, "url"), valueAt(line, "body", "model")], ["review-1", "/v1/chat/completions", "gpt-x"]);
  const batch = openai.create("file-1");
  assert.deepEqual(JSON.parse(String(batch.body)), { input_file_id: "file-1", endpoint: "/v1/chat/completions", completion_window: "24h" });
  assert.equal(batch.headers["authorization"], "Bearer sk");
});

test("provider answers: ids, states, result calls and results of both providers", () => {
  assert.deepEqual(createdId('{"id":"b1"}'), Option.some("b1"));
  assert.deepEqual(createdId("nope"), Option.none());
  assert.deepEqual(parseState("anthropic", '{"processing_status":"ended"}'), Option.some({ status: "completed" }));
  assert.deepEqual(parseState("anthropic", '{"processing_status":"in_progress"}'), Option.some({ status: "submitted" }));
  assert.deepEqual(parseState("openai", '{"status":"completed","output_file_id":"f9"}'), Option.some({ status: "completed", outputFileId: "f9" }));
  assert.deepEqual(parseState("openai", '{"status":"in_progress"}'), Option.some({ status: "submitted" }));
  assert.deepEqual(parseState("openai", '{"status":"expired"}'), Option.some({ status: "expired" }));
  assert.deepEqual(parseState("openai", "[]"), Option.none());

  const record = { provider: "openai", providerBatchId: "b1" } as const;
  assert.equal(statusCall(record, {}).url, "https://api.openai.com/v1/batches/b1");
  assert.equal(resultsCall(record, {}), null);
  assert.equal(resultsCall({ ...record, outputFileId: "f9" }, {})?.url, "https://api.openai.com/v1/files/f9/content");
  assert.equal(resultsCall({ provider: "anthropic", providerBatchId: "m1" }, {})?.url, "https://api.anthropic.com/v1/messages/batches/m1/results");

  const anthropic = [
    JSON.stringify({ custom_id: "a", result: { type: "succeeded", message: { content: [{ type: "text", text: "one " }, { type: "text", text: "two" }] } } }),
    JSON.stringify({ custom_id: "b", result: { type: "errored" } }),
    "not json",
  ].join("\n");
  assert.deepEqual(parseResults("anthropic", anthropic), {
    results: [{ customId: "a", ok: true, text: "one two" }, { customId: "b", ok: false, text: "errored" }],
    skipped: 1,
  });
  const openai = [
    JSON.stringify({ custom_id: "a", response: { status_code: 200, body: { choices: [{ message: { content: "hi" } }] } } }),
    JSON.stringify({ custom_id: "b", response: { status_code: 400 }, error: { message: "too long" } }),
  ].join("\r\n");
  assert.deepEqual(parseResults("openai", openai), {
    results: [{ customId: "a", ok: true, text: "hi" }, { customId: "b", ok: false, text: "too long" }],
    skipped: 0,
  });
});

test("billing calls name the cost report endpoint of each provider and read cents or dollars", () => {
  const range = { fromMs: Date.UTC(2026, 2, 1), toMs: Date.UTC(2026, 2, 8) };
  const anthropic = new URL(costCall("anthropic", range, "adm", "p2", {}).url);
  assert.equal(anthropic.pathname, "/v1/organizations/cost_report");
  assert.equal(anthropic.searchParams.get("starting_at"), "2026-03-01T00:00:00.000Z");
  assert.equal(anthropic.searchParams.get("page"), "p2");
  assert.equal(costCall("anthropic", range, "adm", null, {}).headers["x-api-key"], "adm");
  const openai = new URL(costCall("openai", range, "adm", null, { OPENAI_BASE_URL: "http://127.0.0.1:9" }).url);
  assert.equal(openai.host, "127.0.0.1:9");
  assert.equal(openai.pathname, "/v1/organization/costs");
  assert.equal(openai.searchParams.get("start_time"), String(range.fromMs / 1000));
  assert.equal(costCall("openai", range, "adm", null, {}).headers["authorization"], "Bearer adm");

  const cents = JSON.stringify({ data: [{ results: [{ amount: "250.5" }, { amount: "49.5" }] }, { results: [] }, {}], has_more: true, next_page: "n" });
  assert.deepEqual(parseCostPage("anthropic", cents), Option.some({ costUSD: 3, next: "n" }));
  const dollars = JSON.stringify({ data: [{ results: [{ amount: { value: 1.25, currency: "usd" } }, { amount: { value: "0.75" } }] }], has_more: false });
  assert.deepEqual(parseCostPage("openai", dollars), Option.some({ costUSD: 2, next: null }));
  assert.deepEqual(parseCostPage("openai", "{}"), Option.none());
  assert.deepEqual(parseCostPage("openai", "<html>"), Option.none());
});

test("billing comparison: the difference and its percent, none against a zero record; key names", () => {
  assert.deepEqual(compare("openai", 10, 12), { provider: "openai", status: "compared", recordedUSD: 10, billedUSD: 12, differenceUSD: 2, differencePercent: 20 });
  assert.deepEqual(compare("openai", 0, 1), { provider: "openai", status: "compared", recordedUSD: 0, billedUSD: 1, differenceUSD: 1, differencePercent: null });
  assert.deepEqual(notAvailable("openai", "why"), { provider: "openai", status: "not available", reason: "why" });
  assert.equal(keyEnvOf("openai", {}), "OPENAI_ADMIN_KEY");
  assert.equal(keyEnvOf("anthropic", { anthropic: "MY_KEY" }), "MY_KEY");
});

test("a base URL from the environment counts only for the official host or a loopback address", () => {
  const key = { ANTHROPIC_API_KEY: "sk" };
  const requests = [{ customId: "r", title: "t", prompt: "p" }];
  const url = (base: string): string => submitCalls({ provider: "anthropic", model: "anthropic/m", requests }, { ...key, ANTHROPIC_BASE_URL: base }).create("").url;
  assert.equal(url("https://proxy.example.com"), "https://api.anthropic.com/v1/messages/batches");
  assert.equal(url("http://api.anthropic.com"), "https://api.anthropic.com/v1/messages/batches");
  assert.equal(url("not a url"), "https://api.anthropic.com/v1/messages/batches");
  assert.equal(url("https://api.anthropic.com/"), "https://api.anthropic.com/v1/messages/batches");
  assert.equal(url("http://localhost:8080"), "http://localhost:8080/v1/messages/batches");
  const range = { fromMs: 0, toMs: 1000 };
  assert.equal(new URL(costCall("openai", range, "adm", null, { OPENAI_BASE_URL: "https://gateway.example.com" }).url).host, "api.openai.com");
});

test("CSV cells that start like a formula are quoted as text", () => {
  const rows = [{ keys: ["=cmd|' /c calc'!A0", "+1", "-x", "@sum", "plain \"q\"\nline"], costUSD: 1, jobs: 1, tokens: 1 }];
  const csv = groupsToCsv(rows, ["model", "command", "repo", "week", "model"]);
  const [, line = ""] = csv.split("\n");
  assert.ok(line.startsWith("'=cmd|"));
  assert.match(csv, /,'\+1,'-x,'@sum,"plain ""q""\nline",/);
});
