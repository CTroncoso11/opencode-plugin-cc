// Prompt pack: reused results, sticky topics, batching, prompt shaping and codegraph use.

import type { PromptPackRecord } from "../../core/domain/prompt-pack.ts";
import { packOf } from "../prompt-pack.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

export function promptPackLines(pack: PromptPackRecord): string[] {
  const shaped = [
    pack.redacted ? `${pack.redacted} secret(s) redacted` : "",
    pack.trimmedChars ? `${pack.trimmedChars} characters trimmed` : "",
    pack.summarized ? `${pack.summarized} piece(s) summarized by the cheap model` : "",
    pack.droppedFiles?.length ? `left out ${pack.droppedFiles.join(", ")}` : "",
  ].filter(Boolean);
  const codegraph = pack.codegraph && pack.codegraph.mode !== "none" ? pack.codegraph : null;
  return [
    pack.reusedFrom ? `- **Reused**: the result of job ${pack.reusedFrom} (same prompt and working tree; 0 tokens)` : "",
    pack.topic ? `- **Topic**: ${pack.topic}${pack.stickyFrom ? ` (continues the session of job ${pack.stickyFrom})` : ""}` : "",
    pack.batch ? `- **Batch**: task ${pack.batch.index + 1} in session ${pack.batch.sessionId}` : "",
    shaped.length > 0 ? `- **Prompt**: ${shaped.join("; ")}${pack.inputTokens ? `; about ${pack.inputTokens} input tokens` : ""}` : "",
    codegraph
      ? `- **Codegraph**: ${codegraph.queries} quer${codegraph.queries === 1 ? "y" : "ies"} (${codegraph.mode} MCP)${codegraph.mapped ? ", map in the prompt" : ""}${codegraph.synced ? ", index synced" : ""}`
      : "",
  ].filter(Boolean);
}

const render = (job: ReportJob): string | null => promptPackLines(packOf(job)).join("\n") || null;

registerReportSection({ id: "prompt-pack", order: 115, render, summary: render });
