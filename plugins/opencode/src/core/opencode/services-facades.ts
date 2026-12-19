// Promise functions of src/lib that run the OpenCode programs which need the
// services (state, settings, prices). Deleted with core/opencode/facades.ts.

import { Effect, Layer, Option } from "effect";
import type { InboxJobRef } from "../../lib/inbox-state.ts";
import type { SessionJob } from "../../lib/progress.ts";
import type { ModelReference } from "../../lib/opencode-server.ts";
import type { Usage, UsageMessage } from "../../lib/usage.ts";
import { toPromise } from "../promise.ts";
import { InboxWithDeps } from "../services/Inbox.ts";
import { OpenCodeLive } from "../services/OpenCode.ts";
import { PriceCacheLive } from "../services/Pricing.ts";
import { SettingsLive } from "../services/Settings.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { refreshInbox as refreshInboxProgram } from "./inbox-refresh.ts";
import { refreshBackgroundJobs as refreshJobsProgram } from "./job-refresh.ts";
import { pricedUsage, type UsageSource } from "./priced-usage.ts";

export const sessionUsage = <M extends UsageMessage>(
  source: UsageSource<M>,
  sessionId: string,
  sinceMs: number,
  modelRef: string | ModelReference | null | undefined,
  messages: ReadonlyArray<UsageMessage> | null,
  directory: string,
): Promise<Usage | null> =>
  Effect.runPromise(pricedUsage(source, sessionId, sinceMs, modelRef, messages, directory).pipe(
    Effect.provide(Layer.mergeAll(SettingsLive, PriceCacheLive)),
    Effect.map(Option.getOrNull),
  ));

export const refreshBackgroundJobs = (workspace: string, jobs: SessionJob[], options: { readonly persist?: boolean }): Promise<void> =>
  toPromise(refreshJobsProgram(workspace, jobs, options).pipe(Effect.provide(Layer.mergeAll(OpenCodeLive, StateStoreWithLock))));

export const refreshInbox = (workspace: string, job: InboxJobRef | null | undefined): Promise<void> =>
  toPromise(refreshInboxProgram(workspace, job).pipe(Effect.provide(InboxWithDeps)));
