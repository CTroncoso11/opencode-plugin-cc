import { Context, Effect, Layer } from "effect";
import { configuredModel, getConfig, getScopeConfig, setConfigValue, type KeyPath } from "../../lib/config.ts";
import type { JsonRecord } from "../../lib/json.ts";
import type { Config, ConfigScope, ModelChoice } from "../domain/config.ts";
import { fromLegacy, type CompanionFailure } from "../errors.ts";

/** Plugin settings: defaults, then the global values, then a workspace's overrides. */
export class Settings extends Context.Service<Settings, {
  /** The merged settings; without a workspace, defaults plus global values. */
  readonly get: (workspace?: string) => Effect.Effect<Config>;
  /** The values stored in one scope, without defaults. */
  readonly scope: (scope: ConfigScope) => Effect.Effect<JsonRecord>;
  /** Set one setting, or remove it with `undefined`; an invalid value is a UsageError and nothing is saved. */
  readonly set: (scope: ConfigScope, keyPath: KeyPath, value: unknown) => Effect.Effect<JsonRecord, CompanionFailure>;
  /** The model of a command: --model, OPENCODE_PLUGIN_MODEL, commandModels, defaultModel. */
  readonly model: (explicit: string | undefined, options: { readonly workspace?: string; readonly command?: string }) => Effect.Effect<ModelChoice>;
}>()("opencode/Settings") {}

export const SettingsLive = Layer.succeed(Settings, {
  get: (workspace) => Effect.sync(() => getConfig(workspace)),
  scope: (scope) => Effect.sync(() => getScopeConfig(scope)),
  set: (scope, keyPath, value) => Effect.try({ try: () => setConfigValue(scope, keyPath, value), catch: fromLegacy }),
  model: (explicit, options) => Effect.sync(() => configuredModel(explicit, options)),
});
