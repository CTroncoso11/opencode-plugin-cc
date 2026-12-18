// The structured verdict of a review: approve or needs-attention, with
// findings at file:line. Two verdicts of the same change are compared to
// warn when reviews disagree. Pure.

import { Schema } from "effect";

export const VERDICTS = ["approve", "needs-attention"] as const;
export const SEVERITIES = ["high", "medium", "low"] as const;

export const Finding = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  severity: Schema.optional(Schema.Literals(SEVERITIES)),
  summary: Schema.String,
});
export type Finding = typeof Finding.Type;

export const Verdict = Schema.Struct({
  verdict: Schema.Literals(VERDICTS),
  findings: Schema.Array(Finding),
});
export type Verdict = typeof Verdict.Type;

/** Appended to a review prompt so the answer ends with a machine-readable verdict. */
export const VERDICT_INSTRUCTIONS = [
  "",
  "End your answer with one fenced code block tagged `verdict` that holds only this JSON:",
  '{"verdict":"approve" or "needs-attention","findings":[{"file":"path/from/repo/root","line":12,"severity":"high" or "medium" or "low","summary":"one sentence"}]}',
  'Use "approve" with an empty findings list when nothing needs attention.',
].join("\n");

/** A review prompt that asks for the verdict block. */
export const withVerdictRequest = (prompt: string): string => `${prompt}${VERDICT_INSTRUCTIONS}`;

const BLOCK = /```(?:verdict|json)[^\S\n]*\n([\s\S]*?)```/gi;
const decodeVerdict = Schema.decodeUnknownOption(Verdict);

/** The last verdict block of a review text, or null when it has none or it is malformed. */
export function parseVerdict(text: string | null | undefined): Verdict | null {
  const blocks = [...String(text ?? "").matchAll(BLOCK)].map((match) => match[1] ?? "").reverse();
  for (const block of blocks) {
    try {
      const decoded = decodeVerdict(JSON.parse(block));
      if (decoded._tag === "Some") return decoded.value;
    } catch {
      continue;
    }
  }
  return null;
}

export const findingKey = ({ file, line }: Finding): string => `${file.replaceAll("\\", "/")}:${line}`;

const NEAR_LINES = 5;

const sameSpot = (a: Finding, b: Finding): boolean =>
  a.file.replaceAll("\\", "/") === b.file.replaceAll("\\", "/") && Math.abs(a.line - b.line) <= NEAR_LINES;

export type DisagreementKind = "verdict" | "findings";

export interface Disagreement {
  readonly kind: DisagreementKind;
  readonly left: string;
  readonly right: string;
  readonly onlyLeft: ReadonlyArray<string>;
  readonly onlyRight: ReadonlyArray<string>;
}

/**
 * How two verdicts of the same change differ: a different verdict, or the
 * same "needs-attention" with findings at places the other review did not
 * flag. Two approvals, or findings that overlap, do not disagree.
 */
export function compareVerdicts(left: Verdict, right: Verdict): Disagreement | null {
  const onlyLeft = left.findings.filter((a) => !right.findings.some((b) => sameSpot(a, b))).map(findingKey);
  const onlyRight = right.findings.filter((b) => !left.findings.some((a) => sameSpot(a, b))).map(findingKey);
  const base = { left: left.verdict, right: right.verdict, onlyLeft, onlyRight };
  if (left.verdict !== right.verdict) return { kind: "verdict", ...base };
  if (left.verdict === "needs-attention" && left.findings.length > 0 && right.findings.length > 0 && onlyLeft.length > 0 && onlyRight.length > 0) {
    return { kind: "findings", ...base };
  }
  return null;
}

export type ReportContext = "review" | "task";

/** The warning for a disagreement, with the command option that settles it. */
export function disagreementWarning(found: Disagreement, context: ReportContext, adversarialRan: boolean): string {
  const what = found.kind === "verdict"
    ? `one says ${found.left}, the other says ${found.right}`
    : `both say needs-attention but flag different places (only first: ${found.onlyLeft.join(", ")}; only second: ${found.onlyRight.join(", ")})`;
  const next = context === "task"
    ? "Re-run the task with --escalate to let a stronger model decide, or run a review with --adversarial."
    : adversarialRan
      ? "Both reviews already ran: have a stronger model check the disputed places with a task run using --escalate, or read both reports before you trust either."
      : "Run the review again with --adversarial so a second model challenges it.";
  return `The reports disagree: ${what}. ${next}`;
}

/** What a review job keeps (`job.verdict`): its verdict, the adversarial one and how they differ. */
export interface VerdictRecord {
  readonly review: Verdict | null;
  readonly adversarial: Verdict | null;
  readonly disagreement: Disagreement | null;
  readonly warning: string | null;
}

/** The verdicts of a review text and, when one ran, its adversarial text; null when neither has one. */
export function verdictRecord(review: string | null | undefined, adversarial: string | null | undefined, warn: boolean): VerdictRecord | null {
  const first = parseVerdict(review);
  const second = parseVerdict(adversarial);
  if (!first && !second) return null;
  const disagreement = first && second ? compareVerdicts(first, second) : null;
  const warning = disagreement && warn ? disagreementWarning(disagreement, "review", adversarial !== undefined && adversarial !== null) : null;
  return { review: first, adversarial: second, disagreement, warning };
}

const ranked = (verdict: Verdict): string => {
  const places = verdict.findings.slice(0, 5).map(findingKey).join(", ");
  const more = verdict.findings.length > 5 ? ", ..." : "";
  return `${verdict.verdict}, ${verdict.findings.length} finding${verdict.findings.length === 1 ? "" : "s"}${places ? ` (${places}${more})` : ""}`;
};

/** The report lines of a verdict record. */
export function verdictLines(record: VerdictRecord): string[] {
  return [
    record.review && `- **Verdict**: ${ranked(record.review)}`,
    record.adversarial && `- **Adversarial Verdict**: ${ranked(record.adversarial)}`,
    record.warning && `- **Warning**: ${record.warning}`,
  ].filter((line): line is string => Boolean(line));
}
