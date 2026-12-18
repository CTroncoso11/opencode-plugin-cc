// Output rendering for the OpenCode companion.

import { WAITING_STATUS, isWaitingForInput, waitingInputLines } from "./inbox.ts";
import { REPORT_ORDER, type ReportJob, type ReportSection, type ResultData, type SectionText } from "../core/domain/report.ts";
import type { StatusSnapshot } from "../core/domain/job.ts";
import { jobTitle, statusLabel } from "./jobs.ts";
import { describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs } from "./progress-text.ts";

export type { ReportJob, ReportSection, ResultData };


function backgroundJobLines(jobs: ReportJob["backgroundJobs"]): string[] {
  return describeBackgroundJobs(jobs).map((line) => `  Background: ${line}`);
}

/** The job's title and, when asked, its workspace, for a status line. */
function jobLabel(job: ReportJob, showWorkspace: boolean): string {
  const title = jobTitle(job);
  return `${title ? ` "${title}"` : ""}${showWorkspace && job.workspace ? ` [${job.workspace}]` : ""}`;
}

/** The link of an --escalate job to the attempt before or after it. */
function escalationNote(job: ReportJob): string {
  const notes: string[] = [];
  const routing = job.routing;
  if (routing?.from) notes.push(`retry of ${routing.from}`);
  const escalation = routing?.escalation;
  const to = typeof escalation === "object" && escalation !== null && "to" in escalation ? escalation.to : undefined;
  if (to) notes.push(`escalated to ${String(to)}`);
  return notes.length > 0 ? ` — ${notes.join(", ")}` : "";
}

const jobLine = (job: ReportJob, showWorkspace: boolean, state: string | null | undefined, elapsed: string | null | undefined) =>
  `- **${job.id}** (${job.type})${jobLabel(job, showWorkspace)} — ${state} — ${elapsed}${escalationNote(job)}`;

export interface StatusRenderOptions {
  readonly showWorkspace?: boolean;
  readonly emptyMessage?: string | undefined;
}

/** Render a status snapshot as human-readable text. */
export function renderStatus(
  snapshot: StatusSnapshot<ReportJob>,
  { showWorkspace = false, emptyMessage = "No OpenCode jobs found for this workspace." }: StatusRenderOptions = {},
): string {
  const lines: string[] = [];

  if (snapshot.running.length > 0) {
    lines.push("## Running Jobs\n");
    for (const job of snapshot.running) {
      const phase = job.status === WAITING_STATUS ? "waiting for input" : job.breadcrumb || job.phase || "running";
      lines.push(jobLine(job, showWorkspace, phase, job.elapsed ?? "just started"));
      lines.push(...waitingInputLines(job));
      if (job.status !== WAITING_STATUS && !job.breadcrumb && job.progressPreview) {
        lines.push(`  > ${job.progressPreview.split("\n").join("\n  > ")}`);
      }
      const progress = describeProgress(job.progress);
      if (progress) lines.push(`  Progress: ${progress}`);
      lines.push(...backgroundJobLines(job.backgroundJobs));
    }
    lines.push("");
  }

  const latest = snapshot.latestFinished;
  if (latest) {
    lines.push("## Latest Finished\n");
    lines.push(jobLine(latest, showWorkspace, statusLabel(latest), latest.elapsed));
    if (latest.errorMessage) lines.push(`  Error: ${latest.errorMessage}`);
    if (hasRunningBackgroundJobs(latest.backgroundJobs)) {
      lines.push(...backgroundJobLines(latest.backgroundJobs));
    }
    lines.push("");
  }

  if (snapshot.recent.length > 1) {
    lines.push("## Recent Jobs\n");
    for (const job of snapshot.recent.slice(1)) lines.push(jobLine(job, showWorkspace, statusLabel(job), job.elapsed));
    lines.push("");
  }

  if (lines.length === 0) lines.push(emptyMessage);
  return lines.join("\n");
}

interface Changes {
  readonly summary: string;
  readonly stat: string | null;
  readonly files: ReadonlyArray<string>;
}

/** Describe the files a job changed. */
function describeChanges(job: ReportJob, resultData: ResultData | null | undefined): Changes {
  const changes = job.filesChanged ?? resultData?.filesChanged;
  const files = changes?.files ?? resultData?.changedFiles ?? null;
  if (!files) return { summary: "unknown", stat: null, files: [] };
  if (files.length === 0) return { summary: "none", stat: null, files };
  const stat = changes?.stat || null;
  const summary = stat ? (stat.split("\n").pop() ?? "").trim() : `${files.length} file(s)`;
  return { summary, stat, files };
}

const reportSections = new Map<string, ReportSection>();

/** Add a section to the job report, or replace the section with the same id. */
export function registerReportSection(section: ReportSection): void {
  if (!section.id || typeof section.render !== "function" || !Number.isFinite(section.order)) {
    throw new TypeError("A report section needs an id, a numeric order and a render function.");
  }
  reportSections.set(section.id, section);
}

/** Whether a section was removed. */
export function unregisterReportSection(id: string): boolean {
  return reportSections.delete(id);
}

/** The sections in print order. */
export function listReportSections(): ReportSection[] {
  return [...reportSections.values()].sort((a, b) => a.order - b.order);
}

registerReportSection({
  id: "header",
  order: REPORT_ORDER.header,
  render: (job, resultData) => [
    `## Job: ${job.id}`,
    "",
    `- **Type**: ${job.type ?? "unknown"}`,
    `- **Status**: ${statusLabel(job)}`,
    `- **Agent**: ${job.agent ?? "unknown"}`,
    `- **Model**: ${job.model ?? "agent default"}`,
    `- **Duration**: ${job.elapsed ?? "unknown"}`,
    `- **OpenCode Session**: ${job.opencodeSessionId ?? "none"}`,
    `- **Workspace**: ${job.workspace ?? "unknown"}`,
    `- **Files Changed**: ${describeChanges(job, resultData).summary}`,
  ].join("\n"),
});

registerReportSection({
  id: "output",
  order: REPORT_ORDER.output,
  render: (job, resultData) => {
    if (isWaitingForInput(job)) return null;
    if (job.status === "failed" || job.status === "cancelled") {
      return ["### Error", "", job.errorMessage ?? "Unknown error"].join("\n");
    }
    const output = resultData?.rendered ?? resultData?.summary ?? job.result;
    return ["### Output", "", output || "(No output captured)"].join("\n");
  },
});

registerReportSection({
  id: "changed-files",
  order: REPORT_ORDER.changedFiles,
  render: (job, resultData) => {
    const changes = describeChanges(job, resultData);
    if (changes.stat) return ["### Changed Files", "", "```", changes.stat, "```"].join("\n");
    if (changes.files.length > 0) return ["### Changed Files", "", ...changes.files.map((f) => `- ${f}`)].join("\n");
    return null;
  },
});

/** Whether a section's text is a list of `- ` field lines. */
export const isFieldList = (text: string): boolean => text.split("\n").every((line) => line.startsWith("- "));

/**
 * Render a job result as the terminal report, built from the registered
 * sections. Field lists between the header and the output (header extras such
 * as Title or Continue) join the header's field list; every other section is
 * a block of its own.
 */
export function renderResult(job: ReportJob, resultData?: ResultData | null): string {
  const blocks: string[] = [];
  let headerOpen = false;
  for (const section of listReportSections()) {
    const text: SectionText = section.render(job, resultData);
    if (!text) continue;
    const extendsHeader = headerOpen && section.order > REPORT_ORDER.header && section.order < REPORT_ORDER.output && isFieldList(text);
    if (extendsHeader) {
      blocks[blocks.length - 1] += `\n${text}`;
      continue;
    }
    blocks.push(text);
    headerOpen = section.order === REPORT_ORDER.header;
  }
  return blocks.join("\n\n");
}

/** Render the built-in review's text with its target. */
export function renderNativeReview(text: string | null | undefined, target: { readonly label: string }): string {
  const body = String(text ?? "").trim() || "OpenCode review completed without any output.";
  return [`# OpenCode Review`, "", `Target: ${target.label}`, "", body, ""].join("\n");
}

/** What `setup` reports; every field but `installed` may be missing in older callers. */
export interface SetupReport {
  readonly installed: boolean;
  readonly version?: string | null;
  readonly serverRunning?: boolean;
  readonly serverVersion?: string | null;
  readonly clientVersion?: string | null;
  readonly versionWarning?: string | null;
  readonly providers?: ReadonlyArray<string>;
  readonly providersError?: string | null;
  readonly reviewGate?: boolean;
}

export function renderSetup(status: SetupReport): string {
  const lines: string[] = [];
  lines.push("## OpenCode Setup Status\n");

  lines.push(`- **Installed**: ${status.installed ? "Yes" : "No"}`);
  if (status.version) lines.push(`- **Version**: ${status.version}`);
  if (status.serverRunning !== undefined) lines.push(`- **Server Running**: ${status.serverRunning ? "Yes" : "No"}`);
  if (status.serverVersion) {
    lines.push(`- **Server Version**: ${status.serverVersion} (bundled client ${status.clientVersion ?? "unknown"})`);
  }
  if (status.versionWarning) lines.push(`- **Warning**: ${status.versionWarning}`);
  if (status.providers && status.providers.length > 0) {
    lines.push(`- **Configured Providers**: ${status.providers.join(", ")}`);
  } else if (status.providersError) {
    lines.push(`- **Providers**: Could not list providers: ${status.providersError}`);
  } else if (status.installed) {
    lines.push(`- **Providers**: None configured. Open OpenCode and run \`/connect\` to sign in.`);
  }
  if (status.reviewGate !== undefined) lines.push(`- **Review Gate**: ${status.reviewGate ? "Enabled" : "Disabled"}`);

  return lines.join("\n");
}
