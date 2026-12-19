// Option and path types of the git programs in core/git.ts, and the literal pathspec they share.

import type { Env } from "./process.ts";

export interface GitOptions {
  readonly env?: Env;
}

export interface PrivateIndexEnv extends Env {
  readonly GIT_INDEX_FILE: string;
}

export interface Pathspec {
  readonly pathspec: string[];
  readonly env: Env;
}

/** Arguments and environment that limit a git diff to some literal paths; undefined means every path. */
export function literalPathspec(paths: ReadonlyArray<string> | undefined): Pathspec {
  return paths ? { pathspec: ["--", ...paths], env: { GIT_LITERAL_PATHSPECS: "1" } } : { pathspec: [], env: {} };
}
