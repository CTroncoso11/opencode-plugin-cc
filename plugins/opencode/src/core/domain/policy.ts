import { Schema } from "effect";
import { defineOptions, Flag, Value, type OptionsOf } from "./options.ts";

/** The team file of a repository: settings the team sets, and the setting paths where the team wins over the user. */
export const TeamFile = Schema.Struct({
  settings: Schema.Record(Schema.String, Schema.Unknown),
  enforce: Schema.Array(Schema.String),
});
export type TeamFile = typeof TeamFile.Type;

export const AUDIT_BUNDLE_VERSION = 1;

/** One audit line in the chain: `hash` covers `seq`, `prev` and the entry. */
export const ChainedEntry = Schema.Struct({
  seq: Schema.Number,
  prev: Schema.String,
  hash: Schema.String,
  entry: Schema.Record(Schema.String, Schema.Unknown),
});
export type ChainedEntry = typeof ChainedEntry.Type;

/** A signed audit export: the hash chain, and an Ed25519 signature over its head that anyone can check offline. */
export const AuditBundle = Schema.Struct({
  version: Schema.Literal(AUDIT_BUNDLE_VERSION),
  createdAt: Schema.String,
  workspace: Schema.NullOr(Schema.String),
  since: Schema.NullOr(Schema.String),
  until: Schema.NullOr(Schema.String),
  count: Schema.Number,
  head: Schema.String,
  keyId: Schema.String,
  publicKey: Schema.String,
  signature: Schema.String,
  entries: Schema.Array(ChainedEntry),
});
export type AuditBundle = typeof AuditBundle.Type;

export interface VerifyReport {
  readonly ok: boolean;
  readonly count: number;
  readonly head: string;
  readonly keyId: string;
  /** The bundle's key is the one given with --public-key; without one, only the bundle's own key was used. */
  readonly pinned: boolean;
  readonly problems: ReadonlyArray<string>;
}

export interface TeamState {
  readonly file: string;
  readonly found: boolean;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly enforce: ReadonlyArray<string>;
  /** Enforced paths where the user's own settings differ from the team's. */
  readonly overridden: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
}

export const PolicyOptions = defineOptions({
  json: Flag, all: Flag, out: Value, since: Value, until: Value, key: Value, "public-key": Value,
});

export type PolicyFlags = OptionsOf<typeof PolicyOptions>;
