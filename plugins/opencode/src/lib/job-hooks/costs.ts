// Costs pack: `--estimate` and `--dry-run` on task runs, the estimate warning
// of a run that starts, and the weekly and monthly budget alerts of a job
// that ends. The programs are in core/job-hooks/costs.ts.

import { extendOptions } from "../args.ts";
import { alertAboutBudget, warnAboutEstimate } from "../../core/job-hooks/costs.ts";
import { toPromise } from "../../core/promise.ts";
import { registerJobHook } from "../job-hooks.ts";
import { registerReportSection } from "../render.ts";
import { REPORT_ORDER } from "../../core/domain/report.ts";
import { onJobFinished } from "../tracked-jobs.ts";

for (const command of ["task", "run", "fanout", "best-of"]) extendOptions(command, { booleanOptions: ["estimate", "dry-run"] });

const warningsOf = (job: object): ReadonlyArray<string> => {
  const stored: unknown = Reflect.get(job, "estimateWarnings");
  return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string") : [];
};

registerReportSection({
  id: "estimate-warnings",
  order: REPORT_ORDER.headerFields,
  render: (job) => warningsOf(job).map((warning) => `- **Estimate warning**: ${warning}`).join("\n") || null,
});

registerJobHook({ id: "costs", late: true, onBeforePrompt: warnAboutEstimate });

onJobFinished((job, workspace) => toPromise(alertAboutBudget(job, workspace)));
