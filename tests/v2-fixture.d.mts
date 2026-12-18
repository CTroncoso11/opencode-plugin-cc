// Types of v2-fixture.mjs for the TypeScript tests.

import type { IncomingHttpHeaders } from "node:http";
import type { TestContext } from "node:test";
import type { CompanionClient } from "../plugins/opencode/src/lib/opencode-server.ts";
import type { CommandResult } from "../plugins/opencode/src/lib/process.ts";

export declare const authorization: string;

/** A request the fixture received; `body` is the parsed JSON body. */
export interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly headers: IncomingHttpHeaders;
}

export interface FixtureModel {
  readonly id: string;
  readonly modelID: string;
  readonly providerID: string;
  readonly variants: ReadonlyArray<{ readonly id: string }>;
}

export interface Waiting {
  readonly forms: object[];
  readonly permissions: object[];
}

export interface V2Options {
  /** The session outcome; a function gets the number of prompts so far. */
  readonly outcome?: string | ((prompts: number) => string);
  readonly permission?: boolean;
  /** Whether the session is busy; a function gets the number of prompts so far. */
  readonly active?: boolean | ((prompts: number) => boolean);
  readonly stall?: boolean;
  /** The final answer; a function gets the number of prompts so far. */
  readonly text?: string | ((prompts: number) => string);
  readonly status?: ReadonlyArray<object>;
  readonly base?: object | null;
  readonly models?: ReadonlyArray<FixtureModel> | null;
  /** null: the agent list cannot be read. */
  readonly agents?: ReadonlyArray<object> | null;
  /** Called for each prompt; a string rejects it with that message. */
  readonly onPrompt?: (text: string, request: { readonly directory: string | undefined }) => unknown;
  readonly events?: boolean;
  readonly jobs?: ReadonlyArray<object> | null;
  readonly version?: string | null;
  readonly providers?: ReadonlyArray<string> | null;
  readonly providerFailures?: number;
  readonly messages?: ReadonlyArray<object> | null;
  readonly stats?: ((query: Readonly<Record<string, string>>) => unknown) | null;
  readonly projects?: ReadonlyArray<object>;
  readonly snapshotFiles?: ReadonlyArray<string> | null;
  readonly diff?: ReadonlyArray<object>;
  readonly waiting?: Waiting;
}

export interface V2Fixture {
  readonly client: CompanionClient;
  readonly baseUrl: string;
  readonly headers: { readonly authorization: string };
  readonly calls: RecordedCall[];
  readonly sessionID: string;
  readonly now: number;
  /** Send an event to every open /api/event stream. */
  readonly emit: (event: object) => void;
  readonly waiting: Waiting;
}

export declare function serveV2(t: TestContext, options?: V2Options): Promise<V2Fixture>;

export interface ExecOptions {
  readonly cwd?: string;
  readonly input?: string;
}

export interface CliRunner {
  (...args: string[]): Promise<CommandResult>;
  readonly exec: (options: ExecOptions, ...args: string[]) => Promise<CommandResult>;
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
}

export declare function cli(t: TestContext, baseUrl: string, overrides?: Readonly<Record<string, string>>, options?: { readonly git?: boolean }): CliRunner;

export interface StopHookOptions {
  readonly dataDir: string;
  readonly workspace: string;
  readonly input?: object;
  readonly env?: Readonly<Record<string, string>>;
}

export declare function runStopHook(baseUrl: string, options: StopHookOptions): Promise<CommandResult>;
