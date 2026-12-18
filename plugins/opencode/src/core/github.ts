import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { attempt, UsageError } from "./errors.ts";

/** Write a prompt where the caller asked for it (`--out`), creating the folder. */
export const writePromptFile = (file: string, text: string) =>
  attempt(() => {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, `${text}\n`, "utf8");
  });

/** A positive whole number from an argument, named for the error. */
export const positiveInteger = (value: string | undefined, name: string): Effect.Effect<number, UsageError> => {
  const parsed = Number(value);
  return value !== undefined && Number.isInteger(parsed) && parsed > 0
    ? Effect.succeed(parsed)
    : Effect.fail(new UsageError({ message: `${name} needs a positive whole number, not "${value ?? ""}".` }));
};
