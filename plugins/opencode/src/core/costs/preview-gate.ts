// The only piece of the preview that every `task` call loads: it checks the
// two flags and loads the rest on demand.

import { Effect } from "effect";
import type { ExitCode } from "../../lib/errors.ts";
import type { CompanionFailure } from "../errors.ts";
import type { PreviewInput } from "./preview.ts";

/** The exit code of a preview when the run asked for one (`--estimate` or `--dry-run`); null when it did not. */
export const previewRun = (input: PreviewInput): Effect.Effect<ExitCode | null, CompanionFailure> =>
  input.raw["estimate"] === true || input.raw["dry-run"] === true
    ? Effect.flatMap(Effect.promise(() => import("./preview.ts")), ({ preview, layer }) => Effect.provide(preview(input), layer))
    : Effect.succeed(null);
