import { Console, Effect, Layer, Schema } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { Issue, IssueComment, issuePrompt, labelNames, repoPath } from "../domain/github.ts";
import { IssueOptions } from "../domain/integrations.ts";
import { UsageError } from "../errors.ts";
import { positiveInteger, writePromptFile } from "../github.ts";
import { getJson, GitHub, GitHubLive } from "../services/GitHub.ts";
import { ProcessLive } from "../services/Process.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const COMMENT_LIMIT = 30;

/** What `issue --json` prints. */
export interface IssueContext {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
  readonly comments: number;
  readonly promptFile: string | null;
  readonly prompt: string | null;
}

export const issue = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, IssueOptions);
    const number = yield* positiveInteger(positional[0], "issue");
    const github = yield* GitHub;
    const ref = yield* github.repository(workspace, options.repo);
    const found = yield* getJson(Issue, `${repoPath(ref)}/issues/${number}`);
    if (found.pull_request !== undefined) return yield* new UsageError({ message: `#${number} is a pull request, not an issue.` });
    const comments = yield* getJson(Schema.Array(IssueComment), `${repoPath(ref)}/issues/${number}/comments?per_page=${COMMENT_LIMIT}`);
    const prompt = issuePrompt(found, comments);
    if (options.out !== undefined) yield* writePromptFile(options.out, prompt);
    const context: IssueContext = {
      repo: `${ref.owner}/${ref.repo}`,
      number,
      title: found.title,
      url: found.html_url,
      state: found.state,
      labels: labelNames(found),
      comments: comments.length,
      promptFile: options.out ?? null,
      prompt: options.out === undefined ? prompt : null,
    };
    yield* Console.log(options.json ? JSON.stringify(context, null, 2) : [
      `## Issue #${number}: ${found.title}`, "", `- Repository: ${context.repo}`, `- State: ${found.state}`,
      `- Labels: ${context.labels.join(", ") || "none"}`, `- URL: ${found.html_url}`, `- Comments read: ${comments.length}`,
      ...(context.promptFile ? [`- Prompt file: ${context.promptFile}`] : ["", prompt]),
    ].join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(GitHubLive.pipe(Layer.provide(ProcessLive)), WorkspaceOnGit);
