import { Console, Effect, Layer, Schema } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import {
  Annotation, ciPrompt, isFailedConclusion, RunJobs, repoPath, WorkflowRun, WorkflowRuns, type FailedJob, type RepoRef,
} from "../domain/github.ts";
import { FixCiOptions } from "../domain/integrations.ts";
import { NotFoundError, UsageError } from "../errors.ts";
import { positiveInteger, writePromptFile } from "../github.ts";
import { getJson, GitHub, GitHubLive } from "../services/GitHub.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const ANNOTATION_LIMIT = 50;
const JOB_CONCURRENCY = 4;

/** What `fix-ci --json` prints. */
export interface CiContext {
  readonly repo: string;
  readonly run: { readonly id: number; readonly name: string | null; readonly url: string; readonly branch: string | null; readonly sha: string };
  readonly failedJobs: ReadonlyArray<{ readonly name: string; readonly url: string; readonly annotations: number }>;
  readonly promptFile: string | null;
  readonly prompt: string | null;
}

const currentBranch = (workspace: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run("git", ["-C", workspace, "rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = result.stdout.trim();
    if (result.exitCode !== 0 || branch === "" || branch === "HEAD") {
      return yield* new UsageError({ message: "No branch checked out. Pass --branch <name> or --run <id>." });
    }
    return branch;
  });

const findRun = (ref: RepoRef, workspace: string, runId: string | undefined, branchName: string | undefined) =>
  Effect.gen(function* () {
    if (runId !== undefined) {
      return yield* getJson(WorkflowRun, `${repoPath(ref)}/actions/runs/${yield* positiveInteger(runId, "--run")}`);
    }
    const branch = branchName ?? (yield* currentBranch(workspace));
    const { workflow_runs: runs } = yield* getJson(
      WorkflowRuns, `${repoPath(ref)}/actions/runs?status=failure&branch=${encodeURIComponent(branch)}&per_page=1`,
    );
    const [latest] = runs;
    if (!latest) return yield* new NotFoundError({ message: `No failed CI run on branch ${branch}.` });
    return latest;
  });

const failedJobsOf = (ref: RepoRef, run: WorkflowRun) =>
  Effect.gen(function* () {
    const { jobs } = yield* getJson(RunJobs, `${repoPath(ref)}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
    return yield* Effect.forEach(
      jobs.filter((job) => isFailedConclusion(job.conclusion)),
      (job) => Effect.map(
        getJson(Schema.Array(Annotation), `${repoPath(ref)}/check-runs/${job.id}/annotations?per_page=${ANNOTATION_LIMIT}`),
        (annotations): FailedJob => ({ job, annotations: annotations.filter((annotation) => annotation.annotation_level !== "notice") }),
      ),
      { concurrency: JOB_CONCURRENCY },
    );
  });

export const fixCi = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, FixCiOptions);
    const ref = yield* (yield* GitHub).repository(workspace, options.repo);
    const run = yield* findRun(ref, workspace, options.run, options.branch);
    const failures = yield* failedJobsOf(ref, run);
    if (failures.length === 0) return yield* new NotFoundError({ message: `Run ${run.id} has no failed job (conclusion: ${run.conclusion ?? "none"}).` });
    const prompt = ciPrompt(run, failures);
    if (options.out !== undefined) yield* writePromptFile(options.out, prompt);
    const context: CiContext = {
      repo: `${ref.owner}/${ref.repo}`,
      run: { id: run.id, name: run.name ?? null, url: run.html_url, branch: run.head_branch ?? null, sha: run.head_sha },
      failedJobs: failures.map(({ job, annotations }) => ({ name: job.name, url: job.html_url, annotations: annotations.length })),
      promptFile: options.out ?? null,
      prompt: options.out === undefined ? prompt : null,
    };
    yield* Console.log(options.json ? JSON.stringify(context, null, 2) : [
      `## CI run ${run.id}${run.name ? `: ${run.name}` : ""}`, "", `- Repository: ${context.repo}`, `- Branch: ${run.head_branch ?? "unknown"}`,
      `- URL: ${run.html_url}`,
      ...context.failedJobs.map((job) => `- Failed job: ${job.name} (${job.annotations} annotation(s))`),
      ...(context.promptFile ? [`- Prompt file: ${context.promptFile}`] : ["", prompt]),
    ].join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(GitHubLive.pipe(Layer.provide(ProcessLive)), ProcessLive, WorkspaceOnGit);
