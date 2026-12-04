export {
  currencySymbol,
  formatCurrencyMinor,
} from "@openlup/platform/market-packs";

/** The language money is written in when the surface has no reader to ask. */
export const DEFAULT_MONEY_LANG = "pl";

/** The display languages the money formatter is driven with. */
export type MoneyLang = typeof DEFAULT_MONEY_LANG | "en";

/** The display language, resolved from an i18n language tag. */
export function moneyLang(language: string | undefined): MoneyLang {
  return language === "en" ? "en" : DEFAULT_MONEY_LANG;
}
