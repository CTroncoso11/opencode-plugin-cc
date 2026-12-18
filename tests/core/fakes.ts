// In-memory test Layers for the Effect core: no server, files or processes.

import { Duration, Effect, Fiber, Layer, Option } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import type { Activity, JobRecord, WorkspaceConfig, WorkspaceState } from "../../plugins/opencode/src/core/domain/job.ts";
import type { InboxItem } from "../../plugins/opencode/src/core/domain/inbox.ts";
import type { BackgroundJob } from "../../plugins/opencode/src/core/domain/progress.ts";
import { CommandFailedError, OpenCodeError, UsageError } from "../../plugins/opencode/src/core/errors.ts";
import { AuditLog } from "../../plugins/opencode/src/core/services/AuditLog.ts";
import { CompanionConfig } from "../../plugins/opencode/src/core/services/CompanionConfig.ts";
import { Inbox } from "../../plugins/opencode/src/core/services/Inbox.ts";
import { Git } from "../../plugins/opencode/src/core/services/Git.ts";
import { JobHealer } from "../../plugins/opencode/src/core/services/JobHealer.ts";
import { OpenCode } from "../../plugins/opencode/src/core/services/OpenCode.ts";
import { Process, type CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";
import { ReviewGate } from "../../plugins/opencode/src/core/services/ReviewGate.ts";
import { StateStore } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { Workspace } from "../../plugins/opencode/src/core/services/Workspace.ts";
import type { InboxReply } from "../../plugins/opencode/src/lib/inbox.ts";
import type { ConnectedClient, SessionMessage } from "../../plugins/opencode/src/lib/opencode-server.ts";
import type { JobData, StateData } from "../../plugins/opencode/src/lib/state.ts";

export const WORKSPACE = "/work/repo";
export const MISSING_DIR = "/work/missing";
export const SETUP_RETRY = Duration.millis(1_500);

export interface World {
  readonly states?: Readonly<Record<string, Partial<WorkspaceState>>>;
  readonly logs?: Readonly<Record<string, ReadonlyArray<string>>>;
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
  /** Process IDs that run the companion script. */
  readonly companionPids?: ReadonlyArray<number>;
  readonly alivePids?: ReadonlyArray<number>;
  /** The client OpenCode.client returns; without one it fails. */
  readonly client?: ConnectedClient;
  /** What every session waits on (Inbox.pending); without it Inbox.pending fails. */
  readonly inbox?: ReadonlyArray<InboxItem>;
}

export interface Recorder {
  readonly healed: Array<{ readonly workspace: string; readonly jobIds: ReadonlyArray<string> | undefined }>;
  readonly configs: Map<string, WorkspaceConfig>;
  readonly gateResets: string[];
  readonly providerCalls: number[];
  readonly backgroundRequests: Array<{ readonly directory: string; readonly sessionIds: ReadonlyArray<string> }>;
  readonly upserts: Array<{ readonly workspace: string; readonly job: JobData }>;
  readonly sessions: string[];
  readonly prompts: Array<{ readonly sessionId: string; readonly text: string }>;
  readonly killed: number[];
  readonly audited: string[];
  readonly inboxReads: Array<{ readonly directory: string; readonly sessionId: string }>;
  readonly inboxReplies: Array<{ readonly sessionId: string; readonly itemId: string; readonly reply: InboxReply }>;
  readonly inboxSaves: Array<{ readonly workspace: string; readonly jobId: string; readonly items: ReadonlyArray<InboxItem>; readonly answered: ReadonlyArray<string> }>;
}

export type TestServices = AuditLog | CompanionConfig | Git | Inbox | JobHealer | OpenCode | Process | ReviewGate | StateStore | Workspace;

const notInTests = (what: string) => Effect.die(`${what} is not available in unit tests`);

export function makeWorld(world: World = {}): { readonly layer: Layer.Layer<TestServices>; readonly recorder: Recorder } {
  const recorder: Recorder = {
    healed: [], configs: new Map(), gateResets: [], providerCalls: [], backgroundRequests: [], upserts: [], sessions: [], prompts: [], killed: [], audited: [],
    inboxReads: [], inboxReplies: [], inboxSaves: [],
  };
  const stateOf = (workspace: string): WorkspaceState => ({
    config: recorder.configs.get(workspace) ?? world.states?.[workspace]?.config ?? {},
    jobs: world.states?.[workspace]?.jobs ?? [],
  });
  const logPath = (workspace: string, jobId: string) => `${workspace}/.state/jobs/${jobId}.log`;
  const entries = () => Object.keys(world.states ?? {}).map((workspace) => ({ workspace, jobs: stateOf(workspace).jobs }));
  const providers = (attempt: number) =>
    typeof world.providers === "function" ? world.providers(attempt) : world.providers ?? Effect.succeed([]);

  const layer = Layer.mergeAll(
    Layer.succeed(AuditLog, {
      recordJob: (_workspace, jobId) => Effect.sync(() => {
        recorder.audited.push(jobId);
        return true;
      }),
      append: () => Effect.succeed(false),
      read: () => Effect.succeed([]),
    }),
    Layer.succeed(Git, {
      root: () => Effect.succeed(Option.none()),
      snapshot: () => Effect.succeed(Option.none()),
      diff: () => Effect.succeed(Option.none()),
      changes: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(CompanionConfig, { claudeSessionId: world.claudeSessionId, setupRetry: SETUP_RETRY }),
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
    }),
    Layer.succeed(OpenCode, {
      serverRunning: world.serverRunning ?? Effect.succeed(false),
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
      createSession: (_client, { title }) => Effect.sync(() => {
        recorder.sessions.push(title);
        return `session-${recorder.sessions.length}`;
      }),
      prompt: (_client, sessionId, text) => Effect.suspend(() => {
        recorder.prompts.push({ sessionId, text });
        return world.prompt?.(sessionId, text) ?? Effect.fail(new OpenCodeError({ message: "no prompts in unit tests" }));
      }),
    }),
    Layer.succeed(Process, {
      which: (name) => Effect.succeed(name === "opencode" ? Option.fromUndefinedOr(world.opencodeBinary) : Option.none()),
      run: () => world.version ?? Effect.succeed({ stdout: "opencode v2.6.3\n", stderr: "", exitCode: 0 }),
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
      listWorkspaces: Effect.sync(entries),
      workspacesWith: (current) => Effect.sync(() => {
        const all = entries();
        const own = all.find((entry) => entry.workspace === current) ?? { workspace: current, jobs: stateOf(current).jobs };
        return [own, ...all.filter((entry) => entry !== own)];
      }),
      setReviewGate: (workspace, enabled) =>
        Effect.sync(() => void recorder.configs.set(workspace, { ...stateOf(workspace).config, reviewGate: enabled })),
      jobLogPath: (workspace, jobId) => Effect.succeed(logPath(workspace, jobId)),
      readLogTail: (_workspace, jobId, lines) => Effect.succeed((world.logs?.[jobId] ?? []).slice(-lines)),
      modify: <A>(workspace: string, f: (state: StateData) => readonly [A, StateData | null]) =>
        Effect.sync(() => f({ config: { ...stateOf(workspace).config }, jobs: stateOf(workspace).jobs.map((job) => ({ ...job })) })[0]),
      upsertJob: (workspace, job) => Effect.sync(() => void recorder.upserts.push({ workspace, job })),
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

export const job = (fields: Partial<JobRecord> & Pick<JobRecord, "id">): JobRecord => fields;
