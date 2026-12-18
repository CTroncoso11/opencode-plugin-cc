import { Option, Schema } from "effect";

export interface RepoRef {
  readonly owner: string;
  readonly repo: string;
}

const REMOTE_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?[^/:]+(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
  /^[^@/\s]+@[^:/\s]+:([^/]+)\/([^/]+?)(?:\.git)?$/,
];

/** The repository a remote URL names (https, ssh and scp-style URLs). */
export function parseRemote(url: string): Option.Option<RepoRef> {
  for (const pattern of REMOTE_PATTERNS) {
    const match = pattern.exec(url.trim());
    if (match?.[1] && match[2]) return Option.some({ owner: match[1], repo: match[2] });
  }
  return Option.none();
}

/** `owner/repo`, as `--repo` takes it. */
export function parseRepoName(name: string): Option.Option<RepoRef> {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(name.trim());
  return match?.[1] && match[2] ? Option.some({ owner: match[1], repo: match[2] }) : Option.none();
}

export const repoPath = ({ owner, repo }: RepoRef): string => `/repos/${owner}/${repo}`;

const Login = Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String })));

export const Issue = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  html_url: Schema.String,
  user: Login,
  labels: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })]))),
  pull_request: Schema.optional(Schema.Unknown),
});
export type Issue = typeof Issue.Type;

export const IssueComment = Schema.Struct({ body: Schema.optional(Schema.NullOr(Schema.String)), user: Login });
export type IssueComment = typeof IssueComment.Type;

export const WorkflowRun = Schema.Struct({
  id: Schema.Number,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
  head_sha: Schema.String,
});
export type WorkflowRun = typeof WorkflowRun.Type;

export const WorkflowRuns = Schema.Struct({ workflow_runs: Schema.Array(WorkflowRun) });

export const RunJob = Schema.Struct({ id: Schema.Number, name: Schema.String, conclusion: Schema.NullOr(Schema.String), html_url: Schema.String });
export type RunJob = typeof RunJob.Type;
export const RunJobs = Schema.Struct({ jobs: Schema.Array(RunJob) });

export const Annotation = Schema.Struct({
  path: Schema.String,
  start_line: Schema.Number,
  end_line: Schema.Number,
  annotation_level: Schema.String,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  message: Schema.String,
});
export type Annotation = typeof Annotation.Type;

export const PullRequest = Schema.Struct({ number: Schema.Number, html_url: Schema.String });
export type PullRequest = typeof PullRequest.Type;

export const RepoInfo = Schema.Struct({ default_branch: Schema.String });

/** A job that failed, with the annotations GitHub kept for it. */
export interface FailedJob {
  readonly job: RunJob;
  readonly annotations: ReadonlyArray<Annotation>;
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

export const isFailedConclusion = (conclusion: string | null): boolean => conclusion !== null && FAILED_CONCLUSIONS.has(conclusion);

export const labelNames = (issue: Issue): ReadonlyArray<string> =>
  (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name));

const MAX_COMMENT_CHARS = 2_000;
const MAX_COMMENTS = 10;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[...cut]` : text);

export function issuePrompt(issue: Issue, comments: ReadonlyArray<IssueComment>): string {
  const labels = labelNames(issue);
  const discussion = comments
    .filter((comment) => (comment.body ?? "").trim() !== "")
    .slice(0, MAX_COMMENTS)
    .map((comment) => `@${comment.user?.login ?? "unknown"}:\n${clip((comment.body ?? "").trim(), MAX_COMMENT_CHARS)}`);
  return [
    `Solve GitHub issue #${issue.number}: ${issue.title}`,
    "",
    ...(labels.length > 0 ? [`Labels: ${labels.join(", ")}`, ""] : []),
    "## Issue",
    "",
    (issue.body ?? "").trim() || "(no description)",
    ...(discussion.length > 0 ? ["", "## Discussion", "", discussion.join("\n\n")] : []),
    "",
    "## Rules",
    "",
    "- Find the cause first, then make the smallest change that solves the issue.",
    "- Add or update a test that fails without the change.",
    "- Run the project's tests before you finish.",
    "- Do not commit. Leave the changes uncommitted in the working tree.",
  ].join("\n");
}

const annotationLine = ({ path, start_line, end_line, annotation_level, title, message }: Annotation): string => {
  const range = start_line === end_line ? `${start_line}` : `${start_line}-${end_line}`;
  const head = title ? `${title}: ` : "";
  return `- ${path}:${range} [${annotation_level}] ${head}${clip(message.trim(), MAX_COMMENT_CHARS)}`;
};

export function ciPrompt(run: WorkflowRun, failures: ReadonlyArray<FailedJob>): string {
  const sections = failures.map(({ job, annotations }) => [
    `### ${job.name}`,
    "",
    annotations.length > 0 ? annotations.map(annotationLine).join("\n") : "(no annotations; read the job log at the link)",
    "",
    job.html_url,
  ].join("\n"));
  return [
    `Fix the failing CI run ${run.id}${run.name ? ` (${run.name})` : ""} on ${run.head_branch ?? run.head_sha}.`,
    "",
    "## Failures",
    "",
    sections.join("\n\n") || "(no failed job found)",
    "",
    "## Rules",
    "",
    "- Reproduce each failure locally before you change code.",
    "- Fix the cause. Do not skip, delete or loosen a test to make it pass.",
    "- Run the failing tests again and the rest of the suite before you finish.",
    "- Do not commit. Leave the changes uncommitted in the working tree.",
  ].join("\n");
}

const FOOTER = "Opened by the OpenCode plugin.";

export interface PrBodyInput {
  readonly issue: number | null;
  readonly summary: string | null;
  readonly files: ReadonlyArray<string>;
  readonly diffStat: string | null;
  readonly verify: string | null;
  readonly costUSD: number | null;
  readonly model: string | null;
  readonly jobId: string;
}

const MAX_BODY_SUMMARY = 4_000;

export function pullRequestBody(input: PrBodyInput): string {
  const facts = [
    ...(input.model ? [`Model: ${input.model}`] : []),
    ...(input.costUSD === null ? [] : [`Cost: $${input.costUSD.toFixed(4)}`]),
    ...(input.verify ? [`Verify: ${input.verify}`] : []),
    `Job: ${input.jobId}`,
  ];
  return [
    ...(input.issue === null ? [] : [`Closes #${input.issue}`, ""]),
    "## Summary",
    "",
    clip((input.summary ?? "").trim() || "(no summary)", MAX_BODY_SUMMARY),
    "",
    `## Files (${input.files.length})`,
    "",
    ...(input.files.length > 0 ? input.files.map((file) => `- ${file}`) : ["- none"]),
    ...(input.diffStat ? ["", "```", input.diffStat.trim(), "```"] : []),
    "",
    facts.join(" · "),
    "",
    FOOTER,
  ].join("\n");
}
