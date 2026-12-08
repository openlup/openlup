import { displayAmountCurrency, displayAmountSchema, toDisplayAmount, toReportingNumber, type DisplayAmount } from "./displayAmount.js";

/**
 * Open set of structured quote disclosure kinds (`renewal`, `cancellation`, `returns`, etc.).
 *
 * @experimental
 */
export type QuoteDisclosureKind = "renewal" | "cancellation" | "returns" | (string & {});

/**
 * Open set of server reasons a displayed quote cannot be accepted yet (e.g. `estimate`).
 *
 * @experimental
 */
export type QuoteNotAcceptableReason = "estimate" | (string & {});

/**
 * One required disclosure carried on a `QuoteView`.
 *
 * @experimental
 */
export interface QuoteDisclosure {
  readonly kind: QuoteDisclosureKind;
  readonly summary: string;
  readonly version?: string | null;
  readonly recurringAmount?: DisplayAmount | null;
  readonly cadenceDays?: number | null;
  readonly termsRevision?: string | null;
}

/**
 * Browser-safe quote contract mapped on the server from host quotes.
 * Amounts use opaque `DisplayAmount` values; rails never derive pricing math in the browser.
 *
 * @experimental
 */
export interface QuoteView {
  readonly mode: "one_time" | "subscription" | (string & {});
  readonly currency: string;
  readonly total: DisplayAmount;
  readonly deliveryAmount: DisplayAmount | null;
  readonly recurringTotal: DisplayAmount | null;
  readonly fullyLoadedTotal: DisplayAmount;
  readonly cadenceDays: number | null;
  readonly validUntil: string | null;
  readonly acceptance: string | null;
  readonly termsRevision: string | null;
  readonly notAcceptableReason: QuoteNotAcceptableReason | null;
  readonly disclosures: readonly QuoteDisclosure[];
  readonly derivedAmounts?: Readonly<Record<string, DisplayAmount>>;
  readonly breakdown?: readonly {
    readonly kind: string;
    readonly label?: string;
    readonly amount: DisplayAmount;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?(Z|([+-])(\d{2}):(\d{2}))$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Pure ISO-8601 instant parser returning UTC epoch milliseconds without touching `Date`.
 * Storefront browser modules forbid global `Date` so time comes strictly through injected clocks.
 *
 * @internal
 */
export function parseIsoInstantMs(value: string): number | null {
  const match = ISO_INSTANT_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisText = match[7] ?? "";
  const millis = millisText.length === 0 ? 0 : Number(millisText.padEnd(3, "0"));
  if (month < 1 || month > 12) return null;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1]!;
  if (day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const oh = Number(match[10]);
    const om = Number(match[11]);
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mPrime = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mPrime + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const daysSinceEpoch = era * 146097 + doe - 719468;
  return (((daysSinceEpoch * 24 + hour) * 60 + minute - offsetMinutes) * 60 + second) * 1000 + millis;
}

function nonNegativeAmount(input: unknown, field: string, expectedCurrency: string): DisplayAmount {
  const amount = displayAmountSchema.parse(input);
  if (displayAmountCurrency(amount) !== expectedCurrency) {
    throw new TypeError(`QuoteView.${field} currency must match QuoteView.currency (${expectedCurrency}).`);
  }
  if (toReportingNumber(amount) < 0) {
    throw new TypeError(`QuoteView.${field} must be non-negative.`);
  }
  return amount;
}

function optionalNonNegativeAmount(input: unknown, field: string, expectedCurrency: string): DisplayAmount | null {
  if (input === null || input === undefined) return null;
  return nonNegativeAmount(input, field, expectedCurrency);
}

function parseIsoOrNull(input: unknown, field: string): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "string" || parseIsoInstantMs(input) === null) {
    throw new TypeError(`QuoteView.${field} must be a valid ISO timestamp or null.`);
  }
  return input;
}

function parseDisclosure(input: unknown, expectedCurrency: string): QuoteDisclosure {
  if (!isRecord(input) || !nonEmptyText(input.kind) || !nonEmptyText(input.summary)) {
    throw new TypeError("QuoteView.disclosures entries require kind and summary strings.");
  }
  const version = input.version === undefined || input.version === null
    ? input.version ?? null
    : nonEmptyText(input.version) ? input.version : (() => { throw new TypeError("Invalid disclosure version."); })();
  const cadenceDays = input.cadenceDays === undefined || input.cadenceDays === null
    ? input.cadenceDays ?? null
    : typeof input.cadenceDays === "number" && Number.isSafeInteger(input.cadenceDays) && input.cadenceDays > 0
      ? input.cadenceDays
      : (() => { throw new TypeError("Invalid disclosure cadenceDays."); })();
  const termsRevision = input.termsRevision === undefined || input.termsRevision === null
    ? input.termsRevision ?? null
    : nonEmptyText(input.termsRevision) ? input.termsRevision : (() => { throw new TypeError("Invalid disclosure termsRevision."); })();
  return Object.freeze({
    kind: input.kind,
    summary: input.summary,
    ...(input.version !== undefined ? { version } : {}),
    ...(input.recurringAmount !== undefined
      ? { recurringAmount: optionalNonNegativeAmount(input.recurringAmount, "disclosures[].recurringAmount", expectedCurrency) }
      : {}),
    ...(input.cadenceDays !== undefined ? { cadenceDays } : {}),
    ...(input.termsRevision !== undefined ? { termsRevision } : {}),
  });
}

/**
 * Structural validator for host-mapped `QuoteView` responses.
 *
 * @experimental
 */
export const quoteViewSchema = Object.freeze({
  parse(input: unknown): QuoteView {
    if (!isRecord(input)) throw new TypeError("Expected a QuoteView object.");
    if (!nonEmptyText(input.mode)) throw new TypeError("QuoteView.mode must be a non-empty string.");
    if (!nonEmptyText(input.currency) || !/^[A-Z]{3}$/.test(input.currency.trim().toUpperCase())) {
      throw new TypeError("QuoteView.currency must be a three-letter ISO currency code.");
    }
    const currency = input.currency.trim().toUpperCase();
    const total = nonNegativeAmount(input.total, "total", currency);
    const deliveryAmount = optionalNonNegativeAmount(input.deliveryAmount, "deliveryAmount", currency);
    const recurringTotal = optionalNonNegativeAmount(input.recurringTotal, "recurringTotal", currency);
    const fullyLoadedTotal = nonNegativeAmount(input.fullyLoadedTotal, "fullyLoadedTotal", currency);
    const cadenceDays = input.cadenceDays === null || input.cadenceDays === undefined
      ? null
      : typeof input.cadenceDays === "number" && Number.isSafeInteger(input.cadenceDays) && input.cadenceDays > 0
        ? input.cadenceDays
        : (() => { throw new TypeError("QuoteView.cadenceDays must be a positive integer or null."); })();
    const validUntil = parseIsoOrNull(input.validUntil, "validUntil");
    const acceptance = input.acceptance === null || input.acceptance === undefined
      ? null
      : nonEmptyText(input.acceptance) ? input.acceptance : (() => { throw new TypeError("Invalid QuoteView.acceptance."); })();
    const termsRevision = input.termsRevision === null || input.termsRevision === undefined
      ? null
      : nonEmptyText(input.termsRevision) ? input.termsRevision : (() => { throw new TypeError("Invalid QuoteView.termsRevision."); })();
    const notAcceptableReason = input.notAcceptableReason === null || input.notAcceptableReason === undefined
      ? null
      : nonEmptyText(input.notAcceptableReason) ? input.notAcceptableReason : (() => { throw new TypeError("Invalid QuoteView.notAcceptableReason."); })();
    if (!Array.isArray(input.disclosures)) throw new TypeError("QuoteView.disclosures must be an array.");
    const disclosures = Object.freeze(input.disclosures.map(entry => parseDisclosure(entry, currency)));

    let derivedAmounts: Record<string, DisplayAmount> | undefined;
    if (input.derivedAmounts !== undefined) {
      if (!isRecord(input.derivedAmounts)) throw new TypeError("QuoteView.derivedAmounts must be an object.");
      derivedAmounts = Object.freeze(Object.fromEntries(
        Object.entries(input.derivedAmounts).map(([key, value]) => [key, nonNegativeAmount(value, `derivedAmounts.${key}`, currency)]),
      ));
    }

    let breakdown: QuoteView["breakdown"] | undefined;
    if (input.breakdown !== undefined) {
      if (!Array.isArray(input.breakdown)) throw new TypeError("QuoteView.breakdown must be an array.");
      breakdown = Object.freeze(input.breakdown.map((entry, idx) => {
        if (!isRecord(entry) || !nonEmptyText(entry.kind)) {
          throw new TypeError(`QuoteView.breakdown[${idx}] requires a kind string.`);
        }
        const amount = displayAmountSchema.parse(entry.amount);
        if (displayAmountCurrency(amount) !== currency) {
          throw new TypeError(`QuoteView.breakdown[${idx}].amount currency must match QuoteView.currency (${currency}).`);
        }
        return Object.freeze({
          kind: entry.kind,
          ...(entry.label !== undefined ? { label: String(entry.label) } : {}),
          amount,
          ...(entry.metadata !== undefined && isRecord(entry.metadata) ? { metadata: entry.metadata } : {}),
        });
      }));
    }

    return Object.freeze({
      mode: input.mode,
      currency,
      total,
      deliveryAmount,
      recurringTotal,
      fullyLoadedTotal,
      cadenceDays,
      validUntil,
      acceptance,
      termsRevision,
      notAcceptableReason,
      disclosures,
      ...(derivedAmounts !== undefined ? { derivedAmounts } : {}),
      ...(breakdown !== undefined ? { breakdown } : {}),
    });
  },
  safeParse(input: unknown): { readonly success: true; readonly data: QuoteView } | { readonly success: false; readonly error: TypeError } {
    try {
      return { success: true, data: this.parse(input) };
    } catch (error) {
      return { success: false, error: error instanceof TypeError ? error : new TypeError(String(error)) };
    }
  },
});

/**
 * Server-side projection helper that maps authoritative host quote values into a validated `QuoteView`.
 * Hosts run this before serialization so view derivation stays out of browser code.
 *
 * @experimental
 */
export function projectQuoteView(input: {
  readonly mode: QuoteView["mode"];
  readonly currency: string;
  readonly totalMinor: number;
  readonly deliveryMinor?: number | null;
  readonly recurringTotalMinor?: number | null;
  readonly fullyLoadedTotalMinor?: number;
  readonly cadenceDays?: number | null;
  readonly validUntil?: string | null;
  readonly acceptance?: string | null;
  readonly termsRevision?: string | null;
  readonly notAcceptableReason?: QuoteNotAcceptableReason | null;
  readonly disclosures?: readonly {
    readonly kind: QuoteDisclosureKind;
    readonly summary: string;
    readonly version?: string | null;
    readonly recurringAmountMinor?: number | null;
    readonly cadenceDays?: number | null;
    readonly termsRevision?: string | null;
  }[];
  readonly derivedAmountsMinor?: Readonly<Record<string, number>>;
  readonly breakdown?: readonly {
    readonly kind: string;
    readonly label?: string;
    readonly amountMinor: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
}): QuoteView {
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const total = toDisplayAmount(input.totalMinor, currency);
  const deliveryAmount = input.deliveryMinor === null || input.deliveryMinor === undefined
    ? null
    : toDisplayAmount(input.deliveryMinor, currency);
  const recurringTotal = input.recurringTotalMinor === null || input.recurringTotalMinor === undefined
    ? null
    : toDisplayAmount(input.recurringTotalMinor, currency);
  const fullyLoadedTotal = toDisplayAmount(input.fullyLoadedTotalMinor ?? input.totalMinor, currency);
  const disclosures = (input.disclosures ?? []).map(item => ({
    kind: item.kind,
    summary: item.summary,
    ...(item.version !== undefined ? { version: item.version } : {}),
    ...(item.recurringAmountMinor !== undefined
      ? {
          recurringAmount: item.recurringAmountMinor === null
            ? null
            : toDisplayAmount(item.recurringAmountMinor, currency),
        }
      : {}),
    ...(item.cadenceDays !== undefined ? { cadenceDays: item.cadenceDays } : {}),
    ...(item.termsRevision !== undefined ? { termsRevision: item.termsRevision } : {}),
  }));
  const derivedAmounts = input.derivedAmountsMinor
    ? Object.fromEntries(Object.entries(input.derivedAmountsMinor).map(([k, v]) => [k, toDisplayAmount(v, currency)]))
    : undefined;
  const breakdown = input.breakdown?.map(entry => ({
    kind: entry.kind,
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    amount: toDisplayAmount(entry.amountMinor, currency),
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  }));

  return quoteViewSchema.parse({
    mode: input.mode,
    currency,
    total,
    deliveryAmount,
    recurringTotal,
    fullyLoadedTotal,
    cadenceDays: input.cadenceDays ?? null,
    validUntil: input.validUntil ?? null,
    acceptance: input.acceptance ?? null,
    termsRevision: input.termsRevision ?? null,
    notAcceptableReason: input.notAcceptableReason ?? null,
    disclosures,
    ...(derivedAmounts !== undefined ? { derivedAmounts } : {}),
    ...(breakdown !== undefined ? { breakdown } : {}),
  });
}
