// Shorter, safer prompts before they leave the machine: secrets redacted in
// the prompt and its attachments, long logs and files trimmed, and an input
// token budget kept by summarizing with a cheap model first, then trimming.

import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { redactSecrets } from "../lib/secret-scan.ts";
import { CHARS_PER_TOKEN, estimateByteTokens, estimateTextTokens } from "../lib/tokens.ts";
import { extractResponseText, type CompanionClient } from "../lib/opencode-server.ts";
import type { PromptSettings } from "./domain/config.ts";
import { MIN_BLOCK_CHARS, overBudget, promptParts, trimMiddle, trimPrompt, type PromptPackRecord } from "./domain/prompt-pack.ts";
import { CommandFailedError, messageOf } from "./errors.ts";
import { OpenCode, OpenCodeLive } from "./services/OpenCode.ts";

/** Summaries of long text by a cheap model; None when there is no cheap model or it fails. */
export class Summarizer extends Context.Service<Summarizer, {
  readonly summarize: (text: string) => Effect.Effect<Option.Option<string>>;
}>()("opencode/Summarizer") {}

export const SUMMARY_INSTRUCTIONS = [
  "Summarize the text below for a coding agent that cannot see it.",
  "Keep error messages, file paths, line numbers, commands, versions and numbers exactly.",
  "Drop repeated lines and noise. Answer with the summary only.",
].join(" ");

/** A Summarizer that asks `model` in a separate read-only session of `client`. */
export const summarizerOn = (client: CompanionClient, model: string | null) =>
  Layer.effect(Summarizer, Effect.gen(function* () {
    const opencode = yield* OpenCode;
    return {
      summarize: (text: string) =>
        model === null
          ? Effect.succeedNone
          : Effect.gen(function* () {
            const sessionId = yield* opencode.createSession(client, { title: "Prompt summary", readOnly: true });
            const reply = yield* opencode.prompt(client, sessionId, `${SUMMARY_INSTRUCTIONS}\n\n<text>\n${text}\n</text>`, {
              agent: "plan", model, readOnly: true,
            });
            const summary = extractResponseText("content" in reply ? reply : null).trim();
            return summary ? Option.some(summary) : Option.none<string>();
          }).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    };
  })).pipe(Layer.provide(OpenCodeLive));

export const NoSummarizer = Layer.succeed(Summarizer, { summarize: () => Effect.succeedNone });

export interface ShapeInput {
  readonly prompt: string;
  /** Absolute paths of the attachments: files or folders. */
  readonly files: ReadonlyArray<string>;
  readonly settings: PromptSettings;
  /** Redact secrets; off with --allow-secrets. */
  readonly redact: boolean;
  /** Where changed copies of attachments go. */
  readonly copyDir: string;
  readonly display: (file: string) => string;
}

type ShapeRecord = Pick<PromptPackRecord, "redacted" | "trimmedChars" | "droppedFiles" | "summarized" | "inputTokens">;

export interface Shaped {
  readonly prompt: string;
  readonly files: ReadonlyArray<string>;
  readonly record: ShapeRecord;
}

interface Attachment {
  readonly source: string;
  /** The text of a text file; None for a folder or a binary file. */
  text: Option.Option<string>;
  readonly bytes: number;
  changed: boolean;
}

/** The most pieces one prompt gets summarized. */
export const MAX_SUMMARIES = 4;
/** A budget never trims the prompt below this many characters. */
export const MIN_PROMPT_CHARS = 2_000;

const fileFailure = (what: string) => (cause: unknown) => new CommandFailedError({ message: `${what}: ${messageOf(cause)}`, cause });

const readAttachment = (source: string) =>
  Effect.try({
    try: (): Attachment => {
      const stat = fs.statSync(source);
      if (!stat.isFile()) return { source, text: Option.none(), bytes: 0, changed: false };
      const buffer = fs.readFileSync(source);
      const text = buffer.includes(0) ? Option.none<string>() : Option.some(buffer.toString("utf8"));
      return { source, text, bytes: buffer.length, changed: false };
    },
    catch: fileFailure(`Cannot read the attachment ${source}`),
  });

const tokensOf = (attachment: Attachment): number =>
  Option.match(attachment.text, { onNone: () => estimateByteTokens(attachment.bytes), onSome: estimateTextTokens });

const writeCopies = (attachments: ReadonlyArray<Attachment>, copyDir: string) =>
  Effect.forEach(attachments, (attachment, index) => {
    if (!attachment.changed || Option.isNone(attachment.text)) return Effect.succeed(attachment.source);
    const text = attachment.text.value;
    const copy = path.join(copyDir, `${index + 1}-${path.basename(attachment.source)}`);
    return Effect.try({
      try: () => {
        fs.mkdirSync(copyDir, { recursive: true });
        fs.writeFileSync(copy, text, "utf8");
        return copy;
      },
      catch: fileFailure(`Cannot write the shortened copy of ${attachment.source}`),
    });
  });

/** The biggest prompt block or text attachment not summarized yet, if it is long enough to be worth it. */
interface Piece {
  readonly text: string;
  readonly replace: (summary: string) => void;
}

const piecesOf = (state: { prompt: string }, attachments: ReadonlyArray<Attachment>): Piece[] => {
  const blocks = promptParts(state.prompt).filter((part) => part.block && part.text.length > MIN_BLOCK_CHARS);
  const fromPrompt = blocks.map((block): Piece => ({
    text: block.text,
    replace: (summary) => {
      state.prompt = state.prompt.replace(block.text, `[Summary of a long block]\n${summary}`);
    },
  }));
  const fromFiles = attachments.flatMap((attachment): Piece[] =>
    Option.match(attachment.text, {
      onNone: () => [],
      onSome: (text) => text.length > MIN_BLOCK_CHARS
        ? [{
          text,
          replace: (summary) => {
            attachment.text = Option.some(`[Summary of ${path.basename(attachment.source)}]\n${summary}\n`);
            attachment.changed = true;
          },
        }]
        : [],
    }));
  return [...fromPrompt, ...fromFiles].sort((a, b) => b.text.length - a.text.length);
};

/**
 * Redact, trim and fit a prompt and its attachments. Attachments past
 * `prompt.maxFiles` are dropped and named in the prompt; a file past
 * `prompt.maxFileBytes` keeps its head and tail; a prompt past
 * `prompt.maxChars` loses the middle of its longest logs first. Over
 * `prompt.inputTokenBudget`, the longest pieces are summarized by the cheap
 * model, then the prompt is trimmed and the last attachments are dropped.
 */
export const shapePrompt = ({ prompt, files, settings, redact, copyDir, display }: ShapeInput): Effect.Effect<Shaped, CommandFailedError, Summarizer> =>
  Effect.gen(function* () {
    const summarizer = yield* Summarizer;
    const maxFiles = settings.maxFiles && settings.maxFiles > 0 ? settings.maxFiles : Infinity;
    const dropped = files.slice(maxFiles).map(display);
    const attachments = yield* Effect.forEach(files.slice(0, maxFiles), readAttachment);
    const state = { prompt };
    let redacted = 0;
    let summarized = 0;

    if (redact) {
      const fromPrompt = redactSecrets(state.prompt);
      state.prompt = fromPrompt.text;
      redacted += fromPrompt.count;
    }
    for (const attachment of attachments) {
      if (Option.isNone(attachment.text)) continue;
      let text = attachment.text.value;
      if (redact) {
        const result = redactSecrets(text);
        text = result.text;
        redacted += result.count;
      }
      if (settings.maxFileBytes && settings.maxFileBytes > 0 && Buffer.byteLength(text) > settings.maxFileBytes) text = trimMiddle(text, settings.maxFileBytes);
      if (text !== attachment.text.value) {
        attachment.text = Option.some(text);
        attachment.changed = true;
      }
    }

    const original = state.prompt.length;
    if (settings.maxChars && settings.maxChars > 0) state.prompt = trimPrompt(state.prompt, settings.maxChars).text;

    const budget = settings.inputTokenBudget;
    const total = () => estimateTextTokens(state.prompt) + attachments.reduce((sum, attachment) => sum + tokensOf(attachment), 0);
    if (overBudget(total(), budget) > 0) {
      for (const piece of piecesOf(state, attachments)) {
        if (summarized >= MAX_SUMMARIES || overBudget(total(), budget) === 0) break;
        const summary = yield* summarizer.summarize(piece.text);
        if (Option.isSome(summary) && summary.value.length < piece.text.length) {
          piece.replace(summary.value);
          summarized++;
        }
      }
    }
    if (budget && overBudget(total(), budget) > 0) {
      const attachmentTokens = attachments.reduce((sum, attachment) => sum + tokensOf(attachment), 0);
      const room = Math.max(MIN_PROMPT_CHARS, (budget - attachmentTokens) * CHARS_PER_TOKEN);
      state.prompt = trimPrompt(state.prompt, room).text;
      for (let last = attachments.at(-1); last && overBudget(total(), budget) > 0; last = attachments.at(-1)) {
        attachments.pop();
        dropped.push(display(last.source));
      }
    }

    const paths = yield* writeCopies(attachments, copyDir);
    const note = dropped.length > 0 ? `\n\nNot attached, to keep the prompt short: ${dropped.join(", ")}. Read them yourself if you need them.` : "";
    const finalPrompt = state.prompt + note;
    const record: ShapeRecord = {
      ...(redacted > 0 ? { redacted } : {}),
      ...(original > state.prompt.length ? { trimmedChars: original - state.prompt.length } : {}),
      ...(dropped.length > 0 ? { droppedFiles: dropped } : {}),
      ...(summarized > 0 ? { summarized } : {}),
      inputTokens: total() + estimateTextTokens(note),
    };
    return { prompt: finalPrompt, files: paths, record };
  });

/** shapePrompt for the promise-based job hooks; `summarizer` is null when nothing may be summarized. */
export const shapePromptPromise = (
  input: ShapeInput, summarizer: { readonly client: CompanionClient; readonly model: string } | null,
): Promise<Shaped> =>
  Effect.runPromise(shapePrompt(input).pipe(Effect.provide(summarizer ? summarizerOn(summarizer.client, summarizer.model) : NoSummarizer)));
