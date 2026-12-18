// `pool [status|fill|clear]`: the ready job worktrees of `worktreePool.size`.

import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput, defineOptions, Flag } from "../cli.ts";
import { UsageError } from "../errors.ts";
import { WorktreePool, WorktreePoolLive, type PoolStatus } from "../services/WorktreePool.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

export const PoolOptions = defineOptions({ json: Flag });
const ACTIONS = ["status", "fill", "clear"] as const;
type PoolAction = (typeof ACTIONS)[number];

const isAction = (value: string): value is PoolAction => ACTIONS.some((action) => action === value);

export const describePool = ({ size, ready, filling }: PoolStatus): string =>
  size <= 0
    ? `Worktree pool: off (worktreePool.size is 0); ${ready} ready worktree(s) left.`
    : `Worktree pool: ${ready}/${size} ready${filling > 0 ? `, ${filling} being made` : ""}.`;

export const pool = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, PoolOptions);
    const action = positional[0] ?? "status";
    if (!isAction(action) || positional.length > 1) {
      return yield* Effect.fail(new UsageError({ message: `Usage: pool [${ACTIONS.join("|")}] [--json]` }));
    }
    const service = yield* WorktreePool;
    const created = action === "fill" ? yield* service.fill(workspace) : 0;
    const removed = action === "clear" ? yield* service.clear(workspace) : 0;
    const status = yield* service.status(workspace);
    if (options.json) yield* Console.log(JSON.stringify({ workspace, action, created, removed, ...status }));
    else {
      if (action === "fill") yield* Console.log(`Created ${created} worktree(s).`);
      if (action === "clear") yield* Console.log(`Removed ${removed} worktree(s).`);
      yield* Console.log(describePool(status));
    }
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(WorktreePoolLive, WorkspaceOnGit);
