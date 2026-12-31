import type { LocalizedRoute } from "@/lib/i18nRoutes";

/** The host must mount the example terminal at this path if it uses the default. */
export const SUBSCRIBE_THANK_YOU_PATH = "/subscribe/thank-you";

/**
 * Default browser and SSR route for #checkout-terminal-route. Hosts can supply
 * a localized route through their package import condition. Keep this seam
 * outside API entrypoints that resolve only the default condition.
 */
export const CHECKOUT_TERMINAL_ROUTE: LocalizedRoute = { en: SUBSCRIBE_THANK_YOU_PATH };
