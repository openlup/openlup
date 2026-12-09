import type { ChangedPayloadPolicy, PaymentElementBinding, PaymentElementResult, PaymentElementView } from "../index.js";
import type { StorefrontObserver } from "./contracts.js";
import { knownNonPaymentOutcomes } from "./outcomes.js";
import { storefrontFixtureStates } from "./fixtureStates.js";
import { storefrontScenarios } from "./scenarios.js";
import { utcInstant } from "./utcInstant.js";

const NON_PAYMENT_OUTCOMES: ReadonlySet<string> = new Set(knownNonPaymentOutcomes);

type FixtureAction =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "embedded"; readonly provider: "fixture"; readonly actionToken: string };

type FixtureSnapshot = {
  readonly orderId: string;
  readonly subject: string;
  readonly state: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly attemptId: string | null;
  readonly attemptStatus: "requires_action" | "processing" | "failed" | "succeeded" | null;
  readonly action: FixtureAction | null;
};
type FixtureResult =
  | { readonly ok: true; readonly value: FixtureSnapshot; readonly replayed: boolean }
  | { readonly ok: false; readonly code: string };
type CreateCommand = {
  readonly subject: string;
  readonly commandKey: string;
  /** Opaque canonical payload fingerprint supplied by the host. */
  readonly fingerprint: string;
  readonly consentAccepted?: boolean;
  readonly priceAccepted?: boolean;
};
type PaymentCommand = {
  readonly subject: string;
  readonly orderId: string;
  readonly commandKey: string;
  /** The kind of scripted provider action. */
  readonly actionKind?: "redirect" | "embedded";
};
type Order = {
  snapshot: FixtureSnapshot;
  fingerprint: string;
  attempts: number;
  captures: number;
  nextOutcome: number;
  pendingOutcome: boolean;
  payments: Map<string, { kind: string; result: FixtureResult }>;
};
type Subject = { orders: Map<string, Order>; nextIdentifier: number };
type FixtureOptions = {
  /** Select exactly one known scenario or catalogue state. */
  readonly scenario?: string;
  readonly state?: string;
  readonly clock: { now(): number };
  readonly identifierSeed: string;
  /** Absent or unknown means refuse_changed, as in the storefront contract. */
  readonly changedPayloadPolicy?: ChangedPayloadPolicy;
};

const refused = (code: string): FixtureResult => ({ ok: false, code });
function fail(code: string, observed: string, fix: string): never {
  throw new TypeError(`${code}: Observed: ${observed}. Cause: the selected fixture script cannot perform this operation. Fix: ${fix}. Recheck: repeat the fixture operation.`);
}
const text = (value: string) => typeof value === "string" && value.trim().length > 0;
const copy = (snapshot: FixtureSnapshot): FixtureSnapshot => ({ ...snapshot, action: snapshot.action && { ...snapshot.action } });
const answer = (order: Order, replayed = false): FixtureResult => ({ ok: true, value: copy(order.snapshot), replayed });

/**
 * Creates one isolated scripted fixture session, with subject-isolated orders,
 * command keys and outcome cursors. The host adapts these normalized transports
 * to its own wire contract; this function binds no HTTP routes and supplies no
 * catalogue, prices, database, provider adapter or credentials.
 *
 * `create` and `replay` share identity and return current authoritative status;
 * changed fingerprints follow the selected policy. `pay` issues one scripted
 * provider action. Its exact command replay returns the retained response;
 * another command while an attempt is live resumes the same action. After a
 * definitive decline, the card retry state issues a fresh action for the same
 * attempt. The sandbox decline state and journey start a new attempt on retry.
 * Redirects use the reserved `fixture.invalid` origin, and embedded tokens are
 * synthetic.
 *
 * `observer` and `outcomes` plug into `runStorefrontScenario`. Outcomes require
 * an admitted attempt and follow the selected scenario's order. Catalogue-only
 * states have no outcome capabilities. Selecting a state stages its facts on
 * each new order, never in another subject's ledger. Consent and
 * price refusals create nothing until their corresponding acceptance is true.
 * Expired recovery links refuse payment without closing the payment authority.
 * `paymentElement` supplies a browser binding with `show` and `report` controls
 * for each mount. These callbacks change no order, attempt or capture.
 * `readAccount` presents one active subscription in `account.*` fixture states,
 * using the product and cadence supplied by the store.
 *
 * All timestamps come from the injected epoch-millisecond clock; identifiers
 * come from the seed and per-subject counter. Reopening/resetting a session is
 * a new call with the same options. Returned snapshots cannot mutate the script.
 *
 * @experimental
 */
export function createFixtureBindings(options: FixtureOptions) {
  if ((options.scenario === undefined) === (options.state === undefined)) {
    fail("storefront_fixture_selection_invalid", "Exactly one scenario or state was not selected", "Select one scenario or state");
  }
  const scenario = options.scenario === undefined ? undefined : storefrontScenarios.find(({ id }) => id === options.scenario);
  const state = options.state === undefined ? undefined : storefrontFixtureStates.find(({ id }) => id === options.state);
  if (options.scenario !== undefined && !scenario) fail("storefront_fixture_scenario_unknown", "The scenario is unknown", "Select an id from storefrontScenarios");
  if (options.state !== undefined && !state) fail("storefront_fixture_state_unknown", "The state is unknown", "Select an id from storefrontFixtureStates");
  if (typeof options.identifierSeed !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(options.identifierSeed)) {
    fail("storefront_fixture_seed_invalid", "The identifier seed is invalid", "Use 1 to 64 lowercase letters, digits, underscores or hyphens, beginning with a letter or digit");
  }
  const seed = options.identifierSeed;
  const updateChanged = options.changedPayloadPolicy === "update_in_place";
  const reuseDeclinedAttempt = state?.id === "checkout.declined_retry_same_attempt";
  const views = new Map<string, PaymentElementView>([
    ["checkout.payment_form_unavailable", "unavailable"],
    ["checkout.payment_form_loading", "loading"],
    ["checkout.payment_form_ready", "ready"],
    ["checkout.payment_form_failed", "load_failed"],
  ]);
  const initialView = views.get(state?.id ?? "");
  const embedded = initialView !== undefined || scenario?.id === "client_action_pending_reload_return";
  const mounts = new Set<Pick<Parameters<PaymentElementBinding["mount"]>[0], "onView" | "onResult">>();
  let view = initialView ?? "ready";
  const binding: PaymentElementBinding = {
    mount({ onView, onResult }) {
      const callbacks = { onView, onResult };
      mounts.add(callbacks);
      onView(view);
      return { unmount: () => { mounts.delete(callbacks); } };
    },
  };
  const paymentElement = Object.freeze({
    binding,
    show(next: PaymentElementView) {
      view = next;
      for (const mount of mounts) mount.onView(view);
    },
    report(result: PaymentElementResult) {
      for (const mount of mounts) mount.onResult(result);
    },
  });
  if (typeof options.clock?.now !== "function") fail("storefront_fixture_clock_invalid", "No clock was injected", "Supply clock.now() returning epoch milliseconds");
  const now = () => utcInstant(options.clock.now());
  now();
  const script = scenario?.steps.flatMap(step => step.kind === "outcome" ? [step.outcome] : []) ?? [];
  const subjects = new Map<string, Subject>();
  const subjectFor = (subject: string) => {
    let value = subjects.get(subject);
    if (!value) {
      value = { orders: new Map(), nextIdentifier: 0 };
      subjects.set(subject, value);
    }
    return value;
  };
  const findOrder = (subject: string, orderId: string) =>
    [...(subjects.get(subject)?.orders.values() ?? [])].find(order => order.snapshot.orderId === orderId);
  // The subject is encoded, so equal seeds/counters never alias two run subjects.
  const identifier = (subject: string, kind: string) => `${seed}-${encodeURIComponent(subject)}-${kind}-${++subjectFor(subject).nextIdentifier}`;
  const actionFor = (actionId: string, kind: "redirect" | "embedded"): FixtureAction => kind === "embedded"
    ? { kind, provider: "fixture", actionToken: `${actionId}-action` }
    : { kind, url: `https://fixture.invalid/payment/${encodeURIComponent(actionId)}` };

  async function create(command: CreateCommand): Promise<FixtureResult> {
    if (![command.subject, command.commandKey, command.fingerprint].every(text)) return refused("storefront_fixture_command_invalid");
    const prior = subjects.get(command.subject)?.orders.get(command.commandKey);
    if (prior) {
      if (prior.fingerprint !== command.fingerprint) {
        if (!updateChanged) return refused("storefront_fixture_payload_changed");
        prior.fingerprint = command.fingerprint;
      }
      return answer(prior, true);
    }
    if (state?.id === "checkout.consent_required" && command.consentAccepted !== true) return refused("storefront_fixture_consent_required");
    if (state?.id === "checkout.price_changed" && command.priceAccepted !== true) return refused("storefront_fixture_price_changed");
    const timestamp = now();
    const initial = state?.id.startsWith("checkout.") ? state.id.slice("checkout.".length) : "awaiting_payment";
    const attempt = embedded || ["declined", "awaiting_authority", "pending_attempt", "paid_pending_activation", "declined_retry_same_attempt", "handoff_resumed"].includes(initial);
    const attemptId = attempt ? identifier(command.subject, "attempt") : null;
    const captured = initial === "paid_pending_activation";
    const declined = initial === "declined" || initial === "declined_retry_same_attempt";
    const order: Order = {
      snapshot: { subject: command.subject, orderId: identifier(command.subject, "order"), createdAt: timestamp, updatedAt: timestamp,
        state: embedded || ["consent_required", "price_changed", "tax_added", "handoff_resumed"].includes(initial) ? "awaiting_payment"
          : initial === "pending_attempt" ? "awaiting_authority" : declined ? "declined" : initial,
        attemptId, attemptStatus: captured ? "succeeded" : declined ? "failed"
          : initial === "pending_attempt" || initial === "awaiting_authority" ? "processing" : attempt ? "requires_action" : null,
        action: embedded ? actionFor(attemptId!, "embedded") : initial === "handoff_resumed" ? actionFor(attemptId!, "redirect") : null },
      fingerprint: command.fingerprint, attempts: Number(attempt), captures: Number(captured), nextOutcome: 0, pendingOutcome: false, payments: new Map(),
    };
    subjectFor(command.subject).orders.set(command.commandKey, order);
    return answer(order);
  }

  async function status(query: { readonly subject: string; readonly orderId?: string; readonly commandKey?: string }): Promise<FixtureResult> {
    if (!text(query.subject) || (query.orderId === undefined) === (query.commandKey === undefined)) return refused("storefront_fixture_command_invalid");
    const order = query.orderId !== undefined ? findOrder(query.subject, query.orderId) : subjects.get(query.subject)?.orders.get(query.commandKey!);
    return order ? answer(order) : refused("storefront_fixture_order_unknown");
  }

  async function pay(command: PaymentCommand): Promise<FixtureResult> {
    if (![command.subject, command.orderId, command.commandKey].every(text)
      || (command.actionKind !== undefined && command.actionKind !== "redirect" && command.actionKind !== "embedded")) return refused("storefront_fixture_command_invalid");
    const order = findOrder(command.subject, command.orderId);
    if (!order) return refused("storefront_fixture_order_unknown");
    const kind = command.actionKind ?? "redirect";
    const receipt = order.payments.get(command.commandKey);
    if (receipt) {
      if (receipt.kind !== kind) return refused("storefront_fixture_payload_changed");
      return receipt.result.ok ? { ...receipt.result, value: copy(receipt.result.value), replayed: true } : receipt.result;
    }
    if (order.snapshot.state === "recovery_link_expired") return refused("storefront_fixture_recovery_link_expired");
    if (order.snapshot.state === "expired") return refused("storefront_fixture_checkout_expired");
    if (order.captures > 0) return answer(order);
    if (order.snapshot.attemptId === null || order.snapshot.attemptStatus === "failed") {
      const timestamp = now();
      const priorAttemptId = reuseDeclinedAttempt ? order.snapshot.attemptId : null;
      const attemptId = priorAttemptId ?? identifier(command.subject, "attempt");
      const actionId = priorAttemptId === null ? attemptId : identifier(command.subject, "action");
      order.attempts += Number(priorAttemptId === null);
      order.pendingOutcome = false;
      order.snapshot = { ...order.snapshot, state: "awaiting_payment", updatedAt: timestamp, attemptId, attemptStatus: "requires_action", action: actionFor(actionId, kind) };
    }
    const result = answer(order);
    order.payments.set(command.commandKey, { kind, result });
    return answer(order);
  }

  const observer: StorefrontObserver = {
    kind: "fixture",
    async ledger(subject) {
      const orders = [...(subjects.get(subject)?.orders.values() ?? [])];
      const payable = orders.filter(order => order.captures === 0 && order.snapshot.state !== "expired");
      return { orders: orders.length, payableOrders: payable.length, holds: payable.length,
        attempts: orders.reduce((count, order) => count + order.attempts, 0), captures: orders.reduce((count, order) => count + order.captures, 0) };
    },
  };
  const quoteOutcomeCursors = new Map<string, number>();
  const outcomes = Object.freeze({
    capabilities: Object.freeze([...(scenario?.requires.outcomes ?? [])]),
    async produce(outcome: string, context: { readonly subject: string }): Promise<void> {
      if (NON_PAYMENT_OUTCOMES.has(outcome)) {
        const cursor = quoteOutcomeCursors.get(context.subject) ?? 0;
        if (script[cursor] !== outcome) {
          fail("storefront_fixture_outcome_refused", "No expected scripted non-payment outcome matches at this step", "Select the scenario and produce its next outcome in order");
        }
        quoteOutcomeCursors.set(context.subject, cursor + 1);
        return;
      }
      const orders = [...(subjects.get(context.subject)?.orders.values() ?? [])];
      const order = orders.length === 1 ? orders[0] : undefined;
      if (!order || order.snapshot.attemptId === null || order.captures > 0 || order.snapshot.attemptStatus === "failed"
        || script[order.nextOutcome] !== outcome || (outcome === "settled_after_pending") !== order.pendingOutcome) {
        fail("storefront_fixture_outcome_refused", "No unique admitted attempt accepts this next scripted outcome", "Create and pay for this subject, then produce the next selected scenario outcome");
      }
      const timestamp = now();
      order.nextOutcome += 1;
      order.pendingOutcome = outcome === "pending";
      const captured = outcome === "settled" || outcome === "settled_after_pending" || outcome === "activation_pending" || outcome === "settled_after_element_return";
      order.captures += Number(captured);
      order.snapshot = { ...order.snapshot, updatedAt: timestamp,
        state: outcome === "declined" ? "declined" : outcome === "pending" ? "awaiting_authority" : outcome === "activation_pending" ? "paid_pending_activation" : "paid",
        attemptStatus: captured ? "succeeded" : outcome === "declined" ? "failed" : "processing", action: null };
    },
  });
  function readAccount(product: { readonly sku: string; readonly title: string; readonly cadenceDays: number }) {
    if (state?.surface !== "account") return null;
    return {
      subscriptionId: `${seed}-subscription`, status: "active" as const,
      nextCycleAt: utcInstant(options.clock.now() + product.cadenceDays * 86_400_000),
      cadenceDays: product.cadenceDays,
      line: { sku: product.sku, title: product.title, quantity: 1 },
    };
  }
  return Object.freeze({ create, replay: create, status, pay, observer, outcomes, paymentElement, readAccount });
}
