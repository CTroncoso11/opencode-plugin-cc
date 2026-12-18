import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { readManifest, releaseManifestUrl, updateLines, updateStatus, UPDATE_STEPS } from "../domain/update.ts";
import { UpdateOptions } from "../domain/ux-flags.ts";
import { CommandFailedError } from "../errors.ts";
import { installedPlugin } from "../plugin-version.ts";
import { Http, HttpLive } from "../services/Http.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const releaseVersion = (repository: string) =>
  Effect.gen(function* () {
    const manifest = readManifest(yield* (yield* Http).getText(releaseManifestUrl(repository)));
    if (!manifest) return yield* new CommandFailedError({ message: "the release branch has no plugin version" });
    return manifest.version;
  });

export const update = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options } = yield* commandInput(argv, UpdateOptions);
    const installed = yield* installedPlugin;
    const lookup = options.offline === true ? null : yield* Effect.result(releaseVersion(installed.repository));
    const latest = lookup?._tag === "Success" ? lookup.success : null;
    const status = updateStatus(installed.version, latest);
    const checkError = lookup?._tag === "Failure" ? lookup.failure.message : null;
    if (options.json) {
      yield* Console.log(JSON.stringify({ ...status, checkError, steps: UPDATE_STEPS }));
    } else {
      const lines = updateLines(status, installed.repository);
      yield* Console.log((checkError ? [`Could not check the release branch: ${checkError}.`, ...lines] : lines).join("\n"));
    }
    return checkError ? EXIT.FAILED : EXIT.OK;
  });

export const layer = Layer.mergeAll(HttpLive, WorkspaceOnGit);
