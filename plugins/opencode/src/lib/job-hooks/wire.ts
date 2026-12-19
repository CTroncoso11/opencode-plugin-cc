// Prompt pack, second part: the last hook before the prompt goes on the wire
// (it loads after the other packs, so it sees their prompt and attachments).
// The programs are in core/job-hooks/wire.ts.

import { finishWire, shapeRun } from "../../core/job-hooks/wire.ts";
import { registerJobHook } from "../job-hooks.ts";

registerJobHook({ id: "wire", onBeforePrompt: shapeRun, onAfterRun: finishWire });
