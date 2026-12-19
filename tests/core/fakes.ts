// In-memory test Layers for the Effect core: no server, files or processes.

import { Duration, Effect, Fiber, Layer, Option, Stream } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import type { AuditFilter, AuditLine } from "../../plugins/opencode/src/core/domain/audit.ts";
import type { Activity, JobRecord, WorkspaceConfig, WorkspaceState } from "../../plugins/opencode/src/core/domain/job.ts";
import type { InboxItem } from "../../plugins/opencode/src/core/domain/inbox.ts";
import type { BackgroundJob } from "../../plugins/opencode/src/core/domain/progress.ts";
import { CONFIG_DEFAULTS, GLOBAL_SCOPE, type Config, type ModelChoice } from "../../plugins/opencode/src/core/domain/config.ts";
import type { QueueFile } from "../../plugins/opencode/src/core/domain/parallel.ts";
import { emptyUsage } from "../../plugins/opencode/src/lib/usage.ts";
import type { Usage } from "../../plugins/opencode/src/core/domain/usage.ts";
import type { ModelCatalog } from "../../plugins/opencode/src/core/domain/models.ts";
import { CommandFailedError, GitError, OpenCodeError, UsageError, type CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import type {
  ApplyPatchOptions, ApplyResult, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch,
} from "../../plugins/opencode/src/core/domain/worktree.ts";
import { AuditLog } from "../../plugins/opencode/src/core/services/AuditLog.ts";
import { CompanionConfig } from "../../plugins/opencode/src/core/services/CompanionConfig.ts";
import { Inbox } from "../../plugins/opencode/src/core/services/Inbox.ts";
import { Git } from "../../plugins/opencode/src/core/services/Git.ts";
import { JobHealer, type HealEntry } from "../../plugins/opencode/src/core/services/JobHealer.ts";
import { JobPruner, type PruneReport, type PruneRequest } from "../../plugins/opencode/src/core/services/JobPruner.ts";
import { LocalServers } from "../../plugins/opencode/src/core/services/LocalServers.ts";
import { OpenCode, type ServerEvent } from "../../plugins/opencode/src/core/services/OpenCode.ts";
import { Process, type CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";
import { ReviewGate } from "../../plugins/opencode/src/core/services/ReviewGate.ts";
import { Settings } from "../../plugins/opencode/src/core/services/Settings.ts";
import { StateStore } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { Workspace } from "../../plugins/opencode/src/core/services/Workspace.ts";
import type { JsonRecord } from "../../plugins/opencode/src/lib/json.ts";
import { readJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { Worktree } from "../../plugins/opencode/src/core/services/Worktree.ts";
import type { InboxReply } from "../../plugins/opencode/src/lib/inbox.ts";
import type { ConnectedClient, SessionMessage } from "../../plugins/opencode/src/lib/opencode-server.ts";
import type { JobData, StateData } from "../../plugins/opencode/src/lib/state.ts";

export const WORKSPACE = "/work/repo";
export const MISSING_DIR = "/work/missing";
export const SETUP_RETRY = Duration.millis(1_500);

export interface World {
  readonly states?: Readonly<Record<string, Partial<WorkspaceState>>>;
  readonly logs?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** queue.json of each workspace; none by default. */
  readonly queues?: Readonly<Record<string, QueueFile>>;
  readonly opencodeBinary?: string;
  readonly version?: Effect.Effect<CommandResult>;
  readonly serverRunning?: Effect.Effect<boolean>;
  readonly serverVersion?: (anyVersion: boolean) => Effect.Effect<Option.Option<string>>;
  /** Called once per providers request; the attempt number starts at 1. */
  readonly providers?: Effect.Effect<ReadonlyArray<string>, OpenCodeError> | ((attempt: number) => Effect.Effect<ReadonlyArray<string>, OpenCodeError>);
  readonly lastActivity?: (sessionId: string) => Effect.Effect<Option.Option<Activity>>;
  readonly backgroundJobs?: Readonly<Record<string, ReadonlyArray<BackgroundJob>>>;
  readonly claudeSessionId?: string;
  /** The OpenCode answer to every prompt; defaults to a failure. */
  readonly prompt?: (sessionId: string, text: string) => Effect.Effect<SessionMessage, OpenCodeError>;
  /** The usage the session reports at each read; the last one repeats. A failure is a read that fails. Defaults to no usage. */
  readonly usages?: ReadonlyArray<Usage | OpenCodeError>;
  /** The session's event stream; defaults to none. */
  readonly activity?: Stream.Stream<void, OpenCodeError>;
  /** The session's raw server events (OpenCode.sessionEvents); defaults to none. */
  readonly events?: Stream.Stream<ServerEvent, OpenCodeError>;
  /** Called by OpenCode.abortSession; fails to simulate a session that cannot be aborted. */
  readonly abortSession?: Effect.Effect<void, OpenCodeError>;
  /** What the session wrote so far. */
  readonly partialOutput?: string;
  /** Process IDs that run the companion script. */
  readonly companionPids?: ReadonlyArray<number>;
  readonly alivePids?: ReadonlyArray<number>;
  /** The client OpenCode.client returns; without one it fails. */
  readonly client?: ConnectedClient;
  /** Audit log entries; `workspace` names the log each one is in. */
  readonly audit?: ReadonlyArray<AuditLine>;
  /** What OpenCode.models returns; without one it fails. */
  readonly models?: ModelCatalog;
  /** The answer of OpenCode.checkModel; defaults to false (the list could not be read). */
  readonly checkModel?: (model: string) => Effect.Effect<boolean, CompanionFailure>;
  readonly serverUrl?: string;
  /** The merged settings Settings.get returns for every workspace; defaults to CONFIG_DEFAULTS. */
  readonly config?: Config;
  /** The stored values of each scope ("global" or a workspace path). */
  readonly scopes?: Readonly<Record<string, JsonRecord>>;
  /** The model Settings.model returns without an explicit provider/model, by command ("" without one); defaults to the agent's model. */
  readonly modelChoices?: Readonly<Record<string, ModelChoice>>;
  /** Called by Settings.set; fails to reject the value. */
  readonly setSetting?: (scope: string, keyPath: string, value: unknown) => Effect.Effect<void, CompanionFailure>;
  /** The URL OpenCode.endpoint finds. */
  readonly endpoint?: string;
  readonly pluginDataEnv?: string;
  /** Defaults to "linux". */
  readonly platform?: NodeJS.Platform;
  /** Answers Process.run for commands other than `<binary> --version`. */
  readonly run?: (command: string, args: ReadonlyArray<string>) => Effect.Effect<CommandResult>;
  /** Jobs JobHealer.healable reports as stuck. */
  readonly stuckJobIds?: ReadonlyArray<string>;
  /** What JobHealer.healEach does to a job; skipped when undefined. */
  readonly healAction?: (jobId: string, dryRun: boolean) => HealEntry | undefined;
  /** Stored settings by scope (GLOBAL_SCOPE or a workspace path), over CONFIG_DEFAULTS. */
  readonly settings?: Readonly<Record<string, Partial<Config>>>;
  /** What JobPruner.prune reports; defaults to an empty report that keeps every job. */
  readonly prune?: (workspace: string, request: PruneRequest) => PruneReport;
  readonly worktree?: WorktreeWorld;
  /** What every session waits on (Inbox.pending); without it Inbox.pending fails. */
  readonly inbox?: ReadonlyArray<InboxItem>;
  /** Called by OpenCode.createSession before the session is recorded; fails to refuse the session. */
  readonly createSession?: (title: string) => Effect.Effect<void, OpenCodeError>;
}

/** Job worktrees and snapshots as the Worktree service sees them. */
export interface WorktreeWorld {
  /** Worktree folders that exist. */
  readonly folders?: ReadonlyArray<string>;
  /** Branches that exist without their folder. */
  readonly branches?: ReadonlyArray<string>;
  /** What every worktree shows changed; a missing diff fails. */
  readonly diff?: JobWorktreeDiff;
  /** The patch between two snapshots; a missing one fails. */
  readonly patch?: (from: string, to: string, paths?: ReadonlyArray<string>) => SnapshotPatch | undefined;
  /** How a patch applies; by default every file applies. */
  readonly applyPatch?: (change: PatchChange, options: ApplyPatchOptions) => Effect.Effect<ApplyResult>;
  readonly ignored?: ReadonlyArray<string>;
  readonly leftover?: string;
}

export interface Recorder {
  readonly healed: Array<{ readonly workspace: string; readonly jobIds: ReadonlyArray<string> | undefined }>;
  readonly configs: Map<string, WorkspaceConfig>;
  readonly gateResets: string[];
  readonly providerCalls: number[];
  readonly backgroundRequests: Array<{ readonly directory: string; readonly sessionIds: ReadonlyArray<string> }>;
  readonly upserts: Array<{ readonly workspace: string; readonly job: JobData }>;
  readonly sessions: string[];
  readonly prompts: Array<{ readonly sessionId: string; readonly text: string; readonly model: string | undefined }>;
  readonly killed: number[];
  readonly usageReads: number[];
  readonly usageSince: number[];
  readonly aborted: string[];
  readonly audited: string[];
  readonly modelRequests: Array<{ readonly directory: string; readonly all: boolean }>;
  readonly checkedModels: string[];
  readonly settingWrites: Array<{ readonly scope: string; readonly keyPath: string; readonly value: unknown }>;
  readonly appended: Array<{ readonly workspace: string; readonly record: JsonRecord }>;
  readonly healRequests: Array<{ readonly workspace: string; readonly jobIds: ReadonlyArray<string>; readonly dryRun: boolean }>;
  readonly pruned: Array<{ readonly workspace: string; readonly request: PruneRequest }>;
  readonly swept: string[];
  readonly processRuns: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
  /** Every state StateStore.modify wrote, in order. */
  readonly states: Array<{ readonly workspace: string; readonly state: StateData }>;
  readonly patches: Array<{ readonly change: PatchChange; readonly options: ApplyPatchOptions }>;
  readonly patchRequests: Array<{ readonly from: string; readonly to: string; readonly paths: ReadonlyArray<string> | undefined }>;
  readonly discarded: string[];
  readonly pinned: Array<{ readonly jobId: string; readonly objects: SnapshotObjects }>;
  readonly unpinned: Array<ReadonlyArray<string>>;
  readonly ignoreChecks: Array<ReadonlyArray<string>>;
  readonly auditReads: AuditFilter[];
  readonly inboxReads: Array<{ readonly directory: string; readonly sessionId: string }>;
  readonly inboxReplies: Array<{ readonly sessionId: string; readonly itemId: string; readonly reply: InboxReply }>;
  readonly inboxSaves: Array<{ readonly workspace: string; readonly jobId: string; readonly items: ReadonlyArray<InboxItem>; readonly answered: ReadonlyArray<string> }>;
}

export type TestServices =
  | AuditLog | CompanionConfig | Git | Inbox | JobHealer | JobPruner | LocalServers | OpenCode | Process | ReviewGate | Settings | StateStore | Workspace | Worktree;

const AGENT_DEFAULT: ModelChoice = { model: undefined, source: "agent default", profile: null };

const notInTests = (what: string) => Effect.die(`${what} is not available in unit tests`);

export function makeWorld(world: World = {}): { readonly layer: Layer.Layer<TestServices>; readonly recorder: Recorder } {
  const recorder: Recorder = {
    healed: [], configs: new Map(), gateResets: [], providerCalls: [], backgroundRequests: [], upserts: [], sessions: [], prompts: [], killed: [], usageReads: [], usageSince: [], aborted: [], audited: [], appended: [],
    modelRequests: [], checkedModels: [], settingWrites: [], healRequests: [], pruned: [], swept: [], processRuns: [],
    states: [], patches: [], patchRequests: [], discarded: [], pinned: [], unpinned: [], ignoreChecks: [], auditReads: [],
    inboxReads: [], inboxReplies: [], inboxSaves: [],
  };
  const trees = world.worktree ?? {};
  const gitFailure = (message: string) => Effect.fail(new GitError({ message }));
  const stateOf = (workspace: string): WorkspaceState => ({
    config: recorder.configs.get(workspace) ?? world.states?.[workspace]?.config ?? {},
    jobs: world.states?.[workspace]?.jobs ?? [],
  });
  const stateDataOf = (workspace: string): StateData => ({ config: { ...stateOf(workspace).config }, jobs: stateOf(workspace).jobs.map((job) => ({ ...job })) });
  const logPath = (workspace: string, jobId: string) => `${workspace}/.state/jobs/${jobId}.log`;
  const entries = () => Object.keys(world.states ?? {}).map((workspace) => ({ workspace, jobs: stateOf(workspace).jobs }));
  const providers = (attempt: number) =>
    typeof world.providers === "function" ? world.providers(attempt) : world.providers ?? Effect.succeed([]);

  /** A job is audited once, as the real log does with auditedAt. */
  const auditOnce = (jobId: string): boolean => {
    if (recorder.audited.includes(jobId)) return false;
    recorder.audited.push(jobId);
    return true;
  };

  const layer = Layer.mergeAll(
    Layer.succeed(LocalServers, { detect: () => Effect.succeed([]) }),
    Layer.succeed(AuditLog, {
      recordJob: (_workspace, jobId) => Effect.sync(() => auditOnce(jobId)),
      recordJobIn: (_workspace, _state, jobId) => auditOnce(jobId),
      append: (workspace, record) => Effect.sync(() => {
        recorder.appended.push({ workspace, record });
        return true;
      }),
      read: (filter = {}) => Effect.sync(() => {
        recorder.auditReads.push(filter);
        const since = filter.sinceMs ?? 0;
        const until = filter.untilMs ?? Infinity;
        return (world.audit ?? []).filter((entry) => {
          const at = Date.parse(entry.ts);
          return (!filter.workspace || entry.workspace === filter.workspace) && at >= since && at < until;
        });
      }),
    }),
    Layer.succeed(Git, {
      root: () => Effect.succeed(Option.none()),
      snapshot: () => Effect.succeed(Option.none()),
      diff: () => Effect.succeed(Option.none()),
      changes: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(CompanionConfig, {
      claudeSessionId: world.claudeSessionId, setupRetry: SETUP_RETRY, pluginDataEnv: world.pluginDataEnv, platform: world.platform ?? "linux",
    }),
    Layer.succeed(Inbox, {
      pending: (directory, sessionId) => Effect.suspend(() => {
        recorder.inboxReads.push({ directory, sessionId });
        const items = world.inbox;
        if (!items) return Effect.fail(new OpenCodeError({ message: "no OpenCode inbox in unit tests" }));
        return Effect.succeed({
          items,
          send: (itemId: string, reply: InboxReply) => Effect.sync(() => void recorder.inboxReplies.push({ sessionId, itemId, reply })),
        });
      }),
      save: (workspace, jobId, items, answered = []) => Effect.sync(() => {
        recorder.inboxSaves.push({ workspace, jobId, items, answered });
        return true;
      }),
    }),
    Layer.succeed(JobHealer, {
      heal: (workspace, jobIds) => Effect.sync(() => void recorder.healed.push({ workspace, jobIds })),
      healable: (workspace, include) =>
        Effect.succeed(stateOf(workspace).jobs.map(readJob).filter((job) => include(job) && (world.stuckJobIds?.includes(job.id) ?? false))),
      healEach: (workspace, jobs, { dryRun }) => Effect.sync(() => {
        recorder.healRequests.push({ workspace, jobIds: jobs.map((job) => job.id), dryRun });
        return jobs.flatMap(({ id }) => {
          const entry = world.healAction?.(id, dryRun);
          return entry ? [entry] : [];
        });
      }),
    }),
    Layer.succeed(JobPruner, {
      prune: (workspace, request) => Effect.sync(() => {
        recorder.pruned.push({ workspace, request });
        return world.prune?.(workspace, request)
          ?? { workspace, removedJobs: [], removedFiles: 0, freedBytes: 0, keptJobs: stateOf(workspace).jobs.length, dryRun: request.dryRun };
      }),
      sweepSnapshots: (workspace) => Effect.sync(() => void recorder.swept.push(workspace)),
    }),
    Layer.succeed(OpenCode, {
      serverRunning: world.serverRunning ?? Effect.succeed(false),
      endpoint: Effect.succeed(Option.fromUndefinedOr(world.endpoint)),
      serverVersion: ({ anyVersion }) => world.serverVersion?.(anyVersion) ?? Effect.succeed(Option.none()),
      providers: () => Effect.suspend(() => {
        recorder.providerCalls.push(recorder.providerCalls.length + 1);
        return providers(recorder.providerCalls.length);
      }),
      lastActivity: (sessionId) => world.lastActivity?.(sessionId) ?? Effect.succeed(Option.none()),
      backgroundJobs: (directory, sessionIds) => Effect.sync(() => {
        recorder.backgroundRequests.push({ directory, sessionIds });
        return new Map(sessionIds.flatMap((id) => {
          const jobs = world.backgroundJobs?.[id];
          return jobs ? [[id, jobs] as const] : [];
        }));
      }),
      client: () => (world.client ? Effect.succeed(world.client) : Effect.fail(new OpenCodeError({ message: "no client in unit tests" }))),
      createSession: (_client, { title }) => (world.createSession?.(title) ?? Effect.void).pipe(Effect.map(() => {
        recorder.sessions.push(title);
        return `session-${recorder.sessions.length}`;
      })),
      prompt: (_client, sessionId, text, options) => Effect.suspend(() => {
        recorder.prompts.push({ sessionId, text, model: options.model ?? undefined });
        return world.prompt?.(sessionId, text) ?? Effect.fail(new OpenCodeError({ message: "no prompts in unit tests" }));
      }),
      models: (directory, { all }) => Effect.suspend(() => {
        recorder.modelRequests.push({ directory, all });
        return world.models ? Effect.succeed(world.models) : Effect.fail(new OpenCodeError({ message: "no models in unit tests" }));
      }),
      checkModel: (_directory, model) => Effect.suspend(() => {
        recorder.checkedModels.push(model);
        return world.checkModel?.(model) ?? Effect.succeed(false);
      }),
      serverUrl: Effect.succeed(Option.fromUndefinedOr(world.serverUrl)),
      sessionUsage: (_client, _sessionId, sinceMs) => Effect.suspend(() => {
        recorder.usageSince.push(sinceMs);
        const usages = world.usages ?? [emptyUsage()];
        const next = usages[Math.min(recorder.usageReads.length, usages.length - 1)] ?? emptyUsage();
        recorder.usageReads.push(recorder.usageReads.length + 1);
        return next instanceof OpenCodeError ? Effect.fail(next) : Effect.succeed(next);
      }),
      sessionActivity: () => world.activity ?? Stream.empty,
      sessionEvents: () => world.events ?? Stream.empty,
      abortSession: (_client, sessionId) => Effect.suspend(() => {
        recorder.aborted.push(sessionId);
        return world.abortSession ?? Effect.void;
      }),
      partialOutput: () => Effect.succeed(world.partialOutput ?? ""),
    }),
    Layer.succeed(Settings, {
      get: (workspace) => Effect.succeed(world.config ?? {
        ...CONFIG_DEFAULTS, ...world.settings?.[GLOBAL_SCOPE], ...(workspace ? world.settings?.[workspace] : {}),
      }),
      scope: (scope) => Effect.succeed(world.scopes?.[scope] ?? { ...world.settings?.[scope] }),
      set: (scope, keyPath, value) => Effect.gen(function* () {
        const key = typeof keyPath === "string" ? keyPath : keyPath.join(".");
        yield* world.setSetting?.(scope, key, value) ?? Effect.void;
        recorder.settingWrites.push({ scope, keyPath: key, value });
        return {};
      }),
      model: (explicit, { command }) =>
        Effect.succeed(explicit?.includes("/") ? { model: explicit, source: "--model", profile: null } : world.modelChoices?.[command ?? ""] ?? AGENT_DEFAULT),
    }),
    Layer.succeed(Process, {
      which: (name) => Effect.succeed(name === "opencode" ? Option.fromUndefinedOr(world.opencodeBinary) : Option.none()),
      run: (command, args) => {
        recorder.processRuns.push({ command, args });
        if (world.run && args[0] !== "--version") return world.run(command, args);
        return world.version ?? Effect.succeed({ stdout: "opencode v2.6.3\n", stderr: "", exitCode: 0 });
      },
      isAlive: (pid) => Effect.succeed(world.alivePids?.includes(pid) ?? false),
      runsScript: (pid) => Effect.succeed(world.companionPids?.includes(pid) ?? false),
      killTree: (pid) => Effect.sync(() => void recorder.killed.push(pid)),
      spawnOrphan: () => Effect.fail(new CommandFailedError({ message: "no processes in unit tests" })),
      scoped: () => notInTests("Process.scoped"),
    }),
    Layer.succeed(ReviewGate, {
      resetBaseline: (workspace) => Effect.sync(() => void recorder.gateResets.push(workspace)),
    }),
    Layer.succeed(StateStore, {
      load: (workspace) => Effect.sync(() => stateOf(workspace)),
      findJob: (workspace, jobId) => Effect.sync(() => {
        const job = stateOf(workspace).jobs.find((entry) => entry.id === jobId);
        return job ? readJob({ ...job }) : null;
      }),
      read: (workspace) => Effect.sync(() => stateDataOf(workspace)),
      readQueue: (workspace) => Effect.sync(() => structuredClone(world.queues?.[workspace] ?? { items: [], runner: null })),
      listWorkspaces: Effect.sync(entries),
      workspacesWith: (current) => Effect.sync(() => {
        const all = entries();
        const own = all.find((entry) => entry.workspace === current) ?? { workspace: current, jobs: stateOf(current).jobs };
        return [own, ...all.filter((entry) => entry !== own)];
      }),
      setReviewGate: (workspace, enabled) =>
        Effect.sync(() => void recorder.configs.set(workspace, { ...stateOf(workspace).config, reviewGate: enabled })),
      stateRoot: (workspace) => Effect.succeed(`${workspace}/.state`),
      jobLogPath: (workspace, jobId) => Effect.succeed(logPath(workspace, jobId)),
      readLogTail: (_workspace, jobId, lines) => Effect.succeed((world.logs?.[jobId] ?? []).slice(-lines)),
      modify: <A>(workspace: string, f: (state: StateData) => readonly [A, StateData | null]) =>
        Effect.sync(() => {
          const [result, state] = f(stateDataOf(workspace));
          if (state) recorder.states.push({ workspace, state });
          return result;
        }),
      upsertJob: (workspace, job) => Effect.sync(() => void recorder.upserts.push({ workspace, job })),
    }),
    Layer.succeed(Worktree, {
      acquire: () => notInTests("Worktree.acquire"),
      diff: () => (trees.diff ? Effect.succeed(trees.diff) : gitFailure("no worktree diff in this test")),
      apply: () => notInTests("Worktree.apply"),
      discard: (_repo, worktree) => Effect.sync(() => {
        recorder.discarded.push(worktree.path);
        return { leftover: trees.leftover ?? null };
      }),
      present: (worktree) => Effect.succeed(trees.folders?.includes(worktree.path) ?? false),
      exists: (_repo, worktree) =>
        Effect.succeed((trees.folders?.includes(worktree.path) ?? false) || (trees.branches?.includes(worktree.branch) ?? false)),
      patch: (_repo, from, to, paths) => Effect.suspend(() => {
        recorder.patchRequests.push({ from, to, paths });
        const patch = trees.patch?.(from, to, paths);
        return patch ? Effect.succeed(patch) : gitFailure(`Cannot compare ${from} with ${to}.`);
      }),
      applyPatch: (_repo, change, options = {}) => Effect.suspend(() => {
        recorder.patches.push({ change, options });
        return trees.applyPatch?.(change, options) ?? Effect.succeed({ applied: !options.checkOnly, files: change.files, conflicts: [] });
      }),
      pin: (_repo, jobId, objects) => Effect.sync(() => void recorder.pinned.push({ jobId, objects })),
      unpin: (_repo, jobIds) => Effect.sync(() => void recorder.unpinned.push(jobIds)),
      ignored: (_repo, files) => Effect.sync(() => {
        recorder.ignoreChecks.push(files);
        return files.filter((file) => trees.ignored?.includes(file));
      }),
    }),
    Layer.succeed(Workspace, {
      resolve: (cwd) =>
        cwd === MISSING_DIR
          ? Effect.fail(new UsageError({ message: `Workspace directory does not exist: ${cwd}` }))
          : Effect.succeed(cwd ?? WORKSPACE),
    }),
  );
  return { layer, recorder };
}

export interface Captured<A> {
  readonly value: A;
  readonly stdout: ReadonlyArray<string>;
  readonly stderr: ReadonlyArray<string>;
}

const asLines = (entries: ReadonlyArray<unknown>) => entries.map(String);

/**
 * Run a program against test Layers, a TestConsole and a TestClock.
 * `drive` runs beside the program, e.g. to move the TestClock forward.
 */
export function run<A, E>(
  program: Effect.Effect<A, E, TestServices>,
  layer: Layer.Layer<TestServices>,
  drive: Effect.Effect<void> = Effect.void,
): Promise<Captured<A>> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program);
      yield* Effect.yieldNow;
      yield* drive;
      const value = yield* Fiber.join(fiber);
      return {
        value,
        stdout: asLines(yield* TestConsole.logLines),
        stderr: asLines(yield* TestConsole.errorLines),
      };
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))),
  );
}

/** A `drive` that moves the TestClock as fast as the real clock, for a program that waits on a real server. */
export const realTime: Effect.Effect<void> = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10))).pipe(
  Effect.andThen(TestClock.adjust("10 millis")),
  Effect.forever,
  Effect.forkChild,
  Effect.asVoid,
);

export const job = (fields: Partial<JobRecord> & Pick<JobRecord, "id">): JobRecord => fields;
