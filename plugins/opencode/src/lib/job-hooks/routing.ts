// Model routing of task runs: cheap-first with escalation after a failed
// verify, a local model for trivial tasks, separate plan and build models,
// adaptive picks from recorded success rates, and a fallback list for rate
// limits and provider outages. Recorded outcomes feed the adaptive pick.
// The programs are in core/job-hooks/routing.ts.

import { extendOptions, type ParsedOptions } from "../args.ts";
import { isOutageFailure } from "../../core/domain/routing.ts";
import { recordRun, routeRun } from "../../core/job-hooks/routing.ts";
import { getConfig } from "../config.ts";
import { registerEscalationGate } from "../escalation-gates.ts";
import { messageOf } from "../errors.ts";
import { registerJobHook } from "../job-hooks.ts";
import { recordField, stringField } from "../json.ts";
import { applyRoutingFlags } from "../task-routing.ts";

extendOptions("task", {
  booleanOptions: ["cheap-first", "no-cheap-first"],
  validate: (options: ParsedOptions, _positional, workspace) => {
    if (!options["approve"]) applyRoutingFlags(options, getConfig(workspace));
  },
});

registerEscalationGate({
  id: "routing-fallback",
  veto: (job, error) => {
    if (!recordField(recordField(job, "request"), "flags")?.["fallback-only"]) return null;
    const message = `${stringField(job, "errorMessage") ?? ""} ${error === undefined ? "" : messageOf(error)}`;
    return isOutageFailure(message) ? null : "the failure is not a rate limit or a provider outage, so the fallback list does not apply";
  },
});

registerJobHook({
  id: "routing",
  onBeforePrompt: routeRun,
  onAfterRun: recordRun,
});
