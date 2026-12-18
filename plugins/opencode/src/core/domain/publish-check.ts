// What `open-pr` checks on the commit before it pushes: protected paths and secrets.

import { editAllowed, editRulesFor } from "../../lib/path-rules.ts";
import { describeSecretFindings, scanSecrets } from "../../lib/secret-scan.ts";

export interface PublishCheckInput {
  readonly files: ReadonlyArray<string>;
  readonly patch: string;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly allowProtected: boolean;
  readonly allowSecrets: boolean;
  readonly workspace: string;
}

const ADDED = /^\+(?!\+\+)/;

const addedText = (patch: string): string =>
  patch.split("\n").filter((line) => ADDED.test(line)).map((line) => line.slice(1)).join("\n");

/** The reasons the commit must not be pushed; none when it may go. */
export function publishProblems({ files, patch, protectedPaths, allowProtected, allowSecrets, workspace }: PublishCheckInput): ReadonlyArray<string> {
  const { guard } = editRulesFor({ protectedPaths, allowProtected, workspace });
  const guarded = files.filter((file) => !editAllowed(file, guard));
  const findings = allowSecrets ? [] : scanSecrets(addedText(patch));
  return [
    ...(guarded.length > 0 ? [`it changes protected paths: ${guarded.join(", ")} (pass --allow-protected to push them)`] : []),
    ...(findings.length > 0 ? [`it adds text that looks like secrets: ${describeSecretFindings(findings)} (pass --allow-secrets to push them)`] : []),
  ];
}
