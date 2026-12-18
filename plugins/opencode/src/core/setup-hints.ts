// The text-only notes of `setup`, loaded on demand so `setup --json` stays lean.

import { Console, Effect, Option } from "effect";
import { codegraphTip } from "./codegraph-advice.ts";
import { printLocalServerHint } from "./local-hint.ts";
import { LocalServersLive } from "./services/LocalServers.ts";
import { SettingsLive } from "./services/Settings.ts";

export const printSetupHints = (workspace: string) =>
  Effect.gen(function* () {
    yield* printLocalServerHint(workspace).pipe(Effect.provide(LocalServersLive));
    const tip = yield* codegraphTip(workspace);
    if (Option.isSome(tip)) yield* Console.log(tip.value);
  }).pipe(Effect.provide(SettingsLive));
