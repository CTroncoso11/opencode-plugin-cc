// The structured verdict of a review: approve or needs-attention, with
// findings at file:line. Two verdicts of the same change are compared to
// warn when reviews disagree. Pure.

import { Option, Schema } from "effect";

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

/** The second message of a review session whose answer had no valid verdict block. */
export const VERDICT_FOLLOW_UP = withVerdictRequest(
  "Your review did not end with a valid verdict block. Do not review again and do not run tools: turn the findings of the review you just gave into the verdict.",
);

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

export const DISAGREEMENT_KINDS = ["verdict", "findings"] as const;

export const Disagreement = Schema.Struct({
  kind: Schema.Literals(DISAGREEMENT_KINDS),
  left: Schema.String,
  right: Schema.String,
  onlyLeft: Schema.Array(Schema.String),
  onlyRight: Schema.Array(Schema.String),
});
export type Disagreement = typeof Disagreement.Type;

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
export const VerdictRecord = Schema.Struct({
  review: Schema.NullOr(Verdict),
  adversarial: Schema.NullOr(Verdict),
  disagreement: Schema.optional(Schema.NullOr(Disagreement)),
  warning: Schema.optional(Schema.NullOr(Schema.String)),
});
export type VerdictRecord = typeof VerdictRecord.Type;

const decodeRecord = Schema.decodeUnknownOption(VerdictRecord);

/** A stored verdict record; null when there is none or it does not decode. */
export const verdictRecordOf = (value: unknown): VerdictRecord | null => Option.getOrNull(decodeRecord(value));

const missing = (which: string): string => `The ${which} gave no valid verdict, also when asked for it again: read its text.`;

/**
 * The record of a review's verdict and, when one ran, its adversarial verdict
 * (undefined: none ran). `warn` turns the disagreement warning on; a verdict
 * the model did not give is always named.
 */
export function verdictRecord(review: Verdict | null, adversarial: Verdict | null | undefined, warn: boolean): VerdictRecord {
  const disagreement = review && adversarial ? compareVerdicts(review, adversarial) : null;
  const warnings = [
    !review && missing("review"),
    adversarial === null && missing("adversarial review"),
    disagreement && warn && disagreementWarning(disagreement, "review", true),
  ].filter(Boolean);
  return { review, adversarial: adversarial ?? null, disagreement, warning: warnings.join(" ") || null };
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
