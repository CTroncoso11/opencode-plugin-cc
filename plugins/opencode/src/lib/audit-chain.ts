// Signed audit export: audit lines in a hash chain, signed with Ed25519, so a
// copy of the log can be checked offline (here or with openssl) for lines that
// were changed, removed, reordered or added.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AUDIT_BUNDLE_VERSION, type AuditBundle, type ChainedEntry, type VerifyReport } from "../core/domain/policy.ts";
import { errorCode } from "./errors.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import { dataRoot } from "./state.ts";

export const GENESIS_HASH = "0".repeat(64);
export const SIGNING_KEY_FILE = "audit-signing-key.pem";
const PAYLOAD_TAG = `opencode-audit-v${AUDIT_BUNDLE_VERSION}`;

const sha256 = (data: string | Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** JSON with the keys of every object in sorted order, so a line hashes the same wherever it is read. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const entryHash = (seq: number, prev: string, entry: JsonRecord): string =>
  sha256(`${seq}\n${prev}\n${canonicalJson(entry)}`);

export function chainEntries(entries: ReadonlyArray<JsonRecord>): ChainedEntry[] {
  let prev = GENESIS_HASH;
  return entries.map((entry, seq) => {
    const hash = entryHash(seq, prev, entry);
    const link = { seq, prev, hash, entry };
    prev = hash;
    return link;
  });
}

export interface SignedHead extends BundleMeta {
  readonly count: number;
  readonly head: string;
  readonly keyId: string;
}

/** The text the signature covers: every bundle field except the entries (the head covers them), the key and the signature. */
export const signedPayload = ({ count, head, createdAt, keyId, workspace, since, until }: SignedHead): string =>
  [PAYLOAD_TAG, count, head, createdAt, keyId, JSON.stringify(workspace), JSON.stringify(since), JSON.stringify(until)].join("\n");

export interface SigningKey {
  readonly privatePem: string;
  readonly publicPem: string;
  readonly keyId: string;
}

/** The fingerprint of a public key: SHA-256 of its SPKI DER form. */
export const keyIdOf = (publicPem: string): string =>
  sha256(crypto.createPublicKey(publicPem).export({ type: "spki", format: "der" }));

function keyFrom(privatePem: string): SigningKey {
  const publicPem = crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ type: "spki", format: "pem" }).toString();
  return { privatePem, publicPem, keyId: keyIdOf(publicPem) };
}

export const defaultKeyFile = (): string => path.join(dataRoot(), SIGNING_KEY_FILE);

/**
 * The signing key in `file` (the plugin's own key by default). A missing default key is made once:
 * written to a private temp file and linked into place, so two first exports agree on one key and
 * nobody reads a half-written file. The file mode keeps it private on POSIX; on Windows the data
 * folder's ACL (the user's profile) does.
 */
export function loadSigningKey(file?: string): SigningKey {
  const target = file ?? defaultKeyFile();
  if (fs.existsSync(target)) return keyFrom(fs.readFileSync(target, "utf8"));
  if (file) throw new Error(`The signing key ${file} does not exist.`);
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, privatePem, { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(temp, target);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return keyFrom(fs.readFileSync(target, "utf8"));
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return keyFrom(privatePem);
}

export interface BundleMeta {
  readonly createdAt: string;
  readonly workspace: string | null;
  readonly since: string | null;
  readonly until: string | null;
}

export function signBundle(entries: ReadonlyArray<JsonRecord>, meta: BundleMeta, key: SigningKey): AuditBundle {
  const chain = chainEntries(entries);
  const head = chain.at(-1)?.hash ?? GENESIS_HASH;
  const signed: SignedHead = { ...meta, count: chain.length, head, keyId: key.keyId };
  const signature = crypto.sign(null, Buffer.from(signedPayload(signed)), crypto.createPrivateKey(key.privatePem)).toString("base64");
  return {
    version: AUDIT_BUNDLE_VERSION, ...meta, count: chain.length, head, keyId: key.keyId,
    publicKey: key.publicPem, signature, entries: chain,
  };
}

function chainProblems(entries: ReadonlyArray<ChainedEntry>): string[] {
  const problems: string[] = [];
  let prev = GENESIS_HASH;
  entries.forEach((link, index) => {
    if (link.seq !== index) problems.push(`entry ${index} has seq ${link.seq}`);
    if (link.prev !== prev) problems.push(`entry ${index} does not follow the entry before it (a line was removed, added or reordered)`);
    if (link.hash !== entryHash(link.seq, link.prev, link.entry)) problems.push(`entry ${index} was changed (its hash does not match)`);
    prev = link.hash;
  });
  return problems;
}

function signatureProblems(bundle: AuditBundle, pinnedPem: string | undefined): string[] {
  try {
    const embeddedId = keyIdOf(bundle.publicKey);
    if (embeddedId !== bundle.keyId) return ["the key id does not match the public key in the bundle"];
    if (pinnedPem !== undefined && keyIdOf(pinnedPem) !== embeddedId) {
      return [`signed by key ${embeddedId}, not by the key you gave (${keyIdOf(pinnedPem)})`];
    }
    const signed: SignedHead = {
      count: bundle.count, head: bundle.head, createdAt: bundle.createdAt, keyId: bundle.keyId,
      workspace: bundle.workspace, since: bundle.since, until: bundle.until,
    };
    const valid = crypto.verify(null, Buffer.from(signedPayload(signed)), crypto.createPublicKey(bundle.publicKey), Buffer.from(bundle.signature, "base64"));
    return valid ? [] : ["the signature is not valid"];
  } catch {
    return ["the public key or the signature cannot be read"];
  }
}

/** Check a bundle: its chain, its head and count, and its signature (by the key in `pinnedPem` when given). */
export function verifyBundle(bundle: AuditBundle, pinnedPem?: string): VerifyReport {
  const last = bundle.entries.at(-1)?.hash ?? GENESIS_HASH;
  const problems = [
    ...chainProblems(bundle.entries),
    ...(bundle.count === bundle.entries.length ? [] : [`the bundle says ${bundle.count} entries and holds ${bundle.entries.length}`]),
    ...(bundle.head === last ? [] : ["the head does not match the last entry"]),
    ...signatureProblems(bundle, pinnedPem),
  ];
  return { ok: problems.length === 0, count: bundle.entries.length, head: bundle.head, keyId: bundle.keyId, pinned: pinnedPem !== undefined, problems };
}
