import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { attempt, type CompanionFailure } from "./errors.ts";

/** Write a text file, creating its folder; its path. */
export const writeTextFile = (file: string, text: string): Effect.Effect<string, CompanionFailure> =>
  attempt(() => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
    return file;
  });
