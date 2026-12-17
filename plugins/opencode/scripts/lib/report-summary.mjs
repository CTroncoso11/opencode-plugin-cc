// Summary reports: the full report goes to a file and the caller gets a short
// summary with its path (--summary, or the reportMode setting).

import fs from "node:fs";
import path from "node:path";

import { getConfig } from "./config.mjs";
import { jobOutput, listReportSections, renderResult } from "./render.mjs";
import { stateRoot } from "./state.mjs";

export const EXCERPT_LINES = 15;
export const EXCERPT_CHARS = 1500;

/**
 * @param {string} workspace
 * @param {string} jobId
 * @returns {string}
 */
export function jobReportPath(workspace, jobId) {
  return path.join(stateRoot(workspace), "jobs", `${jobId}.report.md`);
}

/**
 * `--full` and `--summary` win over the reportMode setting.
 * @param {string} workspace
 * @param {Record<string, unknown>} [options]
 * @returns {"full"|"summary"}
 */
export function reportMode(workspace, options = {}) {
  if (options.full) return "full";
  if (options.summary) return "summary";
  return getConfig(workspace).reportMode === "summary" ? "summary" : "full";
}

/**
 * @param {import("./usage.mjs").SessionUsage|null|undefined} usage
 * @returns {string|null}
 */
export function formatUsage(usage) {
  if (!usage?.tokens) return null;
  const count = (n) => Number(n ?? 0).toLocaleString("en-US");
  const { input, output, reasoning, cacheRead } = usage.tokens;
  const parts = [`${count(input)} in / ${count(output)} out tokens`];
  if (reasoning) parts.push(`${count(reasoning)} reasoning`);
  if (cacheRead) parts.push(`${count(cacheRead)} cache read`);
  parts.push(`$${Number(usage.costUSD ?? 0).toFixed(4)}`);
  parts.push(`${usage.steps ?? 0} step${usage.steps === 1 ? "" : "s"}`);
  return parts.join(", ");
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
 * @param {object} job - an enriched job
 * @param {object|undefined} resultData
 * @param {string} reportFile - where the full report was written
 * @returns {string}
 */
export function renderSummary(job, resultData, reportFile) {
  const sections = listReportSections();
  const header = sections.find((section) => section.id === "header")?.render(job, resultData) || `## Job: ${job.id}`;
  const usage = formatUsage(job.usage);
  const fields = [
    job.title ? `- **Title**: ${job.title}` : null,
    usage ? `- **Usage**: ${usage}` : null,
    job.stopReason ? `- **Stop Reason**: ${job.stopReason}` : null,
    job.verify ? `- **Verify**: ${job.verify.passed ? "passed" : "failed"} (\`${job.verify.cmd}\`)` : null,
    job.worktree?.branch ? `- **Worktree Branch**: ${job.worktree.branch}` : null,
    `- **Full Report**: ${reportFile.replace(/\\/g, "/")}`,
  ].filter(Boolean);

  const extras = sections
    .filter((section) => section.id !== "header" && typeof section.summary === "function")
    .map((section) => section.summary(job, resultData));

  const { heading, text } = jobOutput(job, resultData);
  const shown = excerpt(text);
  const body = shown.omittedLines > 0
    ? `${shown.text}\n\n(${shown.omittedLines} more line${shown.omittedLines === 1 ? "" : "s"} in the full report)`
    : shown.text;

  return [`${header}\n${fields.join("\n")}`, ...extras, `### ${heading}${shown.omittedLines > 0 ? " (excerpt)" : ""}\n\n${body}`]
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
  if (reportMode(workspace, options) !== "summary") return full;
  const file = jobReportPath(workspace, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${full}\n`);
  return renderSummary(job, resultData, file);
}
