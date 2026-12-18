import { Context, Effect, Layer } from "effect";
import { resolveWorkspace } from "../../../scripts/lib/workspace.mjs";
import { fromLegacy, type CompanionFailure } from "../errors.ts";

/** Resolves the workspace a command works on. */
export class Workspace extends Context.Service<Workspace, {
  /** The git root of `cwd` (default: the process directory), or `cwd` outside git. */
  readonly resolve: (cwd: string | undefined) => Effect.Effect<string, CompanionFailure>;
}>()("opencode/Workspace") {}

export const WorkspaceLive = Layer.succeed(Workspace, {
  resolve: (cwd) => Effect.tryPromise({ try: () => resolveWorkspace(cwd), catch: fromLegacy }),
});
