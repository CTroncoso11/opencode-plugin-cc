// Codegraph advice for setup and doctor (they only suggest `codegraph init`;
// the companion never indexes) and the query count of the cost report. Kept
// apart from codegraph-run.ts so these commands do not load the MCP client.

import { Effect, Option } from "effect";
import { registerCapability } from "../lib/capabilities.ts";
import { listWorkspaceStates, loadState, type JobData } from "../lib/state.ts";
import { decodePromptPack, PROMPT_PACK_FIELD } from "./domain/prompt-pack.ts";
import { Codegraph, CODEGRAPH_INIT, CodegraphOnProcess } from "./services/Codegraph.ts";
import { Settings } from "./services/Settings.ts";

/** The server API the companion serves the codegraph tools by; the version is the one the pack was tested with. */
registerCapability({ name: "clientMcp", minVersion: "2.6.0", label: "Codegraph tools over client MCP" });

export interface CodegraphAdvice {
  readonly status: "PASS" | "WARN";
  readonly detail: string;
  readonly hint?: string;
  /** Setup shows the hint too. */
  readonly suggest?: boolean;
}

/** The doctor check and setup tip: codegraph is optional, so only an enabled but unusable codegraph warns. */
export const codegraphAdvice = (workspace: string) =>
  Effect.provide(Effect.gen(function* () {
    const enabled = (yield* (yield* Settings).get(workspace)).codegraph.enabled === true;
    const { cli, indexed } = yield* (yield* Codegraph).status(workspace);
    if (Option.isNone(cli)) {
      return enabled
        ? { status: "WARN", detail: "codegraph.enabled is on, but the codegraph CLI is not on PATH", hint: "Install codegraph, or turn off codegraph.enabled.", suggest: true } satisfies CodegraphAdvice
        : { status: "PASS", detail: "not installed (optional)" } satisfies CodegraphAdvice;
    }
    if (!indexed) {
      return enabled
        ? { status: "WARN", detail: "codegraph.enabled is on, but this repository has no .codegraph/ index", hint: `Index it: ${CODEGRAPH_INIT}`, suggest: true } satisfies CodegraphAdvice
        : { status: "PASS", detail: "installed; this repository is not indexed", hint: `To use it: ${CODEGRAPH_INIT}, then config --set codegraph.enabled=true` } satisfies CodegraphAdvice;
    }
    return enabled
      ? { status: "PASS", detail: "indexed; task sessions get the codegraph tools" } satisfies CodegraphAdvice
      : { status: "PASS", detail: "indexed; codegraph.enabled is off", hint: "Turn it on: config --set codegraph.enabled=true", suggest: true } satisfies CodegraphAdvice;
  }), CodegraphOnProcess);

/** The setup tip: shown when codegraph is enabled but unusable, or indexed but off. */
export const codegraphTip = (workspace: string) =>
  codegraphAdvice(workspace).pipe(Effect.map((advice) =>
    advice.hint && advice.suggest ? Option.some(`Codegraph: ${advice.detail}. ${advice.hint}`) : Option.none<string>()));

const queriesOf = (job: JobData, fromMs: number, toMs: number): number => {
  const at = Date.parse(typeof job["completedAt"] === "string" ? job["completedAt"] : "");
  if (!Number.isFinite(at) || at < fromMs || at > toMs) return 0;
  return Option.match(decodePromptPack(job[PROMPT_PACK_FIELD]), { onNone: () => 0, onSome: (record) => record.codegraph?.queries ?? 0 });
};

/** The codegraph queries of the jobs that finished in a range, of one workspace or all (jobs still in the state). */
export const codegraphQueries = (workspace: string, all: boolean, fromMs: number, toMs: number) =>
  Effect.sync(() => {
    const jobs = all ? listWorkspaceStates().flatMap((entry) => entry.jobs) : loadState(workspace).jobs ?? [];
    return jobs.reduce((sum, job) => sum + queriesOf(job, fromMs, toMs), 0);
  });
