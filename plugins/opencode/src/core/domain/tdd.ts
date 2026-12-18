// What the red phase of tdd may change: test files only.

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|__mocks__|specs?|e2e|fixtures)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)test_[^/]+$/i;

/** The paths a unified diff changes. */
export const patchPaths = (patch: string): string[] =>
  [...new Set([...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((match) => (match[1] ?? "").trim()))];

/** The changed paths of a patch that are not test files. */
export const nonTestPaths = (patch: string): string[] => patchPaths(patch).filter((file) => !TEST_PATH.test(file));
