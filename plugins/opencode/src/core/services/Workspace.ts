import path from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { workspaceDirectory } from "../../lib/workspace.ts";
import { UsageError, fromLegacy, type CompanionFailure } from "../errors.ts";
import { Git, GitLive } from "./Git.ts";

/** Resolves the workspace a command works on. */
export class Workspace extends Context.Service<Workspace, {
  /** The git root of `cwd` (default: the process directory), or `cwd` outside git. */
  readonly resolve: (cwd: string | undefined) => Effect.Effect<string, CompanionFailure>;
}>()("opencode/Workspace") {}

const directoryOf = (cwd: string | undefined) => Effect.try({ try: () => workspaceDirectory(cwd), catch: fromLegacy });

const gitRootOf = (dir: string) => Effect.flatMap(Git, (git) => git.root(dir));

/** The git root of `cwd` (default: the process directory), or `cwd` itself outside a repository. */
export const resolveWorkspace = (cwd?: string): Effect.Effect<string, CompanionFailure, Git> =>
  Effect.gen(function* () {
    const dir = yield* directoryOf(cwd);
    const root = yield* gitRootOf(dir);
    return Option.match(root, { onNone: () => dir, onSome: (found) => path.resolve(found) });
  });

/**
 * The workspace of a command that starts a job: `cwd` as resolveWorkspace
 * does; without `cwd`, the git root of the process folder. Outside git that
 * is an error, because a job should not start in an arbitrary folder.
 */
export const resolveJobWorkspace = (cwd?: string): Effect.Effect<string, CompanionFailure, Git> =>
  Effect.gen(function* () {
    if (cwd !== undefined) return yield* resolveWorkspace(cwd);
    const dir = yield* directoryOf(undefined);
    const root = yield* gitRootOf(dir);
    if (Option.isNone(root)) {
      return yield* new UsageError({ message: `No --cwd was given and ${dir} is not inside a git repository; pass --cwd <folder>.` });
    }
    return path.resolve(root.value);
  });

export const WorkspaceLive = Layer.effect(Workspace, Effect.gen(function* () {
  const git = yield* Git;
  return { resolve: (cwd) => resolveWorkspace(cwd).pipe(Effect.provideService(Git, git)) };
}));

/** Workspace resolution on git. */
export const WorkspaceOnGit = WorkspaceLive.pipe(Layer.provide(GitLive));

/** The programs above on git, for the promise functions of src/lib/workspace.ts. */
export const resolveWorkspaceOnGit = (cwd?: string) => resolveWorkspace(cwd).pipe(Effect.provide(GitLive));

export const resolveJobWorkspaceOnGit = (cwd?: string) => resolveJobWorkspace(cwd).pipe(Effect.provide(GitLive));
