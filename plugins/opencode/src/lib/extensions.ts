// Packs that add report sections, job hooks or options. JavaScript packs live
// in scripts/lib/<folder>/*.mjs, migrated ones in src/lib/<folder>/*.ts; both
// load the same way. The bundle needs static imports, so a new pack file gets
// a line here, report sections first, then job hooks, each folder by file
// name; tests/extensions.test.ts checks the list against the folders.

export const EXTENSIONS: Readonly<Record<string, () => Promise<unknown>>> = {
  "report-sections/cost-limits.mjs": () => import("../../scripts/lib/report-sections/cost-limits.mjs"),
  "report-sections/flows-parallel.mjs": () => import("../../scripts/lib/report-sections/flows-parallel.mjs"),
  "report-sections/flows-verify.mjs": () => import("../../scripts/lib/report-sections/flows-verify.mjs"),
  "report-sections/interactive.mjs": () => import("../../scripts/lib/report-sections/interactive.mjs"),
  "report-sections/model-routing.mjs": () => import("../../scripts/lib/report-sections/model-routing.mjs"),
  "report-sections/model-routing.ts": () => import("./report-sections/model-routing.ts"),
  "report-sections/review.mjs": () => import("../../scripts/lib/report-sections/review.mjs"),
  "report-sections/runtime.mjs": () => import("../../scripts/lib/report-sections/runtime.mjs"),
  "report-sections/safety.mjs": () => import("../../scripts/lib/report-sections/safety.mjs"),
  "report-sections/ux.mjs": () => import("../../scripts/lib/report-sections/ux.mjs"),
  "job-hooks/claude-efficiency.mjs": () => import("../../scripts/lib/job-hooks/claude-efficiency.mjs"),
  "job-hooks/cost-limits.mjs": () => import("../../scripts/lib/job-hooks/cost-limits.mjs"),
  "job-hooks/flows-verify.mjs": () => import("../../scripts/lib/job-hooks/flows-verify.mjs"),
  "job-hooks/interactive.mjs": () => import("../../scripts/lib/job-hooks/interactive.mjs"),
  "job-hooks/model-routing.mjs": () => import("../../scripts/lib/job-hooks/model-routing.mjs"),
  "job-hooks/model-routing.ts": () => import("./job-hooks/model-routing.ts"),
  "job-hooks/runtime.mjs": () => import("../../scripts/lib/job-hooks/runtime.mjs"),
  "job-hooks/safety.mjs": () => import("../../scripts/lib/job-hooks/safety.mjs"),
  "job-hooks/ux.mjs": () => import("../../scripts/lib/job-hooks/ux.mjs"),
};

let loaded: Promise<void> | undefined;

/** Load the extension modules once, in the order of EXTENSIONS. */
export function loadExtensions(): Promise<void> {
  loaded ??= (async () => {
    for (const load of Object.values(EXTENSIONS)) await load();
  })();
  return loaded;
}
