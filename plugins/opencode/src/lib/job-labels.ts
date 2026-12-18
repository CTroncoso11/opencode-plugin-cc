// The --name and --tag labels of a job: stored on the job record, named by
// `@<name>` references and matched by the status filters.

import { usageError } from "./errors.ts";
import { isReservedJobName } from "./jobs.ts";
import { isRecord } from "./json.ts";

const LABEL = /^[A-Za-z0-9][\w.-]{0,63}$/;

export interface JobLabels {
  readonly name?: string;
  readonly tags?: ReadonlyArray<string>;
}

function checkLabel(value: string, flag: string): string {
  if (!LABEL.test(value)) throw usageError(`${flag} needs letters, digits, '.', '_' or '-' (at most 64), not "${value}".`);
  return value;
}

/** Read --name; a word that `@<word>` already means (last, failed, running, latest-<type>, ...) is refused. */
export function parseJobName(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const name = checkLabel(String(raw).trim(), "--name");
  if (isReservedJobName(name)) throw usageError(`--name "${name}" is reserved: @${name} already names a job.`);
  return name;
}

/** Read --tag, repeatable; each value may also be a comma-separated list. Duplicates are dropped. */
export function parseJobTags(raw: unknown): ReadonlyArray<string> | undefined {
  if (raw === undefined) return undefined;
  const values = (Array.isArray(raw) ? raw : [raw]).flatMap((value) => String(value).split(","));
  const tags = values.map((tag) => tag.trim()).filter(Boolean).map((tag) => checkLabel(tag, "--tag"));
  return tags.length > 0 ? [...new Set(tags)] : undefined;
}

/** The labels of parsed command flags (`name`, `tag`), checked; nothing for flags without them. */
export function jobLabels(flags: unknown): JobLabels {
  if (!isRecord(flags)) return {};
  const name = parseJobName(flags["name"]);
  const tags = parseJobTags(flags["tag"]);
  return { ...(name === undefined ? {} : { name }), ...(tags === undefined ? {} : { tags }) };
}

/** Whether a job carries every wanted tag. */
export function hasTags(job: { readonly tags?: unknown }, wanted: ReadonlyArray<string>): boolean {
  const tags = Array.isArray(job.tags) ? job.tags : [];
  return wanted.every((tag) => tags.includes(tag));
}
