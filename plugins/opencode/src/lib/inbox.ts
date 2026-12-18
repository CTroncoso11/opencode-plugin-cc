// Questions and permission requests an OpenCode session waits on, relayed
// to the job record so status, result and the answer subcommand can show
// and reply to them.

import type { FormItem, InboxField, InboxItem, PermissionItem } from "../core/domain/inbox.ts";
import { usageError } from "./errors.ts";
import { isRecord, isStringArray, type JsonRecord } from "./json.ts";

export type { FormItem, InboxField, InboxItem, PermissionItem };

export const WAITING_STATUS = "waiting-input";

export type PermissionDecision = "once" | "always" | "reject";
export type FormValue = string | number | boolean | string[];
export type FormAnswer = Record<string, FormValue>;

/** A parsed reply, ready to send: the JSON shape `answer --json` prints, plus a summary line. */
export type InboxReply =
  | { readonly decision: PermissionDecision; readonly message: string | undefined; readonly summary: string }
  | { readonly dismissed: true; readonly message: string | undefined; readonly summary: string }
  | { readonly answer: FormAnswer; readonly summary: string };

export interface ReplyInput {
  readonly text?: string;
  readonly fields?: ReadonlyArray<string>;
  readonly reject?: boolean;
}

type Listing = Promise<ReadonlyArray<unknown> | null | undefined>;

/** The client calls that read what a session waits on. */
export interface PendingInputSource {
  readonly listForms: (sessionId: string, signal?: AbortSignal) => Listing;
  readonly listPermissions: (sessionId: string, signal?: AbortSignal) => Listing;
}

/** The client calls that answer a waiting item. */
export interface InboxReplier {
  readonly replyPermission: (
    sessionId: string, requestId: string, decision: PermissionDecision, message?: string, signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly replyForm: (sessionId: string, formId: string, answer: FormAnswer, signal?: AbortSignal) => Promise<unknown>;
  readonly cancelForm: (sessionId: string, formId: string, message?: string, signal?: AbortSignal) => Promise<unknown>;
}

/** A job as far as its inbox goes. */
export interface InboxJob {
  readonly id: string;
  readonly status?: string | null | undefined;
  readonly inbox?: ReadonlyArray<InboxItem> | null | undefined;
}

const PERMISSION_WORDS: ReadonlyMap<string, PermissionDecision> = new Map<string, PermissionDecision>([
  ...["once", "yes", "y", "allow", "approve", "ok"].map((word): [string, PermissionDecision] => [word, "once"]),
  ["always", "always"],
  ...["reject", "no", "n", "deny"].map((word): [string, PermissionDecision] => [word, "reject"]),
]);
const TRUE_WORDS: ReadonlySet<string> = new Set(["yes", "y", "true", "1"]);
const FALSE_WORDS: ReadonlySet<string> = new Set(["no", "n", "false", "0"]);
const DIGITS = /^\d+$/;

const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const recordsOf = (value: unknown): JsonRecord[] => (Array.isArray(value) ? value.filter(isRecord) : []);

function fieldView(field: JsonRecord): InboxField {
  const url = textOf(field["url"]);
  return {
    key: textOf(field["key"]) ?? "",
    type: textOf(field["type"]) ?? "",
    title: textOf(field["title"]) ?? null,
    description: textOf(field["description"]) ?? null,
    required: field["required"] === true,
    options: recordsOf(field["options"]).map((option) => {
      const value = textOf(option["value"]) ?? "";
      return { value, label: textOf(option["label"]) ?? value, description: textOf(option["description"]) ?? null };
    }),
    custom: field["custom"] === true,
    ...(url ? { url } : {}),
  };
}

/** An OpenCode FormInfo as an inbox item; hidden fields are left out. */
export function formItem(form: unknown): FormItem {
  const record = isRecord(form) ? form : {};
  const metadata = record["metadata"];
  return {
    id: textOf(record["id"]) ?? "",
    kind: isRecord(metadata) && metadata["kind"] === "question" ? "question" : "form",
    title: textOf(record["title"]) ?? "",
    fields: recordsOf(record["fields"]).filter((field) => !field["hidden"]).map(fieldView),
  };
}

/** An OpenCode PermissionRequest as an inbox item. */
export function permissionItem(request: unknown): PermissionItem {
  const record = isRecord(request) ? request : {};
  return {
    id: textOf(record["id"]) ?? "",
    kind: "permission",
    action: textOf(record["action"]) ?? "",
    resources: isStringArray(record["resources"]) ? record["resources"] : [],
    save: isStringArray(record["save"]) ? record["save"] : [],
    message: textOf(record["message"]) ?? null,
  };
}

/** Everything the session waits on: permission requests first, then forms (the question tool opens a form). */
export async function readPendingInput(client: PendingInputSource, sessionId: string, signal?: AbortSignal): Promise<InboxItem[]> {
  const [permissions, forms] = await Promise.all([client.listPermissions(sessionId, signal), client.listForms(sessionId, signal)]);
  return [...(permissions ?? []).map(permissionItem), ...(forms ?? []).map(formItem)];
}

/** The item an ID or unique prefix names; the first item without one. */
export function pickInboxItem<I extends InboxItem>(items: ReadonlyArray<I>, ref?: string): I {
  const ids = items.map((item) => item.id).join(", ");
  if (!ref) {
    const first = items[0];
    if (first) return first;
    throw usageError("Nothing waits for an answer.");
  }
  const exact = items.find((item) => item.id === ref);
  if (exact) return exact;
  const matches = items.filter((item) => item.id.startsWith(ref));
  const [only] = matches;
  if (only && matches.length === 1) return only;
  throw usageError(`${matches.length ? "More than one" : "No"} waiting item matches --item ${ref}. Waiting: ${ids}.`);
}

export function permissionDecision(text: string, reject = false): { decision: PermissionDecision; message: string | undefined } {
  if (reject) return { decision: "reject", message: text || undefined };
  const words = text.trim().split(/\s+/);
  const word = (index: number) => PERMISSION_WORDS.get((words[index] ?? "").toLowerCase().replace(/[.,:;!]+$/, ""));
  const first = word(0);
  if (!first) {
    throw usageError("Answer a permission request with once, always or reject, optionally followed by a reason.");
  }
  const second = first === "reject" ? undefined : word(1);
  if (!second || second === "reject") return { decision: first, message: words.slice(1).join(" ") || undefined };
  const decision = first === "always" || second === "always" ? "always" : "once";
  return { decision, message: words.slice(2).join(" ") || undefined };
}

const fieldName = (field: InboxField): string => field.title ?? field.key;

// Options named by numbers are listed without their own numbers, so the
// list never shows "1) 3".
function optionNumber(field: InboxField, index: number): string {
  return field.options.some((o) => DIGITS.test(o.value.trim()) || DIGITS.test(o.label.trim())) ? "" : `${index + 1}) `;
}

// An option's value or label wins over its number, so "1" picks the option
// named "1" even when it is not the first one.
function matchOption(field: InboxField, raw: string): string {
  const text = raw.trim();
  const lower = text.toLowerCase();
  const option = field.options.find((o) => o.value.toLowerCase() === lower)
    ?? field.options.find((o) => o.label.toLowerCase() === lower);
  if (option) return option.value;
  const numbered = DIGITS.test(text) ? field.options[Number(text) - 1] : undefined;
  if (numbered) return numbered.value;
  if (field.custom || field.options.length === 0) return text;
  throw usageError(`"${text}" is not an option for ${fieldName(field)}. Options: ${field.options.map((o, i) => `${optionNumber(field, i)}${o.label}`).join(", ")}.`);
}

/** Turn the answer for one answerable field into the value OpenCode expects. */
function fieldValue(field: InboxField, raw: unknown): FormValue {
  if (field.type === "multiselect") {
    const parts = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,\n]/);
    return parts.map((part) => part.trim()).filter(Boolean).map((part) => matchOption(field, part));
  }
  if (field.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    const word = String(raw).trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
    throw usageError(`${fieldName(field)} needs yes or no.`);
  }
  if (field.type === "number" || field.type === "integer") {
    const value = Number(raw);
    if (String(raw).trim() === "" || !Number.isFinite(value) || (field.type === "integer" && !Number.isInteger(value))) {
      throw usageError(`${fieldName(field)} needs ${field.type === "integer" ? "a whole number" : "a number"}.`);
    }
    return value;
  }
  return matchOption(field, String(raw));
}

function findField(fields: ReadonlyArray<InboxField>, key: string): InboxField {
  const lower = key.toLowerCase();
  const field = (DIGITS.test(key) ? fields[Number(key) - 1] : undefined)
    ?? fields.find((f) => f.key === key || f.title?.toLowerCase() === lower);
  if (!field) throw usageError(`No field "${key}". Fields: ${fields.map((f) => f.key).join(", ")}.`);
  return field;
}

function parseJsonObject(text: string): JsonRecord | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Build a form answer from the answer text, or from `key=value` pairs. A
 * form with one field takes the text as that field's answer; a form with
 * several fields takes --field pairs or a JSON object.
 */
export function formAnswer(item: FormItem, text: string, pairs: ReadonlyArray<string> = []): FormAnswer {
  const fields = item.fields.filter((field) => field.type !== "external");
  if (fields.length === 0) {
    throw usageError(`${item.title || item.id} must be completed in OpenCode: ${item.fields.map((f) => f.url).filter(Boolean).join(", ") || "it has no answerable field"}.`);
  }
  const answer: FormAnswer = {};
  if (pairs.length > 0) {
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq < 1) throw usageError(`--field needs <key>=<value>, got "${pair}".`);
      const field = findField(fields, pair.slice(0, eq).trim());
      answer[field.key] = fieldValue(field, pair.slice(eq + 1));
    }
    return answer;
  }
  if (!text) throw usageError("Give the answer text after the job ID.");
  const [only] = fields;
  if (only && fields.length === 1) return { [only.key]: fieldValue(only, text) };
  const object = parseJsonObject(text);
  if (!object) {
    throw usageError(`This question has ${fields.length} fields (${fields.map((f) => f.key).join(", ")}); answer each with --field <key>=<value>.`);
  }
  for (const [key, value] of Object.entries(object)) {
    const field = findField(fields, key);
    answer[field.key] = fieldValue(field, value);
  }
  return answer;
}

const withNote = (head: string, note: string | undefined): string => `${head}${note ? ` (${note})` : ""}`;

/** Parse the reply to one waiting item; nothing is sent. Throws a usage error when it does not fit the item. */
export function planReply(item: InboxItem, { text = "", fields = [], reject = false }: ReplyInput): InboxReply {
  if (item.kind === "permission") {
    const { decision, message } = permissionDecision(text, reject);
    return { decision, message, summary: withNote(decision, message) };
  }
  if (reject) return { dismissed: true, message: text || undefined, summary: withNote("dismissed", text) };
  const answer = formAnswer(item, text, fields);
  const summary = Object.entries(answer).map(([key, value]) => `${key} = ${Array.isArray(value) ? value.join(", ") : String(value)}`).join("; ");
  return { answer, summary };
}

/** Send a planned reply for the item with `itemId`. */
export async function sendReply(client: InboxReplier, sessionId: string, itemId: string, reply: InboxReply, signal?: AbortSignal): Promise<void> {
  if ("decision" in reply) await client.replyPermission(sessionId, itemId, reply.decision, reply.message, signal);
  else if ("dismissed" in reply) await client.cancelForm(sessionId, itemId, reply.message, signal);
  else await client.replyForm(sessionId, itemId, reply.answer, signal);
}

function optionList(field: InboxField): string {
  const options = field.options.map((o, i) => `${optionNumber(field, i)}${o.label}${o.description ? ` - ${o.description}` : ""}`).join("; ");
  const hints = [
    field.type === "multiselect" ? "pick one or more, comma-separated" : null,
    field.custom ? "other text is accepted" : null,
  ].filter(Boolean);
  return `${options}${hints.length ? ` (${hints.join("; ")})` : ""}`;
}

function fieldLines(field: InboxField, several: boolean): string[] {
  const label = [field.title, field.description].filter(Boolean).join(": ") || field.key;
  const lines = [`${several ? `\`${field.key}\` ` : ""}${label}`];
  if (field.options.length > 0) lines.push(`Options: ${optionList(field)}`);
  else if (field.type === "boolean") lines.push("Answer yes or no.");
  else if (field.type === "external" && field.url) lines.push(`Complete it at ${field.url}`);
  return lines;
}

/** Describe one waiting item as Markdown list lines. */
export function describeInboxItem(item: InboxItem, indent = ""): string[] {
  if (item.kind === "permission") {
    return [
      `${indent}- Permission \`${item.id}\`: ${item.action} ${item.resources.join(", ")}`.trimEnd(),
      ...(item.message ? [`${indent}  ${item.message}`] : []),
      `${indent}  Reply: once, always${item.save.length ? ` (saves ${item.save.join(", ")})` : ""} or reject; always keeps the approval in OpenCode for this project after the job`,
    ];
  }
  const several = item.fields.length > 1;
  const [first, ...rest] = item.fields.flatMap((field) => fieldLines(field, several));
  const heading = several || !first ? item.title : first;
  const body = several || !first ? [first, ...rest].filter((line): line is string => Boolean(line)) : rest;
  return [
    `${indent}- ${item.kind === "question" ? "Question" : "Form"} \`${item.id}\`: ${heading}`,
    ...body.map((line) => `${indent}  ${line}`),
  ];
}

/** The answer command for a job, as a slash command and as a companion call. */
export function answerHint(jobId: string): string {
  return `Answer with \`/opencode:answer ${jobId} <answer>\` or \`sh "\${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer ${jobId} "<answer>"\`; add \`--reject\` to refuse.`;
}

/** What a job waiting for input waits on; empty for any other job. */
const waitingItems = (job: InboxJob | null | undefined): ReadonlyArray<InboxItem> =>
  (job?.status === WAITING_STATUS ? job.inbox ?? [] : []);

export function isWaitingForInput(job: InboxJob | null | undefined): boolean {
  return waitingItems(job).length > 0;
}

/** The report block of a job waiting for input, or null. */
export function renderInbox(job: InboxJob): string | null {
  const items = waitingItems(job);
  if (items.length === 0) return null;
  return [
    "### Waiting for Input",
    "",
    "OpenCode is paused until these are answered:",
    "",
    ...items.flatMap((item) => describeInboxItem(item)),
    "",
    answerHint(job.id),
  ].join("\n");
}

/** Extra status lines for a job waiting for input; empty otherwise. */
export function waitingInputLines(job: InboxJob): string[] {
  const items = waitingItems(job);
  if (items.length === 0) return [];
  return [...items.flatMap((item) => describeInboxItem(item, "  ")), `  ${answerHint(job.id)}`];
}
