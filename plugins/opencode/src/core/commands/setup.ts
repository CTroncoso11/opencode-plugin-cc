import { Console, Data, Effect, Layer, Option, Schedule } from "effect";
import { compareServerVersion } from "../../lib/version-check.ts";
import { EXIT } from "../../lib/errors.ts";
import { renderSetup } from "../../lib/render.ts";
import { commandInput } from "../cli.ts";
import { codegraphTip } from "../codegraph-advice.ts";
import { opencodeVersion } from "../installation.ts";
import { SetupOptions } from "../domain/flags.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { printLocalServerHint } from "../local-hint.ts";
import { LocalServersLive } from "../services/LocalServers.ts";
import { ReviewGate, ReviewGateLive } from "../services/ReviewGate.ts";
import { SettingsLive } from "../services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** How long setup waits for the service to answer before it reports it as not running. */
export const SERVER_PROBE_TIMEOUT = "5 seconds";

/** What `setup --json` prints, in this key order. */
export interface SetupStatus {
  readonly installed: boolean;
  readonly version: string | null;
  readonly serverRunning: boolean;
  readonly serverVersion: string | null;
  readonly clientVersion: string | null;
  readonly versionWarning: string | null;
  readonly providers: ReadonlyArray<string>;
  readonly providersError: string | null;
  readonly reviewGate: boolean;
}

interface Providers {
  readonly providers: ReadonlyArray<string>;
  readonly providersError: string | null;
}

/** The first answer listed no providers: the server may still be loading the folder. */
class NoProvidersYet extends Data.TaggedError("NoProvidersYet") {}

const probeServer = Effect.gen(function* () {
  const running = yield* (yield* OpenCode).serverRunning.pipe(Effect.timeoutOption(SERVER_PROBE_TIMEOUT));
  return Option.getOrElse(running, () => false);
});

/**
 * Connect and list the configured providers. A server that is down, still
 * starting, or still loading a new folder (which lists no providers) gets one
 * more try after a short wait; a second failure is reported.
 */
const listProviders = (workspace: string) =>
  Effect.gen(function* () {
    const { setupRetry } = yield* CompanionConfig;
    const opencode = yield* OpenCode;
    let attempt = 0;
    const once = Effect.suspend(() => {
      attempt++;
      return opencode.providers(workspace).pipe(
        Effect.filterOrFail((providers) => providers.length > 0 || attempt > 1, () => new NoProvidersYet()),
      );
    });
    return yield* once.pipe(
      Effect.retry(Schedule.spaced(setupRetry).pipe(Schedule.upTo({ times: 1 }))),
      Effect.map((providers): Providers => ({ providers, providersError: null })),
      Effect.catchTags({
        NoProvidersYet: () => Effect.succeed<Providers>({ providers: [], providersError: null }),
        OpenCodeError: (error) => Effect.succeed<Providers>({ providers: [], providersError: error.message }),
      }),
    );
  });

const NOT_INSTALLED = { installed: false, version: null, serverRunning: false, providers: [], providersError: null } as const;

const installation = (workspace: string) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const binary = yield* (yield* Process).which("opencode");
    if (Option.isNone(binary)) {
      return { ...NOT_INSTALLED, ...compareServerVersion(null) };
    }
    const [version, probed] = yield* Effect.all([opencodeVersion(binary.value), probeServer], { concurrency: 2 });
    const providers = yield* listProviders(workspace);
    const serverRunning = probed || (providers.providersError === null && (yield* probeServer));
    const found = yield* opencode.serverVersion({ anyVersion: !serverRunning });
    return { installed: true, version, serverRunning, ...providers, ...compareServerVersion(Option.getOrNull(found)) };
  });

const reviewGate = (workspace: string, enable: boolean, disable: boolean) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    if (!enable && !disable) return (yield* store.load(workspace)).config.reviewGate ?? false;
    yield* store.setReviewGate(workspace, enable);
    if (enable) yield* (yield* ReviewGate).resetBaseline(workspace);
    return enable;
  });

export const setup = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, SetupOptions);
    const found = yield* installation(workspace);
    const gate = yield* reviewGate(workspace, options["enable-review-gate"] === true, options["disable-review-gate"] === true);
    const status: SetupStatus = {
      installed: found.installed,
      version: found.version,
      serverRunning: found.serverRunning,
      serverVersion: found.serverVersion,
      clientVersion: found.clientVersion,
      versionWarning: found.warning,
      providers: found.providers,
      providersError: found.providersError,
      reviewGate: gate,
    };
    yield* Console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
    if (!options.json) yield* printLocalServerHint(workspace);
    if (!options.json) yield* codegraphTip(workspace).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (tip) => Console.log(tip) })));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(CompanionConfigLive, LocalServersLive, OpenCodeLive, ProcessLive, ReviewGateLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit);
