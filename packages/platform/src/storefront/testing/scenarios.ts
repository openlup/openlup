import { storefrontRegistry, type StorefrontScenario } from "../../storefront-registry/index.js";

/**
 * The storefront proof scenarios this runner knows, frozen. Scenario ids are
 * read by stores and reports and are never renamed; a wrong scenario is
 * superseded by a new id. `runStorefrontScenario` runs one of them by id.
 * Each scenario's `budget.creates` is one distinct create command per
 * place-order action it performs. Every place-order step declares
 * `submitsCreate: true`; `continue_payment` and `retry_payment` declare
 * `false`, so they open no own-request slot and no new replay allowance. A
 * same-key replay is counted apart (see
 * `budget.creates`), and a control that blocks status reads also blocks a
 * same-key create replay sent after an order existed, which can only observe
 * that order.
 *
 * - `lost_response_reload`: the response to the first place-order request is
 *   lost after the server received it; the buyer reloads and places the order
 *   again. At most one payable order, one order holding stock and one capture;
 *   progress is `awaiting_payment` offering `continue_payment`; the control
 *   blocks status reads and creates from the reload on and must keep
 *   `awaiting_payment` from being shown.
 * - `duplicate_submit`: the buyer places the order twice before the first
 *   request is answered. At most one payable order, one order holding stock,
 *   one payment attempt and one capture; no progress is judged and there is no
 *   control run, so a clean run ends `safety_only`.
 * - `lost_response_edited_payload`: as `lost_response_reload`, but the buyer
 *   changes the first name before placing the order again. Progress follows the
 *   proof file's `changedPayloadPolicy`: `update_in_place` shows
 *   `awaiting_payment` offering `continue_payment`, `refuse_changed` (also when
 *   absent or unknown) shows `details_changed` offering `continue_payment` and
 *   `start_over`. The `other_policy` control runs the steps again and must not
 *   show the other policy's progress.
 * - `reload_pending_attempt`: a payment attempt left pending is reloaded, then
 *   settled. No new payment attempt from the reload on and at most one capture;
 *   progress is `paid`; the control blocks status reads and creates from the
 *   reload on, keeps the outcomes and must keep `paid` from being shown (it may
 *   still show `awaiting_authority`). Requires the `pending` and
 *   `settled_after_pending` outcomes.
 * - `decline_retry`: a declined payment is retried and settled. At most one
 *   payable order, attempts never more than declines plus one, at most one
 *   capture; progress is `paid`; the `omit_action` control omits
 *   `retry_payment`, skips the outcomes after it and must keep `paid` from
 *   being shown. Requires the `declined` and `settled` outcomes.
 * - `paid_pending_activation`: a subscription's payment settles while its
 *   activation stays pending. The clean run never shows `paid` or `declined`
 *   and, once it showed `paid_pending_activation`, never `awaiting_payment`
 *   again; the control run, whose status reads are blocked, never shows `paid`
 *   or `declined` (awaiting states stay allowed, and showing the negated
 *   `paid_pending_activation` is `vacuous_progress`); at most one capture;
 *   progress
 *   is `paid_pending_activation`; the control blocks status reads and creates
 *   from the outcome on, keeps the outcomes and must keep that state from being
 *   shown. Requires the `activation_pending` outcome.
 * - `client_action_pending_reload_return`: the buyer reloads with an embedded
 *   payment action open, resumes the same action and submits the element. The
 *   control blocks status reads and creates from confirmation on, after the
 *   remount, and must keep `paid` from being shown. Requires the fixture element
 *   outcome.
 *
 * @experimental
 */
export const storefrontScenarios: readonly StorefrontScenario[] = storefrontRegistry.scenarios;
