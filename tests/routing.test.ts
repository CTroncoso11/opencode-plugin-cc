import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG_DEFAULTS, type RoutingSettings } from "../plugins/opencode/src/core/domain/config.ts";
import { providerBlock, localModelRef, localProviderId } from "../plugins/opencode/src/core/domain/local-server.ts";
import {
  chooseReviewModel, chooseTaskModel, classifyTask, EMPTY_STATS, isOutageFailure, parseNumstat, pickByRate, planRoutingFlags, rateRows,
  recordOutcome, type TaskRouteInput,
} from "../plugins/opencode/src/core/domain/routing.ts";
import {
  compareVerdicts, disagreementWarning, parseVerdict, verdictLines, verdictRecord, withVerdictRequest, type Verdict,
} from "../plugins/opencode/src/core/domain/verdict.ts";
import { escalationVeto, registerEscalationGate, unregisterEscalationGate } from "../plugins/opencode/src/lib/escalation-gates.ts";
import { escalationBlocker } from "../plugins/opencode/src/lib/model-routing.ts";
import { routingCandidates } from "../plugins/opencode/src/lib/task-routing.ts";

const routing = (fields: RoutingSettings): RoutingSettings => ({ ...CONFIG_DEFAULTS.routing, ...fields });

const taskInput = (fields: Partial<TaskRouteInput> & { readonly routing?: RoutingSettings }): TaskRouteInput => ({
  routing: routing({}),
  profile: { type: "other", trivial: false },
  current: { model: "vendor/default", explicit: false },
  planFirst: false,
  building: false,
  cheapFirst: false,
  candidates: [],
  stats: EMPTY_STATS,
  ...fields,
});

describe("task classification", () => {
  it("finds the type and the trivial tasks", () => {
    assert.deepEqual(classifyTask("fix the typo in the README"), { type: "docs", trivial: true });
    assert.deepEqual(classifyTask("Fix the crash when the config is empty"), { type: "fix", trivial: false });
    assert.deepEqual(classifyTask("add tests for the parser"), { type: "test", trivial: false });
    assert.deepEqual(classifyTask("refactor the auth module"), { type: "refactor", trivial: false });
    assert.deepEqual(classifyTask("implement a new export command"), { type: "feature", trivial: false });
    assert.equal(classifyTask("hello there").type, "other");
  });

  it("is not trivial when long, heavy or about many files", () => {
    assert.equal(classifyTask("rename a variable", { files: 3 }).trivial, false);
    assert.equal(classifyTask(`fix a typo ${"x".repeat(300)}`).trivial, false);
    assert.equal(classifyTask("fix a typo in the auth security layer").trivial, false);
  });
});

describe("task model choice", () => {
  const settings = routing({ cheapModel: "v/cheap", localModel: "local/small", planModel: "v/plan", buildModel: "v/build" });

  it("keeps an explicit model above every rule", () => {
    const choice = chooseTaskModel(taskInput({ routing: settings, current: { model: "v/pick", explicit: true }, planFirst: true, cheapFirst: true }));
    assert.deepEqual([choice.model, choice.tier], ["v/pick", "explicit"]);
  });

  it("uses the plan model for the plan phase and the build model for the approved build", () => {
    assert.equal(chooseTaskModel(taskInput({ routing: settings, planFirst: true })).model, "v/plan");
    assert.equal(chooseTaskModel(taskInput({ routing: settings, building: true })).model, "v/build");
    assert.equal(chooseTaskModel(taskInput({ routing: routing({ buildModel: "v/build" }), planFirst: true })).tier, "default");
  });

  it("runs a trivial task on the local model and the others on the cheap model of cheap-first", () => {
    const trivial = chooseTaskModel(taskInput({ routing: settings, profile: { type: "docs", trivial: true }, cheapFirst: true }));
    assert.deepEqual([trivial.model, trivial.tier], ["local/small", "local"]);
    const normal = chooseTaskModel(taskInput({ routing: settings, cheapFirst: true }));
    assert.deepEqual([normal.model, normal.tier], ["v/cheap", "cheap"]);
    assert.equal(chooseTaskModel(taskInput({ routing: settings })).tier, "default");
  });

  it("picks by recorded success rate when adaptive", () => {
    let stats = EMPTY_STATS;
    for (const ok of [false, false, true]) stats = recordOutcome(stats, "v/cheap", "fix", ok);
    for (const ok of [true, true, true, true]) stats = recordOutcome(stats, "v/smart", "fix", ok);
    const input = taskInput({ routing: routing({ adaptive: true, cheapModel: "v/cheap" }), profile: { type: "fix", trivial: false }, candidates: ["v/cheap", "v/smart"], stats });
    const choice = chooseTaskModel(input);
    assert.deepEqual([choice.model, choice.tier], ["v/smart", "adaptive"]);
    assert.match(choice.reason, /100% of 4 fix tasks/);
    assert.equal(chooseTaskModel({ ...input, profile: { type: "docs", trivial: false } }).tier, "default");
  });
});

describe("success rates", () => {
  it("prefers the cheapest model that is good enough, else the best one, and needs enough samples", () => {
    let stats = EMPTY_STATS;
    for (const ok of [true, true, true, true, false]) stats = recordOutcome(stats, "a", "fix", ok);
    for (const ok of [true, true, true, true]) stats = recordOutcome(stats, "b", "fix", ok);
    stats = recordOutcome(recordOutcome(stats, "c", "fix", true), "c", "fix", true);
    assert.equal(pickByRate(["a", "b"], stats, "fix")?.model, "a");
    assert.equal(pickByRate(["c"], stats, "fix"), null);
    assert.equal(pickByRate(["a"], stats, "docs"), null);
    let weak = EMPTY_STATS;
    for (const ok of [true, false, false]) weak = recordOutcome(weak, "x", "fix", ok);
    for (const ok of [true, true, false]) weak = recordOutcome(weak, "y", "fix", ok);
    assert.equal(pickByRate(["x", "y"], weak, "fix")?.model, "y");
  });

  it("lists the rows best first", () => {
    let stats = recordOutcome(EMPTY_STATS, "a", "fix", true);
    stats = recordOutcome(recordOutcome(stats, "b", "docs", false), "b", "docs", true);
    assert.deepEqual(rateRows(stats).map((row) => [row.model, row.type, row.rate]), [["a", "fix", 1], ["b", "docs", 0.5]]);
  });

  it("lists the candidates cheapest first without repeats", () => {
    const config = { ...CONFIG_DEFAULTS, profiles: { smart: "v/smart", cheap: "v/cheap" }, escalate: ["cheap", "smart"], routing: routing({ cheapModel: "cheap", localModel: "l/m" }) };
    assert.deepEqual(routingCandidates(config, true), ["l/m", "v/cheap", "v/smart"]);
    assert.deepEqual(routingCandidates(config, false), ["v/cheap", "v/smart"]);
  });
});

describe("outage detection", () => {
  it("recognizes rate limits and provider outages, not ordinary failures", () => {
    for (const message of ["429 Too Many Requests", "Rate limit exceeded", "provider overloaded", "503 Service Unavailable", "fetch failed", "ETIMEDOUT"]) {
      assert.equal(isOutageFailure(message), true, message);
    }
    for (const message of ["Verify failed after 1 attempt(s)", "syntax error", "Unknown model", "build 4290 failed"]) {
      assert.equal(isOutageFailure(message), false, message);
    }
  });
});

describe("review model by diff", () => {
  const settings = routing({ reviewSmallModel: "v/small", reviewLargeModel: "v/large", reviewLargeLines: 100 });

  it("uses the large model for a big diff or a risky path, the small one otherwise", () => {
    assert.equal(chooseReviewModel(settings, { lines: 20, files: ["src/a.ts"] })?.model, "v/small");
    assert.equal(chooseReviewModel(settings, { lines: 100, files: ["src/a.ts"] })?.model, "v/large");
    const risky = chooseReviewModel(settings, { lines: 5, files: ["src/auth/login.ts"] });
    assert.equal(risky?.model, "v/large");
    assert.match(risky?.reason ?? "", /risky path src\/auth\/login\.ts/);
    assert.equal(chooseReviewModel(settings, { lines: 5, files: ["db/migrations/001.sql"] })?.model, "v/large");
  });

  it("falls back to the one model that is set, or none", () => {
    assert.equal(chooseReviewModel(routing({ reviewSmallModel: "v/small" }), { lines: 9999, files: [] })?.model, "v/small");
    assert.equal(chooseReviewModel(routing({ reviewLargeModel: "v/large" }), { lines: 3, files: ["a.ts"] }), null);
    assert.equal(chooseReviewModel(routing({}), { lines: 3, files: [] }), null);
  });

  it("reads git numstat, binary files and renamed paths", () => {
    assert.deepEqual(parseNumstat("10\t2\tsrc/a.ts\n-\t-\timg.png\n3\t0\ta b.ts\n"), { lines: 15, files: ["src/a.ts", "img.png", "a b.ts"] });
    assert.deepEqual(parseNumstat(""), { lines: 0, files: [] });
  });
});

describe("cheap-first flags", () => {
  const base = { requested: false, disabled: false, hasModel: false, hasVerify: true, hasEscalate: false, escalateProfiles: 2, routing: routing({ cheapModel: "v/cheap" }) };

  it("turns on for the flag or the setting and escalates through the configured list", () => {
    assert.deepEqual(planRoutingFlags({ ...base, requested: true }), { cheapFirst: true, escalate: true, fallbackOnly: false, problem: null });
    assert.equal(planRoutingFlags({ ...base, routing: routing({ cheapModel: "v/cheap", cheapFirst: true }) }).cheapFirst, true);
    assert.equal(planRoutingFlags(base).cheapFirst, false);
    assert.equal(planRoutingFlags({ ...base, requested: true, disabled: true }).cheapFirst, false);
  });

  it("explains what a requested cheap-first lacks, and stays quiet for the setting", () => {
    assert.match(planRoutingFlags({ ...base, requested: true, hasVerify: false }).problem ?? "", /needs --verify/);
    assert.match(planRoutingFlags({ ...base, requested: true, escalateProfiles: 0 }).problem ?? "", /stronger models/);
    assert.match(planRoutingFlags({ ...base, requested: true, routing: routing({}) }).problem ?? "", /routing\.cheapModel/);
    assert.match(planRoutingFlags({ ...base, requested: true, hasModel: true }).problem ?? "", /leave out --model/);
    const silent = planRoutingFlags({ ...base, hasVerify: false, routing: routing({ cheapModel: "v/cheap", cheapFirst: true }) });
    assert.deepEqual([silent.cheapFirst, silent.problem], [false, null]);
  });

  it("turns the fallback list into an escalate list for outages only", () => {
    const withFallback = routing({ fallback: ["smart", "v/other"] });
    assert.deepEqual(planRoutingFlags({ ...base, routing: withFallback }), { cheapFirst: false, escalate: "smart,v/other", fallbackOnly: true, problem: null });
    assert.equal(planRoutingFlags({ ...base, hasEscalate: true, routing: withFallback }).escalate, null);
  });
});

describe("escalation gates", () => {
  it("a gate can veto the retry of a failed job", () => {
    registerEscalationGate({ id: "test-gate", veto: (job) => (job["status"] === "failed" ? "vetoed by the test" : null) });
    try {
      assert.equal(escalationVeto({ status: "failed" }, undefined), "vetoed by the test");
      assert.equal(escalationBlocker({ status: "failed", opencodeSessionId: "ses_1" }), "vetoed by the test");
      assert.equal(escalationBlocker({ status: "running", opencodeSessionId: "ses_1" }), null);
    } finally {
      assert.equal(unregisterEscalationGate("test-gate"), true);
    }
    assert.equal(escalationBlocker({ status: "failed", opencodeSessionId: "ses_1" }), null);
  });
});

describe("review verdicts", () => {
  const block = (verdict: Verdict): string => `Notes.\n\`\`\`verdict\n${JSON.stringify(verdict)}\n\`\`\`\n`;
  const attention = (...findings: Verdict["findings"][number][]): Verdict => ({ verdict: "needs-attention", findings });
  const at = (file: string, line: number) => ({ file, line, severity: "high" as const, summary: "x" });
  const approve: Verdict = { verdict: "approve", findings: [] };

  it("reads the last verdict block and ignores malformed ones", () => {
    assert.deepEqual(parseVerdict(block(attention(at("a.ts", 3)))), attention(at("a.ts", 3)));
    assert.deepEqual(parseVerdict(`${block(approve)}\n${block(attention(at("b.ts", 1)))}`), attention(at("b.ts", 1)));
    assert.equal(parseVerdict("```verdict\n{not json}\n```"), null);
    assert.equal(parseVerdict('```json\n{"verdict":"maybe","findings":[]}\n```'), null);
    assert.equal(parseVerdict("no block"), null);
    assert.equal(parseVerdict(null), null);
    assert.deepEqual(parseVerdict(`${block(approve)}\`\`\`verdict\nbroken\n\`\`\``), approve);
  });

  it("asks for the block in the prompt", () => {
    assert.match(withVerdictRequest("Review it."), /^Review it\.\n[\s\S]*tagged `verdict`[\s\S]*needs-attention/);
  });

  it("disagrees when the verdicts differ or flag different places, not when they overlap", () => {
    assert.equal(compareVerdicts(approve, approve), null);
    assert.equal(compareVerdicts(attention(at("a.ts", 10)), attention(at("a.ts", 12))), null);
    assert.equal(compareVerdicts(approve, attention(at("a.ts", 1)))?.kind, "verdict");
    const found = compareVerdicts(attention(at("a.ts", 10)), attention(at("b.ts", 10)));
    assert.deepEqual([found?.kind, found?.onlyLeft, found?.onlyRight], ["findings", ["a.ts:10"], ["b.ts:10"]]);
    assert.equal(compareVerdicts(attention(at("a.ts", 10)), attention(at("a.ts", 90)))?.kind, "findings");
  });

  it("suggests --adversarial for one review, --escalate for a task", () => {
    const found = compareVerdicts(approve, attention(at("a.ts", 1)));
    assert.ok(found);
    assert.match(disagreementWarning(found, "review", false), /--adversarial/);
    assert.match(disagreementWarning(found, "review", true), /--escalate/);
    assert.match(disagreementWarning(found, "task", false), /--escalate/);
  });

  it("builds the job record and its report lines", () => {
    const record = verdictRecord(approve, attention(at("a.ts", 1)), true);
    assert.equal(record.disagreement?.kind, "verdict");
    assert.match(record.warning ?? "", /The reports disagree: one says approve, the other says needs-attention/);
    assert.deepEqual(verdictLines(record).map((line) => line.split(":")[0]),
      ["- **Verdict**", "- **Adversarial Verdict**", "- **Warning**"]);
    assert.equal(verdictRecord(approve, attention(at("a.ts", 1)), false).warning, null);
    assert.equal(verdictRecord(approve, undefined, true).warning, null);
    assert.match(verdictRecord(null, undefined, false).warning ?? "", /The review gave no valid verdict/);
    assert.match(verdictRecord(approve, null, true).warning ?? "", /^The adversarial review gave no valid verdict/);
  });
});

describe("local server provider", () => {
  it("names the provider and builds the opencode.json block", () => {
    const server = { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", models: ["qwen"] };
    assert.equal(localProviderId("LM Studio"), "local-lm-studio");
    assert.equal(localModelRef(server, "qwen"), "local-llama-cpp/qwen");
    assert.deepEqual(providerBlock(server), {
      npm: "@ai-sdk/openai-compatible", name: "llama.cpp (local)", options: { baseURL: "http://127.0.0.1:8080/v1" }, models: { qwen: { name: "qwen" } },
    });
  });
});
