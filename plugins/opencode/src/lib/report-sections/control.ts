// Control pack: the time breakdown, the stall and its hand-off hint, the
// checkpoint pause and the step count of a job.

import { controlOf, type ControlRecord } from "../../core/domain/control.ts";
import { formatDuration } from "../jobs.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

export function timeLine(control: ControlRecord): string | null {
  const time = control.time;
  if (!time) return null;
  const parts = [
    ["model", time.modelMs], ["tools", time.toolsMs], ["waiting", time.waitingMs], ["verify", time.verifyMs],
  ] as const;
  return `${formatDuration(time.totalMs + time.verifyMs)} (${parts.map(([name, ms]) => `${name} ${formatDuration(ms)}`).join(", ")})`;
}

function controlLines(job: ReportJob): string[] {
  const control = controlOf(job);
  const time = timeLine(control);
  const steps = control.timeline?.length ?? 0;
  const pause = control.pause;
  return [
    time && `- **Time**: ${time}`,
    steps > 0 && `- **Steps**: ${steps} (each step's diff: /opencode:history ${job.id})`,
    control.stall && `- **Stall**: ${control.stall.message} at step ${control.stall.step}. ${control.stall.handoff}`,
    pause && `- **Paused**: ${pause.reason} after step ${pause.step} (${pause.state})`,
    control.rolledBackTo !== undefined && `- **Rolled back to**: step ${control.rolledBackTo}`,
  ].filter((line): line is string => typeof line === "string");
}

const render = (job: ReportJob): string | null => controlLines(job).join("\n") || null;

registerReportSection({ id: "control", order: 270, render, summary: render });
