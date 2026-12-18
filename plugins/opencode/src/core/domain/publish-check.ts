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

/** The added lines of a patch; lines between `diff --git` and the first hunk are file headers. */
const addedText = (patch: string): string => {
  const added: string[] = [];
  let header = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) header = true;
    else if (header && line.startsWith("@@")) header = false;
    else if (!header && line.startsWith("+")) added.push(line.slice(1));
  }
  return added.join("\n");
};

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
