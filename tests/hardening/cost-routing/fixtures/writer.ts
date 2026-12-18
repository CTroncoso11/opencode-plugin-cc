// A separate process that writes settings and audit lines, to test concurrent writers.
// Usage: node writer.ts <workspace> <name> <audit lines>

import { appendAudit } from "../../../../plugins/opencode/src/lib/audit.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../../plugins/opencode/src/lib/config.ts";

const [workspace = "", name = "", lines = "0"] = process.argv.slice(2);
setConfigValue(GLOBAL_SCOPE, `profiles.${name}`, `vendor/${name}`);
setConfigValue(workspace, `profiles.${name}`, `vendor/${name}`);
for (let i = 0; i < Number(lines); i++) appendAudit(workspace, { id: `${name}-${i}`, usage: { costUSD: 1 }, completedAt: new Date().toISOString() });
