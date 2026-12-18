import { Console, Effect, Layer, Schema } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { PullRequest, pullRequestBody, repoPath, RepoInfo } from "../domain/github.ts";
import { OpenPrOptions } from "../domain/integrations.ts";
import { publishProblems } from "../domain/publish-check.ts";
import { commandFailed, UsageError } from "../errors.ts";
import { positiveInteger } from "../github.ts";
import { markIsolation } from "../isolation.ts";
import { currentJob } from "./status.ts";
import { getJson, GitHub, GitHubLive, requestJson } from "../services/GitHub.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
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

const guardCommit = (
  directory: string,
  workspace: string,
  base: string,
  allow: { readonly protectedPaths: boolean; readonly secrets: boolean },
) =>
  Effect.gen(function* () {
    const { protectedPaths } = yield* (yield* Settings).get(workspace);
    const range = `${base}..HEAD`;
    const files = (yield* git(directory, ["diff", "--name-only", range])).split("\n").map((file) => file.trim()).filter(Boolean);
    const patch = yield* git(directory, ["diff", range]);
    const problems = publishProblems({ files, patch, protectedPaths, allowProtected: allow.protectedPaths, allowSecrets: allow.secrets, workspace });
    if (problems.length > 0) {
      return yield* new UsageError({ message: `Nothing was pushed: ${problems.join("; ")}. The commit stays in the worktree; fix it there and run open-pr again.` });
    }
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
        const located = yield* currentJob(result.jobId, result.workspace);
        const allowProtected = options["allow-protected"] === true || (located.found && located.job.editRules?.allowProtected === true);
        yield* guardCommit(worktree.path, result.workspace, worktree.base, { protectedPaths: allowProtected, secrets: options["allow-secrets"] === true });
        yield* git(worktree.path, ["push", "-u", "origin", worktree.branch]);
        const [existing] = yield* getJson(Schema.Array(PullRequest), `${repoPath(repo)}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${worktree.branch}`)}`);
        const created = existing ?? (yield* requestJson(PullRequest, "POST", `${repoPath(repo)}/pulls`, { title, head: worktree.branch, base, body, draft: opened.draft }));
        yield* markIsolation(result.workspace, worktree.path, { state: "published", pullRequest: created.html_url }).pipe(
          Effect.catch((failure) => Console.error(`The pull request is open (${created.html_url}) but the worktree could not be marked published: ${failure.message}`)),
        );
        return created;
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

export const layer = Layer.mergeAll(agentResultLayer, SettingsLive, GitHubLive.pipe(Layer.provide(ProcessLive)), ProcessLive);
