// Questions and permission requests an OpenCode session waits on, relayed
// to the job record so status, result and the answer subcommand can show
// and reply to them.

import { usageError } from "./errors.mjs";

export const WAITING_STATUS = "waiting-input";

const PERMISSION_WORDS = new Map([
  ...["once", "yes", "y", "allow", "approve", "ok"].map((word) => [word, "once"]),
  ["always", "always"],
  ...["reject", "no", "n", "deny"].map((word) => [word, "reject"]),
]);
const TRUE_WORDS = new Set(["yes", "y", "true", "1"]);
const FALSE_WORDS = new Set(["no", "n", "false", "0"]);

/**
 * @typedef {{ key: string, type: string, title: string|null, description: string|null, required: boolean, options: { value: string, label: string, description: string|null }[], custom: boolean, url?: string }} InboxField
 * @typedef {{ id: string, kind: "question"|"form", title: string, fields: InboxField[] }} FormItem
 * @typedef {{ id: string, kind: "permission", action: string, resources: string[], save: string[], message: string|null }} PermissionItem
 * @typedef {FormItem|PermissionItem} InboxItem
 */

/**
 * @param {object} field - an OpenCode FormField
 * @returns {InboxField}
 */
function fieldView(field) {
  return {
    key: field.key,
    type: field.type,
    title: field.title ?? null,
    description: field.description ?? null,
    required: field.required ?? false,
    options: (field.options ?? []).map((o) => ({ value: o.value, label: o.label ?? o.value, description: o.description ?? null })),
    custom: field.custom ?? false,
    ...(field.url ? { url: field.url } : {}),
  };
}

/**
 * @param {object} form - an OpenCode FormInfo
 * @returns {FormItem}
 */
export function formItem(form) {
  return {
    id: form.id,
    kind: form.metadata?.kind === "question" ? "question" : "form",
    title: form.title ?? "",
    fields: (form.fields ?? []).filter((field) => !field.hidden).map(fieldView),
  };
}

/**
 * @param {object} request - an OpenCode PermissionRequest
 * @returns {PermissionItem}
 */
export function permissionItem(request) {
  return {
    id: request.id,
    kind: "permission",
    action: request.action,
    resources: request.resources ?? [],
    save: request.save ?? [],
    message: request.message ?? null,
  };
}

/**
 * Everything the session waits on: permission requests first, then forms
 * (the question tool opens a form).
 * @param {{ listForms: Function, listPermissions: Function }} client
 * @param {string} sessionId
 * @returns {Promise<InboxItem[]>}
 */
export async function readPendingInput(client, sessionId) {
  const [permissions, forms] = await Promise.all([client.listPermissions(sessionId), client.listForms(sessionId)]);
  return [...(permissions ?? []).map(permissionItem), ...(forms ?? []).map(formItem)];
}

/**
 * @param {InboxItem[]} items
 * @param {string|undefined} ref - an item ID or unique prefix; the first item by default
 * @returns {InboxItem}
 */
export function pickInboxItem(items, ref) {
  if (!ref) return items[0];
  const exact = items.find((item) => item.id === ref);
  if (exact) return exact;
  const matches = items.filter((item) => item.id.startsWith(ref));
  if (matches.length === 1) return matches[0];
  const ids = items.map((item) => item.id).join(", ");
  throw usageError(`${matches.length ? "More than one" : "No"} waiting item matches --item ${ref}. Waiting: ${ids}.`);
}

/**
 * @param {string} text
 * @param {boolean} reject
 * @returns {{ decision: "once"|"always"|"reject", message: string|undefined }}
 */
export function permissionDecision(text, reject = false) {
  if (reject) return { decision: "reject", message: text || undefined };
  const words = text.trim().split(/\s+/);
  const word = (index) => PERMISSION_WORDS.get((words[index] ?? "").toLowerCase().replace(/[.,:;!]+$/, ""));
  const first = word(0);
  if (!first) {
    throw usageError("Answer a permission request with once, always or reject, optionally followed by a reason.");
  }
  const second = first === "reject" ? undefined : word(1);
  if (!second || second === "reject") return { decision: first, message: words.slice(1).join(" ") || undefined };
  const decision = first === "always" || second === "always" ? "always" : "once";
  return { decision, message: words.slice(2).join(" ") || undefined };
}

function fieldName(field) {
  return field.title ?? field.key;
}

// An option's value or label wins over its number, so "1" picks the option
// named "1" even when it is not the first one.
function matchOption(field, raw) {
  const text = raw.trim();
  const lower = text.toLowerCase();
  const option = field.options.find((o) => o.value.toLowerCase() === lower)
    ?? field.options.find((o) => o.label.toLowerCase() === lower);
  if (option) return option.value;
  const index = /^\d+$/.test(text) ? Number(text) : 0;
  if (index >= 1 && index <= field.options.length) return field.options[index - 1].value;
  if (field.custom || field.options.length === 0) return text;
  throw usageError(`"${text}" is not an option for ${fieldName(field)}. Options: ${field.options.map((o, i) => `${optionNumber(field, i)}${o.label}`).join(", ")}.`);
}

// Options named by numbers are listed without their own numbers, so the
// list never shows "1) 3".
function optionNumber(field, index) {
  return field.options.some((o) => /^\d+$/.test(o.value.trim()) || /^\d+$/.test(o.label.trim())) ? "" : `${index + 1}) `;
}

/**
 * Turn the answer text for one field into the value OpenCode expects.
 * @param {InboxField} field
 * @param {unknown} raw
 * @returns {string|number|boolean|string[]}
 */
function fieldValue(field, raw) {
  if (field.type === "external") throw usageError(`${fieldName(field)} must be completed at ${field.url}.`);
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

function findField(fields, key) {
  const index = /^\d+$/.test(key) ? Number(key) : 0;
  const lower = key.toLowerCase();
  const field = index >= 1 && index <= fields.length
    ? fields[index - 1]
    : fields.find((f) => f.key === key || f.title?.toLowerCase() === lower);
  if (!field) throw usageError(`No field "${key}". Fields: ${fields.map((f) => f.key).join(", ")}.`);
  return field;
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Build a form answer from the answer text, or from `key=value` pairs. A
 * form with one field takes the text as that field's answer; a form with
 * several fields takes --field pairs or a JSON object.
 * @param {FormItem} item
 * @param {string} text
 * @param {string[]} [pairs]
 * @returns {Record<string, string|number|boolean|string[]>}
 */
export function formAnswer(item, text, pairs = []) {
  const fields = item.fields.filter((field) => field.type !== "external");
  if (fields.length === 0) {
    throw usageError(`${item.title || item.id} must be completed in OpenCode: ${item.fields.map((f) => f.url).filter(Boolean).join(", ") || "it has no answerable field"}.`);
  }
  const answer = {};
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
  if (fields.length === 1) return { [fields[0].key]: fieldValue(fields[0], text) };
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

/**
 * Reply to one waiting item. Parses the answer before anything is sent.
 * @param {{ replyPermission: Function, replyForm: Function, cancelForm: Function }} client
 * @param {string} sessionId
 * @param {InboxItem} item
 * @param {{ text?: string, fields?: string[], reject?: boolean }} reply
 * @returns {Promise<{ decision?: string, message?: string, answer?: object, dismissed?: boolean, summary: string }>}
 */
export async function answerInboxItem(client, sessionId, item, { text = "", fields = [], reject = false }) {
  if (item.kind === "permission") {
    const { decision, message } = permissionDecision(text, reject);
    await client.replyPermission(sessionId, item.id, decision, message);
    return { decision, message, summary: `${decision}${message ? ` (${message})` : ""}` };
  }
  if (reject) {
    await client.cancelForm(sessionId, item.id, text || undefined);
    return { dismissed: true, message: text || undefined, summary: `dismissed${text ? ` (${text})` : ""}` };
  }
  const answer = formAnswer(item, text, fields);
  await client.replyForm(sessionId, item.id, answer);
  const summary = Object.entries(answer).map(([key, value]) => `${key} = ${Array.isArray(value) ? value.join(", ") : value}`).join("; ");
  return { answer, summary };
}

function optionList(field) {
  const options = field.options.map((o, i) => `${optionNumber(field, i)}${o.label}${o.description ? ` - ${o.description}` : ""}`).join("; ");
  const hints = [
    field.type === "multiselect" ? "pick one or more, comma-separated" : null,
    field.custom ? "other text is accepted" : null,
  ].filter(Boolean);
  return `${options}${hints.length ? ` (${hints.join("; ")})` : ""}`;
}

function fieldLines(field, several) {
  const label = [field.title, field.description].filter(Boolean).join(": ") || field.key;
  const lines = [`${several ? `\`${field.key}\` ` : ""}${label}`];
  if (field.options.length > 0) lines.push(`Options: ${optionList(field)}`);
  else if (field.type === "boolean") lines.push("Answer yes or no.");
  else if (field.type === "external" && field.url) lines.push(`Complete it at ${field.url}`);
  return lines;
}

/**
 * Describe one waiting item as Markdown list lines.
 * @param {InboxItem} item
 * @param {string} indent
 * @returns {string[]}
 */
export function describeInboxItem(item, indent = "") {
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
  const body = several || !first ? [first, ...rest].filter(Boolean) : rest;
  return [
    `${indent}- ${item.kind === "question" ? "Question" : "Form"} \`${item.id}\`: ${heading}`,
    ...body.map((line) => `${indent}  ${line}`),
  ];
}

/**
 * The answer command for a job, as a slash command and as a companion call.
 * @param {string} jobId
 * @returns {string}
 */
export function answerHint(jobId) {
  return `Answer with \`/opencode:answer ${jobId} <answer>\` or \`sh "\${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer ${jobId} "<answer>"\`; add \`--reject\` to refuse.`;
}

/**
 * @param {object|null|undefined} job
 * @returns {boolean}
 */
export function isWaitingForInput(job) {
  return job?.status === WAITING_STATUS && (job.inbox?.length ?? 0) > 0;
}

/**
 * The report block of a job waiting for input, or null.
 * @param {object} job
 * @returns {string|null}
 */
export function renderInbox(job) {
  if (!isWaitingForInput(job)) return null;
  return [
    "### Waiting for Input",
    "",
    "OpenCode is paused until these are answered:",
    "",
    ...job.inbox.flatMap((item) => describeInboxItem(item)),
    "",
    answerHint(job.id),
  ].join("\n");
}

/**
 * Extra status lines for a job waiting for input; empty otherwise.
 * @param {object} job
 * @returns {string[]}
 */
export function waitingInputLines(job) {
  if (!isWaitingForInput(job)) return [];
  return [...job.inbox.flatMap((item) => describeInboxItem(item, "  ")), `  ${answerHint(job.id)}`];
}
