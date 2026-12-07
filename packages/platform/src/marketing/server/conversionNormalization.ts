import { createHash } from "node:crypto";
import type {
  ConversionUserIdentifiers,
  NormalizedHashedIdentifiers,
} from "../contracts/conversionEvents.js";

function sha256Hex(normalized: string): string {
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Trim, lowercase, and SHA-256 hex-hash an email address.
 * Returns `undefined` for blank or missing values.
 */
export function normalizeAndHashEmail(email: string | null | undefined): string | undefined {
  if (typeof email !== "string") return undefined;
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return sha256Hex(normalized);
}

/**
 * Strip all non-digit characters (preserving E.164 digits) and SHA-256 hex-hash a phone number.
 * Returns `undefined` when no digits remain.
 */
export function normalizeAndHashPhone(phone: string | null | undefined): string | undefined {
  if (typeof phone !== "string") return undefined;
  const digits = phone.replace(/\D+/g, "");
  if (digits.length === 0) return undefined;
  return sha256Hex(digits);
}

/**
 * Trim, lowercase, collapse internal whitespace, and SHA-256 hex-hash a personal name.
 * Returns `undefined` for blank or missing values.
 */
export function normalizeAndHashName(name: string | null | undefined): string | undefined {
  if (typeof name !== "string") return undefined;
  const normalized = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized.length === 0) return undefined;
  return sha256Hex(normalized);
}

/**
 * Trim, lowercase, strip spaces and hyphens, and SHA-256 hex-hash a postal code.
 * Returns `undefined` for blank or missing values.
 */
export function normalizeAndHashPostalCode(postal: string | null | undefined): string | undefined {
  if (typeof postal !== "string") return undefined;
  const normalized = postal.trim().toLowerCase().replace(/[\s-]+/g, "");
  if (normalized.length === 0) return undefined;
  return sha256Hex(normalized);
}

/**
 * Convert raw user identifiers into deterministic SHA-256 hashed identifiers.
 * Raw email, phone, firstName, lastName, and postalCode values are never returned.
 */
export function hashConversionUserIdentifiers(
  user: ConversionUserIdentifiers | null | undefined,
): NormalizedHashedIdentifiers {
  if (!user || typeof user !== "object") return {};

  const emailSha256 = normalizeAndHashEmail(user.email);
  const phoneSha256 = normalizeAndHashPhone(user.phone);
  const firstNameSha256 = normalizeAndHashName(user.firstName);
  const lastNameSha256 = normalizeAndHashName(user.lastName);
  const postalCodeSha256 = normalizeAndHashPostalCode(user.postalCode);

  const countryTrimmed = typeof user.countryCode === "string" ? user.countryCode.trim().toUpperCase() : "";
  const countryCode = /^[A-Z]{2}$/.test(countryTrimmed) ? countryTrimmed : undefined;
  const externalId = typeof user.externalId === "string" && user.externalId.trim().length > 0
    ? user.externalId.trim()
    : undefined;
  const clientIpAddress = typeof user.clientIpAddress === "string" && user.clientIpAddress.trim().length > 0
    ? user.clientIpAddress.trim()
    : undefined;
  const clientUserAgent = typeof user.clientUserAgent === "string" && user.clientUserAgent.trim().length > 0
    ? user.clientUserAgent.trim()
    : undefined;

  return {
    ...(emailSha256 !== undefined ? { emailSha256 } : {}),
    ...(phoneSha256 !== undefined ? { phoneSha256 } : {}),
    ...(firstNameSha256 !== undefined ? { firstNameSha256 } : {}),
    ...(lastNameSha256 !== undefined ? { lastNameSha256 } : {}),
    ...(postalCodeSha256 !== undefined ? { postalCodeSha256 } : {}),
    ...(countryCode !== undefined ? { countryCode } : {}),
    ...(externalId !== undefined ? { externalId } : {}),
    ...(clientIpAddress !== undefined ? { clientIpAddress } : {}),
    ...(clientUserAgent !== undefined ? { clientUserAgent } : {}),
  };
}
