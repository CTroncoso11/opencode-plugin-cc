const envMs = (name: string, fallback: number): number => Number(process.env[name]) || fallback;

// Read once at load: tests and the fixture set them before the process starts.
export const REQUEST_TIMEOUT_MS = envMs("OPENCODE_REQUEST_TIMEOUT_MS", 1_800_000);
export const PROMPT_TIMEOUT_MS = envMs("OPENCODE_PROMPT_TIMEOUT_MS", 14_400_000);
export const POLL_MS = envMs("OPENCODE_COMPLETION_POLL_MS", 5_000);

export const RESULT_TIMEOUT_MS = 10_000;
export const HEALTH_TIMEOUT_MS = 3_000;
export const INTERRUPT_TIMEOUT_MS = 10_000;
