declare const displayAmountBrand: unique symbol;

/**
 * Opaque buyer-facing money value carried by storefront view contracts.
 * Use `formatAmount` for display and `toReportingNumber` only as an explicit
 * searchable numeric escape.
 */
export interface DisplayAmount {
  readonly [displayAmountBrand]: true;
}

type StoredDisplayAmount = {
  readonly amountMinor: number;
  readonly currency: string;
};

const amountValues = new WeakMap<DisplayAmount, StoredDisplayAmount>();
const CURRENCY_CODE = /^[A-Z]{3}$/;

function readAmount(amount: DisplayAmount): StoredDisplayAmount {
  const stored = amountValues.get(amount);
  if (stored) return stored;
  const candidate = amount as unknown as Record<string, unknown>;
  if (
    candidate
    && typeof candidate === "object"
    && typeof candidate.amountMinor === "number"
    && Number.isSafeInteger(candidate.amountMinor)
    && typeof candidate.currency === "string"
    && CURRENCY_CODE.test(candidate.currency)
  ) {
    return { amountMinor: candidate.amountMinor, currency: candidate.currency };
  }
  throw new TypeError("Invalid DisplayAmount value.");
}

/**
 * Constructs an opaque `DisplayAmount` from integer minor units and an ISO currency code.
 */
export function toDisplayAmount(amountMinor: number, currency: string): DisplayAmount {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new TypeError("DisplayAmount requires a safe integer minor-unit amount.");
  }
  const normalizedCurrency = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  if (!CURRENCY_CODE.test(normalizedCurrency)) {
    throw new TypeError("DisplayAmount requires a three-letter ISO currency code.");
  }
  const stored: StoredDisplayAmount = Object.freeze({ amountMinor, currency: normalizedCurrency });
  const token = Object.freeze({ amountMinor, currency: normalizedCurrency }) as unknown as DisplayAmount;
  amountValues.set(token, stored);
  return token;
}

/**
 * Structural schema validator for serialized `DisplayAmount` payloads.
 */
export const displayAmountSchema = Object.freeze({
  parse(input: unknown): DisplayAmount {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Expected a DisplayAmount object.");
    }
    const candidate = input as Record<string, unknown>;
    return toDisplayAmount(candidate.amountMinor as number, candidate.currency as string);
  },
  safeParse(input: unknown): { readonly success: true; readonly data: DisplayAmount } | { readonly success: false; readonly error: TypeError } {
    try {
      return { success: true, data: this.parse(input) };
    } catch (error) {
      return { success: false, error: error instanceof TypeError ? error : new TypeError(String(error)) };
    }
  },
});

function currencyFractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/**
 * Formats an opaque `DisplayAmount` for display using `Intl.NumberFormat`.
 */
export function formatAmount(amount: DisplayAmount, options?: { readonly locale?: string }): string {
  const { amountMinor, currency } = readAmount(amount);
  const locale = options?.locale?.trim() || "en-US";
  try {
    const resolved = new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions();
    const digits = resolved.maximumFractionDigits ?? 2;
    const major = amountMinor / 10 ** digits;
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(major);
  } catch {
    const digits = currencyFractionDigits(currency);
    const sign = amountMinor < 0 ? "-" : "";
    const abs = Math.abs(amountMinor);
    if (digits === 0) return `${sign}${abs} ${currency}`;
    const scale = 10 ** digits;
    return `${sign}${Math.trunc(abs / scale)}.${String(abs % scale).padStart(digits, "0")} ${currency}`;
  }
}

/**
 * Formats an opaque `DisplayAmount` as an unlocalized dot-decimal major-unit string
 * suitable for structured-data `Offer` prices without browser floating-point arithmetic.
 */
export function formatDecimalAmount(amount: DisplayAmount): string {
  const { amountMinor, currency } = readAmount(amount);
  const digits = currencyFractionDigits(currency);
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  if (digits === 0) return `${sign}${abs}`;
  const scale = 10 ** digits;
  return `${sign}${Math.trunc(abs / scale)}.${String(abs % scale).padStart(digits, "0")}`;
}

/**
 * Explicit numeric escape returning integer minor units for reporting or protocol boundaries.
 */
export function toReportingNumber(amount: DisplayAmount): number {
  return readAmount(amount).amountMinor;
}

/**
 * Internal helper returning the normalized ISO currency code of a `DisplayAmount`.
 *
 * @internal
 */
export function displayAmountCurrency(amount: DisplayAmount): string {
  return readAmount(amount).currency;
}
