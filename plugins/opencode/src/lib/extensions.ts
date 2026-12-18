// Packs that add report sections, job hooks or options, in
// src/lib/<folder>/*.ts. The bundle needs static imports, so a new pack file gets
// a line here, report sections first, then job hooks, each folder by file
// name; tests/extensions.test.ts checks the list against the folders.

export const EXTENSIONS: Readonly<Record<string, () => Promise<unknown>>> = {
  "report-sections/control.ts": () => import("./report-sections/control.ts"),
  "report-sections/cost-limits.ts": () => import("./report-sections/cost-limits.ts"),
  "report-sections/flows-parallel.ts": () => import("./report-sections/flows-parallel.ts"),
  "report-sections/flows-verify.ts": () => import("./report-sections/flows-verify.ts"),
  "report-sections/interactive.ts": () => import("./report-sections/interactive.ts"),
  "report-sections/model-routing.ts": () => import("./report-sections/model-routing.ts"),
  "report-sections/prompt.ts": () => import("./report-sections/prompt.ts"),
  "report-sections/review.ts": () => import("./report-sections/review.ts"),
  "report-sections/routing.ts": () => import("./report-sections/routing.ts"),
  "report-sections/runtime.ts": () => import("./report-sections/runtime.ts"),
  "report-sections/safety.ts": () => import("./report-sections/safety.ts"),
  "report-sections/ux.ts": () => import("./report-sections/ux.ts"),
  "job-hooks/approval-rules.ts": () => import("./job-hooks/approval-rules.ts"),
  "job-hooks/claude-efficiency.ts": () => import("./job-hooks/claude-efficiency.ts"),
  "job-hooks/control.ts": () => import("./job-hooks/control.ts"),
  "job-hooks/cost-limits.ts": () => import("./job-hooks/cost-limits.ts"),
  "job-hooks/costs.ts": () => import("./job-hooks/costs.ts"),
  "job-hooks/flows-verify.ts": () => import("./job-hooks/flows-verify.ts"),
  "job-hooks/interactive.ts": () => import("./job-hooks/interactive.ts"),
  "job-hooks/model-routing.ts": () => import("./job-hooks/model-routing.ts"),
  "job-hooks/prompt.ts": () => import("./job-hooks/prompt.ts"),
  "job-hooks/remote-notify.ts": () => import("./job-hooks/remote-notify.ts"),
  "job-hooks/routing.ts": () => import("./job-hooks/routing.ts"),
  "job-hooks/runtime.ts": () => import("./job-hooks/runtime.ts"),
  "job-hooks/safety.ts": () => import("./job-hooks/safety.ts"),
  "job-hooks/ux.ts": () => import("./job-hooks/ux.ts"),
  "job-hooks/wire.ts": () => import("./job-hooks/wire.ts"),
};

let loaded: Promise<void> | undefined;

/** Load the extension modules once, in the order of EXTENSIONS. */
export function loadExtensions(): Promise<void> {
  loaded ??= (async () => {
    for (const load of Object.values(EXTENSIONS)) await load();
  })();
  return loaded;
}
