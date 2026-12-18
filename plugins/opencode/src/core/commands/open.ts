import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { sessionUrl } from "../domain/opener.ts";
import { OpenOptions } from "../domain/ux-flags.ts";
import { NotFoundError, UsageError } from "../errors.ts";
import { requireJob } from "../job-lookup.ts";
import { openTarget } from "../open-target.ts";
import { CompanionConfigLive } from "../services/CompanionConfig.ts";
import { ProcessLive } from "../services/Process.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

export const open = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, OpenOptions);
    const ref = positional[0];
    if (!ref) return yield* new UsageError({ message: "Name the job: pass its ID, a unique prefix, last or @<name>." });
    const { job } = yield* requireJob(ref, workspace);
    const sessionId = job.opencodeSessionId;
    if (!sessionId) return yield* new NotFoundError({ message: `Job ${job.id} has no OpenCode session yet.` });
    const url = sessionUrl(sessionId);
    const opened = options.print !== true;
    if (opened) yield* openTarget(url);
    yield* Console.log(options.json ? JSON.stringify({ job: job.id, sessionId, url, opened }) : opened ? `Opened ${url} (job ${job.id}).` : url);
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, ProcessLive, CompanionConfigLive);
