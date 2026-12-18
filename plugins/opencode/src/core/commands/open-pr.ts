import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { PullRequest, pullRequestBody, repoPath, RepoInfo } from "../domain/github.ts";
import { OpenPrOptions } from "../domain/integrations.ts";
import { commandFailed, UsageError } from "../errors.ts";
import { positiveInteger } from "../github.ts";
import { getJson, GitHub, GitHubLive, requestJson } from "../services/GitHub.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { agentResult, layer as agentResultLayer } from "./agent-result.ts";

/** What `open-pr --json` prints. */
export interface OpenedPr {
  readonly repo: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly draft: boolean;
  readonly dryRun: boolean;
  readonly number: number | null;
  readonly url: string | null;
  readonly body: string;
}

const git = (directory: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run("git", ["-C", directory, ...args]);
    if (result.exitCode !== 0) return yield* commandFailed(`git ${args[0] ?? ""} failed: ${(result.stderr || result.stdout).trim()}`);
    return result.stdout;
  });

const pending = (directory: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* git(directory, ["add", "--", ...files]);
    return (yield* git(directory, ["status", "--porcelain", "--", ...files])).trim() !== "";
  });

const firstLine = (text: string): string => text.trim().split("\n")[0]?.trim() ?? "";

/**
 * Commit the files the isolated job changed (only when something is left to
 * commit, so a retry after a failed push resumes), push the branch and open
 * the pull request with the job report as the body. `--no-push` stops after the commit.
 */
export const openPr = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, OpenPrOptions);
    const ref = positional[0];
    if (!ref) return yield* new UsageError({ message: "open-pr needs a job ID." });
    const issue = options.issue === undefined ? null : yield* positiveInteger(options.issue, "--issue");
    const { result } = yield* agentResult(ref, workspace);
    const { worktree } = result;
    if (!result.ok) return yield* new UsageError({ message: `Job ${result.jobId} is ${result.status}; open a pull request only for a completed job.` });
    if (!worktree || worktree.state !== "pending") {
      return yield* new UsageError({ message: `Job ${result.jobId} has no pending isolated worktree. Run it with --isolate and do not apply or discard it first.` });
    }
    if (result.files.length === 0) return yield* new UsageError({ message: `Job ${result.jobId} changed no file.` });

    const github = yield* GitHub;
    const repo = yield* github.repository(result.workspace, options.repo);
    const title = options.title ?? (firstLine(result.title ?? "") || `OpenCode changes from ${result.jobId}`);
    const base = options.base ?? (yield* getJson(RepoInfo, repoPath(repo))).default_branch;
    const verify = result.verify ? `${result.verify.state} (${result.verify.cmd})` : null;
    const body = pullRequestBody({
      issue, summary: result.summary, files: result.files, diffStat: result.diffStat, verify, costUSD: result.costUSD, model: result.model, jobId: result.jobId,
    });
    const opened: OpenedPr = {
      repo: `${repo.owner}/${repo.repo}`, branch: worktree.branch, base, title, draft: options.draft === true, dryRun: options["dry-run"] === true,
      number: null, url: null, body,
    };
    const publish = !opened.dryRun
      ? Effect.gen(function* () {
        if (yield* pending(worktree.path, result.files)) yield* git(worktree.path, ["commit", "-m", title]);
        if (options["no-push"] === true) return null;
        yield* git(worktree.path, ["push", "-u", "origin", worktree.branch]);
        return yield* requestJson(PullRequest, "POST", `${repoPath(repo)}/pulls`, { title, head: worktree.branch, base, body, draft: opened.draft });
      })
      : Effect.succeed(null);
    const pull = yield* publish;
    const final: OpenedPr = pull ? { ...opened, number: pull.number, url: pull.html_url } : opened;
    yield* Console.log(options.json ? JSON.stringify(final, null, 2) : [
      final.url ? `Opened ${final.url}` : !final.dryRun ? `Committed to ${final.branch}; no pull request opened (--no-push).` : `Dry run: would open a pull request from ${final.branch} to ${final.base}`,
      `Title: ${final.title}`,
    ].join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(agentResultLayer, GitHubLive.pipe(Layer.provide(ProcessLive)), ProcessLive);
