// Summary reports: the full report goes to a file and the caller gets a short
// summary with its path (--summary, or the reportMode setting). Packs that add
// job fields show them here through a section's `summary` renderer: a summary
// made of `- **Name**: value` lines joins the header's field list, any other
// summary is a block before or after the output excerpt, by its order.

import fs from "node:fs";
import path from "node:path";
import type { ReportMode } from "../core/domain/config.ts";
import type { ReportJob, ResultData } from "../core/domain/report.ts";
import { getConfig } from "./config.ts";
import { isRecord } from "./json.ts";
import { listReportSections, renderResult } from "./render.ts";
import { jobReportPath } from "./state.ts";

export const EXCERPT_LINES = 15;
export const EXCERPT_CHARS = 1500;
const OUTPUT_ORDER = 200;


type Flags = Readonly<Record<string, unknown>>;

const savedFlags = (job: { readonly request?: unknown } | null | undefined): Flags => {
  const flags = isRecord(job?.request) ? job.request["flags"] : undefined;
  return isRecord(flags) ? flags : {};
};

/**
 * `--full` and `--summary` of the current call win, then the flags the task
 * was started with (`job.request.flags`), then the reportMode setting.
 */
export function reportMode(workspace: string, options: Flags = {}, job?: { readonly request?: unknown } | null): ReportMode {
  for (const flags of [options, savedFlags(job)]) {
    if (flags["full"]) return "full";
    if (flags["summary"]) return "summary";
  }
  return getConfig(workspace).reportMode === "summary" ? "summary" : "full";
}

export interface Excerpt {
  readonly text: string;
  readonly omittedLines: number;
}

/** The first lines of a text, at most `maxLines` lines and `maxChars` characters. */
export function excerpt(text: string | null | undefined, maxLines = EXCERPT_LINES, maxChars = EXCERPT_CHARS): Excerpt {
  const lines = String(text ?? "").trimEnd().split(/\r?\n/);
  let shown = lines.slice(0, maxLines).join("\n");
  if (shown.length > maxChars) {
    const cut = shown.lastIndexOf("\n", maxChars);
    shown = shown.slice(0, cut > 0 ? cut : maxChars);
  }
  const shownLines = shown.split("\n").length;
  const partial = shown.length < lines.slice(0, shownLines).join("\n").length;
  return { text: shown, omittedLines: lines.length - shownLines + (partial ? 1 : 0) };
}

interface Section {
  readonly heading: string;
  readonly text: string;
}

/** The registered output section as a heading and its text. */
function splitSection(rendered: string | null | undefined | false): Section | null {
  if (!rendered) return null;
  const match = /^###\s+(.+)\r?\n(?:\r?\n)?([\s\S]*)$/.exec(rendered);
  return match?.[1] !== undefined && match[2] !== undefined ? { heading: match[1].trim(), text: match[2] } : { heading: "Output", text: rendered };
}

function outputBlock(rendered: string | null | undefined | false): string | null {
  const output = splitSection(rendered);
  if (!output) return null;
  const shown = excerpt(output.text);
  const more = shown.omittedLines;
  return [
    `### ${output.heading}${more > 0 ? " (excerpt)" : ""}`,
    "",
    more > 0 ? `${shown.text}\n\n(${more} more line${more === 1 ? "" : "s"} in the full report)` : shown.text,
  ].join("\n");
}

interface Extra {
  readonly order: number;
  readonly text: string;
}

/** The header, the section summaries and the output excerpt of an enriched job. */
export function renderSummary(job: ReportJob, resultData: ResultData | null | undefined, reportFile: string): string {
  const sections = listReportSections();
  const render = (id: string) => sections.find((section) => section.id === id)?.render(job, resultData);
  const header = render("header") || `## Job: ${job.id}`;

  const extras: Extra[] = sections.flatMap((section) => {
    if (section.id === "header" || !section.summary) return [];
    const text = section.summary(job, resultData);
    return text ? [{ order: section.order, text }] : [];
  });
  const isField = (extra: Extra) => extra.text.startsWith("- ");
  const fields = extras.filter(isField).map((extra) => extra.text);
  const blocks = (before: boolean) => extras.filter((extra) => !isField(extra) && (extra.order < OUTPUT_ORDER) === before).map((extra) => extra.text);

  return [
    [header, `- **Full Report**: ${reportFile.replace(/\\/g, "/")}`, ...fields].join("\n"),
    ...blocks(true),
    outputBlock(render("output")),
    ...blocks(false),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The report to print for a finished job. In summary mode the full report is
 * written to `jobReportPath` first.
 */
export function formatJobReport(workspace: string, job: ReportJob, resultData: ResultData | null | undefined, options?: Flags): string {
  const full = renderResult(job, resultData);
  if (reportMode(workspace, options, job) !== "summary") return full;
  const file = jobReportPath(workspace, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${full}\n`);
  return renderSummary(job, resultData, file);
}
