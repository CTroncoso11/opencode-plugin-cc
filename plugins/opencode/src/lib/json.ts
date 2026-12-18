export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The value if it is a string, else undefined. */
export const stringValue = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The value if it is a number, else undefined. */
export const numberValue = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** A string field of an unknown value, or undefined. */
export function stringField(value: unknown, key: string): string | undefined {
  return isRecord(value) ? stringValue(value[key]) : undefined;
}

/** An object field of an unknown value, or undefined. */
export function recordField(value: unknown, key: string): JsonRecord | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return isRecord(field) ? field : undefined;
}

/** The value when it is a record, or an empty record. */
export const recordOf = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

export const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

export const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
