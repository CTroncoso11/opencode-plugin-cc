// Summary reports: the full report goes to a file and the caller gets a short
// summary with its path (--summary, or the reportMode setting). Packs that add
// job fields show them here through a section's `summary` renderer: a summary
// made of `- **Name**: value` lines joins the header's field list, any other
// summary is a block before or after the output excerpt, by its order.

import fs from "node:fs";
import path from "node:path";

import { getConfig } from "./config.mjs";
import { listReportSections, renderResult } from "./render.mjs";
import { jobReportPath } from "./state.mjs";

export const EXCERPT_LINES = 15;
export const EXCERPT_CHARS = 1500;
const OUTPUT_ORDER = 200;

/**
 * `--full` and `--summary` of the current call win, then the flags the task
 * was started with, then the reportMode setting.
 * @param {string} workspace
 * @param {Record<string, unknown>} [options] - the current command's options
 * @param {object} [job] - the job, for the flags saved in `job.request.flags`
 * @returns {"full"|"summary"}
 */
export function reportMode(workspace, options = {}, job = undefined) {
  for (const flags of [options, job?.request?.flags ?? {}]) {
    if (flags.full) return "full";
    if (flags.summary) return "summary";
  }
  return getConfig(workspace).reportMode === "summary" ? "summary" : "full";
}

/**
 * The first lines of a text, at most `maxLines` lines and `maxChars` characters.
 * @param {string} text
 * @returns {{ text: string, omittedLines: number }}
 */
export function excerpt(text, maxLines = EXCERPT_LINES, maxChars = EXCERPT_CHARS) {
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

/**
 * The registered output section as a heading and its text.
 * @param {string|null|undefined} rendered
 * @returns {{ heading: string, text: string }|null}
 */
function splitSection(rendered) {
  if (!rendered) return null;
  const match = /^###\s+(.+)\r?\n(?:\r?\n)?([\s\S]*)$/.exec(rendered);
  return match ? { heading: match[1].trim(), text: match[2] } : { heading: "Output", text: rendered };
}

/**
 * @param {object} job - an enriched job
 * @param {object|undefined} resultData
 * @param {string} reportFile - where the full report was written
 * @returns {string}
 */
export function renderSummary(job, resultData, reportFile) {
  const sections = listReportSections();
  const render = (id) => sections.find((section) => section.id === id)?.render(job, resultData);
  const header = render("header") || `## Job: ${job.id}`;

  const extras = sections
    .filter((section) => section.id !== "header" && typeof section.summary === "function")
    .map((section) => ({ order: section.order, text: section.summary(job, resultData) }))
    .filter((extra) => extra.text);
  const fields = extras.filter((extra) => extra.text.startsWith("- ")).map((extra) => extra.text);
  const blocks = (before) => extras.filter((extra) => !extra.text.startsWith("- ") && (extra.order < OUTPUT_ORDER) === before).map((extra) => extra.text);

  const output = splitSection(render("output"));
  let outputBlock = null;
  if (output) {
    const shown = excerpt(output.text);
    const more = shown.omittedLines;
    outputBlock = [
      `### ${output.heading}${more > 0 ? " (excerpt)" : ""}`,
      "",
      more > 0 ? `${shown.text}\n\n(${more} more line${more === 1 ? "" : "s"} in the full report)` : shown.text,
    ].join("\n");
  }

  return [[header, `- **Full Report**: ${reportFile.replace(/\\/g, "/")}`, ...fields].join("\n"), ...blocks(true), outputBlock, ...blocks(false)]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The report to print for a finished job. In summary mode the full report is
 * written to `jobReportPath` first.
 * @param {string} workspace
 * @param {object} job - an enriched job
 * @param {object|undefined} resultData
 * @param {Record<string, unknown>} [options] - the command's options (`summary`, `full`)
 * @returns {string}
 */
export function formatJobReport(workspace, job, resultData, options) {
  const full = renderResult(job, resultData);
  if (reportMode(workspace, options, job) !== "summary") return full;
  const file = jobReportPath(workspace, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${full}\n`);
  return renderSummary(job, resultData, file);
}
