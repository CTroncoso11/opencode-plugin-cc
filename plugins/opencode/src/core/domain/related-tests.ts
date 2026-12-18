// --verify-related: narrow a verify command to the tests the changed files
// affect. Pure command building; the plan is chosen in src/core/verify-related.ts.

export const TEST_RUNNERS = ["jest", "vitest", "node", "bun", "pytest", "mocha"] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

export type Scripts = Readonly<Record<string, string>>;

const RUNNER_PATTERNS: ReadonlyArray<readonly [TestRunner, RegExp]> = [
  ["jest", /\bjest\b/],
  ["vitest", /\bvitest\b/],
  ["bun", /^\s*bun\s+test\b/],
  ["node", /\bnode\b[^&|;]*\s--test\b/],
  ["pytest", /\bpytest\b/],
  ["mocha", /\bmocha\b/],
];

/** The test runner a command line runs directly. */
export function runnerOf(command: string): TestRunner | null {
  return RUNNER_PATTERNS.find(([, pattern]) => pattern.test(command))?.[0] ?? null;
}

const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;
type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export interface ScriptCall {
  readonly manager: PackageManager;
  readonly name: string;
  readonly body: string;
}

const SCRIPT_CALL = /^\s*(npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)\s*$/;
const isManager = (value: string | undefined): value is PackageManager => PACKAGE_MANAGERS.some((manager) => manager === value);

/** A package-manager script call such as `npm test` or `pnpm run test:unit`, with the script's body. */
export function scriptCall(command: string, scripts: Scripts): ScriptCall | null {
  if (/^\s*bun\s+test\b/.test(command)) return null;
  const match = SCRIPT_CALL.exec(command);
  const manager = match?.[1];
  const name = match?.[2];
  if (!isManager(manager) || !name) return null;
  const body = scripts[name];
  return body === undefined ? null : { manager, name, body };
}

const BARE_PATH = /^[\w./:@+-]+$/;
const QUOTABLE_PATH = /^[\p{L}\p{N}_./:@+\-, =~#[\]{}]+$/u;

/**
 * Quote a path for sh and cmd.exe alike; plain paths stay bare. Null for a path with characters a
 * double-quoted shell word still expands (`$`, backtick, `%`, `!`, quotes, backslash, ...).
 */
export const quotePath = (file: string): string | null => {
  if (BARE_PATH.test(file)) return file;
  return QUOTABLE_PATH.test(file) ? `"${file}"` : null;
};

const joinFiles = (files: ReadonlyArray<string>): string | null => {
  const quoted = files.map(quotePath);
  return quoted.every((file): file is string => file !== null) ? quoted.join(" ") : null;
};

const PATH_ARG = /^(?:["']?[^-\s][^\s]*[/*][^\s]*|[^-\s][^\s]*\.(?:[cm]?[jt]sx?))["']?$/;

/** A `node --test` command without its own test paths or globs. */
export function withoutTestPaths(command: string): string {
  return command.split(/\s+/).filter((word, index) => index === 0 || !PATH_ARG.test(word)).join(" ");
}

const preScript = (call: ScriptCall, scripts: Scripts): string =>
  scripts[`pre${call.name}`] === undefined ? "" : `${call.manager} run pre${call.name} && `;

/** The verify command limited to `tests`; null when the command's runner cannot take test files. */
export function withTestFiles(command: string, scripts: Scripts, tests: ReadonlyArray<string>): string | null {
  const files = tests.length === 0 ? null : joinFiles(tests);
  if (files === null) return null;
  const call = scriptCall(command, scripts);
  const runner = runnerOf(call ? call.body : command);
  if (runner === null) return null;
  if (runner === "node") {
    const base = withoutTestPaths(call ? call.body : command);
    return `${call ? preScript(call, scripts) : ""}${base} ${files}`;
  }
  return call ? `${command} -- ${files}` : `${command} ${files}`;
}

const EXEC: Readonly<Record<PackageManager, string>> = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" };

/** The runner's own related-tests option for the changed files (jest, vitest); null for other runners. */
export function relatedOption(command: string, scripts: Scripts, changed: ReadonlyArray<string>): string | null {
  const files = changed.length === 0 ? null : joinFiles(changed);
  if (files === null) return null;
  const call = scriptCall(command, scripts);
  const runner = runnerOf(call ? call.body : command);
  if (runner === "jest") return call ? `${command} -- --findRelatedTests ${files}` : `${command} --findRelatedTests ${files}`;
  if (runner !== "vitest") return null;
  if (call) return `${preScript(call, scripts)}${EXEC[call.manager]} vitest related --run ${files}`;
  const direct = /^(.*\bvitest)(?:\s+run)?(?:\s+(-.*))?\s*$/.exec(command);
  if (!direct) return null;
  return `${direct[1]} related --run ${files}${direct[2] ? ` ${direct[2]}` : ""}`;
}

export const RELATED_REASONS = ["codegraph", "runner", "full"] as const;
export type RelatedReason = (typeof RELATED_REASONS)[number];

export interface RelatedPlan {
  readonly command: string;
  readonly reason: RelatedReason;
  readonly detail: string;
}

export const fullPlan = (command: string, detail: string): RelatedPlan => ({ command, reason: "full", detail });
