// The options of the ux pack's subcommands.

import { defineOptions, Flag, Value, type OptionsOf } from "./options.ts";

export const OpenOptions = defineOptions({ print: Flag, json: Flag });
export const SaveRecipeOptions = defineOptions({ global: Flag, force: Flag, json: Flag });
export const DiffOptions = defineOptions({ open: Flag, json: Flag, out: Value });
export const UpdateOptions = defineOptions({ json: Flag, offline: Flag });
export const DashboardOptions = defineOptions({ days: Value, all: Flag, "no-open": Flag, out: Value, json: Flag });
export const SelftestOptions = defineOptions({ json: Flag, "skip-task": Flag, model: Value, "max-wait": Value });

export type DiffFlags = OptionsOf<typeof DiffOptions>;
export type DashboardFlags = OptionsOf<typeof DashboardOptions>;
export type SelftestFlags = OptionsOf<typeof SelftestOptions>;
