import { z } from "zod";
import type { ManagedDatedPausePreset } from "../contracts/retention.js";
import { MANAGED_DATED_PAUSE_PRESETS } from "./vocabulary.js";

/**
 * @experimental One row of the managed customer_self_service_account_retention RPC.
 * See supabase/migrations/20261202180001_subscription_retention.sql:939–982
 * for the returned columns, nudge flags, and nullable forecast.
 */
export type AccountRetentionFacts = {
  subscription_id: string;
  retention: { nudges: { onSkip: boolean; onReschedule: boolean } };
  pause_resume_preview: Record<ManagedDatedPausePreset, { resumesAt: string; nextCycleAt: string }> | null;
};

// PostgreSQL REL_17_STABLE (src/backend/utils/adt): jsonb.c:754-759 uses
// json.c:400-409 for timestamptz. timestamp.c:1592-1603 encodes infinities.
// datetime.c:4346-4373,4498-4503 emits uppercase T, seconds, and a trailing
// BC marker. numutils.c:1268-1288 pads the year to a minimum of four digits.
// datetime.c:448-513 trims trailing zeros from the six-digit precision
// (src/include/datatype/timestamp.h:92). datetime.c:4189-4220 always emits
// offset minutes in XSD mode, adding offset seconds only when nonzero.
// timestamp.c:1905-1977 and src/timezone/localtime.c:1485-1534 normalize the
// local clock to a day. src/backend/commands/variable.c:349-355 rejects leap zones.
const postgresTimestamp = /^(?<year>\d{4}|[1-9]\d{4,})-(?<month>0[1-9]|1[0-2])-(?<day>0[1-9]|[12]\d|3[01])T(?<hour>[01]\d|2[0-3]):(?<minute>[0-5]\d):(?<second>[0-5]\d)(?:\.\d{0,5}[1-9])?(?<sign>[+-])(?<offsetHour>\d{2}|[1-9]\d{2}):(?<offsetMinute>[0-5]\d)(?::(?<offsetSecond>0[1-9]|[1-5]\d))?(?<bc> BC)?$/u;
const daysByMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

// Gregorian date2j in datetime.c:285-308. The supported years keep the
// arithmetic exact in JavaScript, including when expressed in whole seconds.
function julianDay(year: number, month: number, day: number): number {
  const shiftedYear = year + (month > 2 ? 4800 : 4799);
  const shiftedMonth = month + (month > 2 ? 1 : 13);
  const century = Math.floor(shiftedYear / 100);
  return shiftedYear * 365 - 32167 + Math.floor(shiftedYear / 4) - century
    + Math.floor(century / 4) + Math.floor(7834 * shiftedMonth / 256) + day;
}

function isPostgresTimestamp(value: string): boolean {
  if (value === "infinity" || value === "-infinity") return true;
  const fields = postgresTimestamp.exec(value)?.groups;
  if (!fields) return false;

  const displayYear = Number(fields.year);
  const year = fields.bc ? 1 - displayYear : displayYear;
  // Local time can cross the UTC range boundary into 294277.
  if (displayYear === 0 || year < -4713 || year > 294277) return false;

  const month = Number(fields.month);
  const day = Number(fields.day);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && leapYear ? 29 : daysByMonth[month - 1];
  if (daysInMonth === undefined || day > daysInMonth) return false;

  const offsetSeconds = 3600 * Number(fields.offsetHour) + 60 * Number(fields.offsetMinute)
    + Number(fields.offsetSecond ?? 0);
  const offset = fields.sign === "-" ? -offsetSeconds : offsetSeconds;
  // src/timezone/localtime.c:724-780,1032-1039 permits POSIX offsets up to
  // 168 hours plus an eastward hour of default DST. Zero is always positive.
  if (offset < -168 * 3600 || offset > 169 * 3600 || Object.is(offset, -0)) return false;

  // src/include/datatype/timestamp.h:197-217,237-259 bounds the UTC instant.
  // The cutoffs are whole seconds, so the checked fraction needs no conversion.
  const utcSeconds = julianDay(year, month, day) * 86400 + 3600 * Number(fields.hour)
    + 60 * Number(fields.minute) + Number(fields.second) - offset;
  return utcSeconds >= 0 && utcSeconds < 109203528 * 86400;
}

const instant = z.string().refine(isPostgresTimestamp, "Invalid PostgreSQL timestamptz");
const forecast = z.strictObject({ resumesAt: instant, nextCycleAt: instant });
const accountRetentionFacts = z.strictObject({
  subscription_id: z.guid(),
  retention: z.strictObject({ nudges: z.strictObject({ onSkip: z.boolean(), onReschedule: z.boolean() }) }),
  pause_resume_preview: z.record(z.enum(MANAGED_DATED_PAUSE_PRESETS), forecast).nullable(),
});

/** @experimental Validate a managed retention RPC row and preserve its wire values. */
export function parseAccountRetentionFacts(value: unknown):
  { ok: true; value: AccountRetentionFacts } | { ok: false; error: string } {
  const parsed = accountRetentionFacts.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
}
