// Internal: the outcome kinds the runner knows, with one meaning each. The testing
// entry does not re-export this module, so it stays out of the API report.

/** Payment outcome kinds whose effect appears in payment attempts or captures. */
export const knownPaymentOutcomes = ["declined", "pending", "settled", "settled_after_pending", "activation_pending", "settled_after_element_return"] as const;

/** Quote and selection outcome kinds that must not create a payment attempt or capture. */
export const knownNonPaymentOutcomes = [
  "quote_expired",
  "quote_price_changed",
  "quote_refused",
  "quote_disclosures",
  "sign_in_required",
  "empty_selection",
  "unsellable_line",
  "mode_switch_conflict",
] as const;

/** The outcome kinds this runner knows. */
export const knownOutcomes = [...knownPaymentOutcomes, ...knownNonPaymentOutcomes] as const;

/** One line per known outcome kind. A known outcome without a meaning does not compile. */
export const outcomeMeanings: Readonly<Record<(typeof knownOutcomes)[number], string>> = Object.freeze({
  declined: "The payment attempt is declined and captures nothing.",
  pending: "The payment attempt stays pending and captures nothing yet.",
  settled: "The payment attempt settles and captures the payment.",
  settled_after_pending: "The attempt an earlier outcome left pending settles and captures the payment.",
  activation_pending: "The payment settles and is captured, and the purchase still awaits activation.",
  settled_after_element_return: "The payment authority settles the existing attempt after the buyer submits the scripted element.",
  quote_expired: "The active quote expires before submit without starting a payment attempt.",
  quote_price_changed: "The server quote changes price without starting a payment attempt.",
  quote_refused: "The server refuses the quote before any order or payment attempt is created.",
  quote_disclosures: "The server returns recurring disclosures and terms for buyer assent without starting a payment attempt.",
  sign_in_required: "The server requires buyer authentication before recurring terms can be accepted.",
  empty_selection: "The buyer selection becomes empty and withdraws checkout progression.",
  unsellable_line: "The server refuses an unsellable product or currency combination before checkout.",
  mode_switch_conflict: "The selection mixes or conflicts across purchase modes until the buyer chooses one mode.",
});
