// Pure 5-field UTC cron expression parser, gap analyzer, and schedule preview generator.

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 86_400;

interface CronMatcher {
  readonly restricted: boolean;
  readonly values: ReadonlySet<number>;
}

export interface ParsedUtcCron {
  readonly expression: string;
  readonly minute: CronMatcher;
  readonly hour: CronMatcher;
  readonly dom: CronMatcher;
  readonly month: CronMatcher;
  readonly dow: CronMatcher;
}

export interface CronIntervalStats {
  readonly minimumIntervalSeconds: number;
  readonly maximumGapSeconds: number;
}

function parseIntegerToken(token: string): number | undefined {
  if (!/^\d+$/.test(token)) return undefined;
  return Number.parseInt(token, 10);
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeSevenToZero: boolean,
  expression: string,
): CronMatcher {
  if (!raw) throw new Error(`store_jobs_cron_invalid:${expression}`);
  const parts = raw.split(",");
  const values = new Set<number>();
  let allWildcard = true;

  for (const part of parts) {
    if (!part) throw new Error(`store_jobs_cron_invalid:${expression}`);
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) throw new Error(`store_jobs_cron_invalid:${expression}`);
    const base = stepSplit[0]!;
    const stepRaw = stepSplit[1];
    let step = 1;
    if (stepRaw !== undefined) {
      const parsedStep = parseIntegerToken(stepRaw);
      if (parsedStep === undefined || parsedStep < 1) {
        throw new Error(`store_jobs_cron_invalid:${expression}`);
      }
      step = parsedStep;
      if (step !== 1) allWildcard = false;
    }

    if (base === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(normalizeSevenToZero && v === 7 ? 0 : v);
      }
      continue;
    }

    allWildcard = false;
    const rangeSplit = base.split("-");
    if (rangeSplit.length > 2) throw new Error(`store_jobs_cron_invalid:${expression}`);
    if (rangeSplit.length === 1) {
      const single = parseIntegerToken(rangeSplit[0]!);
      if (single === undefined || single < min || single > max) {
        throw new Error(`store_jobs_cron_invalid:${expression}`);
      }
      if (stepRaw !== undefined) {
        for (let v = single; v <= max; v += step) {
          values.add(normalizeSevenToZero && v === 7 ? 0 : v);
        }
      } else {
        values.add(normalizeSevenToZero && single === 7 ? 0 : single);
      }
      continue;
    }

    const start = parseIntegerToken(rangeSplit[0]!);
    const end = parseIntegerToken(rangeSplit[1]!);
    if (start === undefined || end === undefined || start < min || end > max || start > end) {
      throw new Error(`store_jobs_cron_invalid:${expression}`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) throw new Error(`store_jobs_cron_invalid:${expression}`);
  return { restricted: !allWildcard, values };
}

/** Parse and validate a standard 5-field UTC crontab expression. */
export function parseUtcCron(expression: string): ParsedUtcCron {
  const normalized = expression.trim().replace(/\s+/g, " ");
  const fields = normalized.split(" ");
  if (fields.length !== 5) throw new Error(`store_jobs_cron_invalid:${expression}`);
  const minute = parseCronField(fields[0]!, 0, 59, false, expression);
  const hour = parseCronField(fields[1]!, 0, 23, false, expression);
  const dom = parseCronField(fields[2]!, 1, 31, false, expression);
  const month = parseCronField(fields[3]!, 1, 12, false, expression);
  const dow = parseCronField(fields[4]!, 0, 7, true, expression);
  return { expression: normalized, minute, hour, dom, month, dow };
}

function matchesDay(cron: ParsedUtcCron, month: number, dayOfMonth: number, dayOfWeek: number): boolean {
  if (!cron.month.values.has(month)) return false;
  if (cron.dom.restricted && cron.dow.restricted) {
    return cron.dom.values.has(dayOfMonth) || cron.dow.values.has(dayOfWeek);
  }
  return cron.dom.values.has(dayOfMonth) && cron.dow.values.has(dayOfWeek);
}

/**
 * Compute deterministic minimum and maximum intervals between consecutive UTC cron firings.
 * Fast-paths pure minute/hour crons and scans one leap year + wrap buffer for complex masks.
 */
export function computeUtcCronStats(cron: ParsedUtcCron): CronIntervalStats {
  const sortedMinutes = [...cron.minute.values].sort((a, b) => a - b);
  const sortedHours = [...cron.hour.values].sort((a, b) => a - b);

  if (!cron.dom.restricted && !cron.month.restricted && !cron.dow.restricted) {
    const dayTicks: number[] = [];
    for (const h of sortedHours) {
      for (const m of sortedMinutes) {
        dayTicks.push(h * 60 + m);
      }
    }
    if (dayTicks.length === 1) {
      return { minimumIntervalSeconds: SECONDS_PER_DAY, maximumGapSeconds: SECONDS_PER_DAY };
    }
    let minMinutes = 1440;
    let maxMinutes = 0;
    for (let i = 1; i < dayTicks.length; i += 1) {
      const diff = dayTicks[i]! - dayTicks[i - 1]!;
      if (diff < minMinutes) minMinutes = diff;
      if (diff > maxMinutes) maxMinutes = diff;
    }
    const wrapDiff = dayTicks[0]! + 1440 - dayTicks[dayTicks.length - 1]!;
    if (wrapDiff < minMinutes) minMinutes = wrapDiff;
    if (wrapDiff > maxMinutes) maxMinutes = wrapDiff;
    return {
      minimumIntervalSeconds: minMinutes * SECONDS_PER_MINUTE,
      maximumGapSeconds: maxMinutes * SECONDS_PER_MINUTE,
    };
  }

  // Scan 8 full leap cycles (2,928 days from 2024-01-01) so both annual Mar-Dec crons and Feb 29 repeat cleanly.
  const startDayMs = Date.UTC(2024, 0, 1, 0, 0, 0, 0);
  let previousMinuteIndex: number | undefined;
  let minMinutes = Number.POSITIVE_INFINITY;
  let maxMinutes = 0;

  for (let day = 0; day < 2928; day += 1) {
    const date = new Date(startDayMs + day * SECONDS_PER_DAY * MS_PER_SECOND);
    const month = date.getUTCMonth() + 1;
    const dom = date.getUTCDate();
    const dow = date.getUTCDay();
    if (!matchesDay(cron, month, dom, dow)) continue;

    for (const h of sortedHours) {
      for (const m of sortedMinutes) {
        const minuteIndex = day * 1440 + h * 60 + m;
        if (previousMinuteIndex !== undefined) {
          const diff = minuteIndex - previousMinuteIndex;
          if (diff < minMinutes) minMinutes = diff;
          if (diff > maxMinutes) maxMinutes = diff;
        }
        previousMinuteIndex = minuteIndex;
      }
    }
  }

  if (previousMinuteIndex === undefined) {
    throw new Error(`store_jobs_cron_never_fires:${cron.expression}`);
  }
  if (!Number.isFinite(minMinutes)) {
    // Only matched once inside the 400-day window (e.g., Feb 29); conservative 4-year cycle upper bound.
    return {
      minimumIntervalSeconds: 4 * 365 * SECONDS_PER_DAY,
      maximumGapSeconds: (4 * 365 + 1) * SECONDS_PER_DAY,
    };
  }
  return {
    minimumIntervalSeconds: minMinutes * SECONDS_PER_MINUTE,
    maximumGapSeconds: maxMinutes * SECONDS_PER_MINUTE,
  };
}

/** Generate upcoming UTC ISO execution instants after `afterMs` honoring pause and min spacing. */
export function projectNextCronRuns(
  cron: ParsedUtcCron,
  options: {
    readonly afterMs: number;
    readonly count: number;
    readonly minSpacingSeconds?: number;
    readonly pausedUntilMs?: number;
  },
): string[] {
  if (options.count <= 0) return [];
  const results: string[] = [];
  const anchorMs = Math.max(options.afterMs, options.pausedUntilMs ?? Number.NEGATIVE_INFINITY);
  const anchorDate = new Date(anchorMs);
  const startDayMs = Date.UTC(
    anchorDate.getUTCFullYear(),
    anchorDate.getUTCMonth(),
    anchorDate.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  const sortedHours = [...cron.hour.values].sort((a, b) => a - b);
  const sortedMinutes = [...cron.minute.values].sort((a, b) => a - b);
  const minSpacingMs = (options.minSpacingSeconds ?? 0) * MS_PER_SECOND;
  let lastAcceptedMs: number | undefined;

  for (let day = 0; day < 2928 && results.length < options.count; day += 1) {
    const dayDate = new Date(startDayMs + day * SECONDS_PER_DAY * MS_PER_SECOND);
    if (!matchesDay(cron, dayDate.getUTCMonth() + 1, dayDate.getUTCDate(), dayDate.getUTCDay())) continue;

    for (const hour of sortedHours) {
      for (const minute of sortedMinutes) {
        const candidateMs = startDayMs + day * SECONDS_PER_DAY * MS_PER_SECOND + hour * SECONDS_PER_HOUR * MS_PER_SECOND + minute * MS_PER_MINUTE;
        if (candidateMs <= options.afterMs) continue;
        if (options.pausedUntilMs !== undefined && candidateMs <= options.pausedUntilMs) continue;
        if (lastAcceptedMs !== undefined && candidateMs - lastAcceptedMs < minSpacingMs) continue;
        results.push(new Date(candidateMs).toISOString());
        lastAcceptedMs = candidateMs;
        if (results.length >= options.count) break;
      }
      if (results.length >= options.count) break;
    }
  }
  return results;
}

/** Format whole-minute cadence seconds as a valid UTC cron when divisible, or `undefined`. */
export function safeCronExpressionFromCadenceSeconds(cadenceSeconds: number): string | undefined {
  if (!Number.isInteger(cadenceSeconds) || cadenceSeconds <= 0 || cadenceSeconds % 60 !== 0) return undefined;
  const minutes = cadenceSeconds / 60;
  if (minutes < 60 && 60 % minutes === 0) return minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    if (hours === 24) return "0 0 * * *";
    if (hours < 24 && 24 % hours === 0) return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
  }
  return undefined;
}
