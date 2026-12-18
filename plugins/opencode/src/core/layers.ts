// Every live Layer. A command provides only the services it uses (see
// commands/*.ts), so its lazily loaded chunk carries only their code; this
// module is for programs that need them all.

import { Layer } from "effect";
import { AuditLogLive } from "./services/AuditLog.ts";
import { CompanionConfigLive } from "./services/CompanionConfig.ts";
import { FileLockLive } from "./services/FileLock.ts";
import { GitLive } from "./services/Git.ts";
import { InboxWithDeps } from "./services/Inbox.ts";
import { JobHealerLive } from "./services/JobHealer.ts";
import { JobPrunerLive } from "./services/JobPruner.ts";
import { NotifierLive } from "./services/Notifier.ts";
import { OpenCodeLive } from "./services/OpenCode.ts";
import { ProcessLive } from "./services/Process.ts";
import { ReviewGateLive } from "./services/ReviewGate.ts";
import { SettingsLive } from "./services/Settings.ts";
import { StateStoreWithLock } from "./services/StateStore.ts";
import { WorkspaceOnGit } from "./services/Workspace.ts";
import { WorktreeLive } from "./services/Worktree.ts";

/** Every service of a companion process, backed by the real system. */
export const CompanionLive = Layer.mergeAll(
  AuditLogLive, CompanionConfigLive, FileLockLive, GitLive, InboxWithDeps, JobHealerLive, JobPrunerLive, NotifierLive, OpenCodeLive, ProcessLive,
  ReviewGateLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit, WorktreeLive,
);
