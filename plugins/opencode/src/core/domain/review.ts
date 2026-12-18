// Review targets, the review cache, the adversarial reviewer, the stop review
// gate and cross-review. Types only: src/lib imports them with `import type`.

import type { Usage } from "./usage.ts";
import type { Verdict, VerdictRecord } from "./verdict.ts";

export type ReviewTargetKind = "working-tree" | "staged" | "branch";

interface TargetFields {
  readonly label: string;
  /** Why the review looks at this target and not the one asked for. */
  readonly note?: string;
}

/** What a review looks at: the working tree, the staged changes, or the diff of HEAD against a base. */
export type ReviewTarget =
  | (TargetFields & { readonly kind: Exclude<ReviewTargetKind, "branch"> })
  | (TargetFields & { readonly kind: "branch"; readonly base: string });

/** What makes two reviews the same for the review cache, besides the changes. */
export interface ReviewCacheParts {
  readonly model: string | null;
  readonly focus: string | null;
  /** The adversarial model ("agent default" for none), or false without --adversarial. */
  readonly adversarial: string | false;
}

/** A finished review as the cache stores it (`review-cache/<key>.json`). */
export interface ReviewCacheEntry {
  readonly jobId: string;
  readonly createdAt: string;
  readonly model: string | null;
  readonly agent: string | null;
  readonly rendered: string;
  readonly summary: string;
  readonly usage: Usage | null;
  readonly verdict: VerdictRecord | null;
}

/** How a review used the cache (`job.review.cache`). */
export interface ReviewCacheUse {
  readonly hit: boolean;
  readonly bypassed?: boolean;
  readonly sourceJobId?: string;
  readonly createdAt?: string;
  readonly savedUSD?: number | null;
}

/** The model that challenges a review, and where it came from. */
export interface AdversaryChoice {
  readonly model: string | undefined;
  readonly source: string;
}

/** The adversarial reviewer of a job (`job.review.adversarial`). */
export interface AdversarialRecord {
  readonly model: string | null;
  readonly source: string;
  readonly sessionId: string | null;
  readonly error?: string;
}

/** The answer of the adversarial reviewer; `error` when it failed. */
export interface AdversarialResult {
  readonly model: string | null;
  readonly text?: string;
  readonly verdict?: Verdict | null;
  /** A model of routing.fallback answered. */
  readonly fellBack?: boolean;
  readonly error?: string;
}

/** A review job's own fields (`job.review`). */
export interface ReviewRecord {
  readonly scope: string;
  readonly focus: string | null;
  readonly cache: ReviewCacheUse | null;
  readonly adversarial: AdversarialRecord | null;
  readonly target?: string;
  readonly note?: string | null;
  readonly empty?: boolean;
}

/** The working tree, HEAD and HEAD's tree; equal trees mean git shows no uncommitted change. */
export interface GateFingerprint {
  readonly tree: string;
  readonly head: string | null;
  readonly headTree: string | null;
}

/** The stop gate's record of the last stop it allowed or saw clean (`state.gateLast`). */
export interface GateLast {
  readonly tree: string;
  readonly head?: string | null;
  readonly reviewed?: boolean;
  readonly model?: string | null;
  readonly at?: string;
}

/** Whether the gate can allow a stop without asking OpenCode. */
export type GateSkipDecision =
  | { readonly skip: false; readonly reason?: undefined; readonly baseline?: undefined; readonly fingerprint: GateFingerprint | null }
  | {
    readonly skip: true;
    readonly reason: string;
    /** A clean tree seen first: it becomes the record. */
    readonly baseline?: boolean;
    readonly fingerprint: GateFingerprint | null;
  };

/** The gate's model; `note` explains a configured model that was not available. */
export interface GateModel {
  readonly model: string | undefined;
  readonly note: string | null;
}

/** What the gate's reviewer answered. */
export interface GateVerdict {
  readonly ok: boolean;
  readonly reason: string | null;
}
