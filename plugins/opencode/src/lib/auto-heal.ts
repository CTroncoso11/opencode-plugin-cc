// Session-level auto-heal for tracked jobs: the types of the programs in
// src/core/auto-heal.ts. Healing is a no-op when the service is unreachable,
// so callers can heal at the top of status-reading paths.

import type { StoredJob } from "./job-control.ts";

/** Where to reach the service: a given endpoint (tests), else the running service. */
export interface HealOptions {
  readonly baseUrl?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd?: string | undefined;
  /** Do not write state; report what would change. */
  readonly dryRun?: boolean | undefined;
}

export type HealAction = "skip" | "would-fail" | "would-complete" | "healed-failed" | "healed-completed";

export interface HealResult {
  readonly job: StoredJob;
  readonly action: HealAction;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface HealAll {
  readonly jobs: ReadonlyArray<StoredJob>;
  readonly actions: ReadonlyArray<{ readonly id: string; readonly action: HealAction; readonly details: HealResult["details"] }>;
}
