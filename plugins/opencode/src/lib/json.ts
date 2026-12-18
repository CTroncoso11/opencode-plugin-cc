export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The value if it is a string, else undefined. */
export const stringValue = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A string field of an unknown value, or undefined. */
export function stringField(value: unknown, key: string): string | undefined {
  return isRecord(value) ? stringValue(value[key]) : undefined;
}

/** An object field of an unknown value, or null. */
export function recordField(value: unknown, key: string): JsonRecord | null {
  const field = isRecord(value) ? value[key] : undefined;
  return isRecord(field) ? field : null;
}
