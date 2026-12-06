import type { StorefrontVerdict } from "../../lifecycle/index.js";

import type { StorefrontScenario } from "../registry/index.js";

export type { StorefrontScenario } from "../registry/index.js";

/** The run subject's ledger, with the meanings of the verdict's step ledger. */
type StorefrontLedger = NonNullable<StorefrontVerdict["steps"][number]["ledger"]>;

/**
 * A request as a command matcher sees it: the method and the request path,
 * without query string or fragment.
 */
type StorefrontMatchedRequest = { readonly method: string; readonly path: string };

/** A case-insensitive HTTP method and exact pathname, or a request predicate. @experimental */
export type StorefrontCommandMatcher = StorefrontMatchedRequest | ((request: StorefrontMatchedRequest) => boolean);

/** An anchor by its attribute group and value, or a custom CSS locator. */
type StorefrontPageTarget =
  | { readonly attribute: "action" | "state" | "field" | "value"; readonly value: string }
  | { readonly locator: string };

/** What `intercept` does with one request: let it through, deliver it and fail the page's response, or never send it. */
type StorefrontRequestDecision = "pass" | "withhold" | "block";

/**
 * A store's departures from the default proof harness. Every field is
 * optional; a field here overrides the proof file, which overrides the run's
 * defaults.
 *
 * A command matcher sees only the method and the request path, without query
 * string or fragment, so a token carried in a query never reaches a matcher or
 * a verdict. Stated limits: a store whose operations share one endpoint (for
 * example a single GraphQL path) cannot tell create from read by matcher; a
 * server-sent event stream is one request the page handle can pass or block as
 * a whole, not message by message, and WebSocket frames are not requests; requests answered by a service worker are not routed
 * unless the harness blocks service workers in its browser context; a
 * cross-origin request is matched by path alone; a redirect is followed to the
 * request the browser reports it redirected to, and a hop the browser does not
 * report is covered only by the quiet window.
 *
 * @experimental
 */
export type StorefrontAdapter = {
  /**
   * Store-owned steps up to the first buyer action. `edit` names a field to change on a rearrangement, else `null`.
   * Like the default arrangement, tick consent only after `page.settled` returned from the last text change, then
   * settle and tick it once more.
   */
  readonly arrange?: (context: {
    readonly scenario: StorefrontScenario;
    readonly buyer: Readonly<Record<string, string | boolean>>;
    readonly edit: string | null;
    readonly page: PageHandle;
  }) => Promise<void>;
  /** State name to a CSS selector that replaces its state attribute anchor. */
  readonly states?: Readonly<Record<string, string>>;
  /** Action name to a CSS selector that replaces its action attribute anchor. */
  readonly actions?: Readonly<Record<string, string>>;
  /** Named request matchers that override the caller’s matchers by name. */
  readonly commands?: Readonly<Record<string, StorefrontCommandMatcher>>;
  /** Header carrying the command key. Its value is compared in memory. */
  readonly keyHeader?: string;
  /** Action names the UI performs by itself. */
  readonly autoProgress?: readonly string[];
  /** As the proof file's `routes`. */
  readonly routes?: { readonly surfaces?: Readonly<Record<string, string>>; readonly selectionEntry?: Readonly<Record<string, string>> };
  /** Command that reruns one scenario; `{scenario}` is replaced by the scenario id. */
  readonly recheck?: string;
};

/** Verdict metadata uses the field names that originally carried each input. */
export const adapterVerdictFields = {
  arrange: "arrange",
  states: "actions",
  actions: "actions",
  commands: "commands",
  keyHeader: "commands",
  autoProgress: "autoProgress",
  routes: "routes",
  recheck: "recheck",
} as const satisfies Record<keyof StorefrontAdapter, string>;

/**
 * Reads the ledger of one run subject (its e-mail): `orders` in any status,
 * `payableOrders` awaiting payment, `holds` orders holding at least one stock
 * reservation, `attempts` payment attempts, `captures` captured payments (one
 * per capture). `payableOrdersInDatabase` exists only when the observer reads a
 * database exclusive to one run; the harness must not share that database.
 *
 * @experimental
 */
export type StorefrontObserver = {
  readonly kind: "fixture" | "package" | "store" | (string & {});
  ledger(subject: string): Promise<StorefrontLedger>;
  payableOrdersInDatabase?(): Promise<number>;
};

/**
 * The page operations a storefront proof needs, over one browser page.
 * `createPageHandle` builds one from a Playwright page.
 *
 * - `path()` is the current path without query string or fragment;
 *   `width()` the viewport width in CSS pixels, or `null`.
 * - `find` scrolls the first match into view when it is not already shown in
 *   full and measures it, or resolves
 *   `null` when none appeared within `timeoutMs` (one already attached has
 *   appeared, so `timeoutMs: 0` checks for an attached match now); every
 *   scroll position is restored afterwards, instantly whatever the page's `scroll-behavior`. An
 *   anchor is visible when its box is non-zero; the buyer can bring it into
 *   view (judged before anything moves, from the anchor outward: a scroller the
 *   buyer can scroll brings its content into its range, while a locked one,
 *   `overflow: hidden` or `clip` on a container or on the viewport as in an app
 *   shell or a body scroll lock, must already show the anchor or an
 *   anchor-sized part of what an inner scrollable scroller shows); is not
 *   hidden (`display: none`, a `hidden` attribute up the tree, or an inherited
 *   `visibility` other than `visible`); is not fully transparent (the product of
 *   its and its ancestors' computed opacity is 0); and some part of it survives
 *   the overflow boxes of the ancestors in its containing-block chain (a fixed
 *   or absolute box escapes those outside it; the root scroller never clips)
 *   and its own and its ancestors' `clip` and `clip-path`, with the element hit at that part's centre being the anchor, a
 *   descendant or an ancestor of it (an ancestor only when no `clip-path` other
 *   than `inset()` lies on the way). Where the browser has `checkVisibility`,
 *   its answer also counts, so content of a closed `details` element or a
 *   `content-visibility: hidden` section is hidden. An anchor inside a shadow
 *   root is measured as covered (a stated limit). `fillable` is what a
 *   browser's own fill or tick waits for: a non-empty box, a computed
 *   `visibility` of `visible`, and no `display: none` or `hidden` attribute up
 *   the tree; opacity is not judged, so a styled zero-opacity checkbox is
 *   fillable though not visible. The runner acts on a field it finds only when
 *   it is fillable; a handle that omits it is judged by a non-empty box and
 *   `hidden`.
 * - `anchors(locators)` lists the visible `state:<value>` and
 *   `action:<value>` anchors, sorted; `locators` maps such a name to a custom
 *   CSS locator that replaces its attribute anchor.
 * - `observeOffers` measures the expected state and the first match for each
 *   required offer together. Actionability checks apply to those same elements
 *   and dispatch no clicks. It returns one measurement per offer in input order.
 *   The clean run requires this capability for a visible offer and stops when
 *   an offer fails the check. `createPageHandle` supplies the capability on Playwright.
 *   It uses separate browser calls to match, measure and recheck the same
 *   elements. The check can miss page changes that are undone between calls.
 * - `perform` clicks, and resolves `false` without clicking when the target is
 *   absent or disabled; `fill` types a string and commits it as a buyer
 *   leaving the field does (the field is blurred, so a page that reacts on
 *   `input`, `change` or `blur` sees the value), or sets a checkbox, `false` when
 *   absent.
 * - `intercept(decide)` routes every request through `decide`, with the request
 *   path and no query string or fragment; a `decide` that throws blocks the
 *   request. It resolves a removal function.
 * - `settled({ quietMs, timeoutMs })` resolves once every request `decide`
 *   saw has finished (its response delivered, or aborted), following a
 *   redirect to the request it was redirected to, and `quietMs` passed with no
 *   new request. It waits at most `timeoutMs` (default 30,000), then rejects
 *   with `storefront_page_settle_timeout` naming each unfinished request's
 *   method and path: an open stream (`EventSource`), a long poll or a request
 *   in flight when the page closed keeps it pending until that bound.
 * - `clearClientState()` clears the client state the table below lists, and
 *   nothing more; it sends no request and never navigates. The runner calls
 *   it before each run, so the control run starts without the state the table
 *   clears on the path in use; state the table does not clear can still carry
 *   over. It is optional so that a hand-built handle written before it still
 *   compiles, but a handle without it clears nothing between the two runs:
 *   every admitted scenario with a control run then ends `not_run` with
 *   `client_state_unisolated`. `createPageHandle` always provides it, and
 *   this table is the one statement of what it clears. It takes the context
 *   path when the page's browser context has `setStorageState` (a Playwright
 *   context), else the fallback path (`clearCookies` and in-page clears).
 *   "Visited origins" are the origins the browser context has loaded.
 *
 *   | State | Context path | Fallback path |
 *   | --- | --- | --- |
 *   | Cookies | every cookie of the browser context | every cookie of the browser context |
 *   | Local storage | every visited origin | the document's origin only, when it has one |
 *   | Session storage (per tab) | this tab, on the store's origin only; other tabs never | this tab, on the store's origin only; other tabs never |
 *   | IndexedDB | every visited origin; deletion started, not awaited | not cleared |
 *   | HTTP cache | cleared where the browser supports it | not cleared |
 *   | Virtual WebAuthn credentials created through the context's credentials API | removed | not removed |
 *   | An authenticator added through the browser's debugging protocol | not touched | not touched |
 *   | Service-worker registrations | unregistered on every visited origin | not unregistered |
 *   | Cache Storage | not cleared | not cleared |
 *
 *   By document: on the store's origin, as the table says. On a document
 *   with no origin, such as `about:blank`, no session storage is cleared,
 *   and the fallback path clears no local storage either (cookies only); the
 *   call resolves. When `createPageHandle` was given `options.origin`, on
 *   another `http:` or `https:` origin it rejects
 *   `storefront_page_client_state_foreign_origin` before clearing anything;
 *   without `options.origin`, every `http:` or `https:` origin counts as the
 *   store's. The context path also fires storage events in open pages.
 *   Guaranteed on both paths: every cookie of the context, and the store's
 *   local storage and this tab's session storage when the page shows a
 *   document of the store's origin. Everything else depends on the path, so
 *   a harness sets any state it needs (a preview or test-environment sign-in
 *   cookie, local storage, IndexedDB, WebAuthn credentials) in its
 *   arrangement, not before the run, and starts each test in a fresh browser
 *   context when it leaves the store's origin between runs.
 *
 * @experimental
 */
export type PageHandle = {
  navigate(path: string): Promise<void>;
  reload(): Promise<void>;
  path(): string;
  width(): number | null;
  find(target: StorefrontPageTarget, options: { readonly timeoutMs: number }): Promise<{
    width: number;
    height: number;
    insideScrollArea: boolean;
    hidden: boolean;
    transparent: boolean;
    coveredAtCentre: boolean;
    fillable?: boolean;
  } | null>;
  anchors(locators?: Readonly<Record<string, string>>): Promise<string[]>;
  observeOffers?(state: StorefrontPageTarget, offers: readonly StorefrontPageTarget[], options: { readonly timeoutMs: number }): Promise<{
    stateVisible: boolean;
    offers: readonly (NonNullable<Awaited<ReturnType<PageHandle["find"]>>> & { actionable: boolean } | null)[];
  }>;
  perform(target: StorefrontPageTarget, options: { readonly timeoutMs: number }): Promise<boolean>;
  fill(target: StorefrontPageTarget, value: string | boolean, options: { readonly timeoutMs: number }): Promise<boolean>;
  intercept(decide: (request: StorefrontMatchedRequest & { header(name: string): string | null }) => StorefrontRequestDecision | Promise<StorefrontRequestDecision>): Promise<() => Promise<void>>;
  settled(options: { readonly quietMs: number; readonly timeoutMs?: number }): Promise<void>;
  clearClientState?(): Promise<void>;
};
