// Fail early, with the version to update to, when the running OpenCode
// server is too old for an API a command needs (src/lib/capabilities.ts).

import { Effect, Option } from "effect";
import { capability, capabilityGap } from "../lib/capabilities.ts";
import { CapabilityMissingError } from "./errors.ts";
import { OpenCode } from "./services/OpenCode.ts";

/** Succeeds when the server has every named API or its version is unknown; else CapabilityMissingError for the first it lacks. */
export const requireCapability = (...names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const version = Option.getOrNull(yield* (yield* OpenCode).serverVersion({ anyVersion: true }));
    for (const name of names) {
      const gap = capabilityGap(name, version);
      if (gap !== null) return yield* new CapabilityMissingError({ message: gap, capability: name, minVersion: capability(name)?.minVersion ?? "" });
    }
  });
