// Policy pack: approvalRules turn into edit permission rules of the run's
// session, so an edit under a listed path waits for an answer (ask), is
// refused (deny) or goes ahead (allow). The program is in core/job-hooks/approval-rules.ts.

import { applyApprovalRules } from "../../core/job-hooks/approval-rules.ts";
import { registerJobHook } from "../job-hooks.ts";

registerJobHook({ id: "approval-rules", onBeforePrompt: applyApprovalRules });
