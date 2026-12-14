/**
 * The markup anchor names a store's pages carry, for example
 * `data-openlup-action={storefrontAnchor.action.proceed_to_checkout}`.
 *
 * `attribute` holds the four attribute names. In `action` (buyer actions),
 * `state` (states a buyer sees), `field` (buyer-detail fields) and `value`
 * (displayed money and disclosure values) every value equals its key. Groups
 * and members are only added: a member is never renamed, and a wrong one is
 * superseded by a new member.
 *
 * @experimental
 */
export const storefrontAnchor = Object.freeze({
  attribute: Object.freeze({
    action: "data-openlup-action",
    state: "data-openlup-state",
    field: "data-openlup-field",
    value: "data-openlup-value",
  } as const),
  action: Object.freeze({
    proceed_to_checkout: "proceed_to_checkout",
    enter_delivery: "enter_delivery",
    review_order: "review_order",
    place_order: "place_order",
    continue_payment: "continue_payment",
    retry_payment: "retry_payment",
    start_over: "start_over",
    submit_payment: "submit_payment",
    reload_payment_form: "reload_payment_form",
    refresh_quote: "refresh_quote",
    sign_in: "sign_in",
    choose_purchase_mode: "choose_purchase_mode",
    edit_selection: "edit_selection",
    pause_subscription: "pause_subscription",
    resume_subscription: "resume_subscription",
    skip_delivery: "skip_delivery",
    reschedule_delivery: "reschedule_delivery",
    cancel_subscription: "cancel_subscription",
    accept_save_offer: "accept_save_offer",
    complete_order_payment: "complete_order_payment",
    repair_payment: "repair_payment",
  } as const),
  state: Object.freeze({
    awaiting_payment: "awaiting_payment",
    details_changed: "details_changed",
    awaiting_authority: "awaiting_authority",
    declined: "declined",
    paid: "paid",
    paid_pending_activation: "paid_pending_activation",
    payment_form_unavailable: "payment_form_unavailable",
    payment_form_loading: "payment_form_loading",
    payment_form_ready: "payment_form_ready",
    payment_form_failed: "payment_form_failed",
    quote_expired: "quote_expired",
    quote_price_changed: "quote_price_changed",
    quote_unavailable: "quote_unavailable",
    quote_ready: "quote_ready",
    consent_required: "consent_required",
    sign_in_required: "sign_in_required",
    selection_empty: "selection_empty",
    selection_unsellable: "selection_unsellable",
    mode_switch_conflict: "mode_switch_conflict",
    subscription_active: "subscription_active",
    subscription_paused: "subscription_paused",
    subscription_cancelled: "subscription_cancelled",
    subscription_payment_blocked: "subscription_payment_blocked",
    delivery_protected: "delivery_protected",
    save_offer_shown: "save_offer_shown",
  } as const),
  field: Object.freeze({
    email: "email",
    first_name: "first_name",
    last_name: "last_name",
    phone: "phone",
    address_line1: "address_line1",
    address_line2: "address_line2",
    city: "city",
    postal_code: "postal_code",
    address_region: "address_region",
    terms_accepted: "terms_accepted",
  } as const),
  value: Object.freeze({
    payable_total: "payable_total",
    recurring_total: "recurring_total",
    delivery_amount: "delivery_amount",
    tax_amount: "tax_amount",
    first_order_total: "first_order_total",
    cadence: "cadence",
    terms_revision: "terms_revision",
  } as const),
} as const);

/**
 * The type of `storefrontAnchor`.
 *
 * @experimental
 */
export type StorefrontAnchor = typeof storefrontAnchor;

/**
 * Named displayed value anchors under `storefrontAnchor.value`.
 *
 * @experimental
 */
export type StorefrontValueName = keyof typeof storefrontAnchor.value;
