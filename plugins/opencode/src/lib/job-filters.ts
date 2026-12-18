// The job filters of the status subcommand.

import { usageError } from "./errors.ts";
import { hasTags, parseJobTags } from "./job-labels.ts";
import { ACTIVE_STATUSES, jobTitle, type TitledJob } from "./jobs.ts";

const STATUS_GROUPS: Readonly<Record<string, (status: string) => boolean>> = {
  active: (status) => ACTIVE_STATUSES.has(status),
  finished: (status) => !ACTIVE_STATUSES.has(status),
};

export interface JobFilters {
  readonly status?: ReadonlyArray<string> | null | undefined;
  readonly title?: string | null | undefined;
  /** The exact `--name` of the job. */
  readonly name?: string | null | undefined;
  /** Tags the job must all carry. */
  readonly tags?: ReadonlyArray<string> | null | undefined;
}

/** The raw filter options of `status` and of the code mode `list`. */
export interface FilterOptions {
  readonly status?: string | undefined;
  readonly title?: string | undefined;
  readonly name?: string | undefined;
  readonly tag?: string | ReadonlyArray<string> | undefined;
}

/** Read the filter options; a bad --status or --tag is a usage error. */
export function parseJobFilters({ status, title, name, tag }: FilterOptions): JobFilters {
  const tags = parseJobTags(tag);
  return {
    status: parseStatusFilter(status),
    title,
    ...(name === undefined ? {} : { name }),
    ...(tags === undefined ? {} : { tags }),
  };
}

/** Whether any filter is set. */
export const isFiltering = ({ status, title, name, tags }: JobFilters): boolean =>
  Boolean(status?.length || title || name || tags?.length);

/** Read --status: a comma-separated list of job statuses, or "active" / "finished". */
export function parseStatusFilter(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const values = String(raw).split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (values.length === 0 || values.some((v) => !/^[a-z][a-z-]*$/.test(v))) {
    throw usageError(`--status needs job statuses such as running, completed, failed, cancelled, active or finished, not "${raw}".`);
  }
  return values;
}

/** Read --limit: a whole number of 1 or more. */
export function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw usageError(`--limit needs a whole number of 1 or more, not "${raw}".`);
  return limit;
}

type FilterableJob = TitledJob & { readonly status?: string | null | undefined; readonly name?: unknown; readonly tags?: unknown };

function statusMatches(job: FilterableJob, statuses: ReadonlyArray<string>): boolean {
  const status = job.status ?? undefined;
  return statuses.some((wanted) => {
    const group = Object.hasOwn(STATUS_GROUPS, wanted) ? STATUS_GROUPS[wanted] : undefined;
    return group ? group(String(status)) : status === wanted;
  });
}

/** Keep the jobs that match every given filter. */
export function filterJobs<J extends FilterableJob>(jobs: ReadonlyArray<J>, { status, title, name, tags }: JobFilters = {}): J[] {
  const needle = title ? String(title).toLowerCase() : null;
  return jobs.filter((job) =>
    (!status?.length || statusMatches(job, status)) &&
    (!needle || (jobTitle(job) ?? "").toLowerCase().includes(needle)) &&
    (!name || job.name === name) &&
    (!tags?.length || hasTags(job, tags)));
}
