// Batch jobs: non-agentic requests (a review of a diff, a summary) sent through
// a provider's batch API, which costs about half and answers within a day.

import { Option, Schema } from "effect";
import type { HttpRequest } from "./http.ts";

export const BATCH_PROVIDERS = ["anthropic", "openai"] as const;
export type BatchProvider = (typeof BATCH_PROVIDERS)[number];

export const BATCH_KINDS = ["review", "summary"] as const;
export type BatchKind = (typeof BATCH_KINDS)[number];

/** What a batch costs against the same requests sent one by one. */
export const BATCH_PRICE_FACTOR = 0.5;

export const BATCH_STATUSES = ["submitted", "completed", "failed", "expired", "cancelled"] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export const FINAL_STATUSES: ReadonlyArray<BatchStatus> = ["completed", "failed", "expired", "cancelled"];

export const BatchItem = Schema.Struct({ customId: Schema.String, title: Schema.String });
export const BatchRecord = Schema.Struct({
  id: Schema.String,
  provider: Schema.Literals(BATCH_PROVIDERS),
  providerBatchId: Schema.String,
  model: Schema.String,
  kind: Schema.Literals(BATCH_KINDS),
  workspace: Schema.String,
  createdAt: Schema.String,
  status: Schema.Literals(BATCH_STATUSES),
  items: Schema.Array(BatchItem),
  outputFileId: Schema.optional(Schema.String),
  estimatedCostUSD: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type BatchRecord = typeof BatchRecord.Type;

/** The batch file (`<data dir>/batches.json`). */
export const BatchFile = Schema.Struct({ batches: Schema.Array(BatchRecord) });
export type BatchFile = typeof BatchFile.Type;

export interface BatchRequest {
  readonly customId: string;
  readonly title: string;
  readonly prompt: string;
}

export interface BatchResult {
  readonly customId: string;
  readonly ok: boolean;
  readonly text: string;
}

const KEY_ENV: Readonly<Record<BatchProvider, string>> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };
const BASE_ENV: Readonly<Record<BatchProvider, string>> = { anthropic: "ANTHROPIC_BASE_URL", openai: "OPENAI_BASE_URL" };
const DEFAULT_BASE: Readonly<Record<BatchProvider, string>> = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com" };
const MAX_OUTPUT_TOKENS = 4096;
const ANTHROPIC_VERSION = "2023-06-01";

export interface Model {
  readonly provider: string;
  readonly id: string;
}

/** "provider/model#variant" as the provider's own model id. */
export function splitModel(ref: string): Model {
  const [name = ""] = ref.split("#");
  const slash = name.indexOf("/");
  return slash < 0 ? { provider: "", id: name } : { provider: name.slice(0, slash), id: name.slice(slash + 1) };
}

export const batchProviderOf = (ref: string): BatchProvider | undefined =>
  BATCH_PROVIDERS.find((provider) => provider === splitModel(ref).provider);

export type Env = Readonly<Record<string, string | undefined>>;

/** Why a model cannot run as a batch; none when it can. */
export function batchUnavailable(ref: string, enabled: boolean, env: Env): string | undefined {
  if (!enabled) return "batch is off: set batch.enabled to true (config --set batch.enabled=true).";
  const provider = batchProviderOf(ref);
  if (!provider) {
    const named = splitModel(ref).provider || ref;
    return `${named} has no batch API this plugin can use; batch works with ${BATCH_PROVIDERS.join(" and ")} models.`;
  }
  if (!env[KEY_ENV[provider]]) return `${KEY_ENV[provider]} is not set; a batch needs the ${provider} API key in that environment variable.`;
  return undefined;
}

const baseOf = (provider: BatchProvider, env: Env): string => (env[BASE_ENV[provider]] ?? DEFAULT_BASE[provider]).replace(/\/+$/, "");

const authHeaders = (provider: BatchProvider, env: Env): Record<string, string> =>
  provider === "anthropic"
    ? { "x-api-key": env[KEY_ENV.anthropic] ?? "", "anthropic-version": ANTHROPIC_VERSION }
    : { authorization: `Bearer ${env[KEY_ENV.openai] ?? ""}` };

const JSON_HEADERS = { "content-type": "application/json" } as const;

export const reviewPrompt = (diff: string, focus?: string): string =>
  ["Review this diff. List real bugs, risks and missing tests, most serious first, each with file and line. Skip style remarks.",
    ...(focus ? [`Focus: ${focus}`] : []), "", "```diff", diff, "```"].join("\n");

export const summaryPrompt = (name: string, content: string): string =>
  [`Summarize ${name} in at most 10 lines: what it does, its main parts and anything risky.`, "", content].join("\n");

export interface Submission {
  readonly provider: BatchProvider;
  readonly model: string;
  readonly requests: ReadonlyArray<BatchRequest>;
}

const anthropicBody = ({ model, requests }: Submission): string =>
  JSON.stringify({
    requests: requests.map(({ customId, prompt }) => ({
      custom_id: customId,
      params: { model: splitModel(model).id, max_tokens: MAX_OUTPUT_TOKENS, messages: [{ role: "user", content: prompt }] },
    })),
  });

const openaiLines = ({ model, requests }: Submission): string =>
  requests.map(({ customId, prompt }) => JSON.stringify({
    custom_id: customId, method: "POST", url: "/v1/chat/completions",
    body: { model: splitModel(model).id, max_completion_tokens: MAX_OUTPUT_TOKENS, messages: [{ role: "user", content: prompt }] },
  })).join("\n");

export interface SubmitCalls {
  /** The file upload that comes first; none for Anthropic. */
  readonly upload: HttpRequest | null;
  /** The call that creates the batch, with the uploaded file's id. */
  readonly create: (fileId: string) => HttpRequest;
}

/** The calls that send a batch: one for Anthropic, a file upload and a batch for OpenAI. */
export const submitCalls = (submission: Submission, env: Env): SubmitCalls => {
  const base = baseOf(submission.provider, env);
  const headers = authHeaders(submission.provider, env);
  if (submission.provider === "anthropic") {
    const create: HttpRequest = { url: `${base}/v1/messages/batches`, method: "POST", headers: { ...headers, ...JSON_HEADERS }, body: anthropicBody(submission) };
    return { upload: null, create: () => create };
  }
  const form = new FormData();
  form.set("purpose", "batch");
  form.set("file", new Blob([openaiLines(submission)], { type: "application/jsonl" }), "batch.jsonl");
  const upload: HttpRequest = { url: `${base}/v1/files`, method: "POST", headers, body: form };
  const create = (fileId: string): HttpRequest => ({
    url: `${base}/v1/batches`, method: "POST", headers: { ...headers, ...JSON_HEADERS },
    body: JSON.stringify({ input_file_id: fileId, endpoint: "/v1/chat/completions", completion_window: "24h" }),
  });
  return { upload, create };
};

export const statusCall = (record: Pick<BatchRecord, "provider" | "providerBatchId">, env: Env): HttpRequest => {
  const base = baseOf(record.provider, env);
  const path = record.provider === "anthropic" ? "/v1/messages/batches" : "/v1/batches";
  return { url: `${base}${path}/${encodeURIComponent(record.providerBatchId)}`, method: "GET", headers: authHeaders(record.provider, env) };
};

/** The call that reads the answers; none while OpenAI has no output file. */
export const resultsCall = (record: Pick<BatchRecord, "provider" | "providerBatchId" | "outputFileId">, env: Env): HttpRequest | null => {
  const base = baseOf(record.provider, env);
  const headers = authHeaders(record.provider, env);
  if (record.provider === "anthropic") {
    return { url: `${base}/v1/messages/batches/${encodeURIComponent(record.providerBatchId)}/results`, method: "GET", headers };
  }
  return record.outputFileId ? { url: `${base}/v1/files/${encodeURIComponent(record.outputFileId)}/content`, method: "GET", headers } : null;
};

const Created = Schema.Struct({ id: Schema.String });
const AnthropicState = Schema.Struct({ id: Schema.optional(Schema.String), processing_status: Schema.String });
const OpenAiState = Schema.Struct({ status: Schema.String, output_file_id: Schema.optional(Schema.NullOr(Schema.String)) });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const createdId = (text: string): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Created)(parseJson(text)), (created) => created.id);

export interface ProviderState {
  readonly status: BatchStatus;
  readonly outputFileId?: string;
}

const OPENAI_STATUS: Readonly<Record<string, BatchStatus>> = {
  completed: "completed", failed: "failed", expired: "expired", cancelled: "cancelled",
};

/** The state of a batch from the provider's answer; none when the answer is not one. */
export function parseState(provider: BatchProvider, text: string): Option.Option<ProviderState> {
  const body = parseJson(text);
  if (provider === "anthropic") {
    return Option.map(Schema.decodeUnknownOption(AnthropicState)(body), (state) => ({ status: state.processing_status === "ended" ? "completed" : "submitted" }));
  }
  return Option.map(Schema.decodeUnknownOption(OpenAiState)(body), (state) => ({
    status: OPENAI_STATUS[state.status] ?? "submitted",
    ...(state.output_file_id ? { outputFileId: state.output_file_id } : {}),
  }));
}

const Row = Schema.Record(Schema.String, Schema.Unknown);
const decodeRow = Schema.decodeUnknownOption(Row);
const asRow = (value: unknown): Readonly<Record<string, unknown>> => Option.getOrElse(decodeRow(value), () => ({}));
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function anthropicText(row: Readonly<Record<string, unknown>>): BatchResult {
  const result = asRow(row["result"]);
  const customId = textOf(row["custom_id"]);
  if (result["type"] !== "succeeded") return { customId, ok: false, text: `${textOf(result["type"]) || "failed"}` };
  const content = asRow(result["message"])["content"];
  const text = (Array.isArray(content) ? content : []).map((part) => textOf(asRow(part)["text"])).join("");
  return { customId, ok: true, text };
}

function openaiText(row: Readonly<Record<string, unknown>>): BatchResult {
  const customId = textOf(row["custom_id"]);
  const response = asRow(row["response"]);
  if (response["status_code"] !== 200) return { customId, ok: false, text: textOf(asRow(row["error"])["message"]) || `status ${String(response["status_code"])}` };
  const choices = asRow(response["body"])["choices"];
  const first = asRow(Array.isArray(choices) ? choices[0] : undefined);
  return { customId, ok: true, text: textOf(asRow(first["message"])["content"]) };
}

/** The answers of a result file, one JSON line each; a line that is not JSON is skipped. */
export function parseResults(provider: BatchProvider, text: string): ReadonlyArray<BatchResult> {
  return text.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    const parsed = parseJson(line);
    return parsed === undefined ? [] : [(provider === "anthropic" ? anthropicText : openaiText)(asRow(parsed))];
  });
}
