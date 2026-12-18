// Output rendering for the OpenCode companion.

import { statusLabel } from "./job-control.mjs";
import { describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs } from "./progress.mjs";
import { jobTitle } from "./job-filters.mjs";
import { WAITING_STATUS, isWaitingForInput, waitingInputLines } from "./inbox.mjs";

function backgroundJobLines(jobs) {
  return describeBackgroundJobs(jobs).map((line) => `  Background: ${line}`);
}

/**
 * The job's title and, when asked, its workspace, for a status line.
 * @param {object} job
 * @param {boolean} showWorkspace
 * @returns {string}
 */
function jobLabel(job, showWorkspace) {
  const title = jobTitle(job);
  return `${title ? ` "${title}"` : ""}${showWorkspace && job.workspace ? ` [${job.workspace}]` : ""}`;
}

/**
 * Render a status snapshot as human-readable text.
 * @param {{ running: object[], latestFinished: object|null, recent: object[] }} snapshot
 * @param {{ showWorkspace?: boolean, emptyMessage?: string }} [options]
 * @returns {string}
 */
export function renderStatus(snapshot, { showWorkspace = false, emptyMessage = "No OpenCode jobs found for this workspace." } = {}) {
  const lines = [];

  if (snapshot.running.length > 0) {
    lines.push("## Running Jobs\n");
    for (const job of snapshot.running) {
      const phase = job.status === WAITING_STATUS ? "waiting for input" : job.breadcrumb || job.phase || "running";
      lines.push(`- **${job.id}** (${job.type})${jobLabel(job, showWorkspace)} — ${phase} — ${job.elapsed ?? "just started"}${escalationNote(job)}`);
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

  if (snapshot.latestFinished) {
    lines.push("## Latest Finished\n");
    const j = snapshot.latestFinished;
    lines.push(`- **${j.id}** (${j.type})${jobLabel(j, showWorkspace)} — ${statusLabel(j)} — ${j.elapsed}${escalationNote(j)}`);
    if (j.errorMessage) {
      lines.push(`  Error: ${j.errorMessage}`);
    }
    if (hasRunningBackgroundJobs(j.backgroundJobs)) lines.push(...backgroundJobLines(j.backgroundJobs));
    lines.push("");
  }

  if (snapshot.recent.length > 1) {
    lines.push("## Recent Jobs\n");
    for (const j of snapshot.recent.slice(1)) {
      lines.push(`- **${j.id}** (${j.type})${jobLabel(j, showWorkspace)} — ${statusLabel(j)} — ${j.elapsed}${escalationNote(j)}`);
    }
    lines.push("");
  }

  if (lines.length === 0) {
    lines.push(emptyMessage);
  }

  return lines.join("\n");
}

/**
 * The link of an --escalate job to the attempt before or after it.
 * @param {object} job
 * @returns {string}
 */
function escalationNote(job) {
  const notes = [];
  if (job.routing?.from) notes.push(`retry of ${job.routing.from}`);
  if (job.routing?.escalation?.to) notes.push(`escalated to ${job.routing.escalation.to}`);
  return notes.length > 0 ? ` — ${notes.join(", ")}` : "";
}

/**
 * Describe the files a job changed.
 * @param {object} job
 * @param {object} [resultData]
 * @returns {{ summary: string, stat: string|null, files: string[] }}
 */
function describeChanges(job, resultData) {
  const changes = job.filesChanged ?? resultData?.filesChanged;
  const files = changes?.files ?? resultData?.changedFiles ?? null;
  if (!files) return { summary: "unknown", stat: null, files: [] };
  if (files.length === 0) return { summary: "none", stat: null, files };
  const stat = changes?.stat || null;
  const summary = stat ? stat.split("\n").pop().trim() : `${files.length} file(s)`;
  return { summary, stat, files };
}

const reportSections = new Map();

/**
 * Add a section to the job report, or replace the section with the same id.
 * Sections print in ascending `order`, separated by a blank line; a section
 * whose render returns null or "" is left out.
 * @param {{ id: string, order: number, render: (job: object, resultData?: object) => string|null }} section
 */
export function registerReportSection(section) {
  if (!section?.id || typeof section.render !== "function" || !Number.isFinite(section.order)) {
    throw new TypeError("A report section needs an id, a numeric order and a render function.");
  }
  reportSections.set(section.id, section);
}

/**
 * @param {string} id
 * @returns {boolean} whether a section was removed
 */
export function unregisterReportSection(id) {
  return reportSections.delete(id);
}

/** @returns {{ id: string, order: number, render: Function }[]} the sections in print order */
export function listReportSections() {
  return [...reportSections.values()].sort((a, b) => a.order - b.order);
}

registerReportSection({
  id: "header",
  order: 100,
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
  order: 200,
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
  order: 300,
  render: (job, resultData) => {
    const changes = describeChanges(job, resultData);
    if (changes.stat) return ["### Changed Files", "", "```", changes.stat, "```"].join("\n");
    if (changes.files.length > 0) return ["### Changed Files", "", ...changes.files.map((f) => `- ${f}`)].join("\n");
    return null;
  },
});

/**
 * Render a job result as the terminal report, built from the registered
 * sections. The header always lists status, agent, model, duration,
 * OpenCode session and changed files.
 * @param {object} job - an enriched job
 * @param {object} [resultData]
 * @returns {string}
 */
export function renderResult(job, resultData) {
  return listReportSections()
    .map((section) => section.render(job, resultData))
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Render the built-in review's text with its target.
 * @param {string} text
 * @param {{ label: string }} target
 * @returns {string}
 */
export function renderNativeReview(text, target) {
  const body = String(text ?? "").trim() || "OpenCode review completed without any output.";
  return [`# OpenCode Review`, "", `Target: ${target.label}`, "", body, ""].join("\n");
}

/**
 * Render setup status.
 * @param {object} status
 * @returns {string}
 */
export function renderSetup(status) {
  const lines = [];
  lines.push("## OpenCode Setup Status\n");

  lines.push(`- **Installed**: ${status.installed ? "Yes" : "No"}`);
  if (status.version) {
    lines.push(`- **Version**: ${status.version}`);
  }
  if (status.serverRunning !== undefined) {
    lines.push(`- **Server Running**: ${status.serverRunning ? "Yes" : "No"}`);
  }
  if (status.serverVersion) {
    lines.push(`- **Server Version**: ${status.serverVersion} (bundled client ${status.clientVersion ?? "unknown"})`);
  }
  if (status.versionWarning) {
    lines.push(`- **Warning**: ${status.versionWarning}`);
  }
  if (status.providers?.length > 0) {
    lines.push(`- **Configured Providers**: ${status.providers.join(", ")}`);
  } else if (status.providersError) {
    lines.push(`- **Providers**: Could not list providers: ${status.providersError}`);
  } else if (status.installed) {
    lines.push(`- **Providers**: None configured. Open OpenCode and run \`/connect\` to sign in.`);
  }
  if (status.reviewGate !== undefined) {
    lines.push(`- **Review Gate**: ${status.reviewGate ? "Enabled" : "Disabled"}`);
  }

  return lines.join("\n");
}
