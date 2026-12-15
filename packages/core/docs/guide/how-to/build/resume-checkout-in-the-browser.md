# Resume a checkout after a reload or lost response in the browser

Requires starter 1.5.0 or later; check `.starter-origin.json`.

The fixture proof, state-list and `mark-disposable` commands shown here first
ship in the 1.6.0 starter. If you use an older starter, including 1.5.1,
upgrade the starter first.

The controller binding works with the installed `@openlup/*` packages alone.
The proof sections start at [The proof file](#the-proof-file).

`./lifecycle origin` reads extraction provenance from `.starter-origin.json`.
For an upgraded store, follow the
[starter upgrade procedure](../../upgrade/application-files.md) to run
`openlup upgrade plan`, reconcile conflicts and run `openlup upgrade apply`.
Check that the applied `lifecycle.mjs` dispatches both proof commands and
`mark-disposable`, and that `package.json` lists both proof scripts. Run
`./lifecycle preview --states --json` from the application root to check state
listing before running a proof.

Keep one purchase in your own UI when the buyer reloads the page, a response
is lost on the way back, or the buyer presses "Place order" twice. The browser
resumes the same purchase instead of creating a duplicate order. This page
binds the [purchase-continuation controller](https://github.com/openlup/openlup/blob/openlup-core-v1.13.0/packages/platform/src/storefront/purchaseContinuation.ts) of `@openlup/platform/storefront`
in any browser UI. Recovering abandoned checkouts on the server, with
reminders and payment links, is a separate page:
[Recover abandoned checkouts and payments](checkout-recovery.md).

## Start here: six concepts to a first verdict

Six concepts take a store from its page to a first storefront verdict:

1. **Identity roles**: the three identities that keep one order; see
   [Keep one order](#keep-one-order-after-a-lost-response-or-a-duplicate-submit).
2. **Anchor**: an attribute that names what an element shows or does; see
   [Mark the page with anchors](#mark-the-page-with-anchors).
3. **Scenario**: one buyer journey the proof drives, with its control; see
   [storefront scenarios](../../reference/storefront-scenarios.md).
4. **Tier**: the kind of store a run claims to have driven; see
   [Tiers](#tiers-and-what-each-does-not-prove).
5. **Verdict**: the record of what one run observed and concluded; see
   [storefront verdict](../../reference/storefront-verdict.md).
6. **The owned proof file**: what the proof runs against; see
   [The proof file](#the-proof-file).

Then:

1. Bind the controller and mark the page: [Bind the controller](#bind-the-controller)
   and [Mark the page with anchors](#mark-the-page-with-anchors).
2. Check that the proof commands are present in the applied starter files.
3. Run the PostgreSQL proof with `./lifecycle proof postgres`. It needs Docker
   and takes minutes, not seconds.
4. Read the summary: [Run the proof](#run-the-proof).

Use [fixture preview](#preview-and-prove-without-a-database) to exercise scripted
checkout states locally. Configure the adapter, observer and outcome driver
when your store needs to replace the defaults.

## Keep one order after a lost response or a duplicate submit

Three identities keep one order when a response is lost or a submit repeats:

| Identity | Type | Names | Why it exists |
| --- | --- | --- | --- |
| Continuation identity | `ContinuationId` | One purchase | A reload finds the same purchase instead of starting a new one. |
| Command key | `CommandKey` | One command's replay identity | A repeated command is the same command, so the server applies it once. |
| Attempt number | `AttemptNumber` | One payment try within the purchase | A retry after a decline is a new try, not a replay of the declined one. |

Each is a branded type: a plain `string` or `number`, or one identity in place
of another, does not type-check. `toContinuationId`, `toCommandKey` and
`toAttemptNumber` brand a value your code already accepted; they never
validate or throw. The first stored attempt is `0`.

See [ambiguous submit replay](https://github.com/openlup/openlup/blob/openlup-core-v1.13.0/packages/platform/src/storefront/ambiguousSubmit.ts)
and the [continuation controller](https://github.com/openlup/openlup/blob/openlup-core-v1.13.0/packages/platform/src/storefront/purchaseContinuation.ts).
For server effects, see [handler replay](../../concepts/idempotency.md#handler-effects-across-retries)
and the [outbox producer transaction](outbox.md#postgresql-installation-and-transactions).

## What the package owns and what you declare

`createPurchaseContinuation` owns the order of every step for one purchase. It
persists and reads back the continuation record before a create leaves the
browser. It replays a submit whose answer was lost exactly once, under the same
command key. When you bind a store for pending provider actions, it checks
the pending action before it sends anything new. It holds no storage name,
wire format, provider, clock or timer of its own, and creating it calls no
binding.

You declare everything the package cannot know:

- **Storage**: where the continuation record lives and how it is serialized.
  Return `null` for a missing key. Throw if storage denies access or the record
  cannot be decoded, so the controller cannot replace a possibly open purchase.
- **Transport**: how a submit, a replay, a status read and an abandon reach
  your server. A submit or replay resolves every typed server answer, refusals
  included. It rejects only on a transport failure, or on your server's refusal
  because an attempt for this purchase is already in flight.
- **Identifiers**: how a new continuation identity is minted, which stored
  identity may be reused, and the command key for an identity and attempt. The
  command key is deterministic across calls, reloads and instances.
- **Classifiers**: what each server answer means (`classifyOutcome`), what a
  failed submit means (`classifySubmitFailure`), whether a paid answer still
  waits for activation, and which attempt an answer declines.
- **Changed-payload policy** (`ChangedPayloadPolicy`): what your server does
  with a changed payload under the same command key.
  - `refuse_changed`: the server refuses it. While an order may exist, the
    controller sends a changed payload only after a `refused` answer, when
    nothing was created. Let the buyer continue the earlier purchase or start
    over.
  - `update_in_place`: the server updates the existing record, so the
    controller sends the changed payload under the same key.

  A value the package does not know reads as `refuse_changed`, so it never
  assumes that the server applied a changed payload.

The fingerprint you declare covers the purchase the buyer reviewed, without
the payment method, and stays the same across reloads. The continuation
identity is a credential on a server that accepts it as one: do not log or
report it.

## Bind the controller

The bindings object has no exported type name. Name it from the function, as
the `Bindings` type below does. This example keeps the record in tab
storage with a checked JSON codec and posts JSON to the store's own routes.
`classifyCheckoutAnswer` and `checkoutActivationPending` are the store's
classifiers from [Classify answers](#classify-answers).

```ts
import { checkoutContinuationJourneyIdSchema } from "@openlup/platform/commerce";
import {
  createPurchaseContinuation,
  toAttemptNumber,
  toCommandKey,
  toContinuationId,
  type ContinuationRecord,
  type StatusReading,
  type SubmitFailureClass,
  type SubmitOutcomeClass,
} from "@openlup/platform/storefront";

type Payload = { sku: string; quantity: number; email: string; paymentMethod: string };
type CheckoutRequest = Payload & { commandKey: string; attempt: number };
type CheckoutAnswer = { status: string; attempt?: number };
type Bindings = Parameters<typeof createPurchaseContinuation<Payload, CheckoutRequest, CheckoutAnswer>>[0];

declare function classifyCheckoutAnswer(answer: unknown): SubmitOutcomeClass;
declare function checkoutActivationPending(answer: unknown): boolean;

const recordName = "store:checkout-continuation";

class CheckoutRecordUnreadable extends Error {
  override name = "CheckoutRecordUnreadable";
}

function decodeRecord(text: string): ContinuationRecord {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) throw new Error("Expected an object");
  const { continuationId, fingerprint, attempt } = value as Record<string, unknown>;
  if (typeof continuationId !== "string" || typeof fingerprint !== "string") {
    throw new Error("Expected a continuation identity and fingerprint");
  }
  if (attempt === undefined) return { continuationId: toContinuationId(continuationId), fingerprint };
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) {
    throw new Error("Expected a non-negative integer attempt");
  }
  return { continuationId: toContinuationId(continuationId), fingerprint, attempt: toAttemptNumber(attempt) };
}

const storage: Bindings["storage"] = {
  read: () => {
    let text: string | null;
    try {
      text = sessionStorage.getItem(recordName);
    } catch {
      throw new CheckoutRecordUnreadable("Checkout storage read failed. Restore access to this tab's storage and reload.");
    }
    if (text === null) return null;
    try {
      return decodeRecord(text);
    } catch {
      throw new CheckoutRecordUnreadable("The saved checkout record could not be decoded. Keep the record and ask the store to resolve the purchase before retrying.");
    }
  },
  write: (record) => sessionStorage.setItem(recordName, JSON.stringify(record)),
  clear: () => sessionStorage.removeItem(recordName),
};

class AttemptInFlight extends Error {}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  // Use the status your server gives its in-flight refusal.
  if (response.status === 409) throw new AttemptInFlight("an attempt for this purchase is in flight");
  return (await response.json()) as T;
}

function classifySubmitFailure(error: unknown): SubmitFailureClass {
  if (error instanceof AttemptInFlight) return "attempt_in_flight";
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  if (error instanceof TypeError) return "transport_uncertain";
  return "other";
}

export const checkout = createPurchaseContinuation<Payload, CheckoutRequest, CheckoutAnswer>({
  storage,
  identifier: {
    next: () => `checkout:${crypto.randomUUID()}`,
    accepts: (value) => checkoutContinuationJourneyIdSchema.safeParse(value).success,
  },
  changedPayload: "refuse_changed",
  commandKeyFor: ({ continuationId, attempt }) => toCommandKey(`${continuationId}:${attempt}`),
  request: {
    fingerprint: ({ sku, quantity, email }) => JSON.stringify([sku, quantity, email]),
    build: (payload, { commandKey, attempt }) => ({ ...payload, commandKey, attempt }),
  },
  transport: {
    submit: (request) => post<CheckoutAnswer>("/api/checkout", request, AbortSignal.timeout(15_000)),
    replay: (request, _options, deadlineMs) => post<CheckoutAnswer>("/api/checkout", request, AbortSignal.timeout(deadlineMs)),
    read: ({ continuationId, attempt }) => post<CheckoutAnswer>("/api/checkout/status", { continuationId, attempt }),
    abandon: async ({ continuationId, attempt }): Promise<StatusReading> => {
      const answer = await post<{ closed: boolean }>("/api/checkout/abandon", { continuationId, attempt });
      return answer.closed ? { kind: "terminal" } : { kind: "checking" };
    },
  },
  classifySubmitFailure,
  classifyOutcome: classifyCheckoutAnswer,
  activationPending: checkoutActivationPending,
  // This server echoes the attempt number each answer is for.
  declinedAttempt: (answer) => answer.attempt ?? null,
});
```

The abandon route answers `closed: true` only when the server cancelled or
closed the purchase, or confirmed that none exists and none can still arrive.
That confirmation waits out your own request timeout plus the server's bound on
a late create since the last unanswered create: the controller has no timeout
of its own. The identity follows the commerce entry's
`checkoutContinuationJourneyIdSchema`, so a server that checks that format
accepts it and one that checks none is unaffected. Resolve
the purchase or clear the record before a sign-in or sign-out changes whose
purchase the key belongs to.

## Classify answers

A classifier maps each server answer to one `SubmitOutcomeClass`. Read only the
fields the class needs, and return `unknown` for anything you do not
recognize. Only `declined` advances the attempt and only `closed` retires the
key, so a classifier that never returns either fails safe. Return `closed` only
when the server's answer itself says the purchase is over and no payment under
it can still settle.

For the checkout and payment-status answers of `@openlup/platform/commerce`:

```ts
import type { AsyncCheckoutStatus } from "@openlup/platform/commerce";
import type { SubmitOutcomeClass } from "@openlup/platform/storefront";

type Answer = Record<string, unknown>;

const isRecord = (value: unknown): value is Answer =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A checkout answer carries `clientAction`; a payment-status answer carries `nextAction`.
function actionOrWait(answer: Answer): SubmitOutcomeClass {
  const action = answer.clientAction !== undefined ? answer.clientAction : answer.nextAction;
  return isRecord(action) && typeof action.kind === "string" && action.kind !== "none"
    ? "needs_client_action"
    : "awaiting_authority";
}

// A status added to the commerce answers fails this object until it is classified.
const byStatus: { readonly [status in AsyncCheckoutStatus]: (answer: Answer) => SubmitOutcomeClass } = {
  paid: () => "settled",
  requires_action: actionOrWait,
  pending_provider_action: actionOrWait,
  processing: () => "awaiting_authority",
  // The attempt ended; the order stays payable under a new attempt.
  failed: () => "declined",
  // Only an attempt expired; an expired order stays `unknown`.
  expired: (answer) => (answer.orderStatus === "pending_payment" ? "declined" : "unknown"),
};

export function classifyCheckoutAnswer(answer: unknown): SubmitOutcomeClass {
  if (!isRecord(answer) || typeof answer.status !== "string") return "unknown";
  if (answer.status === "price_changed") return "refused";
  if (!Object.hasOwn(byStatus, answer.status)) return "unknown";
  const classify = byStatus[answer.status as AsyncCheckoutStatus];
  return classify(answer);
}
```

These answers carry no status that says the key is finished, so this
classifier never returns `closed`. A payment-status answer `expired` with
`orderStatus: "pending_payment"` ended only the attempt, so the buyer retries.
When the order itself expired, its reservation is released and the purchase
cannot be paid, so show `start_over`: `startOver` asks your server to give the
purchase up and clears it on a `terminal` answer.

For an action result of the store's own, where `ok: false` carries the
server's refusal code:

```ts
import type { SubmitOutcomeClassifier } from "@openlup/platform/storefront";

type ActionResult =
  | { ok: true; value: { status: string; attemptState?: string | null } }
  | { ok: false; code: string };

// Refusals the server answers before it creates anything; the buyer corrects the input.
const inputRefusals: readonly string[] = ["input_invalid", "email_invalid"];

export const classifyActionResult: SubmitOutcomeClassifier<ActionResult> = (result) => {
  if (!result.ok) return inputRefusals.includes(result.code) ? "refused" : "unknown";
  const { status, attemptState } = result.value;
  if (status === "paid") return "settled";
  // Only a cancelled order says that nothing under the key can still settle.
  if (status === "cancelled") return "closed";
  if (status !== "pending_payment") return "unknown";
  if (attemptState === undefined || attemptState === null) return "needs_client_action";
  if (attemptState === "refused") return "declined";
  if (attemptState === "dispatched" || attemptState === "indeterminate") return "awaiting_authority";
  return "unknown";
};
```

An expired order, or a refusal saying the order is no longer payable, does not
say whether a payment under the key can still settle, so it stays `unknown`.

## Render from the snapshot

The controller is one object your UI renders from in any framework.
`getSnapshot` returns the same frozen object until a field changes, and
`subscribe` calls its listener after each new snapshot. Every command returns
`{ accepted, snapshot }`; `accepted` is `false` when the command was refused
and changed nothing, for example while `busy`.

The controller never reads on its own: your code decides when to call
`resume`, for example when the page opens over a stored purchase, when the
buyer asks to check again, or after `recordReturn` when the buyer comes back
from a provider. Handle command rejections in the UI. A failed storage read
rejects the command, so keep checkout blocked and preserve the stored bytes
while the buyer restores storage access or resolves the existing purchase.

```ts
import type { PurchaseContinuation } from "@openlup/platform/storefront";

export async function mountCheckout<TPayload, TResult>(
  checkout: PurchaseContinuation<TPayload, TResult>,
  status: HTMLElement,
  placeOrder: HTMLButtonElement,
): Promise<() => void> {
  const paint = (): void => {
    const snapshot = checkout.getSnapshot();
    status.textContent = snapshot.status;
    placeOrder.disabled = snapshot.busy;
  };
  const unsubscribe = checkout.subscribe(paint);
  paint();
  try {
    await checkout.begin();
    if (checkout.getSnapshot().hasContinuation) await checkout.resume();
    return unsubscribe;
  } catch {
    unsubscribe();
    status.textContent = "Checkout is paused. Restore storage access or contact the store to resolve your purchase before retrying.";
    placeOrder.disabled = true;
    return () => {};
  }
}
```

`@openlup/platform/storefront` ships no React binding. A React hook over
`useSyncExternalStore` is a few lines of the store's own code:

```tsx
import { useState, useSyncExternalStore } from "react";
import {
  storefrontAnchor,
  type PurchaseContinuation,
  type PurchaseContinuationSnapshot,
} from "@openlup/platform/storefront";

export function usePurchaseContinuation<TPayload, TResult, TOptions>(
  checkout: PurchaseContinuation<TPayload, TResult, TOptions>,
): PurchaseContinuationSnapshot<TResult> {
  return useSyncExternalStore(checkout.subscribe, checkout.getSnapshot, checkout.getSnapshot);
}

export function PlaceOrder<TPayload>(props: { checkout: PurchaseContinuation<TPayload, unknown>; payload: TPayload }) {
  const snapshot = usePurchaseContinuation(props.checkout);
  const [blocked, setBlocked] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={snapshot.busy || blocked}
        data-openlup-action={storefrontAnchor.action.place_order}
        onClick={() => void props.checkout.submit({ payload: props.payload }).catch(() => setBlocked(true))}
      >
        Place order
      </button>
      {blocked && <p role="alert">Checkout is paused. Restore storage access or contact the store to resolve your purchase before retrying.</p>}
    </>
  );
}
```

A snapshot status the UI does not know renders as `unknown`. `hasContinuation`
in `idle` means a purchase may already exist under the stored key: submitting
the same purchase continues it.

## Mount an embedded payment element

Implement the experimental `PaymentElementBinding` around your provider's
browser loader. Its `mount` receives the container, the transient handoff
payload and callbacks for the view and result. Return a handle whose
`unmount` releases the mount.

Use `attachPaymentElement` with the purchase continuation. A `submitted`
result records the buyer's return and lets your application read the order
status from the host. A `cancelled` result leaves the attempt in place.
Classify a `failed` result for the buyer's recovery view. A `load_failed`
view can remount against the same handoff without starting another attempt.
Keep the handoff in memory and unmount when the buyer leaves the page.

The managed payment element integration first ships in the 1.6.0 starter.
If you use an older starter, including 1.5.1, upgrade the starter first.
Declare `ownedPaymentElement` in the store's owned payment rail.
Set `modulePath` to a same-origin browser module under `public/` and
`csp` to the required provider sources. The module exports `paymentElement`
with your loader, provider options and confirmation control. For the starter's
card-only flow, bundle its `createCardPaymentElementBinding(load)` with your
provider loader. It disables wallets and lets confirmation redirect when the
provider requires it. After a reload, the starter requests an eligible handoff
through its resume action. The managed card section shows the amount and
currency frozen on the order. The checkout hides its live price summary while
the card section is open and keeps subscription terms and product warnings
visible. If the order total is unavailable, reopen the same order and check
its total before confirming.

## Mark the page with anchors

Anchors are attributes on the elements a buyer uses and sees, so a test can
find them without knowing your markup. Import their names from
`@openlup/platform/storefront`, never from `@openlup/platform/storefront/testing`.
In each group every value equals its name, and a name is never renamed.

| Attribute | Group | Names |
| --- | --- | --- |
| `data-openlup-action` | Buyer actions (`storefrontAnchor.action`) | `proceed_to_checkout`, `enter_delivery`, `review_order`, `place_order`, `continue_payment`, `retry_payment`, `start_over`, `submit_payment`, `reload_payment_form`, `refresh_quote`, `sign_in`, `choose_purchase_mode`, `edit_selection`, `pause_subscription`, `resume_subscription`, `skip_delivery`, `reschedule_delivery`, `cancel_subscription`, `accept_save_offer`, `complete_order_payment`, `repair_payment` |
| `data-openlup-state` | States a buyer sees (`storefrontAnchor.state`) | `awaiting_payment`, `details_changed`, `awaiting_authority`, `declined`, `paid`, `paid_pending_activation`, `payment_form_unavailable`, `payment_form_loading`, `payment_form_ready`, `payment_form_failed`, `quote_expired`, `quote_price_changed`, `quote_unavailable`, `quote_ready`, `consent_required`, `sign_in_required`, `selection_empty`, `selection_unsellable`, `mode_switch_conflict`, `subscription_active`, `subscription_paused`, `subscription_cancelled`, `subscription_payment_blocked`, `delivery_protected`, `save_offer_shown` |
| `data-openlup-field` | Buyer-detail fields (`storefrontAnchor.field`) | `email`, `first_name`, `last_name`, `phone`, `address_line1`, `address_line2`, `city`, `postal_code`, `address_region`, `terms_accepted` |
| `data-openlup-value` | Displayed values (`storefrontAnchor.value`) | `payable_total`, `recurring_total`, `delivery_amount`, `tax_amount`, `first_order_total`, `cadence`, `terms_revision` |

Give each name its visible text in one place. A name added to a group later
fails this example until you label it, so the table above cannot fall behind
your pages unnoticed:

```ts
import { storefrontAnchor } from "@openlup/platform/storefront";

type Labels<Group> = Record<keyof Group, string>;

export const actionLabels = {
  proceed_to_checkout: "Proceed to checkout",
  enter_delivery: "Enter delivery details",
  review_order: "Review order",
  place_order: "Place order",
  continue_payment: "Continue payment",
  retry_payment: "Try again",
  start_over: "Start over",
  submit_payment: "Confirm payment",
  reload_payment_form: "Reload payment form",
  refresh_quote: "Refresh quote",
  sign_in: "Sign in",
  choose_purchase_mode: "Choose purchase mode",
  edit_selection: "Edit selection",
  pause_subscription: "Pause subscription",
  resume_subscription: "Resume subscription",
  skip_delivery: "Skip next delivery",
  reschedule_delivery: "Reschedule delivery",
  cancel_subscription: "Cancel subscription",
  accept_save_offer: "Accept offer",
  complete_order_payment: "Complete payment",
  repair_payment: "Update payment method",
} satisfies Labels<typeof storefrontAnchor.action>;

export const stateLabels = {
  awaiting_payment: "Waiting for your payment",
  details_changed: "Your details changed",
  awaiting_authority: "Waiting for the payment provider",
  declined: "Payment declined",
  paid: "Paid",
  paid_pending_activation: "Paid; your subscription is starting",
  payment_form_unavailable: "The payment form is unavailable",
  payment_form_loading: "Loading the payment form",
  payment_form_ready: "The payment form is ready",
  payment_form_failed: "The payment form could not load",
  quote_expired: "Your quote expired; refresh to check the current total",
  quote_price_changed: "The quoted total changed",
  quote_unavailable: "The quote is unavailable",
  quote_ready: "Quote ready",
  consent_required: "Review the terms and accept before continuing",
  sign_in_required: "Sign in to review recurring terms",
  selection_empty: "Your cart is empty",
  selection_unsellable: "A selected item cannot be sold in this configuration",
  mode_switch_conflict: "Choose one purchase mode before continuing",
  subscription_active: "Subscription active",
  subscription_paused: "Subscription paused",
  subscription_cancelled: "Subscription cancelled",
  subscription_payment_blocked: "Payment update required",
  delivery_protected: "Next delivery protected",
  save_offer_shown: "Retention offer available",
} satisfies Labels<typeof storefrontAnchor.state>;

export const fieldLabels = {
  email: "Email",
  first_name: "First name",
  last_name: "Last name",
  phone: "Phone",
  address_line1: "Address",
  address_line2: "Address, line 2",
  city: "City",
  postal_code: "Postal code",
  address_region: "State / region",
  terms_accepted: "I accept the terms",
} satisfies Labels<typeof storefrontAnchor.field>;
```

Show a state anchor with visible text, on the element that shows the state.

## Run one flow per starter surface

When a starter application exposes `@starter/shared/checkout-browser` and
`@starter/shared/checkout-flow` (available from starter 1.8.0), its managed
pages and scaffolded checkout, payment status and recovery blocks share one
browser flow rather than sending checkout operations directly:

1. Wire `createBrowserCheckoutFlow({ ...options, transport: act })` in one
   client module (`bindings.ts` in the scaffold) and call
   `captureCompletionEntry()` at bootstrap before rendering so completion tokens
   and account-handoff fragments move into memory/tab storage and leave the URL.
2. Create one flow per mounted checkout or payment-status surface, call
   `begin()` after first render, render `getSnapshot()` on every `subscribe`
   notification, and call `dispose()` on unmount.
3. Update reviewed details with `updateReview`, call
   `markReviewPresented(review.revision)` while the amount and disclosure are on
   screen, pass consent via `setConsent(review.revision, checked)`, and submit
   through `placeOrder()` (which refreshes expired or invalidated quotes in
   `refresh_required` instead of creating an order).
4. For card surfaces, pass `recordReturn` to `attachPaymentElement` and display
   the card's frozen `amount` and `tax` rather than a current quote. For
   redirect rails, expose a valid `https:`/`http:` `destination` on
   `continue_payment`, or offer sandbox settlement controls when admitted by
   the host.
5. Reject any recovery, order, or payment reply outside the inspected order
   lineage with `starter_recovery_unavailable`, keeping nothing from that reply.

## Tab scope and storage denial

Keep the continuation record in per-tab storage such as `sessionStorage`. A
record shared across tabs can end a key while another tab's create is still on
its way. When the stored record names another purchase, for example after a
new purchase started elsewhere, an instance drops what it learned about the
earlier one on its next command that reads the record.

`StorageFailurePolicy` has two members: `refuse`, the default, sends nothing
when a new identity does not read back; `continue_unpersisted` is deprecated
and sends with an identity a reload cannot find, which can create a second
order. `getOrCreateContinuationId` takes the policy per call.
`createPurchaseContinuation` takes no storage failure policy. If a write
throws, a written record reads back as absent, or the controller detects a
record change during submit admission, it sends nothing and reports
`storage_unavailable` in the snapshot, with any write error in `error`.
A storage read that throws during admission rejects the command before it
sends. Tell the buyer how to restore storage access, refresh the current
checkout state before retrying, or get help resolving the existing purchase.
Each submit derives its command key from the continuation identity and
attempt it admitted for that payload.

In the managed starter, a failed write probe preserves any readable checkout
record in page memory. If the page cannot determine whether a record exists,
restore access to tab storage and reload this checkout before submitting.
When a request may still reach the host, use the earlier-order panel to resume
or retry cancellation. For new native managed checkouts, a no-order reply
releases the saved key only after the pending request's deadline and a check
in the session that submitted it. Older dispatched records use their original
deadline and lookup behavior. When the host refuses the first submit because
the session changed during review, the starter refreshes the quote for the
current session. Review it before trying again.

The starter reuses a prepared total only under the key that dispatched it.
A fresh checkout uses the amount reviewed for that purchase. If the card
handoff lacks a valid order total or currency, choose Continue payment again
to reopen the same order, including when the page is keeping the key in memory.

## One purchase mode per order

Let the buyer choose explicitly between a one-time purchase and a subscription
before the order is created. One order that holds both is not supported yet:
see [`mixed_purchase_modes_per_order`](../../reference/storefront-capabilities.md#mixed_purchase_modes_per_order).

## Maturity

`@openlup/platform/storefront` is a stable subpath. Its identity types and
their constructors, the continuation record and its four functions, the
storage, transport, identifier, failure-classifier, outcome-classifier,
changed-payload-policy, client-event-reporter and `StorageFailurePolicy` bindings,
`recoverAmbiguousSubmit` with `AmbiguousSubmitRecovery`, the pending-resume
functions (`checkPendingResume`, `decidePendingResume`, `applyPendingResume`) with
`PendingResumeDecision`, and the controller (`createPurchaseContinuation`,
`isLateCreatePending`, `PurchaseContinuation`, `PurchaseContinuationBindings`,
`PurchaseContinuationSnapshot`), the display amounts (`DisplayAmount`,
`toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `formatDecimalAmount`,
`toReportingNumber`), quote projections and sessions (`QuoteView`,
`quoteViewSchema`, `QuoteDisclosure`, `QuoteDisclosureKind`,
`QuoteNotAcceptableReason`, `projectQuoteView`, `createQuoteSession`,
`QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`), and
subscription action availability (`evaluateSubscriptionActionAvailability`,
`subscriptionFactsSchema`, `SubscriptionFacts`, `SubscriptionActionPolicy`,
`SubscriptionActionAvailability`, `SubscriptionLifecycleStatus`,
`SubscriptionActionName`) follow the stable policy.
Every other symbol of the entry is tagged `@experimental` and may still change
in a minor release, namely `storefrontAnchor` (`StorefrontAnchor`,
`StorefrontValueName`) and the payment-element bindings (`attachPaymentElement`,
`PaymentElementBinding`, `PaymentElementHandle`, `PaymentElementView`,
`PaymentElementResult`). `@openlup/platform/lifecycle` is an
experimental subpath, and `@openlup/platform/storefront/testing` is a testing
subpath whose symbols are experimental. Read the
[maturity reference](../../reference/maturity.md) of the installed version
before you rely on a symbol: it lists each symbol whose maturity differs from
its subpath.

The scenarios a storefront proof runs, the verdict it writes and the
capabilities a store can build are generated references:
[storefront scenarios](../../reference/storefront-scenarios.md),
[storefront verdict](../../reference/storefront-verdict.md) and
[storefront capabilities](../../reference/storefront-capabilities.md).
For the managed starter's own checkout page, see
[starter ownership](../../concepts/starter-ownership.md).

## Supported platforms

The controller runs in any browser that runs your bindings: storage, requests
and identifiers come from them. The packages require Node 24 or later for your
server and build. The storefront proof the platform runs drives Chromium
through Playwright on Node 24; it proves no other browser.

## The proof file

`owned/storefront-proof.json` is the store's own file: it says what the
storefront proof runs against. `parseStorefrontProofFile` from
`@openlup/platform/lifecycle` checks its shape and never throws. PostgreSQL
proof uses the shipped values when the file is absent. Fixture runs require
the file. If your store has no file after an upgrade, create one before
starting the fixture host or running fixture proof or state capture.

| Field | What it does |
| --- | --- |
| `formatVersion` | `1`. |
| `configurations` | The store configuration ids to prove. With managed pages alone, list exactly one. A declared client can prove several. Each id must exist in the store, and a supplied PostgreSQL database supports one configuration per run. |
| `widths` | Viewport widths in CSS pixels; every scenario runs at each. |
| `routes` | `surfaces`: a path per surface (`product`, `cart`, `checkout`, `account`), without query or fragment. `selectionEntry`: per purchase mode, a route that opens the cart with the first sellable product at its minimum quantity. |
| `changedPayloadPolicy` | `refuse_changed` or `update_in_place`: the policy your server applies; see [What the package owns and what you declare](#what-the-package-owns-and-what-you-declare). Absent or unknown reads as `refuse_changed`. |
| `autoProgress` | Buyer actions your UI performs by itself. |
| `buyer` | Buyer details the proof types instead of its defaults. `email` is refused: the e-mail names the run's buyer. |
| `recheck` | The command that reruns one scenario; `{scenario}` is replaced by its id. The shipped value runs the `proof:postgres` script for that scenario. |
| `adapterModule` | Refused on the starter; see [Anchors or an adapter](#anchors-or-an-adapter). |
| `host` | Fields of your own; the package never reads them. |

This example uses the stock starter's `supplements` configuration at two
widths. For a customized store, pick an id from `configurations` in
`owned/store.config.ts` and update the routes for that configuration.

```json
{
  "formatVersion": 1,
  "configurations": ["supplements"],
  "widths": [390, 1280],
  "routes": {
    "surfaces": { "product": "/products", "cart": "/cart", "checkout": "/checkout", "account": "/account" },
    "selectionEntry": {
      "one_time": "/cart?mode=one_time&line=ASTER-DAWN-60%3A1",
      "subscription": "/cart?mode=subscription&line=ASTER-DAWN-60%3A1"
    }
  },
  "changedPayloadPolicy": "refuse_changed",
  "autoProgress": []
}
```

## Anchors or an adapter

The starter runs scenarios against the storefront anchors on managed or
declared clients. It refuses `adapterModule` during proof-file validation,
because an adapter module would run store code before any container starts.

A store that runs `runStorefrontScenario` from `@openlup/platform/storefront/testing`
in its own harness may pass a `StorefrontAdapter`. Each adapter field
overrides the proof file, which overrides the runner's defaults. Add a field
only where your UI departs from the anchors, the default arrangement of the
buyer's details or the default request matchers.

### Upgrade a custom testing harness

1. Move state selectors from `actions` to `states`. Keep action selectors
   in `actions`.
2. Move `commands.keyHeader` to a sibling `keyHeader` in the adapter or
   runner options. Keep the `create` and `read` matchers in `commands`.

Harnesses that use markup anchors and the default header keep their proof
declarations. Both selector maps use unprefixed names. Additional command
names can record requests alongside `create` and `read` in the verdict.

```ts
import {
  createPostgresStorefrontObserver,
  runStorefrontScenario,
  type PageHandle,
  type StorefrontAdapter,
} from "@openlup/platform/storefront/testing";
import { digestStorefrontFiles, parseStorefrontProofFile } from "@openlup/platform/lifecycle";

type Session = { query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }> };

const adapter: StorefrontAdapter = {
  states: { awaiting_payment: "#payment-panel" },
  actions: { place_order: "#checkout-submit" },
  commands: {
    create: { method: "POST", path: "/api/checkout" },
    read: (request) => request.method === "POST" && request.path === "/api/checkout/status",
  },
  keyHeader: "x-command-key",
  autoProgress: [],
  recheck: "npx playwright test storefront --grep {scenario}",
};

export async function proveScenario(scenario: string, page: PageHandle, session: Session, proofText: string, client: Uint8Array) {
  const parsed = parseStorefrontProofFile(proofText);
  if (!parsed.ok) throw new Error(`${parsed.refusal.code}: ${parsed.refusal.fix}`);
  const { proofFile } = parsed;
  const proofDigest = await digestStorefrontFiles([{ path: "storefront-proof.json", bytes: new TextEncoder().encode(proofText) }]);
  return runStorefrontScenario({
    scenario,
    page,
    observer: createPostgresStorefrontObserver(session, { exclusive: true }),
    tier: "postgres_sandbox",
    profile: proofFile.configurations[0] ?? "main",
    width: proofFile.widths[0] ?? 1280,
    proofFile,
    adapter,
    build: {
      packages: [{ name: "@openlup/platform", version: "1.0.0" }],
      clients: [{ name: "web", digest: await digestStorefrontFiles([{ path: "index.js", bytes: client }]) }],
      proofFile: proofDigest,
    },
    harness: { runnerVersion: "1.0.0" },
    runId: crypto.randomUUID(),
    clock: { now: () => Date.now() },
  });
}
```

`createPageHandle` builds the `PageHandle` from a Playwright page. When a
scenario requires an offer, its expected state and the buyer's control must
appear together. The runner checks that the control is visible, enabled, stable
and can receive pointer input without clicking it. A custom page handle must
implement `observeOffers` to prove a required offer.

Without an `outcomes` driver, a scenario that needs a payment outcome ends `not_run`. A
matcher sees only the method and the path, so a store whose operations share
one endpoint cannot tell a create from a read.

## The observer

The observer counts the run buyer's orders, payable orders, stock holds,
payment attempts and captures. `createPostgresStorefrontObserver` reads them
from the platform's own tables over one database session. Pass
`exclusive: true` only for a database that belongs to this one run: the runner
then also requires that no payable order appears outside the run's buyers. The
reading role needs `SELECT` on those tables and must own them or have
`BYPASSRLS`. The starter's proof binds this observer to its disposable
database.

Write your own `StorefrontObserver` only when your ledger is not that
database. The `kind` an observer reports is recorded in the verdict but not
verified.

## Run the proof

```sh
./lifecycle proof postgres
./lifecycle proof postgres --scenario <id>
```

The `proof:postgres` script runs the same command. It refuses its arguments
and the proof file before any Docker call. It then installs, migrates and seeds
a disposable PostgreSQL database for each configuration, and runs every
scenario of the installed catalogue at every width, each with its control
run. `--scenario` runs one scenario.

For a proof without Docker, supply a fresh PostgreSQL 16 cluster dedicated to
one proof. Use the PostgreSQL version pinned in the starter's Compose file.
Give the cluster an empty database owned by its bootstrap login
and pass that login's URL with the database named explicitly. The qualified
installation creates cluster-wide roles, so give the proof exclusive use and
discard the cluster after the run, including after a failed installation.

```sh
./lifecycle mark-disposable --database-url "$PROOF_DATABASE_URL"
./lifecycle proof postgres --database-url "$PROOF_DATABASE_URL" --static-root dist
```

The marking command requires an empty database. The proof's first SQL
statement reads the starter demonstration marker. It refuses an absent or
different marker and checks that the marked database is still empty before
installing. The provisioner owns the supplied cluster's cleanup.

Without a `host.client` declaration, pass `--static-root` with either database
setup to serve a built client directory containing `index.html` and regular
assets. The verdict digests the files in that directory and the build phase
reports zero. The proof builds
the client locally when this option is omitted.

It prints the build, install, migrate, seed and run times in milliseconds,
one summary line and one line per finding,
then exits 0 only when every verdict is as expected. The summary counts the
verdicts that are as expected by result; a `not_run` counts there only when
the sandbox cannot produce an outcome the scenario needs. Every other verdict
counts as `other`, with an `UNEXPECTED` line that says why. It reads only the
verdicts its own run wrote. The expected result of each scenario on the
pristine starter is in the store's own proof notes, docs/proof.md.

## Preview and prove without a database

Fixture host startup, proof and state capture require a readable format-1
`owned/storefront-proof.json`. List each active configuration and its product,
cart and checkout surface routes. Include a one-time selection entry and an
entry for each other purchase mode the scenarios use.

On macOS or Linux, install the Playwright Chromium headless shell, then run the
fixture proof.

```sh
npx --no -- playwright install chromium --only-shell
./lifecycle proof fixture
./lifecycle preview --states --json
```

The starter's `proof:fixture` npm script runs the same command. It builds the
store and its fixture payment module, then runs the storefront runner and specs
under `owned/browser/` against a loopback fixture host. It checks the widths in
`owned/storefront-proof.json` and 320 pixels. To recheck a single scenario at one width, use the command in
its finding or run
`./lifecycle proof fixture --scenario duplicate_submit --width 1280` if
1280 pixels is declared in your proof file.
The summary names the tier, client build and verdict directory.

A fresh fixture checkout takes the payable `expectedTotal` from
`offer.validate`, with the same amount and currency rules as a PostgreSQL
checkout. If the total changed, show the refreshed quote and ask the buyer to
accept it before retrying. An exact replay keeps its original order, and a
changed payload under that key follows the store's proof replay policy.

The state list needs no running host. Each row gives the state address, surface,
expected anchor, how it is reached, and the facts and actions it must show.

Run the starter's `states:sheet` npm script to capture its fixture states at 320
and 1280 pixels. Open the `index.html` file at the path the command prints for
the screenshots and obligations, or read `index.json` beside it.
An unavailable state, missing anchor or hidden anchor appears as a warning.
Use `./lifecycle verify` for sell status.

Run the starter's `build` and `build:fixture` npm scripts to build the client
and fixture payment module. Then pass `--data-mode fixture` to the starter's
`start` npm script. Open a
listed `/api/fixtures/state/<state-id>` address on that origin or set the opening
state with `--fixture-default-state <state-id>`. Pass `--port 0` to take an
available loopback port. To expose the fixture deliberately, pair
`--listen 0.0.0.0` with `--allow-fixture-non-loopback` and choose a fixed port.
`--public-origin` admits a preview origin. `--fixture-frame-ancestor` requires
HTTPS preview origins.

The card retry fixture opens a scripted payment form on the existing attempt.
A tax-exclusive configuration can open `checkout.tax_added` directly or set it
as the default. The fixture applies a fictional 7.5 percent rate to discounted
products and charged shipping. The builder, cart and reviewed checkout show
the quoted tax and payable amount, including zero tax. Card forms keep the
order's original amounts through reload and same-attempt retry. Destination
tax and live checkout keep their existing qualification requirements.

Fixture mode refuses database credentials and unknown state or scenario names.
A refusal gives the
observed condition, cause, fix and recheck. See the starter's proof notes
for the host flags and measurement commands.

## Tiers and what each does not prove

| Tier | What it drives | What it does not prove |
| --- | --- | --- |
| `postgres_sandbox` | The store over a disposable PostgreSQL database and the sandbox payment simulator | A live payment provider; provider-issued actions such as an [embedded card element](../../reference/storefront-capabilities.md#embedded_card_element) or [saving a payment method](../../reference/storefront-capabilities.md#storefront_payment_method_setup); any browser other than Chromium |
| `fixture_preview` | The store with scripted checkout sessions, their fixture ledger, and the embedded payment form | A database installation, durable purchase, migration replay or real provider behavior |

A tier is the caller's claim: the runner records it and does not verify it.
Whether a scenario runs depends on the outcomes the driver declares, never on
the tier.

Playwright checks a required offer in several browser calls. It matches,
measures and rechecks the same control, so it can miss page changes that are
undone between calls.

Run `./lifecycle verify` to see which purchase-continuation obligations your
current build has proven. The starter uses the profiles in
`owned/storefront-proof.json` or the shipped profile when the file is absent.
Fixture readiness requires browser verdicts at 320px and 1280px for each profile, while PostgreSQL readiness (`postgres_sandbox`) requires 1280px (`widths: [1280]`). Add extra widths to the proof file and rerun the corresponding tier if you widen coverage. Verification uses the newest verdict for each slot and checks it against
the current build and the starter proof judge. Each rejected verdict appears
as `failed` with a refusal for its own slot. To earn credit, the verdict
must use a compatible observer and record the scenario's required control.
If the proof file is malformed, verification still reports application
observations and names the file in a finding with a fix and recheck. If
`owned/storefront-proof.json` cannot be read as a file, for example because
the path is a directory, verification stops with exit code 74.

Run `./lifecycle proof fixture --scenario paid_pending_activation` to prove
the pending-activation UI. The fixture verdict is required at both widths.
Verification reports the PostgreSQL coverage gap even when the reachable
requirements are met. PostgreSQL evidence for this scenario needs a driver
that produces `activation_pending`.

## A local verdict is a claim

Each scenario with a control runs twice: a clean run, then a control run under
a second buyer. The control can block commands, omit a buyer action, or
forbid progress under an undeclared changed-payload policy. In
`client_action_pending_reload_return`, it blocks status reads and creates from
element confirmation on. The control run must not reach the state the control
rules out. Without it, a page that shows "paid" from its own state would
pass. `vacuous` means the control run reached that state anyway, so the
clean run proves nothing: it is not a pass. `not_run` is missing evidence.

The build a verdict names is supplied by the harness and not verified. A gate
outside the store, such as a release check, never trusts a printed summary or
an exit code. It loads the verdict file itself and parses it with
`parseStorefrontVerdict`. Supply the scenario, tier, configuration (`profile`),
channel, width in CSS pixels, expected result and build from the gate's own
requirements. Require `passed` when the scenario must demonstrate progress.
Request `safety_only` explicitly when the gate requires only the safety result.
The gate rejects every other result, even if its configuration requests it.
The accepted verdict still reports what the harness claims about that run.

```ts
import { parseStorefrontVerdict, type StorefrontVerdict } from "@openlup/platform/lifecycle";

type Build = Pick<StorefrontVerdict["build"], "packages" | "clients" | "proofFile">;
type RequiredEvidence = Pick<StorefrontVerdict, "tier" | "profile" | "channel">
  & { width: number | undefined; result: "passed" | "safety_only" };

const keys = (build: Build): string =>
  JSON.stringify([
    build.packages.map(({ name, version, integrity }) => JSON.stringify([name, version, integrity ?? null])).sort(),
    build.clients.map(({ name, digest }) => JSON.stringify([name, digest])).sort(),
    build.proofFile,
  ]);

export function acceptVerdict(text: string, scenario: string, ownBuild: Build, required: RequiredEvidence): true {
  const parsed = parseStorefrontVerdict(text);
  if (!parsed.ok) {
    const { code, observed, cause, fix, recheck } = parsed.refusal;
    throw new Error(`${code}. Observed: ${observed} Cause: ${cause} Fix: ${fix} Recheck: ${recheck}`);
  }
  const { verdict } = parsed;
  const recheck = "Rerun the required scenario and proof tier against the expected build, then check the new verdict.";
  if (verdict.result !== "passed" && verdict.result !== "safety_only") {
    throw new Error(`Observed result=${JSON.stringify(verdict.result)}. This gate requires passed or safety_only. ${recheck}`);
  }
  const expected = { ...required, scenario };
  for (const field of ["scenario", "tier", "profile", "channel", "width", "result"] as const) {
    if (verdict[field] !== expected[field]) {
      throw new Error(`Observed ${field}=${JSON.stringify(verdict[field]) ?? "absent"}.
This gate requires ${field}=${JSON.stringify(expected[field]) ?? "absent"}. ${recheck}`);
    }
  }
  if (keys(verdict.build) !== keys(ownBuild)) {
    throw new Error(`The verdict names a different build. This gate requires the selected package set, client digests and proof-file digest. ${recheck}`);
  }
  return true;
}
```

## Refusals

The starter's storefront proof and the proof-file parser refuse with these
codes. Each prints what it observed, its cause, its fix and how to recheck.

| Code | Cause | Fix |
| --- | --- | --- |
| `starter_argument_unknown` | A supplied option is unknown, repeated or missing its value. | Use the options shown by the refusal. |
| `starter_proof_database_url_invalid` | The database URL is absent or invalid. | Specify a PostgreSQL login and database in the URL itself and omit startup options. |
| `starter_proof_database_marker_required` | The supplied database lacks the starter demonstration marker. | Mark an empty database in a fresh disposable cluster with `./lifecycle mark-disposable`. |
| `starter_proof_database_marker_unreadable` | The proof could not read the marker. | Check the disposable database connection and login. |
| `starter_proof_database_occupied` | A marking or proof target already contains user relations. | Provision a fresh disposable cluster with an empty database. |
| `starter_proof_database_mark_failed` | The marking command could not read or comment on the database. | Check the connection and use the database owner login. |
| `starter_proof_database_failed` | Installation or startup on the supplied cluster failed. | Check the phase and the cluster's PostgreSQL version, ownership and freshness. |
| `starter_storefront_scenario_unknown` | `--scenario` names an id the installed scenario catalogue does not have. | Name one of the ids it lists, or leave `--scenario` out. |
| `starter_storefront_proof_file_unreadable` | The proof file exists but cannot be read as a file. | Make it a readable regular file. For PostgreSQL proof, you can remove it to use the shipped defaults. |
| `starter_fixture_proof_unreadable` | Fixture startup could not read the owned proof file. | Create or repair `owned/storefront-proof.json` and rerun the fixture proof. |
| `starter_fixture_proof_routes_required` | The file omits the active configuration, a required surface route or the one-time selection entry. | Add the configuration, product, cart and checkout routes, and the one-time entry. Rerun the fixture proof. |
| `starter_fixture_tax_adapter_required` | `checkout.tax_added` was requested with inclusive prices. | Open it with a tax-exclusive configuration or choose a compatible fixture state. |
| `starter_fixture_selection_entry_required` | The opened fixture state or scenario needs a missing purchase-mode selection entry. | Set `routes.selectionEntry` for that mode and reopen the fixture address or rerun the scenario. |
| `storefront_proof_file_invalid` | The proof file is not a JSON object, or does not match format version 1 at the path it names. | Write it as format version 1 and correct that path. |
| `storefront_proof_file_version_unsupported` | The installed parser does not know the file's `formatVersion`. | Install an `@openlup/platform` version that supports it, or write the file as format version 1. |
| `starter_storefront_adapter_unsupported` | The proof file names `adapterModule`. | Remove `adapterModule`. |
| `starter_storefront_proof_configuration_count` | The proof for managed pages alone lists more or fewer than one configuration. | List exactly one configuration id. |
| `starter_storefront_proof_configuration_unknown` | The configuration it names is not one of the store's configurations. | Name one of the ids it lists. |
| `starter_storefront_runner_unisolated` | The installed page handle cannot clear the browser's state between the clean and the control buyer. | Install an `@openlup/platform` release whose `createPageHandle` provides `clearClientState`. |
| `starter_storefront_build_identity_unavailable` | A package or build is missing, or the supplied static root is invalid. | Install the packages, build the client, or pass a readable built client directory. |
| `starter_storefront_outcome_undeclared` | The runner asked for an outcome the sandbox driver does not declare. | Run the scenario with a driver that declares that outcome. |
| `starter_storefront_outcome_control_missing` | No enabled sandbox simulate button for the outcome appeared, or it could not be clicked. | Show one enabled sandbox simulate button with the outcome's marker value while the payment is awaited. |
| `starter_storefront_outcome_control_ambiguous` | Several elements carry the outcome's marker value. | Render one sandbox simulate group at a time. |
| `starter_storefront_late_answer_subject` | The run's buyer does not own exactly one order with one sandbox payment attempt, or the page's purchase record does not name that order with a token. | Settle late only for a buyer with one order and one pending attempt, while the payment-status page holds that order's record. |
| `starter_storefront_late_answer_refused` | The sandbox refused to settle the pending attempt. | Make the attempt the order's active, uncaptured attempt and the order payable, then settle it again. |
| `starter_storefront_run_tag_invalid` | The run tag is not 8 to 64 letters, digits and hyphens. | Start the proof with `./lifecycle proof postgres`, which sets a fresh tag. |
| `starter_storefront_run_manifest_invalid` | The run's manifest is not a list of runs. | Delete the manifest it names and run the proof again. |
| `starter_storefront_verdict_missing` | A scenario and width of this run wrote no verdict. | Read the Playwright output above for the test `storefront proof <scenario> at <width>`. |
| `storefront_verdict_invalid` | A verdict file of this run does not match format version 1. | Write the verdict as format version 1 and correct the path it names. |
| `storefront_verdict_version_unsupported` | The installed parser does not know the verdict's `formatVersion`. | Read it with an `@openlup/platform` version that supports its format. |

The disposable database and host the proof starts refuse with
`starter_database_browser_*` codes; `./lifecycle refusals` lists each with its
fix.

## Repair a red verdict

1. Take the verdict's first finding in judgement order: its `code` and its case.
2. Open that code's heading under
   [Finding codes](../../reference/storefront-verdict.md#finding-codes) and
   find the row of that case.
3. Apply that row's **Fix**. The fix belongs to the code and the case, not to
   the verdict's result.
4. Use the row's **Part at fault** to find where the edit goes (table below).
5. Recheck with the scenario's recheck command.

| Part at fault | Where the edit goes |
| --- | --- |
| The UI | The page's bindings or markup: the command key, the replay, the anchors it shows, or the state it renders |
| The adapter or proof file | `owned/storefront-proof.json`, or the adapter passed to `runStorefrontScenario` |
| The harness | The command or spec that drives the run: build, browser context, isolation, the run tag |
| The observer | The ledger reader, or the database it reads |
| The outcome driver | The declared outcomes and the controls they press on the page |

A result says what kind of evidence is missing or wrong; only the code's row
says what to change:

- `not_run` is missing evidence, never a pass. Any of the five parts can be at
  fault, the UI included: a page that performs an action by itself without
  declaring it in `autoProgress` ends
  [`auto_progress_undeclared`](../../reference/storefront-verdict.md#auto_progress_undeclared).
- `vacuous` means the page showed progress that the control run should have
  ruled out, so the clean run's progress proves nothing. The finding also
  records a state seen during a control step that disappeared before the
  settled `observedAnchors` sample. Each case of
  [`vacuous_progress`](../../reference/storefront-verdict.md#vacuous_progress)
  has its own fix: show the state only from a server answer; declare an action
  the page performs by itself; or apply and declare one changed-payload policy.
