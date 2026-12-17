import { Console, Effect, Option } from "effect";
import { renderSetup } from "../../../scripts/lib/render.mjs";
import { EXIT } from "../../lib/errors.ts";
import { commandInput, defineOptions, Flag } from "../cli.ts";
import { OpenCode } from "../services/OpenCode.ts";
import { Process } from "../services/Process.ts";
import { StateStore } from "../services/StateStore.ts";

const OPTIONS = defineOptions({ json: Flag, "enable-review-gate": Flag, "disable-review-gate": Flag });

/** How long setup waits for the service to answer before it reports it as not running. */
export const SERVER_PROBE_TIMEOUT = "5 seconds";

export interface SetupStatus {
  readonly installed: boolean;
  readonly version: string | null;
  readonly serverRunning: boolean;
  readonly providers: ReadonlyArray<string>;
  readonly reviewGate: boolean;
}

const NO_PROVIDERS: ReadonlyArray<string> = [];

const opencodeVersion = (binary: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run(binary, ["--version"]);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  });

const serverRunning = Effect.gen(function* () {
  const running = yield* (yield* OpenCode).serverRunning.pipe(Effect.timeoutOption(SERVER_PROBE_TIMEOUT));
  return Option.getOrElse(running, () => false);
});

const installation = (workspace: string) =>
  Effect.gen(function* () {
    const binary = yield* (yield* Process).which("opencode");
    if (Option.isNone(binary)) return { installed: false, version: null, serverRunning: false, providers: NO_PROVIDERS };
    const [version, running] = yield* Effect.all([opencodeVersion(binary.value), serverRunning], { concurrency: 2 });
    const providers = running
      ? yield* (yield* OpenCode).providers(workspace).pipe(Effect.orElseSucceed(() => NO_PROVIDERS))
      : NO_PROVIDERS;
    return { installed: true, version, serverRunning: running, providers };
  });

const reviewGate = (workspace: string, enable: boolean, disable: boolean) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    if (!enable && !disable) return (yield* store.load(workspace)).config.reviewGate ?? false;
    yield* store.setReviewGate(workspace, enable);
    return enable;
  });

export const setup = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, OPTIONS);
    const status: SetupStatus = {
      ...(yield* installation(workspace)),
      reviewGate: yield* reviewGate(workspace, options["enable-review-gate"] === true, options["disable-review-gate"] === true),
    };
    yield* Console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
    return EXIT.OK;
  });
