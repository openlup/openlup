import { starterDiagnostic } from './refusals.ts';
import type { Locale as PlatformLocale } from '@openlup/platform/communications/contracts';
import { market } from '../owned/market.config.ts';

export type Locale = typeof market.locales[number];
/** Inactive platform translations may be retained; configured ones are required. */
export type LocaleCopy<T> = Record<Locale, T> & Partial<Record<PlatformLocale, T>>;
export type Localized = LocaleCopy<string>;
export interface LocaleMarket { locales: readonly Locale[]; defaultLocale: Locale }

// Step 1 stays inside the platform contract; widening it needs a separate SQL audit.
export const supportedLocales = ['en', 'pl'] as const satisfies readonly PlatformLocale[];
export const configuredLocales = market.locales;

// Copy selectors work across the platform languages even when a store configures just one.
export function isPolish(locale: PlatformLocale): boolean {
  return locale === 'pl';
}

export function assertLocaleMarket(market: LocaleMarket): void {
  if (!Array.isArray(market.locales) || !market.locales.length || new Set(market.locales).size !== market.locales.length) {
    throw starterDiagnostic('starter_locales_invalid', undefined, { path: 'market.locales',
      fix: 'market.locales must be a list with at least one language, each named once.' });
  }
  for (const locale of market.locales) {
    if (!supportedLocales.some(supported => supported === locale)) {
      // The refusal catalogue knows only short names.
      const name = /^[A-Za-z0-9_-]{1,32}$/u.test(String(locale)) ? locale : 'invalid';
      throw starterDiagnostic(`starter_locale_unsupported: ${name}`, undefined, { path: 'market.locales',
        fix: `market.locales must have only the languages ${supportedLocales.join(' and ')}.` });
    }
  }
  if (!market.locales.includes(market.defaultLocale)) {
    throw starterDiagnostic('starter_default_locale_invalid', undefined, { path: 'market.defaultLocale',
      fix: `market.defaultLocale must be one of the values in market.locales: ${market.locales.join(' or ')}.` });
  }
}

export function isConfiguredLocale(value: unknown, market: Pick<LocaleMarket, 'locales'>): value is Locale {
  return market.locales.some(locale => locale === value);
}

export function resolveLocale(value: unknown, market: LocaleMarket): Locale {
  return isConfiguredLocale(value, market) ? value : market.defaultLocale;
}

export function assertLocalized(value: unknown, locales: readonly Locale[], path: string): void {
  for (const locale of locales) {
    const text = value && typeof value === 'object' ? (value as Record<string, unknown>)[locale] : undefined;
    if (typeof text !== 'string' || !text.trim()) throw starterDiagnostic(`starter_locale_copy_missing: ${path} (${locale})`);
  }
}

/** Check declared string leaves, including nested email copy, for every configured locale. */
export function assertLocaleCopy(copy: unknown, locales: readonly Locale[], path: string, requiredKeys: readonly string[]): void {
  const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const registry = record(copy);
  for (const locale of locales) {
    for (const key of requiredKeys) {
      const text = key.split('.').reduce<unknown>((value, part) => record(value)[part], registry[locale]);
      if (typeof text !== 'string' || !text.trim()) throw starterDiagnostic(`starter_locale_copy_missing: ${path}.${key} (${locale})`);
    }
  }
}

const isoDate = /^((?:\d{4,6}|\+\d{6})-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:Z|([+-])(\d{2}|\d{3}(?=:|$))(?::?([0-5]\d)(?::?([0-5]\d))?)?)?)?$/u;
/** Reads ISO text, also as PostgreSQL writes it. Any other `DateStyle` is `undefined`: its day and month order is unknown. No zone means UTC. */
export function readDate(text: string | null): Date | undefined {
  const [, written = '', time = '00:00', sign = '+', ...offset] = isoDate.exec(text ?? '') ?? [];
  // PostgreSQL writes a year after 9999 without the sign and the padding of ISO.
  const day = written.replace(/^\d{5,6}-/u, year => `+${year.padStart(7, '0')}`), local = new Date(`${day}T${time}Z`);
  const [hours = 0, minutes = 0, seconds = 0] = offset.map(part => Number(part ?? 0));
  // A day that the calendar does not have would move to the next month.
  if (!Number.isFinite(local.getTime()) || !local.toISOString().startsWith(day)) return undefined;
  const read = new Date(local.getTime() - Number(`${sign}1000`) * ((hours * 60 + minutes) * 60 + seconds));
  return Number.isFinite(read.getTime()) ? read : undefined;
}
/** Text that `readDate` cannot read stays as it is, and so does a day before our era: the locale text would not name the era. */
export function localTime(value: string, locale: Locale, options: Intl.DateTimeFormatOptions = { timeZoneName: 'short' }): string {
  const date = readDate(value);
  const era = date?.toLocaleString('en', { timeZone: options.timeZone, year: 'numeric', era: 'short' });
  return !date || era?.endsWith('BC') ? value : date.toLocaleString(locale, options);
}
