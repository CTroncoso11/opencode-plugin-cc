import { defineOptions, Flag, Value } from "./options.ts";

export const AgentResultOptions = defineOptions({ json: Flag });
export const IssueOptions = defineOptions({ json: Flag, out: Value, repo: Value });
export const FixCiOptions = defineOptions({ json: Flag, out: Value, repo: Value, run: Value, branch: Value });
export const OpenPrOptions = defineOptions({
  json: Flag, repo: Value, issue: Value, title: Value, base: Value, draft: Flag, "dry-run": Flag, "no-push": Flag, "allow-secrets": Flag, "allow-protected": Flag,
});
export const ScheduleOptions = defineOptions({
  json: Flag, scheduler: Value, at: Value, day: Value, name: Value, model: Value, "max-cost": Value, verify: Value,
});
