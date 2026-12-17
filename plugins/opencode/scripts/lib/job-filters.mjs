// Job titles and the job filters of the status subcommand.

import { usageError } from "./errors.mjs";
import { ACTIVE_STATUSES } from "./state.mjs";

const STATUS_GROUPS = {
  active: (status) => ACTIVE_STATUSES.has(status),
  finished: (status) => !ACTIVE_STATUSES.has(status),
};

/**
 * The title of a job: the saved title, else the --title of a job that has
 * not started yet, else its recipe. The prompt text is never used, so it
 * stays out of status output.
 * @param {object} job
 * @returns {string|null}
 */
export function jobTitle(job) {
  const recipe = job?.recipe ?? job?.request?.flags?.recipe;
  return job?.title || job?.request?.flags?.title || (recipe ? `${recipe} recipe` : null);
}

/**
 * Read --status: a comma-separated list of job statuses, or "active" / "finished".
 * @param {string|undefined} raw
 * @returns {string[]|null}
 */
export function parseStatusFilter(raw) {
  if (raw === undefined) return null;
  const values = String(raw).split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (values.length === 0 || values.some((v) => !/^[a-z][a-z-]*$/.test(v))) {
    throw usageError(`--status needs job statuses such as running, completed, failed, cancelled, active or finished, not "${raw}".`);
  }
  return values;
}

/**
 * Read --limit: a whole number of 1 or more.
 * @param {string|undefined} raw
 * @returns {number|null}
 */
export function parseLimit(raw) {
  if (raw === undefined) return null;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw usageError(`--limit needs a whole number of 1 or more, not "${raw}".`);
  return limit;
}

/**
 * @param {object} job
 * @param {string[]} statuses
 * @returns {boolean}
 */
function statusMatches(job, statuses) {
  return statuses.some((wanted) => STATUS_GROUPS[wanted]?.(job.status) ?? job.status === wanted);
}

/**
 * Keep the jobs that match every given filter.
 * @param {object[]} jobs
 * @param {{ status?: string[]|null, title?: string|null }} filters
 * @returns {object[]}
 */
export function filterJobs(jobs, { status, title } = {}) {
  const needle = title ? String(title).toLowerCase() : null;
  return jobs.filter((job) =>
    (!status || statusMatches(job, status)) &&
    (!needle || (jobTitle(job) ?? "").toLowerCase().includes(needle)));
}
