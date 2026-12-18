// Local calendar days: daily budgets and spend reports count by the user's clock.

/** Local midnight of the day that holds `now`, in epoch ms. */
export function startOfDay(now: number = Date.now()): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** YYYY-MM-DD in local time. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface DayRange {
  readonly date: string;
  readonly from: number;
  readonly to: number;
}

/** Local calendar days from `fromMs` (local midnight) up to `toMs`. */
export function dayRanges(fromMs: number, toMs: number): DayRange[] {
  const days: DayRange[] = [];
  for (let start = fromMs; start < toMs;) {
    const d = new Date(start);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    days.push({ date: localDate(start), from: start, to: Math.min(next, toMs) });
    start = next;
  }
  return days;
}
