// The prompt templates in prompts/.

import fs from "node:fs";
import path from "node:path";
import { pluginRoot } from "./plugin-paths.ts";

/** A file in prompts/ with its `{{KEY}}` placeholders filled in; `$` in a value stays literal. */
export function fillTemplate(name: string, values: Readonly<Record<string, string>>): string {
  const template = fs.readFileSync(path.join(pluginRoot(), "prompts", name), "utf8").replace(/\r\n/g, "\n");
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, () => value), template);
}
