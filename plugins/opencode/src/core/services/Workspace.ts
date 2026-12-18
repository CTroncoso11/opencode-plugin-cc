import path from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { workspaceDirectory } from "../../lib/workspace.ts";
import { fromLegacy, type CompanionFailure } from "../errors.ts";
import { Git, GitLive } from "./Git.ts";

/** Resolves the workspace a command works on. */
export class Workspace extends Context.Service<Workspace, {
  /** The git root of `cwd` (default: the process directory), or `cwd` outside git. */
  readonly resolve: (cwd: string | undefined) => Effect.Effect<string, CompanionFailure>;
}>()("opencode/Workspace") {}

export const WorkspaceLive = Layer.effect(Workspace, Effect.gen(function* () {
  const git = yield* Git;
  return {
    resolve: (cwd) =>
      Effect.gen(function* () {
        const dir = yield* Effect.try({ try: () => workspaceDirectory(cwd), catch: fromLegacy });
        const root = yield* git.root(dir);
        return Option.match(root, { onNone: () => dir, onSome: (found) => path.resolve(found) });
      }),
  };
}));

/** Workspace resolution on git. */
export const WorkspaceOnGit = WorkspaceLive.pipe(Layer.provide(GitLive));
