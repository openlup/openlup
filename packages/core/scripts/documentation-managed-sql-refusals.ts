import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { markdownTable } from "./documentation-sql-inventory.ts";

// Reads the first code written as a literal before the first semicolon of the statement: the message,
// an argument or USING MESSAGE. It does not read a second code or a code raised through a variable.
const raised = /RAISE\s+EXCEPTION\b[^;]*?'customer_self_service_([a-z0-9_]+)/gi;
const newQuote = "Request a new quote for the edit and submit that one.";
const reload = "Reload the subscription and offer only the actions its state allows.";

/** Meaning, then what the caller can do. */
const texts: Record<string, readonly [meaning: string, remedy: string]> = {
  below_minimum_order_units: ["The package edit holds fewer main units than the minimum order. Add-ons do not count.", "Add main units until the package reaches the minimum order."],
  bundle_total_mismatch: ["The bundle edit changes the number of main units but keeps the delivery interval.", "Keep the current number of main units, or change the delivery interval in the same edit."],
  charge_timing_not_confirmed: ["The action restarts or moves billing and the customer did not confirm when the charge happens.", "Show the charge date, then send `confirmedChargeTiming: true`."],
  conflict: ["The idempotency key already belongs to a different request.", "Repeat the original request unchanged, or send a new request with a new key."],
  conflict_duplicate_line: ["The subscription already contains the item that the swap would add.", "Change the quantity of the existing item instead."],
  delivery_alignment_blocked: ["The subscription has an open delivery-alignment hold in protected or manual-review state, so early ordering is blocked.", "Resolve or confirm delivery alignment on the open case before requesting an immediate order."],
  edit_window_closed: ["The subscription is not active, has no next cycle, or the next cycle is too close to change.", "Reload the subscription. Make the edit when it is active and its next cycle is further away."],
  forbidden: ["The subscription does not belong to the signed-in customer, or a pause date edit came from a user without a customer record.", "Use a subscription from the customer's own account, or link the sign-in to a customer first."],
  invalid_action: ["The action name is unknown, or a quote was requested for an action that needs none.", "Send a supported action name, and send an action that needs no quote without one."],
  invalid_addon_qty: ["The add-on quantity is missing or below one.", "Send a whole quantity of at least one, or remove the add-on."],
  invalid_address: ["No address was sent, the address is not a delivery address of this customer, or the subscription is not active or paused.", "Choose a delivery address of this customer for an active or paused subscription."],
  invalid_bundle: ["The bundle edit has no items, or its item lists are malformed.", "Send at least one item, and send add-ons as a list."],
  invalid_bundle_line: ["A bundle item has no quantity or a quantity below one.", "Send a whole quantity of at least one for every item."],
  invalid_composition_constraint: ["The bundle edit has no composition constraint, sends one that is not an object, or sends it in a versioned wrapper.", "Send the constraint as a plain object without `version` or `data`."],
  invalid_idempotency_key: ["The idempotency key is missing, or shorter than eight characters without surrounding spaces.", "Send a unique key of at least eight characters."],
  invalid_order_now: ["The subscription is not active or has no next cycle to bring forward.", reload],
  invalid_pause_request_clock: ["The request time is not a finite date, or the subscription was paused, resumed, cancelled, reactivated or given a new pause date after it.", "Reload the subscription. If the change still applies, send it again with the current time."],
  invalid_pause_resume_mode: ["The pause date edit does not say whether to set or extend the date, or its request time is empty.", "Send the mode `set` or `extend` and the current time as the request time."],
  invalid_pause_resume_preset: ["Setting a date needs a supported pause length, and extending a date does not accept one.", "To set the date, send `2_weeks`, `1_month` or `2_months` as `pausePreset`. To extend it, leave `pausePreset` out."],
  invalid_pause_resume_requires_dated: ["Only a pause that already has an end date can be extended.", "Set an end date for this pause instead."],
  invalid_pause_resume_requires_indefinite: ["An end date can be set only on a pause without one.", "Extend the existing end date instead."],
  invalid_pause_resume_status: ["The subscription is not paused.", reload],
  invalid_pause_resume_window: ["The subscription has no current pause to edit, a newer change replaced it, or the request time is before the pause began.", "Reload the subscription. If it has a current pause, send the current time. If it has none, for example when failed payments paused it, resume it instead."],
  invalid_portion_mode: ["The portion mode is missing or unknown.", "Send `full` or `topper`."],
  invalid_quote_preview_prune_limit: ["The clean-up limit for old quotes is out of range.", "Set a limit from 1 to 10000."],
  invalid_quote_preview_retention: ["The retention period for old quotes is missing or negative.", "Set a retention period of zero or more."],
  invalid_recipe_qty: ["An item has no quantity or a quantity below one.", "Send a whole quantity of at least one for every item."],
  invalid_recipe_set: ["The edit has no items, its item lists are malformed, or its plan length is missing or not positive.", "Send at least one item and, for a plan-length or package edit, a positive number of plan days."],
  invalid_skip: ["The subscription is not active or has no next cycle to skip.", reload],
  invalid_slide: ["The new date is missing or outside the allowed range, or the subscription is not active.", "Reload the subscription. If it is active, choose a date from 3 to 60 days after the request."],
  invalid_transition: ["The subscription's state does not allow the action, or the pause length is unknown.", "Reload the subscription, offer only the actions its state allows, and send a supported pause length."],
  not_found: ["The signed-in user has no customer record. A pause date edit reports `forbidden` for this instead.", "Link the sign-in to a customer before offering subscription actions."],
  not_found_addon: ["The add-on is not in the subscription.", "Reload the subscription and choose an add-on that it contains."],
  not_found_line: ["The item to replace is not in the subscription.", "Reload the subscription and choose an item that it contains."],
  payment_blocked: ["The subscription has an overdue payment or no payment method, a charge is in progress, or its next cycle is already paid.", "Wait for a charge in progress to finish. Otherwise settle the overdue payment, add a payment method, or try again after the subscription moves to its following cycle."],
  payment_blocked_attempt_in_flight: ["A charge for this subscription is in progress.", "Wait for the charge to finish, then try again."],
  payment_method_not_chargeable: ["The subscription has no payment method that can be charged for renewals.", "Ask the customer to add or replace the payment method, then resume."],
  quote_already_used: ["Another request already used this quote.", newQuote],
  quote_drift: ["The edit differs from what the accepted quote covers, leaves out a quoted list or price, or is a bundle edit with `recipeLines`.", "Send every quoted item list, price and constraint unchanged, without `recipeLines` in a bundle edit. If the edit itself changed, request a new quote."],
  quote_expired: ["The quote expired, or was recorded without an expiry time in the future.", newQuote],
  quote_not_accepted: ["The edit has no valid quote hash, or no recorded quote matches the subscription, action, hash and version.", "Request a quote, let the customer accept it, and send its hash as `acceptedQuoteHash`."],
  recipe_total_mismatch: ["The new mix changes the total number of main units.", "Keep the current total, or use an action that changes the package size."],
  stale_edit: ["The subscription changed after the customer opened it, or the edit names no valid version.", "Reload the subscription, send its current version as `expectedTemplateVersion`, and request a new quote."],
  unsupported_action: ["The managed SQL no longer accepts this action name.", "Use `update_plan_length` or `update_package_template`."],
};

/** The codes that `raised` reads from the managed migrations, without the shared prefix. */
export function readManagedSqlRefusals(repositoryRoot: string): string[] {
  const directory = join(repositoryRoot, "supabase/migrations");
  return [...new Set(readdirSync(directory).filter((file) => file.endsWith(".sql"))
    .flatMap((file) => [...readFileSync(join(directory, file), "utf8").matchAll(raised)].map((match) => match[1]!)))].sort();
}

/** The migrations own the list. A code without a text, or a text without a code, stops the generator. */
export function renderManagedSqlRefusals(codes: readonly string[]): string {
  const missing = codes.filter((code) => !Object.hasOwn(texts, code));
  const unused = Object.keys(texts).filter((code) => !codes.includes(code));
  if (missing.length || unused.length) {
    throw new Error(`managed SQL refusal texts differ from the migrations: missing [${missing.join(", ")}], unused [${unused.join(", ")}]`);
  }
  return markdownTable(["Code", "Meaning", "What to do"], codes.map((code) => [`\`customer_self_service_${code}\``, ...texts[code]!]));
}
