import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { answerHint, describeInboxItem, formAnswer, formItem, isWaitingForInput, permissionDecision, permissionItem, pickInboxItem, planReply, renderInbox, waitingInputLines, WAITING_STATUS, type FormItem, type InboxItem, type InboxReply, type PermissionItem } from "../../../plugins/opencode/src/lib/inbox.ts";
import type { InboxReplier } from "../../promise-api/opencode.ts";
import { readPendingInput, sendReply } from "../../promise-api/opencode.ts";

const usage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

const field = (key: string, extra: Record<string, unknown> = {}) =>
  ({ key, type: "select", title: null, description: null, required: false, options: [], custom: false, ...extra });
const options = (...values: string[]) => values.map((value) => ({ value, label: value.toUpperCase(), description: null }));
const form = (fields: ReadonlyArray<Record<string, unknown>>, extra: Record<string, unknown> = {}): FormItem =>
  formItem({ id: "frm_1", title: "Pick", fields, ...extra });
const permission: PermissionItem = { id: "per_1", kind: "permission", action: "bash", resources: ["rm -rf x"], save: ["bash:rm*"], message: "danger" };

describe("formItem and permissionItem", () => {
  it("normalize a form: kind from metadata, hidden fields left out, option labels default to values", () => {
    const item = formItem({
      id: "f", title: "T", metadata: { kind: "question" },
      fields: [
        { key: "a", type: "select", required: true, custom: true, url: "https://x", options: [{ value: "v" }, { value: "w", label: "W", description: "d" }, "junk"] },
        { key: "h", type: "text", hidden: true },
        "junk",
      ],
    });
    assert.equal(item.kind, "question");
    assert.equal(item.fields.length, 1);
    assert.deepEqual(item.fields[0], {
      key: "a", type: "select", title: null, description: null, required: true, custom: true, url: "https://x",
      options: [{ value: "v", label: "v", description: null }, { value: "w", label: "W", description: "d" }],
    });
  });

  it("give empty values for input that is not an object", () => {
    assert.deepEqual(formItem(null), { id: "", kind: "form", title: "", fields: [] });
    assert.deepEqual(formItem("x"), { id: "", kind: "form", title: "", fields: [] });
    assert.deepEqual(permissionItem(undefined), { id: "", kind: "permission", action: "", resources: [], save: [], message: null });
    assert.equal(formItem({ metadata: { kind: "other" } }).kind, "form");
    assert.equal(formItem({ metadata: "question" }).kind, "form");
  });

  it("normalize a permission request and drop resources that are not all strings", () => {
    assert.deepEqual(permissionItem({ id: "p", action: "edit", resources: ["a", "b"], save: ["a"], message: "m" }), {
      id: "p", kind: "permission", action: "edit", resources: ["a", "b"], save: ["a"], message: "m",
    });
    assert.deepEqual(permissionItem({ id: "p", resources: ["a", 1], save: "x" }).resources, []);
  });
});

describe("readPendingInput", () => {
  it("lists permissions first, then forms, and passes the signal", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const signal = new AbortController().signal;
    const items = await readPendingInput({
      listForms: async (_id, s) => { signals.push(s); return [{ id: "f1", title: "F" }]; },
      listPermissions: async (_id, s) => { signals.push(s); return [{ id: "p1", action: "bash" }]; },
    }, "s", signal);
    assert.deepEqual(items.map((item) => `${item.kind}:${item.id}`), ["permission:p1", "form:f1"]);
    assert.deepEqual(signals, [signal, signal]);
  });

  it("treats null and undefined listings as empty", async () => {
    assert.deepEqual(await readPendingInput({ listForms: async () => null, listPermissions: async () => undefined }, "s"), []);
  });

  it("fails when either call fails", async () => {
    await assert.rejects(readPendingInput({ listForms: async () => { throw new Error("forms down"); }, listPermissions: async () => [] }, "s"), /forms down/);
  });
});

describe("pickInboxItem", () => {
  const items: InboxItem[] = [{ ...permission, id: "per_aaa" }, { ...permission, id: "per_aab" }, { ...form([]), id: "frm_zzz" }];

  it("takes the first item without a reference, and fails when there is none", () => {
    assert.equal(pickInboxItem(items).id, "per_aaa");
    assert.throws(() => pickInboxItem([]), usage(/^Nothing waits for an answer\.$/));
  });

  it("finds an exact ID, then a unique prefix", () => {
    assert.equal(pickInboxItem(items, "per_aab").id, "per_aab");
    assert.equal(pickInboxItem(items, "frm").id, "frm_zzz");
  });

  it("an exact ID wins over an ambiguous prefix", () => {
    const pair: InboxItem[] = [{ ...permission, id: "a" }, { ...permission, id: "ab" }];
    assert.equal(pickInboxItem(pair, "a").id, "a");
  });

  it("an ambiguous or unknown reference lists what waits", () => {
    assert.throws(() => pickInboxItem(items, "per_aa"), usage(/More than one waiting item matches --item per_aa\. Waiting: per_aaa, per_aab, frm_zzz\./));
    assert.throws(() => pickInboxItem(items, "nope"), usage(/No waiting item matches --item nope/));
  });
});

describe("permissionDecision", () => {
  for (const [text, decision, message] of [
    ["once", "once", undefined], ["yes", "once", undefined], ["Y", "once", undefined], ["allow", "once", undefined],
    ["approve", "once", undefined], ["OK.", "once", undefined],
    ["always", "always", undefined], ["Always!", "always", undefined],
    ["reject", "reject", undefined], ["no", "reject", undefined], ["deny", "reject", undefined], ["n", "reject", undefined],
    ["once because tests", "once", "because tests"],
    ["reject too risky", "reject", "too risky"],
    ["yes always", "always", undefined],
    ["always yes keep it", "always", "keep it"],
    ["yes yes then go on", "once", "then go on"],
    ["yes no", "once", "no"],
    ["always reject", "always", "reject"],
  ] as const) {
    it(`reads ${JSON.stringify(text)} as ${decision}${message ? ` with "${message}"` : ""}`, () => {
      assert.deepEqual(permissionDecision(text), { decision, message });
    });
  }

  it("--reject rejects whatever the text says, with the text as the reason", () => {
    assert.deepEqual(permissionDecision("always", true), { decision: "reject", message: "always" });
    assert.deepEqual(permissionDecision("", true), { decision: "reject", message: undefined });
  });

  for (const text of ["", "maybe", "   ", "pleaseonce"]) {
    it(`rejects ${JSON.stringify(text)} with a usage error that names the words`, () => {
      assert.throws(() => permissionDecision(text), usage(/once, always or reject/));
    });
  }
});

describe("formAnswer", () => {
  it("a form with one field takes the text as that field's answer", () => {
    assert.deepEqual(formAnswer(form([field("pick", { options: options("a", "b") })]), "b"), { pick: "b" });
  });

  it("matches an option by value or label, ignoring case, before its number", () => {
    const item = form([field("p", { options: [{ value: "1", label: "Second", description: null }, { value: "x", label: "One", description: null }] })]);
    assert.deepEqual(formAnswer(item, "1"), { p: "1" });
    assert.deepEqual(formAnswer(item, "one"), { p: "x" });
    assert.deepEqual(formAnswer(item, " SECOND "), { p: "1" });
  });

  it("matches an option by its position when nothing else fits", () => {
    const item = form([field("p", { options: options("a", "b", "c") })]);
    assert.deepEqual(formAnswer(item, "2"), { p: "b" });
    assert.throws(() => formAnswer(item, "9"), usage(/"9" is not an option for p\. Options: 1\) A, 2\) B, 3\) C\./));
  });

  it("an unknown text is an error unless the field takes custom text or has no options", () => {
    const strict = form([field("p", { title: "Color", options: options("a") })]);
    assert.throws(() => formAnswer(strict, "zzz"), usage(/not an option for Color/));
    assert.deepEqual(formAnswer(form([field("p", { options: options("a"), custom: true })]), "zzz"), { p: "zzz" });
    assert.deepEqual(formAnswer(form([field("p", { type: "text" })]), "free text"), { p: "free text" });
  });

  it("numbered options are listed without their own numbers", () => {
    const item = form([field("p", { options: options("1", "2") })]);
    assert.throws(() => formAnswer(item, "x"), usage(/Options: 1, 2\./));
  });

  it("reads boolean answers", () => {
    const item = form([field("ok", { type: "boolean" })]);
    for (const word of ["yes", "Y", "true", "1"]) assert.deepEqual(formAnswer(item, word), { ok: true });
    for (const word of ["no", "N", "false", "0"]) assert.deepEqual(formAnswer(item, word), { ok: false });
    assert.throws(() => formAnswer(item, "maybe"), usage(/ok needs yes or no\./));
  });

  it("reads number and integer answers", () => {
    const num = form([field("n", { type: "number", title: "Count" })]);
    assert.deepEqual(formAnswer(num, "2.5"), { n: 2.5 });
    assert.deepEqual(formAnswer(num, "-3"), { n: -3 });
    for (const bad of ["abc", "Infinity", "NaN"]) assert.throws(() => formAnswer(num, bad), usage(/Count needs a number\./));
    const int = form([field("i", { type: "integer" })]);
    assert.deepEqual(formAnswer(int, "4"), { i: 4 });
    assert.throws(() => formAnswer(int, "4.5"), usage(/i needs a whole number\./));
  });

  it("an empty number from --field is rejected", () => {
    assert.throws(() => formAnswer(form([field("n", { type: "number" })]), "", ["n= "]), usage(/n needs a number\./));
  });

  it("reads multiselect answers split on commas and newlines, dropping blanks", () => {
    const item = form([field("m", { type: "multiselect", options: options("a", "b", "c") })]);
    assert.deepEqual(formAnswer(item, "a, 3\nB,,"), { m: ["a", "c", "b"] });
    assert.deepEqual(formAnswer(item, "", ["m=a,b"]), { m: ["a", "b"] });
    assert.throws(() => formAnswer(item, "a,zz"), usage(/"zz" is not an option/));
  });

  it("--field pairs pick fields by key, title or position, and win over the text", () => {
    const item = form([field("first", { title: "Name", type: "text" }), field("second", { type: "text" })]);
    assert.deepEqual(formAnswer(item, "ignored", ["first=A", "2=B"]), { first: "A", second: "B" });
    assert.deepEqual(formAnswer(item, "", ["name=x=y"]), { first: "x=y" });
  });

  it("--field errors: no equals sign, empty key, unknown field", () => {
    const item = form([field("a", { type: "text" }), field("b", { type: "text" })]);
    assert.throws(() => formAnswer(item, "", ["novalue"]), usage(/--field needs <key>=<value>, got "novalue"\./));
    assert.throws(() => formAnswer(item, "", ["=v"]), usage(/--field needs/));
    assert.throws(() => formAnswer(item, "", ["zzz=1"]), usage(/No field "zzz"\. Fields: a, b\./));
    assert.throws(() => formAnswer(item, "", ["0=1"]), usage(/No field "0"/));
    assert.throws(() => formAnswer(item, "", ["3=1"]), usage(/No field "3"/));
  });

  it("several fields take a JSON object as text", () => {
    const item = form([field("a", { type: "text" }), field("n", { type: "integer" })]);
    assert.deepEqual(formAnswer(item, '{"a":"x","n":3}'), { a: "x", n: 3 });
    assert.throws(() => formAnswer(item, "plain"), usage(/This question has 2 fields \(a, n\); answer each with --field/));
    assert.throws(() => formAnswer(item, "[1]"), usage(/This question has 2 fields/));
    assert.throws(() => formAnswer(item, '{"zz":1}'), usage(/No field "zz"/));
  });

  it("an empty answer asks for the text", () => {
    assert.throws(() => formAnswer(form([field("a", { type: "text" })]), ""), usage(/Give the answer text after the job ID\./));
  });

  it("a form with only external fields must be completed in OpenCode", () => {
    const external = form([field("e", { type: "external", url: "https://auth" })], { title: "Login" });
    assert.throws(() => formAnswer(external, "x"), usage(/Login must be completed in OpenCode: https:\/\/auth\./));
    assert.throws(() => formAnswer(form([], { title: "", id: "frm_9" }), "x"), usage(/frm_9 must be completed in OpenCode: it has no answerable field/));
  });

  it("an external field next to an answerable one is ignored", () => {
    const item = form([field("e", { type: "external" }), field("a", { type: "text" })]);
    assert.deepEqual(formAnswer(item, "hello"), { a: "hello" });
  });
});

describe("planReply and sendReply", () => {
  it("plans a permission reply with a summary", () => {
    assert.deepEqual(planReply(permission, { text: "once fine" }), { decision: "once", message: "fine", summary: "once (fine)" });
    assert.deepEqual(planReply(permission, { text: "always" }), { decision: "always", message: undefined, summary: "always" });
    assert.deepEqual(planReply(permission, { reject: true }), { decision: "reject", message: undefined, summary: "reject" });
  });

  it("plans a dismissal of a form", () => {
    const item = form([field("a", { type: "text" })]);
    assert.deepEqual(planReply(item, { reject: true }), { dismissed: true, message: undefined, summary: "dismissed" });
    assert.deepEqual(planReply(item, { text: "no time", reject: true }), { dismissed: true, message: "no time", summary: "dismissed (no time)" });
  });

  it("plans a form answer with a one-line summary", () => {
    const item = form([field("a", { type: "text" }), field("m", { type: "multiselect", options: options("x", "y") })]);
    const reply = planReply(item, { fields: ["a=hi", "m=x,y"] });
    assert.deepEqual(reply, { answer: { a: "hi", m: ["x", "y"] }, summary: "a = hi; m = x, y" });
  });

  it("sends each kind of reply to the matching call", async () => {
    const calls: unknown[][] = [];
    const client: InboxReplier = {
      replyPermission: async (...args) => { calls.push(["permission", ...args]); },
      replyForm: async (...args) => { calls.push(["form", ...args]); },
      cancelForm: async (...args) => { calls.push(["cancel", ...args]); },
    };
    const signal = new AbortController().signal;
    const replies: InboxReply[] = [
      { decision: "once", message: "m", summary: "" }, { dismissed: true, message: undefined, summary: "" }, { answer: { a: "1" }, summary: "" },
    ];
    for (const reply of replies) await sendReply(client, "s", "item", reply, signal);
    assert.deepEqual(calls, [
      ["permission", "s", "item", "once", "m", signal],
      ["cancel", "s", "item", undefined, signal],
      ["form", "s", "item", { a: "1" }, signal],
    ]);
  });

  it("passes the failure of the call on", async () => {
    const client: InboxReplier = {
      replyPermission: async () => { throw new Error("gone"); },
      replyForm: async () => undefined,
      cancelForm: async () => undefined,
    };
    await assert.rejects(sendReply(client, "s", "i", { decision: "once", message: undefined, summary: "" }), /gone/);
  });
});

describe("rendering", () => {
  it("describes a permission with its message and the save hint", () => {
    assert.deepEqual(describeInboxItem(permission), [
      "- Permission `per_1`: bash rm -rf x",
      "  danger",
      "  Reply: once, always (saves bash:rm*) or reject; always keeps the approval in OpenCode for this project after the job",
    ]);
    const bare = describeInboxItem({ ...permission, message: null, save: [], resources: [] }, "  ");
    assert.deepEqual(bare, [
      "  - Permission `per_1`: bash",
      "    Reply: once, always or reject; always keeps the approval in OpenCode for this project after the job",
    ]);
  });

  it("describes a question with one field: the field text is the heading, options follow", () => {
    const item: FormItem = { ...form([field("c", { title: "Color", description: "pick", options: [{ value: "r", label: "Red", description: "warm" }, { value: "b", label: "Blue", description: null }], custom: true })]), kind: "question" };
    assert.deepEqual(describeInboxItem(item), [
      "- Question `frm_1`: Color: pick",
      "  Options: 1) Red - warm; 2) Blue (other text is accepted)",
    ]);
  });

  it("describes a form with several fields under its title, with the key of each", () => {
    const item = form([field("a", { type: "text", title: "A" }), field("b", { type: "boolean" }), field("m", { type: "multiselect", options: options("x") }), field("e", { type: "external", url: "https://u" })]);
    assert.deepEqual(describeInboxItem(item), [
      "- Form `frm_1`: Pick",
      "  `a` A",
      "  `b` b",
      "  Answer yes or no.",
      "  `m` m",
      "  Options: 1) X (pick one or more, comma-separated)",
      "  `e` e",
      "  Complete it at https://u",
    ]);
  });

  it("describes a form without fields by its title, and a boolean or external single field", () => {
    assert.deepEqual(describeInboxItem(form([])), ["- Form `frm_1`: Pick"]);
    assert.deepEqual(describeInboxItem(form([field("b", { type: "boolean", title: "Sure?" })])), ["- Form `frm_1`: Sure?", "  Answer yes or no."]);
  });

  it("the answer hint names the job and --reject", () => {
    assert.match(answerHint("task-1"), /\/opencode:answer task-1 <answer>.*answer task-1 "<answer>".*--reject/);
  });

  it("only a job in waiting-input with items is waiting", () => {
    const waiting = { id: "j", status: WAITING_STATUS, inbox: [permission] };
    assert.equal(isWaitingForInput(waiting), true);
    assert.equal(isWaitingForInput({ ...waiting, status: "running" }), false);
    assert.equal(isWaitingForInput({ ...waiting, inbox: [] }), false);
    assert.equal(isWaitingForInput({ id: "j", status: WAITING_STATUS }), false);
    assert.equal(isWaitingForInput({ id: "j", status: WAITING_STATUS, inbox: null }), false);
    assert.equal(isWaitingForInput(null), false);
    assert.equal(isWaitingForInput(undefined), false);
  });

  it("renders the report block and the status lines of a waiting job, and nothing otherwise", () => {
    const waiting = { id: "task-9", status: WAITING_STATUS, inbox: [permission] };
    const block = renderInbox(waiting) ?? "";
    assert.ok(block.startsWith("### Waiting for Input\n\nOpenCode is paused until these are answered:\n\n- Permission `per_1`"));
    assert.ok(block.endsWith(answerHint("task-9")));
    const lines = waitingInputLines(waiting);
    assert.ok(lines[0]?.startsWith("  - Permission"));
    assert.equal(lines.at(-1), `  ${answerHint("task-9")}`);
    assert.equal(renderInbox({ id: "x", status: "running", inbox: [permission] }), null);
    assert.deepEqual(waitingInputLines({ id: "x", status: "running" }), []);
  });
});
