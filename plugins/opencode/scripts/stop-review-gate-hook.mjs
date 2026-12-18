#!/usr/bin/env node

// Stop review gate hook for the OpenCode companion.
// When enabled, asks OpenCode to review the previous Claude turn before the
// session stops. The built-in /review command is not used here: that command
// reviews git state, and this gate reviews one Claude turn.

import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import { resolveWorkspace } from "./lib/workspace.mjs";
import { loadState } from "./lib/state.mjs";
import { isActiveJob } from "./lib/job-control.mjs";
import { WAITING_STATUS } from "./lib/inbox.mjs";
import { isServerRunning, connect, extractResponseText, formatModel } from "./lib/opencode-server.mjs";
import { dailyBudget } from "./lib/limits.mjs";
import { appendAudit } from "./lib/audit.mjs";
import { sessionUsage } from "./lib/cost.mjs";
import { gateSkipDecision, recordGateStop, resolveGateModel } from "./lib/review-gate.mjs";
import { readHookInput } from "./lib/hook-input.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "..");
// hooks.json gives the Stop hook 900 s; the review must end before that, so
// the session is interrupted and the gate's spend is still audited.
const GATE_TIMEOUT_MS = Number(process.env.OPENCODE_GATE_TIMEOUT_MS) || 840_000;
const HOOK_STARTED_AT = Date.now();

function runningTaskNote(state, sessionId) {
  const active = (state.jobs ?? []).filter((job) => isActiveJob(job) && (!sessionId || job.sessionId === sessionId));
  const waiting = active.filter((job) => job.status === WAITING_STATUS);
  const running = active.find((job) => job.status !== WAITING_STATUS);
  const notes = waiting.map((job) =>
    `OpenCode task ${job.id} is waiting for an answer. Check /opencode:status ${job.id} and reply with /opencode:answer ${job.id} <answer>, or use /opencode:cancel ${job.id} to stop it.`);
  if (running) {
    notes.push(`OpenCode task ${running.id} is still running. Check /opencode:status and use /opencode:cancel ${running.id} if you want to stop it before ending the session.`);
  }
  return notes.length > 0 ? notes.join(" ") : null;
}

function buildStopReviewPrompt(input) {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  const template = fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", "stop-review-gate.md"), "utf8");
  const block = lastAssistantMessage ? ["Previous Claude response:", lastAssistantMessage].join("\n") : "";
  return template.replaceAll("{{CLAUDE_RESPONSE_BLOCK}}", block);
}

function parseStopReviewOutput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return { ok: false, reason: "The stop-time OpenCode review returned no final output. Run /opencode:review manually or bypass the gate." };
  }
  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) return { ok: true, reason: null };
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `OpenCode stop-time review found issues that still need fixes before ending the session: ${reason}`,
    };
  }
  return {
    ok: false,
    reason: "The stop-time OpenCode review returned an unexpected answer. Run /opencode:review manually or bypass the gate.",
  };
}

/**
 * Put the gate's spend in the audit log, so `cost` and the daily budget count it.
 * @param {string} workspace
 * @param {object} client
 * @param {string} sessionId
 * @param {{ createdAt: string, response: object|null, status: string }} run
 */
async function auditGate(workspace, client, sessionId, { createdAt, response, status }) {
  const model = formatModel(response?.model);
  appendAudit(workspace, {
    type: "gate",
    title: "Stop review gate",
    model,
    agent: response?.agent ?? "plan",
    status,
    usage: await sessionUsage(client, sessionId, 0, model),
    createdAt,
    completedAt: new Date().toISOString(),
    opencodeSessionId: sessionId,
  });
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (message) process.stderr.write(`${message}\n`);
}

async function main() {
  const input = readHookInput();
  const workspace = await resolveWorkspace(input.cwd || process.env.CLAUDE_PROJECT_DIR);
  const state = loadState(workspace);
  const note = runningTaskNote(state, input.session_id);

  if (!state.config?.reviewGate) {
    logNote(note);
    return;
  }

  const decision = await gateSkipDecision(workspace, state).catch(() => ({ skip: false, fingerprint: null }));
  if (decision.skip) {
    if (decision.baseline) recordGateStop(workspace, decision.fingerprint, { reviewed: false });
    logNote(`OpenCode stop review skipped: ${decision.reason}.`);
    logNote(note);
    return;
  }

  if (!(await isServerRunning())) {
    logNote("OpenCode is not set up for the review gate. Run /opencode:setup.");
    logNote(note);
    return;
  }

  const { reason: budgetStop } = dailyBudget(workspace);
  if (budgetStop) {
    logNote(`The stop-time OpenCode review was skipped: ${budgetStop}`);
    logNote(note);
    return;
  }

  const createdAt = new Date().toISOString();
  let client = null;
  let session = null;
  let response = null;
  try {
    client = await connect({ cwd: workspace });
    const { model, note: modelNote } = await resolveGateModel(client, workspace);
    logNote(modelNote);
    session = await client.createSession({ title: "Stop Review Gate", readOnly: true, allowShell: true });
    response = await client.sendPrompt(session.id, buildStopReviewPrompt(input), {
      agent: "plan",
      allowShell: true,
      model,
      timeoutMs: Math.max(1, GATE_TIMEOUT_MS - (Date.now() - HOOK_STARTED_AT)),
    });
    const verdict = parseStopReviewOutput(extractResponseText(response));
    if (!verdict.ok) {
      emitDecision({ decision: "block", reason: note ? `${note} ${verdict.reason}` : verdict.reason });
      return;
    }
    recordGateStop(workspace, decision.fingerprint, { model, reviewed: true });
    logNote(note);
  } catch (err) {
    const reason = `The stop-time OpenCode review failed: ${err.message}`;
    emitDecision({ decision: "block", reason: note ? `${note} ${reason}` : reason });
  } finally {
    if (session) await auditGate(workspace, client, session.id, { createdAt, response, status: response ? "completed" : "failed" });
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
