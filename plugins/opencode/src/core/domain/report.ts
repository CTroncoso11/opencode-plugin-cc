// The report section contract (lib/render.ts): packs add sections to the job
// report without editing the base renderer.

import type { JsonRecord } from "../../lib/json.ts";
import type { Enrichment } from "../../lib/jobs.ts";
import type { FilesChanged, JobRecord } from "./job.ts";

/** A job as the renderers see it: the stored record plus the display values. */
export interface ReportJob extends JobRecord, Enrichment {
  readonly breadcrumb?: string;
  readonly result?: string | null | undefined;
}

/** The job's data file (jobs/<id>.json): what the run returned. */
export interface ResultData extends JsonRecord {
  readonly rendered?: string;
  readonly summary?: string;
  readonly filesChanged?: FilesChanged | null;
  readonly changedFiles?: ReadonlyArray<string>;
}

export type SectionText = string | null | undefined | false;

/**
 * One section of the job report. Sections print in ascending `order`,
 * separated by a blank line; a section that renders null or "" is left out.
 * A section between the header (100) and the output (200) made of
 * `- **Name**: value` lines joins the header's field list. `summary` is what
 * a summary report shows instead of `render`.
 */
export interface ReportSection {
  readonly id: string;
  readonly order: number;
  readonly render: (job: ReportJob, resultData?: ResultData | null) => SectionText;
  readonly summary?: (job: ReportJob, resultData?: ResultData | null) => SectionText;
}

export const REPORT_ORDER = Object.freeze({
  header: 100,
  headerFields: 110,
  beforeOutput: 150,
  output: 200,
  usage: 250,
  changedFiles: 300,
  footer: 350,
});
