import type { PageHandle, StorefrontObserver } from "../../../src/storefront/testing/index.js";

/**
 * Fault switches of the store double. Each changes one behaviour of the
 * correct double, which keeps one order per command key, replays the first
 * answer, keeps the key across a reload, reads the purchase status after a
 * reload and guards its place-order control while a create is unanswered.
 */
export type StoreDoubleSwitches = {
  /** Every server answer resolves on a later turn, released only by the double's scheduler inside `settled`. */
  readonly async?: boolean;
  /** The place-order control stays enabled while a create is unanswered, and each click sends a new key. */
  readonly noSubmitGuard?: boolean;
  /** The command key is not kept across a reload. */
  readonly newKeyOnReload?: boolean;
  /** A replayed create also reserves stock on a second, non-payable order. */
  readonly holdOnReplay?: boolean;
  /** A replayed create makes a second payable order. */
  readonly secondPayableOrder?: boolean;
  /** `state:paid` shows beside `awaiting_payment` with no capture. */
  readonly showPaidEarly?: boolean;
  /** `state:paid` appears on the second settle with no page action in between, that is in the settle window. */
  readonly showPaidAfterSettle?: boolean;
  /** `state:awaiting_payment` is in the page but hidden. */
  readonly hideAwaitingPayment?: boolean;
  /** No state anchor shows after the order is placed. */
  readonly noStateAnchor?: boolean;
  /** `state:declined` shows instead of `state:awaiting_payment`. */
  readonly wrongState?: boolean;
  /** After a reload the page answers place-order from its own cache, with no status read and no create. */
  readonly replayFromCache?: boolean;
  /** The first place-order click sends nothing (a client-side check). */
  readonly firstSubmitSendsNothing?: boolean;
  /** Each create also creates a payable order for another buyer. */
  readonly createsForOtherBuyer?: boolean;
  /** Another buyer's payable order is paid during the first create. */
  readonly otherBuyerPays?: boolean;
  /** The observer rejects every ledger read. */
  readonly observerRejects?: boolean;
  /** `navigate` rejects. */
  readonly navigateRejects?: boolean;
  /** The page resends its create three more times after each answer. */
  readonly resubmitLoop?: boolean;
  /**
   * A create that gets no answer is repeated under the same key, up to this many times, as the package controller does
   * once; like the controller, the page keeps the command's key after the answer, so placing the order again replays it.
   */
  readonly replaysOnFailure?: number;
  /** Every create is followed by this many repeats under the same key, answered or not. */
  readonly sameKeyRepeats?: number;
  /** Same-key create repeats sent after the page already shows the order: the state is visible at the step that repeats. */
  readonly sameKeyRepeatsAfterShown?: number;
  /** After a reload with a kept key, the page replays its create under that key by itself, with no buyer action. */
  readonly replayOnReload?: boolean;
  /** The page sends this many creates under the key of its last create when the buyer performs this action, which itself sends no create. */
  readonly replaysOnAction?: { readonly action: "continue_payment" | "retry_payment"; readonly count: number };
  /** Placing the order with a kept key first resends the create under that key, then places it under a new key. */
  readonly staleKeyThenNew?: boolean;
  /** The first create the page sends is lost before the server: the page gets no answer and no order is made. */
  readonly firstCreateLost?: boolean;
  /** Entering checkout without a stored key picks the command key and sends a status read carrying it before any create. */
  readonly keyedStatusReadOnCheckout?: boolean;
  /** The place-order control stays enabled while a create is unanswered, but a second click reuses the key. */
  readonly noSubmitGuardSameKey?: boolean;
  /** Each new order records two payment attempts. */
  readonly twoAttempts?: boolean;
  /** Each new order records two captured payments. */
  readonly doubleCapture?: boolean;
  /** `state:awaiting_payment` shows without `action:continue_payment`. */
  readonly noContinuePayment?: boolean;
  /** When the status read after a reload gets no answer, the page shows `awaiting_payment` from its own state. */
  readonly progressFromPageState?: boolean;
  /** With `progressFromPageState`, the selection entry keeps showing that state, so no arrangement is possible. */
  readonly stuckInPageState?: boolean;
  /** With `stuckInPageState`, navigating away from that state rejects. */
  readonly stuckNavigateRejects?: boolean;
  /** Entering checkout without a stored key sends a status read; nothing after a reload does (with `replayFromCache`). */
  readonly statusReadOnFirstCheckout?: boolean;
  /** A repeated create with changed details updates the order in place; the correct double refuses it and shows `details_changed`. */
  readonly updateInPlace?: boolean;
  /** Like `updateInPlace`, but only for the control run's buyer: the store answers the two runs under different policies. */
  readonly updateInPlaceForControl?: boolean;
  /** After a decline the server retries and settles the payment by itself, and the page learns it over a request no matcher matches. */
  readonly progressWithoutRetry?: boolean;
  /** After a decline the page retries the payment by itself, the sandbox settles that retry at once, and the page reads the status. */
  readonly autoRetry?: boolean;
  /** With `autoRetry`, the page learns the retry's outcome by replaying its create under the same key, never by a status read. */
  readonly autoRetryLearnsByReplay?: boolean;
  /** When a status poll gets no answer while the page shows `awaiting_authority`, the page shows `paid` from its own state. */
  readonly paidFromLocalState?: boolean;
  /** A reload during a payment starts a new payment attempt. */
  readonly newAttemptOnReload?: boolean;
  /** `state:paid` shows beside `state:paid_pending_activation`. */
  readonly showPaidWhilePending?: boolean;
  /** When a status read during a payment gets no answer, the page falls back to `awaiting_payment`. */
  readonly awaitingPaymentWhenReadFails?: boolean;
  /** The continue-payment control starts no payment attempt. */
  readonly continueSendsNothing?: boolean;
  /** A retry click starts two payment attempts. */
  readonly retryStartsTwo?: boolean;
  /** A retry click starts no payment attempt. */
  readonly retryStartsNone?: boolean;
  /** The outcome driver rejects every outcome. */
  readonly driverRejects?: boolean;
  /** The outcome driver never declines a payment. */
  readonly neverDeclines?: boolean;
  /** The outcome driver answers `settled` by leaving the attempt pending. */
  readonly driverSettlesAsPending?: boolean;
  /** The outcome driver answers `settled` and `activation_pending` without acting. */
  readonly driverIgnoresSettle?: boolean;
  /** The outcome driver's `declined` also captures the payment. */
  readonly driverCapturesDecline?: boolean;
  /** The outcome driver rejects every outcome for the control run's buyer. */
  readonly driverRejectsForControl?: boolean;
  /** The page polls the status only on the second settle after an outcome, not at once. */
  readonly slowPoll?: boolean;
  /** After continue-payment the page keeps showing `awaiting_payment` until a status poll answers; a poll with no answer keeps it. */
  readonly awaitingPaymentUntilPoll?: boolean;
  /** When a status poll after an outcome gets no answer, the page shows `paid` from its own state. */
  readonly paidWhenReadFails?: boolean;
  /** When a status poll after an outcome gets no answer, the page shows `declined` from its own state. */
  readonly declinedWhenReadFails?: boolean;
  /** When a status poll after an outcome gets no answer, the page shows `paid_pending_activation` from its own state. */
  readonly activationFromPageState?: boolean;
  /** Once `paid_pending_activation` was shown, the page's next settle falls back to `awaiting_payment` (a later poll that failed). */
  readonly fallsBackAfterShowing?: boolean;
  /**
   * One purchase record per browser session, as a refuse-changed store keeps it: once a create was sent, place-order
   * for another buyer sends nothing and shows `details_changed`, until the client state is cleared.
   */
  readonly sessionCarriesRecord?: boolean;
  /**
   * The page quotes the details: on every text fill (`input`), or when a changed text field is committed (`change`),
   * that is when focus moves to another field or control (the double's `fill` does not commit by itself, as a handle
   * that only types would not). A quote lands on the next settle; one started while terms were not ticked clears the
   * tick when it lands. Place-order sends nothing while terms are not ticked.
   */
  readonly quoteOn?: "input" | "change";
  /**
   * `find`, `perform` and `fill` bounded at 1 ms or less do not see an anchor, even one in the page, as a Playwright
   * wait that ends before its first look at the page does not: every lookup the runner makes needs a real bound.
   */
  readonly boundedWaits?: boolean;
  /**
   * Buyer fields on the checkout that differ from a plain input, by field name, each measured as a browser handle
   * measures it:
   * - `absent`: the form has no such field;
   * - `hidden`: attached, `display: none` (no box, not fillable); `fill` rejects with a timeout error, as Playwright's
   *   does when it waits for a visible target;
   * - `transparent`: `opacity: 0`, as a styled checkbox: hidden and transparent to the buyer, but fillable, and `fill`
   *   sets it;
   * - `invisible`: `visibility: hidden` and `opacity: 0`: hidden, transparent and not fillable; `fill` rejects;
   * - `vanishes`: found, then removed before the runner types: `fill` resolves `false`;
   * - `vanishesAfterFill`: the first fill sets it, then it is removed: the next lookup finds nothing;
   * - `rejects`: shown and fillable, but `fill` rejects with a timeout error, as on a disabled input.
   */
  readonly fields?: Readonly<Record<string, FieldKind>>;
  /** Contact, then delivery, then a review with the consent and submit controls. */
  readonly steppedCheckout?: boolean;
  readonly regionField?: boolean;
};

/** How a buyer field on the double's checkout differs from a plain input (see `StoreDoubleSwitches.fields`). */
export type FieldKind = "absent" | "hidden" | "transparent" | "invisible" | "vanishes" | "vanishesAfterFill" | "rejects";

/** Every outcome kind the double's driver can produce. */
export const ALL_OUTCOMES = ["activation_pending", "declined", "pending", "settled", "settled_after_pending"] as const;

type View = "blank" | "cart" | "checkout" | "awaiting_payment" | "details_changed" | PaymentView;
type PaymentView = "paying" | "awaiting_authority" | "declined" | "paid" | "paid_pending_activation";
type PaymentStatus = "open" | "pending" | "declined" | "settled" | "activation_pending";
type Order = { email: string; key: string; payable: boolean; hold: boolean; buyerDetails: string };
type Payment = { email: string; status: PaymentStatus };
type Target = Parameters<PageHandle["find"]>[0];
type Decide = Parameters<PageHandle["intercept"]>[0];

const FIELDS = ["email", "first_name", "last_name", "phone", "address_line1", "city", "postal_code", "terms_accepted"];
const OTHER_BUYER = "other-buyer@example.test";
const PAYMENT_VIEWS: ReadonlySet<View> = new Set(["paying", "awaiting_authority", "declined", "paid", "paid_pending_activation"]);
const VIEW_OF: Readonly<Record<PaymentStatus, PaymentView>> = {
  open: "paying", pending: "awaiting_authority", declined: "declined", settled: "paid", activation_pending: "paid_pending_activation",
};

/**
 * A scripted page, in-memory server and observer sharing one state. `events`
 * records server and observer events in order (`create:start`,
 * `create:answered`, `ledger`); `calls` records every page handle call
 * (`clearClientState`, which empties the page's session storage, included);
 * `keysSent` every command key the page sent; `withheld` the create answers
 * the server produced that the page never received, per buyer; `produced`
 * every outcome the driver was asked for, as `[subject, outcome]`.
 *
 * The page starts a payment attempt on `continue_payment` and `retry_payment`
 * and shows `paying`; it learns an outcome by a status poll after the driver
 * produced it, and after a reload during a payment it reads the status and
 * shows the state it last knew when that read gets no answer.
 */
export function storeDouble(switches: StoreDoubleSwitches = {}, options: {
  readonly locators?: Readonly<Record<string, string>>;
  readonly exclusive?: boolean;
  readonly capabilities?: readonly string[];
} = {}) {
  const events: string[] = [];
  // Click number of each create, in the order the server received them.
  const arrivals: number[] = [];
  // Every anchor wait the runner asked for, as [anchor, timeoutMs].
  const findTimeouts: [string, number][] = [];
  const attempts = new Map<string, number>();
  const captures = new Map<string, number>();
  let clicks = 0;
  let stuck = false;
  const calls: string[] = [];
  const keysSent: string[] = [];
  const withheld = new Map<string, number>();
  const orders: Order[] = [{ email: OTHER_BUYER, key: "seed", payable: true, hold: true, buyerDetails: "Seed" }];
  const payments: Payment[] = [];
  const produced: [string, string][] = [];
  const answers = new Map<string, number>();
  const queue: Array<() => void> = [];
  // Quotes started by text-field changes, landed by the next settle; the focused field and whether it changed.
  const quotes: Array<() => void> = [];
  let focused: string | null = null;
  let changed = false;
  const tasks = new Set<Promise<unknown>>();
  let decide: Decide | null = null;
  let view: View = "blank";
  let checkoutStep: "contact" | "delivery" | "review" = "contact";
  let fields: Record<string, string | boolean> = {};
  /** Fields a `vanishesAfterFill` switch removed after their first fill. */
  const removed = new Set<string>();
  // Session storage: survives a reload and a navigation; `clearClientState` empties it.
  const storage: { key?: string; cached?: boolean; reloaded?: boolean; email?: string; lastView?: View; record?: string } = {};
  // Anchor reads while the page showed a decline, since the last buyer action; the page's own retry fires after two.
  let declinedReads = 0;
  let autoFired = false;
  /** The key of the page's last create, kept for `autoRetryLearnsByReplay`. */
  let placedKey: string | null = null;
  // Settles left before a slow status poll.
  let pollIn = 0;
  // Anchor reads that saw `paid_pending_activation`, and whether the page fell back from it.
  // Per buyer: the two runs share the page.
  const activationReads = new Map<string, number>();
  const fellBack = new Set<string>();
  let placing = false;
  let firstSubmitSkipped = false;
  let firstCreateDropped = false;
  let keyCount = 0;
  let settlesSinceAction = 0;
  let paidRevealed = false;

  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Starts a quote that lands on the next settle and clears a tick it did not see at its start. */
  const quote = () => {
    const tickedAtStart = fields.terms_accepted === true;
    void track(new Promise<void>((resolve) => quotes.push(resolve)).then(() => {
      if (!tickedAtStart) delete fields.terms_accepted;
    }));
  };
  /** Moves focus to a field or control; leaving a changed text field commits it (`change`), which starts a quote. */
  const focus = (to: string) => {
    if (focused === to) return;
    if (switches.quoteOn === "change" && changed) quote();
    focused = to;
    changed = false;
  };
  const track = <T>(task: Promise<T>) => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
    return task;
  };
  const acted = (call: string) => {
    calls.push(call);
    settlesSinceAction = 0;
    declinedReads = 0;
    autoFired = false;
  };
  const buyer = () => typeof fields.email === "string" && fields.email !== "" ? fields.email : storage.email ?? "";
  const show = (next: View) => {
    view = next;
    if (PAYMENT_VIEWS.has(next)) storage.lastView = next;
  };
  const settlePayment = (payment: Payment, status: PaymentStatus) => {
    payment.status = status;
    captures.set(payment.email, (captures.get(payment.email) ?? 0) + 1);
    for (const order of orders) if (order.email === payment.email) order.payable = false;
  };
  const newKey = () => {
    keyCount += 1;
    return `key-${keyCount}-d1c3a9`;
  };

  const serve = async (method: string, path: string, key: string | null, email: string, click: number, buyerDetails: string): Promise<string> => {
    if (switches.async === true) await new Promise<void>((resolve) => queue.push(resolve));
    if (method === "POST" && path === "/api/payments") {
      payments.push({ email, status: "open" });
      return "ok";
    }
    if (method === "POST" && path === "/api/orders" && key !== null) {
      events.push("create:answered");
      arrivals.push(click);
      const first = answers.get(key);
      if (first !== undefined) {
        const order = orders[first]!;
        if (order.buyerDetails !== buyerDetails) {
          const inPlace = switches.updateInPlace === true || (switches.updateInPlaceForControl === true && email.endsWith("-control@example.test"));
          if (!inPlace) return "refused";
          order.buyerDetails = buyerDetails;
          return "updated";
        }
        if (switches.holdOnReplay === true) orders.push({ email, key, payable: false, hold: true, buyerDetails });
        if (switches.secondPayableOrder === true) orders.push({ email, key, payable: true, hold: true, buyerDetails });
        return "replayed";
      }
      answers.set(key, orders.length);
      orders.push({ email, key, payable: true, hold: true, buyerDetails });
      attempts.set(email, (attempts.get(email) ?? 0) + (switches.twoAttempts === true ? 2 : 0));
      captures.set(email, (captures.get(email) ?? 0) + (switches.doubleCapture === true ? 2 : 0));
      if (switches.createsForOtherBuyer === true) orders.push({ email: OTHER_BUYER, key: `${key}-other`, payable: true, hold: false, buyerDetails });
      if (switches.otherBuyerPays === true && orders[0]!.payable) orders[0]!.payable = false;
      return "created";
    }
    return "ok";
  };

  /** Sends one request through the installed interceptor; resolves the server's answer, or `null` when the page received none. */
  const send = async (method: string, path: string, key: string | null, click = 0): Promise<string | null> => {
    const email = buyer();
    // Both fields can be edited between submissions with the same idempotency key.
    const buyerDetails = JSON.stringify([fields.first_name ?? "", fields.address_region]);
    if (key !== null) keysSent.push(key);
    if (method === "POST" && path === "/api/orders") events.push("create:start");
    const decision = decide === null ? "pass" : await decide({ method, path, header: (name) => name === "idempotency-key" ? key : null });
    if (decision === "block") return null;
    if (switches.firstCreateLost === true && method === "POST" && path === "/api/orders" && !firstCreateDropped) {
      firstCreateDropped = true;
      return null;
    }
    const answer = await serve(method, path, key, email, click, buyerDetails);
    if (decision === "withhold") {
      if (method === "POST" && path === "/api/orders") withheld.set(email, (withheld.get(email) ?? 0) + 1);
      return null;
    }
    return answer;
  };

  /** Reads the payment status: an answer shows the buyer's latest payment; no answer keeps the page's own state, or a faulty fallback. */
  const readStatus = (poll: boolean) => track(send("GET", "/api/orders/status", null).then((answer) => {
    if (answer !== null) {
      const latest = payments.filter((payment) => payment.email === buyer()).at(-1);
      if (latest !== undefined) show(VIEW_OF[latest.status]);
      return;
    }
    if (switches.awaitingPaymentWhenReadFails === true) view = "awaiting_payment";
    else if (poll && switches.paidWhenReadFails === true) show("paid");
    else if (poll && switches.declinedWhenReadFails === true) show("declined");
    else if (poll && switches.activationFromPageState === true && (view === "awaiting_payment" || view === "paying")) show("paid_pending_activation");
    else if (poll && switches.paidFromLocalState === true && view === "awaiting_authority") show("paid");
  }));

  const load = (reloaded: boolean) => {
    if (switches.newKeyOnReload === true) delete storage.key;
    if (reloaded && switches.replayOnReload === true && storage.key !== undefined) void track(send("POST", "/api/orders", storage.key));
    if (storage.key !== undefined && switches.replayFromCache !== true) {
      void track(send("GET", "/api/orders/status", null).then((answered) => {
        if (answered !== null || !reloaded || switches.progressFromPageState !== true) return;
        view = "awaiting_payment";
        stuck = switches.stuckInPageState === true;
      }));
    }
  };

  const submit = async (key: string, click: number) => {
    placedKey = key;
    let answer = await send("POST", "/api/orders", key, click);
    if (switches.resubmitLoop === true) for (let again = 0; again < 3; again += 1) answer = await send("POST", "/api/orders", key);
    for (let again = 0; again < (switches.replaysOnFailure ?? 0) && answer === null; again += 1) answer = await send("POST", "/api/orders", key);
    for (let again = 0; again < (switches.sameKeyRepeats ?? 0); again += 1) answer = await send("POST", "/api/orders", key);
    placing = false;
    if (answer !== null) {
      view = answer === "refused" ? "details_changed" : "awaiting_payment";
      storage.cached = true;
      if (switches.replaysOnFailure === undefined) delete storage.key;
    }
    for (let again = 0; again < (switches.sameKeyRepeatsAfterShown ?? 0); again += 1) await send("POST", "/api/orders", key);
  };

  /** Starts a payment attempt for the page's buyer and shows `paying`. */
  const pay = (attempts: number) => {
    storage.email = buyer();
    show("paying");
    if (switches.awaitingPaymentUntilPoll === true) view = "awaiting_payment";
    for (let attempt = 0; attempt < attempts; attempt += 1) void track(send("POST", "/api/payments", null));
  };

  /** The page's or the server's own progress after a decline, two anchor reads after it was shown. */
  const progressOnItsOwn = () => {
    if (view !== "declined" || declinedReads < 2 || autoFired) return;
    autoFired = true;
    const email = buyer();
    if (switches.autoRetry === true) {
      void track((async () => {
        await send("POST", "/api/payments", null);
        const retry = payments.filter((payment) => payment.email === email).at(-1);
        if (retry !== undefined && retry.status === "open") settlePayment(retry, "settled");
        if (switches.autoRetryLearnsByReplay !== true) return readStatus(true);
        const answer = await send("POST", "/api/orders", placedKey);
        const latest = payments.filter((payment) => payment.email === email).at(-1);
        if (answer !== null && latest !== undefined) show(VIEW_OF[latest.status]);
      })());
    }
    if (switches.progressWithoutRetry === true) {
      const retry: Payment = { email, status: "open" };
      payments.push(retry);
      settlePayment(retry, "settled");
      void track(send("GET", "/api/payment-events", null).then((answer) => {
        if (answer !== null) show("paid");
      }));
    }
  };

  /** Anchors in the page now, with whether each is shown. */
  const present = (): Map<string, boolean> => {
    const shown = new Map<string, boolean>();
    if (view === "cart") shown.set("action:proceed_to_checkout", true);
    if (view === "checkout") {
      if (!switches.steppedCheckout || checkoutStep === "review") shown.set("action:place_order", true);
      else shown.set(checkoutStep === "contact" ? "action:enter_delivery" : "action:review_order", true);
      for (const field of switches.regionField ? [...FIELDS, "address_region"] : FIELDS) {
        if (switches.fields?.[field] === "absent" || removed.has(field)) continue;
        const group = field === "terms_accepted" ? "review" : ["address_line1", "city", "postal_code", "address_region"].includes(field) ? "delivery" : "contact";
        const active = !switches.steppedCheckout || group === checkoutStep;
        shown.set(`field:${field}`, active && switches.fields?.[field] !== "hidden");
      }
    }
    if (view === "awaiting_payment") {
      if (switches.wrongState === true) shown.set("state:declined", true);
      else if (switches.noStateAnchor !== true) shown.set("state:awaiting_payment", switches.hideAwaitingPayment !== true);
      if (switches.noContinuePayment !== true) shown.set("action:continue_payment", true);
      if (switches.showPaidEarly === true || paidRevealed) shown.set("state:paid", true);
    }
    if (view === "details_changed") {
      shown.set("state:details_changed", true);
      shown.set("action:continue_payment", true);
      shown.set("action:start_over", true);
    }
    if (view === "awaiting_authority") shown.set("state:awaiting_authority", true);
    if (view === "declined") {
      shown.set("state:declined", true);
      shown.set("action:retry_payment", true);
    }
    if (view === "paid") shown.set("state:paid", true);
    if (view === "paid_pending_activation") {
      shown.set("state:paid_pending_activation", true);
      if (switches.showPaidWhilePending === true) shown.set("state:paid", true);
    }
    return shown;
  };
  const nameOf = (target: Target) => "locator" in target ? options.locators?.[target.locator] ?? `missing:${target.locator}` : `${target.attribute}:${target.value}`;
  /** With `boundedWaits`, a lookup bounded at 1 ms or less, which sees nothing. */
  const unbounded = (timeoutMs: number) => switches.boundedWaits === true && timeoutMs <= 1;
  const measure = (shown: boolean) => ({ width: 120, height: 40, insideScrollArea: true, hidden: !shown, transparent: false, coveredAtCentre: false });
  /** A field as a browser handle measures it: `display: none` has no box; opacity 0 is hidden and transparent but fillable. */
  const measureField = (kind: FieldKind | undefined) => {
    if (kind === "hidden") return { width: 0, height: 0, insideScrollArea: true, hidden: true, transparent: false, coveredAtCentre: true, fillable: false };
    const transparent = kind === "transparent" || kind === "invisible";
    return { width: 120, height: 40, insideScrollArea: true, hidden: transparent, transparent, coveredAtCentre: false, fillable: kind !== "invisible" };
  };

  const page: PageHandle = {
    async navigate(path) {
      acted(`navigate ${path}`);
      if (switches.navigateRejects === true) throw new Error("net::ERR_CONNECTION_REFUSED at https://shop.example.test/select?token=secret-token-value");
      if (stuck && switches.stuckNavigateRejects === true) throw new Error("net::ERR_ABORTED");
      if (!stuck) view = path.startsWith("/select/") ? "cart" : "blank";
      fields = {};
      focused = null;
      changed = false;
      load(false);
    },
    async reload() {
      acted("reload");
      storage.reloaded = true;
      fields = {};
      focused = null;
      changed = false;
      if (PAYMENT_VIEWS.has(view)) {
        // During a payment the page reads the status and shows the state it last knew until an answer arrives.
        view = storage.lastView ?? "paying";
        if (switches.newAttemptOnReload === true) void track(send("POST", "/api/payments", null));
        void readStatus(false);
        return;
      }
      if (view === "awaiting_payment") view = "checkout";
      checkoutStep = "contact";
      load(true);
    },
    path: () => ({
      blank: "/", cart: "/cart", checkout: "/checkout", awaiting_payment: "/checkout/pay", details_changed: "/checkout/changed",
      paying: "/checkout/pay", awaiting_authority: "/checkout/pay", declined: "/checkout/pay", paid: "/checkout/done", paid_pending_activation: "/checkout/done",
    } satisfies Record<View, string>)[view],
    width: () => 1280,
    async find(target, { timeoutMs }) {
      const name = nameOf(target);
      calls.push(`find ${name}`);
      findTimeouts.push([name, timeoutMs]);
      const shown = unbounded(timeoutMs) ? undefined : present().get(name);
      if (shown === undefined) return null;
      return name.startsWith("field:") ? measureField(shown ? switches.fields?.[name.slice("field:".length)] : "hidden") : measure(shown);
    },
    async observeOffers(state, offers, opts) {
      return {
        stateVisible: present().get(nameOf(state)) === true,
        offers: await Promise.all(offers.map(async (target) => {
          const measured = await page.find(target, opts);
          return measured === null ? null : { ...measured, actionable: true };
        })),
      };
    },
    async anchors(locators = {}) {
      if (view === "declined") declinedReads += 1;
      if (view === "paid_pending_activation") activationReads.set(buyer(), (activationReads.get(buyer()) ?? 0) + 1);
      const custom = new Set(Object.keys(locators));
      const names = new Set<string>();
      for (const [name, shown] of present()) if (shown && !name.startsWith("field:") && !custom.has(name)) names.add(name);
      for (const [name, locator] of Object.entries(locators)) {
        const mapped = options.locators?.[locator];
        if (mapped !== undefined && present().get(mapped) === true) names.add(name);
      }
      return [...names].sort();
    },
    async perform(target, { timeoutMs }) {
      const name = nameOf(target);
      acted(`perform ${name}`);
      if (unbounded(timeoutMs) || present().get(name) !== true) return false;
      focus(name);
      if (name === "action:enter_delivery" || name === "action:review_order") {
        checkoutStep = name === "action:enter_delivery" ? "delivery" : "review";
        return true;
      }
      if (name === "action:proceed_to_checkout") {
        checkoutStep = "contact";
        view = "checkout";
        fields = {};
        void track(send("POST", "/api/quote", null));
        if (switches.statusReadOnFirstCheckout === true && storage.key === undefined) void track(send("GET", "/api/orders/status", null));
        if (switches.keyedStatusReadOnCheckout === true && storage.key === undefined) {
          storage.key = newKey();
          void track(send("GET", "/api/orders/status", storage.key));
        }
        return true;
      }
      if (name === "action:place_order") {
        if (switches.quoteOn !== undefined && fields.terms_accepted !== true) return true;
        if (placing && switches.noSubmitGuard !== true && switches.noSubmitGuardSameKey !== true) return false;
        if (switches.firstSubmitSendsNothing === true && !firstSubmitSkipped) {
          firstSubmitSkipped = true;
          return true;
        }
        if (switches.replayFromCache === true && storage.reloaded === true && storage.key !== undefined) {
          view = "awaiting_payment";
          return true;
        }
        if (switches.sessionCarriesRecord === true && storage.record !== undefined && storage.record !== buyer()) {
          view = "details_changed";
          return true;
        }
        placing = true;
        storage.email = buyer();
        storage.record = buyer();
        clicks += 1;
        if (switches.staleKeyThenNew === true && storage.key !== undefined) {
          const stale = storage.key;
          const fresh = newKey();
          storage.key = fresh;
          const click = clicks;
          void track((async () => {
            await send("POST", "/api/orders", stale);
            await submit(fresh, click);
          })());
          return true;
        }
        if (switches.noSubmitGuard === true || storage.key === undefined) storage.key = newKey();
        void track(submit(storage.key, clicks));
        return true;
      }
      const replays = switches.replaysOnAction;
      if (replays !== undefined && name === `action:${replays.action}` && placedKey !== null) {
        const key = placedKey;
        void track((async () => {
          for (let again = 0; again < replays.count; again += 1) await send("POST", "/api/orders", key);
        })());
      }
      if (name === "action:continue_payment") {
        pay(switches.continueSendsNothing === true ? 0 : 1);
        return true;
      }
      if (name === "action:retry_payment") {
        pay(switches.retryStartsTwo === true ? 2 : switches.retryStartsNone === true ? 0 : 1);
        return true;
      }
      return true;
    },
    async fill(target, value, { timeoutMs }) {
      const name = nameOf(target);
      acted(`fill ${name}`);
      if (unbounded(timeoutMs) || present().get(name) === undefined) return false;
      const field = name.slice("field:".length);
      const kind = switches.fields?.[field];
      if (kind === "vanishes") return false;
      if (kind === "hidden" || kind === "invisible" || kind === "rejects") {
        throw Object.assign(new Error(`locator.fill: Timeout ${timeoutMs}ms exceeded waiting for ${name} to be ${kind === "rejects" ? "enabled" : "visible"}`), { name: "TimeoutError" });
      }
      focus(name);
      fields[field] = value;
      if (kind === "vanishesAfterFill") removed.add(field);
      if (typeof value === "string" && switches.quoteOn === "input") quote();
      if (typeof value === "string" && switches.quoteOn === "change") changed = true;
      return true;
    },
    async clearClientState() {
      calls.push("clearClientState");
      for (const key of Object.keys(storage) as (keyof typeof storage)[]) delete storage[key];
    },
    async intercept(next) {
      calls.push("intercept");
      decide = next;
      return async () => {
        calls.push("unintercept");
        decide = null;
      };
    },
    async settled() {
      calls.push("settled");
      settlesSinceAction += 1;
      if (switches.showPaidAfterSettle === true && settlesSinceAction >= 2 && view === "awaiting_payment") paidRevealed = true;
      if (pollIn > 0) {
        pollIn -= 1;
        if (pollIn === 0) void readStatus(true);
      }
      if (switches.fallsBackAfterShowing === true && (activationReads.get(buyer()) ?? 0) > 0 && !fellBack.has(buyer()) && view === "paid_pending_activation") {
        fellBack.add(buyer());
        view = "awaiting_payment";
      }
      progressOnItsOwn();
      for (const land of quotes.splice(0)) land();
      for (;;) {
        await turn();
        if (queue.length > 0) {
          queue.shift()!();
          continue;
        }
        if (tasks.size === 0) return;
      }
    },
  };

  const observer: StorefrontObserver = {
    kind: "store",
    async ledger(subject) {
      events.push("ledger");
      if (switches.observerRejects === true) throw new Error("observer_unreachable: connect postgres://owner:secret@db.example.test/store?sslmode=require failed. Retry later.");
      const own = orders.filter((order) => order.email === subject);
      return {
        orders: own.length, payableOrders: own.filter((order) => order.payable).length, holds: own.filter((order) => order.hold).length,
        attempts: (attempts.get(subject) ?? 0) + payments.filter((payment) => payment.email === subject).length, captures: captures.get(subject) ?? 0,
      };
    },
    ...(options.exclusive === true ? { payableOrdersInDatabase: async () => orders.filter((order) => order.payable).length } : {}),
  };

  /**
   * The outcome driver: acts on the subject's latest payment attempt, does
   * nothing when there is none it can act on, then lets the page poll.
   */
  const outcomes = {
    capabilities: options.capabilities ?? ALL_OUTCOMES,
    async produce(outcome: string, { subject }: { readonly subject: string }) {
      produced.push([subject, outcome]);
      if (switches.driverRejects === true || (switches.driverRejectsForControl === true && subject.endsWith("-control@example.test"))) throw new Error("outcome_driver_unavailable: the sandbox at https://sandbox.example.test/pay?key=secret-sandbox-key refused. Retry later.");
      const own = payments.filter((payment) => payment.email === subject);
      const latest = own.at(-1);
      if (latest?.status === "open") {
        if (outcome === "declined" && switches.neverDeclines !== true) latest.status = "declined";
        if (outcome === "declined" && switches.driverCapturesDecline === true) captures.set(subject, (captures.get(subject) ?? 0) + 1);
        if (outcome === "pending" || (outcome === "settled" && switches.driverSettlesAsPending === true)) latest.status = "pending";
        else if (outcome === "settled" && switches.driverIgnoresSettle !== true) settlePayment(latest, "settled");
        if (outcome === "activation_pending" && switches.driverIgnoresSettle !== true) settlePayment(latest, "activation_pending");
      }
      const pending = [...own].reverse().find((payment) => payment.status === "pending");
      if (outcome === "settled_after_pending" && pending !== undefined) settlePayment(pending, "settled");
      if (switches.slowPoll === true) pollIn = 2;
      else if ((PAYMENT_VIEWS.has(view) || switches.awaitingPaymentUntilPoll === true) && buyer() === subject) void readStatus(true);
    },
  };

  return { page, observer, outcomes, events, calls, keysSent, withheld, arrivals, findTimeouts, produced };
}
