// The job filters of the status subcommand.

import { usageError } from "./errors.ts";
import { ACTIVE_STATUSES, jobTitle, type TitledJob } from "./jobs.ts";

const STATUS_GROUPS: Readonly<Record<string, (status: string) => boolean>> = {
  active: (status) => ACTIVE_STATUSES.has(status),
  finished: (status) => !ACTIVE_STATUSES.has(status),
};

export interface JobFilters {
  readonly status?: ReadonlyArray<string> | null | undefined;
  readonly title?: string | null | undefined;
}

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

type FilterableJob = TitledJob & { readonly status?: string | null | undefined };

function statusMatches(job: FilterableJob, statuses: ReadonlyArray<string>): boolean {
  const status = job.status ?? undefined;
  return statuses.some((wanted) => {
    const group = Object.hasOwn(STATUS_GROUPS, wanted) ? STATUS_GROUPS[wanted] : undefined;
    return group ? group(String(status)) : status === wanted;
  });
}

/** Keep the jobs that match every given filter. */
export function filterJobs<J extends FilterableJob>(jobs: ReadonlyArray<J>, { status, title }: JobFilters = {}): J[] {
  const needle = title ? String(title).toLowerCase() : null;
  return jobs.filter((job) =>
    (!status?.length || statusMatches(job, status)) &&
    (!needle || (jobTitle(job) ?? "").toLowerCase().includes(needle)));
}
