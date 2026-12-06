import { describe, expect, it, vi } from "vitest";
import { createPageHandle, runStorefrontScenario } from "../../../src/storefront/testing/index.js";
import * as traceRecorder from "../../../src/storefront/testing/runnerTrace.js";
import { anchorVisibility } from "../../../src/storefront/testing/anchorVisibility.js";
import { clientStorage } from "../../../src/storefront/testing/clientStorage.js";

type Decision = "pass" | "withhold" | "block";
type FakeRequest = { method(): string; url(): string; headers(): Record<string, string>; redirectedFrom(): FakeRequest | null };
type Measured = { attributes: (string | null)[]; width: number; height: number; insideScrollArea: boolean; hidden: boolean; transparent: boolean; coveredAtCentre: boolean; fillable?: boolean };

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const timeoutError = () => Object.assign(new Error("Timeout exceeded."), { name: "TimeoutError" });
const shown: Measured = { attributes: [], width: 120, height: 40, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: false };

/**
 * A recording page with Playwright's shape: every call lands in `log`, element
 * queries answer from `elements` (selector to measured elements; an absent
 * selector never appears) and `disabled`, and `waitForTimeout` resolves only
 * when the test releases it. `context` gives the page a browser context with
 * both `setStorageState` and `clearCookies` (`full`), `clearCookies` only, or
 * neither; the `:root` locator's `evaluateAll` answers `documentOrigin`
 * (default the shop's origin). With `shortWaitsTimeOut`, as in Playwright, a
 * `waitFor` bounded at 1 ms times out even when the element is attached.
 */
function fakePage(state: {
  url?: string; viewport?: { width: number; height: number } | null; elements?: Record<string, Measured[]>; disabled?: Set<string>;
  context?: "full" | "cookies" | "neither"; documentOrigin?: string; shortWaitsTimeOut?: boolean;
} = {}) {
  const log: string[] = [];
  const listeners = new Map<string, Set<(request: FakeRequest) => void>>();
  const routes = new Map<string, (route: unknown) => Promise<void>>();
  // Quiet windows (under a second) and settle bounds (a second or more) wait separately until the test releases them.
  const waits: Array<() => void> = [];
  const bounds: Array<() => void> = [];
  const elements = state.elements ?? {};
  const locator = (selector: string, first: boolean) => ({
    first: () => locator(selector, true),
    async waitFor(options: { state: "attached"; timeout: number }) {
      log.push(`waitFor ${selector} ${options.state} ${options.timeout}`);
      if (!elements[selector]?.length || (state.shortWaitsTimeOut === true && options.timeout <= 1)) throw timeoutError();
    },
    async evaluateAll(pageFunction: unknown, arg: unknown) {
      log.push(`evaluateAll ${selector} ${JSON.stringify(arg)}`);
      if (selector === ":root") {
        expect(pageFunction).toBe(clientStorage);
        return state.documentOrigin ?? "https://shop.example.test";
      }
      expect(pageFunction).toBe(anchorVisibility);
      const found = elements[selector] ?? [];
      return first ? found.slice(0, 1) : found;
    },
    async isEnabled(options: { timeout: number }) { log.push(`isEnabled ${selector} ${options.timeout}`); return !state.disabled?.has(selector); },
    async click(options: { timeout: number }) { log.push(`click ${selector} ${options.timeout}`); },
    async fill(value: string, options: { timeout: number }) { log.push(`fill ${selector} ${value} ${options.timeout}`); },
    async blur(options: { timeout: number }) { log.push(`blur ${selector} ${options.timeout}`); },
    async setChecked(checked: boolean, options: { timeout: number }) { log.push(`setChecked ${selector} ${checked} ${options.timeout}`); },
  });
  const page = {
    async goto(url: string) { log.push(`goto ${url}`); return null; },
    async reload() { log.push("reload"); return null; },
    url: () => state.url ?? "https://shop.example.test/checkout/pay?token=secret#summary",
    viewportSize: () => state.viewport === undefined ? { width: 390, height: 844 } : state.viewport,
    waitForTimeout(timeout: number) { log.push(`waitForTimeout ${timeout}`); return new Promise<void>((resolve) => (timeout >= 1_000 ? bounds : waits).push(resolve)); },
    on(event: "request" | "requestfinished" | "requestfailed", listener: (request: FakeRequest) => void) {
      log.push(`on ${event}`);
      (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener);
      return page;
    },
    off(event: "request" | "requestfinished" | "requestfailed", listener: (request: FakeRequest) => void) { log.push(`off ${event}`); listeners.get(event)?.delete(listener); return page; },
    locator: (selector: string) => locator(selector, false),
    async route(url: string, handler: (route: unknown) => Promise<void>) { log.push(`route ${url}`); routes.set(url, handler); },
    async unroute(url: string, handler: (route: unknown) => Promise<void>) { log.push(`unroute ${url}`); expect(routes.get(url)).toBe(handler); routes.delete(url); },
    ...(state.context === undefined ? {} : {
      context: () => ({
        ...(state.context === "full" ? { async setStorageState(storageState: unknown) { log.push(`setStorageState ${JSON.stringify(storageState)}`); } } : {}),
        ...(state.context === "neither" ? {} : { async clearCookies() { log.push("clearCookies"); } }),
      }),
    }),
  };
  /** Sends one request through the installed route and records what the handler did with it. */
  const send = (method: string, url: string, headers: Record<string, string> = {}) => {
    const calls: string[] = [];
    const request: FakeRequest = { method: () => method, url: () => url, headers: () => headers, redirectedFrom: () => null };
    const route = {
      request: () => request,
      async continue() { calls.push("continue"); },
      async fetch() { calls.push("fetch"); return { status: () => 201 }; },
      async abort() { calls.push("abort"); },
    };
    const handler = [...routes.values()][0];
    expect(handler, "a route is installed").toBeDefined();
    return { request, calls, handled: handler!(route) };
  };
  const emit = (event: "request" | "requestfinished" | "requestfailed", request: FakeRequest) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(request);
  };
  const release = () => { const next = waits.shift(); expect(next, "a quiet wait is pending").toBeDefined(); next!(); };
  const expire = () => { const next = bounds.shift(); expect(next, "a settle bound is pending").toBeDefined(); next!(); };
  return { page, log, send, emit, release, expire, waits, bounds, listeners, routes };
}

function tracked<T>(promise: Promise<T>) {
  const state = { done: false };
  void promise.then(() => { state.done = true; });
  return state;
}

describe("createPageHandle over a recording page (H1)", () => {
  it("maps pass to continue, withhold to fetch then abort, and block to abort", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    const seen: Array<{ method: string; path: string; key: string | null; absent: string | null }> = [];
    const decisions: Record<string, Decision> = { "/api/pass": "pass", "/api/withhold": "withhold", "/api/block": "block" };
    await handle.intercept((request) => {
      seen.push({ method: request.method, path: request.path, key: request.header("Idempotency-Key"), absent: request.header("x-absent") });
      return decisions[request.path]!;
    });
    expect(fake.log).toEqual(["on request", "on requestfinished", "on requestfailed", "route **/*"]);
    const pass = fake.send("GET", "https://shop.example.test/api/pass?token=secret#x");
    const withhold = fake.send("POST", "https://shop.example.test/api/withhold", { "idempotency-key": "k-1" });
    const block = fake.send("POST", "https://shop.example.test/api/block");
    await Promise.all([pass.handled, withhold.handled, block.handled]);
    expect(pass.calls).toEqual(["continue"]);
    expect(withhold.calls).toEqual(["fetch", "abort"]);
    expect(block.calls).toEqual(["abort"]);
    expect(seen).toEqual([
      { method: "GET", path: "/api/pass", key: null, absent: null },
      { method: "POST", path: "/api/withhold", key: "k-1", absent: null },
      { method: "POST", path: "/api/block", key: null, absent: null },
    ]);
  });

  it("holds a request while decide is pending and blocks it when decide throws", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    let release: (decision: Decision) => void = () => undefined;
    await handle.intercept((request) => {
      if (request.path === "/api/throw") throw new Error("decide failed");
      return new Promise<Decision>((resolve) => { release = resolve; });
    });
    const held = fake.send("POST", "https://shop.example.test/api/hold");
    await flush();
    expect(held.calls).toEqual([]);
    release("pass");
    await held.handled;
    expect(held.calls).toEqual(["continue"]);
    const thrown = fake.send("POST", "https://shop.example.test/api/throw");
    await thrown.handled;
    expect(thrown.calls).toEqual(["abort"]);
  });

  it("settles only after every routed request finished and a quiet window passed with no new request", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    await handle.intercept(() => "pass");
    const first = fake.send("POST", "https://shop.example.test/api/create");
    const second = fake.send("POST", "https://shop.example.test/api/status");
    await Promise.all([first.handled, second.handled]);
    const settled = tracked(handle.settled({ quietMs: 250 }));
    await flush();
    expect(fake.waits, "no quiet window while requests are in flight").toHaveLength(0);
    // An event for a request the interceptor never saw changes nothing.
    fake.emit("requestfinished", { method: () => "GET", url: () => "https://shop.example.test/other", headers: () => ({}), redirectedFrom: () => null });
    fake.emit("requestfinished", first.request);
    await flush();
    expect(fake.waits).toHaveLength(0);
    fake.emit("requestfailed", second.request);
    await flush();
    expect(fake.waits).toHaveLength(1);
    expect(fake.log.at(-1)).toBe("waitForTimeout 250");
    // A request during the quiet window starts the wait over once it has finished.
    const third = fake.send("GET", "https://shop.example.test/api/read");
    await third.handled;
    fake.release();
    await flush();
    expect(settled.done).toBe(false);
    expect(fake.waits).toHaveLength(0);
    fake.emit("requestfinished", third.request);
    await flush();
    expect(fake.waits).toHaveLength(1);
    expect(settled.done).toBe(false);
    fake.release();
    await flush();
    expect(settled.done).toBe(true);
  });

  it.each(["block", "withhold"] as const)("settles after a reload when a %s decision aborts a request without a terminal event", async (decision) => {
    const fake = fakePage();
    const handle = createPageHandle({
      ...fake.page,
      async reload() {
        await fake.page.reload();
        await fake.send("POST", "https://shop.example.test/api/status").handled;
      },
    });
    await handle.intercept(() => decision);
    await handle.reload();
    const settling = tracked(handle.settled({ quietMs: 10 }));
    await flush();
    fake.release();
    await flush();
    expect(settling.done).toBe(true);
  });

  it("follows a redirect: settling waits for the hop the browser reports after the routed request finished", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    await handle.intercept(() => "pass");
    const create = fake.send("POST", "https://shop.example.test/api/create");
    await create.handled;
    const settled = tracked(handle.settled({ quietMs: 5 }));
    // As a browser reports it: the redirected request finishes, then its unrouted hop starts.
    fake.emit("requestfinished", create.request);
    await flush();
    expect(fake.waits).toHaveLength(1);
    const hop: FakeRequest = { method: () => "GET", url: () => "https://shop.example.test/orders/1", headers: () => ({}), redirectedFrom: () => create.request };
    fake.emit("request", hop);
    // A hop of a request no decide saw is not claimed.
    fake.emit("request", { ...hop, redirectedFrom: () => ({ ...hop, redirectedFrom: () => null }) });
    fake.release();
    await flush();
    expect(settled.done, "the hop started inside the quiet window").toBe(false);
    expect(fake.waits, "the hop is still in flight").toHaveLength(0);
    fake.emit("requestfinished", hop);
    await flush();
    expect(fake.waits).toHaveLength(1);
    fake.release();
    await flush();
    expect(settled.done).toBe(true);
  });

  it("refuses to settle past its bound, naming every request still open", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    await handle.intercept(() => "pass");
    const stream = fake.send("GET", "https://shop.example.test/events?channel=order");
    const poll = fake.send("POST", "https://shop.example.test/api/poll");
    await Promise.all([stream.handled, poll.handled]);
    const settling = handle.settled({ quietMs: 10, timeoutMs: 1_500 });
    const outcome = settling.then(() => "settled", (error: unknown) => error);
    await flush();
    expect(fake.log).toContain("waitForTimeout 1500");
    expect(fake.waits, "no quiet window while requests are open").toHaveLength(0);
    fake.expire();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^storefront_page_settle_timeout: 2 requests did not finish within 1500 ms: GET \/events, POST \/api\/poll\. Cause: .+ Fix: .+ Recheck: .+/);
  });

  it("bounds settling at 30 seconds by default and still settles first when the page goes quiet", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    const settling = tracked(handle.settled({ quietMs: 10 }));
    await flush();
    expect(fake.log).toContain("waitForTimeout 30000");
    fake.release();
    await flush();
    expect(settling.done).toBe(true);
    await expect(handle.settled({ quietMs: 10, timeoutMs: -1 })).rejects.toThrow(TypeError);
  });

  it("settles after one quiet window when nothing was routed, and the removal function unroutes and detaches", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    const settled = tracked(handle.settled({ quietMs: 10 }));
    await flush();
    expect(settled.done).toBe(false);
    fake.release();
    await flush();
    expect(settled.done).toBe(true);
    const remove = await handle.intercept(() => "pass");
    const pending = fake.send("GET", "https://shop.example.test/api/read");
    await pending.handled;
    await remove();
    await remove();
    expect(fake.routes.size).toBe(0);
    expect([...fake.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(fake.log.filter((line) => line.startsWith("unroute") || line.startsWith("off"))).toEqual(["unroute **/*", "off request", "off requestfinished", "off requestfailed"]);
    // After removal no request is claimed, so settling waits only for the quiet window.
    const after = tracked(handle.settled({ quietMs: 10 }));
    await flush();
    fake.release();
    await flush();
    expect(after.done).toBe(true);
  });

  it("cancels the settled polling loop after timeout so later completions schedule no dangling quiet waits", async () => {
    const fake = fakePage();
    const handle = createPageHandle(fake.page);
    await handle.intercept(() => "pass");
    const slow = fake.send("GET", "https://shop.example.test/api/slow");
    await slow.handled;
    const settling = handle.settled({ quietMs: 10, timeoutMs: 1_500 });
    const outcome = settling.then(() => "settled", (error: unknown) => error);
    await flush();
    fake.expire();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^storefront_page_settle_timeout:/);
    const waitsBeforeFinish = fake.log.filter((line) => line === "waitForTimeout 10").length;
    fake.emit("requestfinished", slow.request);
    await flush();
    expect(fake.log.filter((line) => line === "waitForTimeout 10").length).toBe(waitsBeforeFinish);
    expect(fake.waits).toHaveLength(0);
  });

  it("detaches request listeners when page.route rejects inside intercept", async () => {
    const fake = fakePage();
    const routeError = new Error("route registration failed");
    const failingPage = {
      ...fake.page,
      route: async () => { throw routeError; },
    };
    const handle = createPageHandle(failingPage);
    await expect(handle.intercept(() => "pass")).rejects.toBe(routeError);
    expect([...fake.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(fake.log.filter((line) => line.startsWith("off "))).toEqual(["off request", "off requestfinished", "off requestfailed"]);
  });

  it("navigates, reloads and reads the path without query or fragment and the width", async () => {
    const fake = fakePage();
    await createPageHandle(fake.page, { origin: "https://shop.example.test" }).navigate("/cart?mode=one_time");
    await createPageHandle(fake.page).navigate("/cart");
    const handle = createPageHandle(fake.page);
    await handle.reload();
    expect(fake.log).toEqual(["goto https://shop.example.test/cart?mode=one_time", "goto /cart", "reload"]);
    expect(handle.path()).toBe("/checkout/pay");
    expect(handle.width()).toBe(390);
    expect(createPageHandle(fakePage({ viewport: null }).page).width()).toBeNull();
  });

  it("finds an anchor by attribute or custom locator, and resolves null when none appeared", async () => {
    const fake = fakePage({ elements: {
      "[data-openlup-state=\"paid\"]": [{ ...shown, coveredAtCentre: true }],
      "#pay": [shown],
      "[data-openlup-field=\"a\\\"b\\\\c\"]": [shown],
    } });
    const handle = createPageHandle(fake.page);
    expect(await handle.find({ attribute: "state", value: "paid" }, { timeoutMs: 500 })).toEqual({
      width: 120, height: 40, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: true,
    });
    expect(await handle.find({ locator: "#pay" }, { timeoutMs: 500 })).not.toBeNull();
    expect(await handle.find({ attribute: "field", value: "a\"b\\c" }, { timeoutMs: 500 })).not.toBeNull();
    expect(await handle.find({ attribute: "action", value: "absent" }, { timeoutMs: 20 })).toBeNull();
    expect(fake.log).toEqual([
      "waitFor [data-openlup-state=\"paid\"] attached 500", "evaluateAll [data-openlup-state=\"paid\"] []",
      "waitFor #pay attached 500", "evaluateAll #pay []",
      "waitFor [data-openlup-field=\"a\\\"b\\\\c\"] attached 500", "evaluateAll [data-openlup-field=\"a\\\"b\\\\c\"] []",
      "waitFor [data-openlup-action=\"absent\"] attached 20", "evaluateAll [data-openlup-action=\"absent\"] []",
    ]);
  });

  it("finds, performs and fills an anchor attached when the bound ends, 0 included, though the page's own wait timed out", async () => {
    const fake = fakePage({ shortWaitsTimeOut: true, elements: { "#field": [shown], "#terms": [shown], "#go": [shown], "#hidden": [{ ...shown, hidden: true }] } });
    const handle = createPageHandle(fake.page);
    expect(await handle.find({ locator: "#field" }, { timeoutMs: 0 })).toEqual({
      width: 120, height: 40, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: false,
    });
    expect(await handle.find({ locator: "#field" }, { timeoutMs: 1 })).not.toBeNull();
    expect(await handle.find({ locator: "#absent" }, { timeoutMs: 0 })).toBeNull();
    // An attached but hidden match is measured too, not reported absent: the runner reads `hidden` and ends anchor_hidden.
    expect(await handle.find({ locator: "#hidden" }, { timeoutMs: 0 })).toMatchObject({ hidden: true });
    expect(await handle.perform({ locator: "#go" }, { timeoutMs: 0 })).toBe(true);
    expect(await handle.fill({ locator: "#field" }, "Test", { timeoutMs: 0 })).toBe(true);
    expect(await handle.fill({ locator: "#terms" }, true, { timeoutMs: 1 })).toBe(true);
    expect(await handle.perform({ locator: "#absent" }, { timeoutMs: 0 })).toBe(false);
    expect(await handle.fill({ locator: "#absent" }, "x", { timeoutMs: 0 })).toBe(false);
    expect(fake.log.slice(0, 2)).toEqual(["waitFor #field attached 1", "evaluateAll #field []"]);
    expect(fake.log.filter((line) => /^(?:click|fill|blur|setChecked)/.test(line))).toEqual([
      "click #go 1", "fill #field Test 1", "blur #field 1", "setChecked #terms true 1",
    ]);
  });

  it("rethrows a page failure that is not a timeout", async () => {
    const fake = fakePage();
    const page = { ...fake.page, locator: () => ({ first: () => ({ waitFor: async () => { throw new Error("Target page, context or browser has been closed"); } }) }) };
    await expect(createPageHandle(page as unknown as typeof fake.page).find({ locator: "#x" }, { timeoutMs: 5 })).rejects.toThrow("has been closed");
  });

  it("performs only an enabled anchor, fills and commits text (blurs it, as a buyer leaving the field), and sets a checkbox", async () => {
    const fake = fakePage({ elements: { "#go": [shown], "#off": [shown], "#email": [shown], "#terms": [shown] }, disabled: new Set(["#off"]) });
    const handle = createPageHandle(fake.page);
    expect(await handle.perform({ locator: "#off" }, { timeoutMs: 100 })).toBe(false);
    expect(await handle.perform({ locator: "#missing" }, { timeoutMs: 100 })).toBe(false);
    expect(await handle.perform({ locator: "#go" }, { timeoutMs: 100 })).toBe(true);
    expect(await handle.fill({ locator: "#email" }, "buyer@example.test", { timeoutMs: 100 })).toBe(true);
    expect(await handle.fill({ locator: "#terms" }, true, { timeoutMs: 100 })).toBe(true);
    expect(await handle.fill({ locator: "#missing" }, "x", { timeoutMs: 100 })).toBe(false);
    expect(fake.log.filter((line) => /^(?:click|fill|blur|setChecked)/.test(line))).toEqual([
      "click #go 100", "fill #email buyer@example.test 100", "blur #email 100", "setChecked #terms true 100",
    ]);
    expect(fake.log).toContain("isEnabled #off 100");
  });

  it("refuses a negative or non-finite timeout and an unknown anchor attribute", async () => {
    const handle = createPageHandle(fakePage().page);
    await expect(handle.find({ locator: "#x" }, { timeoutMs: -1 })).rejects.toThrow(TypeError);
    await expect(handle.perform({ locator: "#x" }, { timeoutMs: Number.NaN })).rejects.toThrow(TypeError);
    await expect(handle.find({ attribute: "other" as "state", value: "x" }, { timeoutMs: 1 })).rejects.toThrow(TypeError);
  });

  it("lists visible state and action anchors, letting a custom locator replace an attribute anchor", async () => {
    const anchors = "[data-openlup-state],[data-openlup-action]";
    const fake = fakePage({ elements: {
      [anchors]: [
        { ...shown, attributes: ["awaiting_payment", null] },
        { ...shown, attributes: [null, "continue_payment"] },
        { ...shown, attributes: [null, "continue_payment"], hidden: true },
        { ...shown, attributes: [null, "start_over"], transparent: true },
        { ...shown, attributes: [null, "retry_payment"], coveredAtCentre: true },
        { ...shown, attributes: [null, "place_order"], insideScrollArea: false },
        { ...shown, attributes: ["declined", null], width: 0 },
        { ...shown, attributes: ["paid", "proceed_to_checkout"] },
      ],
      "#custom-paid": [{ ...shown, hidden: true }, shown],
      "#custom-hidden": [{ ...shown, hidden: true }],
    } });
    const handle = createPageHandle(fake.page);
    expect(await handle.anchors()).toEqual(["action:continue_payment", "action:proceed_to_checkout", "state:awaiting_payment", "state:paid"]);
    expect(await handle.anchors({ "state:paid": "#custom-hidden", "action:retry_payment": "#custom-paid" }))
      .toEqual(["action:continue_payment", "action:proceed_to_checkout", "action:retry_payment", "state:awaiting_payment"]);
    expect(fake.log).toContain(`evaluateAll ${anchors} ["data-openlup-state","data-openlup-action"]`);
  });
});

/**
 * Element-like objects for the visibility function: one document, a viewport of
 * 400 × 300 over a scrollable area of 400 × 3000, boxes in document coordinates
 * (a `position: fixed` box in viewport coordinates). The root element is the
 * scrolling element and carries `overflow-x: hidden`, as many stores' styles do:
 * like a browser, its box starts at minus the scroll offset and its client
 * height is the viewport's. An element's box moves with the window's and its
 * ancestors' scroll positions; `scrollIntoView` scrolls every overflow ancestor
 * in the element's containing-block chain (nearest first, centred, clamped) and
 * then the window, and moves nothing for a fixed box; `elementFromPoint` answers
 * null outside the viewport and skips `pointer-events: none`, elements clipped
 * by their own or an ancestor's `clip` or `clip-path`, and points outside an
 * overflow ancestor in the containing-block chain; an element without a box
 * measures 0 × 0. `scrollTo` calls are logged with their behaviour.
 */
function fakeDocument(styles: { root?: Record<string, string>; body?: Record<string, string>; pageWidth?: number } = {}) {
  type Box = { left: number; top: number; width: number; height: number };
  type ScrollOptions = { left?: number; top?: number; behavior?: string };
  type FakeElement = {
    nodeType: 1; style: Record<string, string>; attributes: Record<string, string>; parentElement: FakeElement | null; ownerDocument: unknown;
    box: Box; scrollTop: number; scrollLeft: number; scrollHeight: number; scrollWidth: number; clientLeft: number; clientTop: number; clientWidth: number; clientHeight: number;
    getAttribute(name: string): string | null; hasAttribute(name: string): boolean; contains(other: FakeElement): boolean;
    getBoundingClientRect(): Box; scrollIntoView(options: unknown): void; scrollTo(options: ScrollOptions): void;
  };
  const scrolls: string[] = [];
  const view = {
    scrollX: 0, scrollY: 0, innerWidth: 400, innerHeight: 300,
    getComputedStyle: (element: FakeElement) => ({
      display: "block", visibility: "visible", opacity: "1", position: "static", clip: "auto", clipPath: "none",
      transform: "none", filter: "none", perspective: "none", contain: "none", willChange: "auto", backdropFilter: "none",
      overflowX: element.style.overflow ?? "visible", overflowY: element.style.overflow ?? "visible", ...element.style,
    }),
    scrollTo(x: number | ScrollOptions, y?: number) {
      if (typeof x === "number") { scrolls.push("window positional"); view.scrollX = x; view.scrollY = y ?? 0; return; }
      scrolls.push(`window ${x.behavior ?? "auto"}`);
      // Clamped to the page's scroll extent, as a browser does.
      const clamp = (value: number, extent: number) => Math.max(0, Math.min(extent, value));
      view.scrollX = clamp(x.left ?? view.scrollX, root.scrollWidth - view.innerWidth);
      view.scrollY = clamp(x.top ?? view.scrollY, root.scrollHeight - view.innerHeight);
    },
  };
  const all: FakeElement[] = [];
  const position = (node: FakeElement) => node.style.position ?? "static";
  const ancestors = (element: FakeElement) => { const found: FakeElement[] = []; for (let node = element.parentElement; node; node = node.parentElement) found.push(node); return found; };
  // The overflow ancestors that clip `element`: those in its containing-block chain, never the root scroller.
  const clipping = (element: FakeElement) => {
    const found: FakeElement[] = [];
    let awaiting = position(element);
    for (const node of ancestors(element)) {
      const inChain = awaiting === "static" || awaiting === "relative" || (awaiting === "absolute" && position(node) !== "static");
      if (!inChain) continue;
      if (node.style.overflow !== undefined && !rootScroller(node)) found.push(node);
      awaiting = position(node);
    }
    return found;
  };
  // The viewport's scrollers: the root element, and body while the root's overflow is visible.
  const rootScroller = (node: FakeElement) => node === root || (node === body && root.style.overflow === undefined);
  const inside = (x: number, y: number, box: Box) => x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height;
  const clippedAway = (element: FakeElement) => [element, ...ancestors(element)].some((node) => (node.style.clip ?? "auto") !== "auto" || (node.style.clipPath ?? "none") !== "none");
  const document: { defaultView: typeof view; documentElement: FakeElement | null; scrollingElement: FakeElement | null; body: FakeElement | null; elementFromPoint(x: number, y: number): FakeElement | null } = {
    defaultView: view, documentElement: null, scrollingElement: null, body: null,
    elementFromPoint(x: number, y: number) {
      if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) return null;
      return all.filter((element) => element.style.pointerEvents !== "none" && !clippedAway(element))
        .filter((element) => inside(x, y, element.getBoundingClientRect()))
        .filter((element) => clipping(element).every((node) => inside(x, y, node.getBoundingClientRect())))
        .at(-1) ?? null;
    },
  };
  const element = (box: Box, options: { parent?: FakeElement; style?: Record<string, string>; attributes?: Record<string, string>; scrollHeight?: number; scrollWidth?: number; clientHeight?: number } = {}): FakeElement => {
    const created: FakeElement = {
      nodeType: 1, style: options.style ?? {}, attributes: options.attributes ?? {}, parentElement: options.parent ?? null, ownerDocument: document, box,
      scrollTop: 0, scrollLeft: 0, scrollHeight: options.scrollHeight ?? box.height, scrollWidth: options.scrollWidth ?? box.width,
      clientLeft: 0, clientTop: 0, clientWidth: box.width, clientHeight: options.clientHeight ?? box.height,
      getAttribute: (name) => created.attributes[name] ?? null,
      hasAttribute: (name) => Object.hasOwn(created.attributes, name),
      contains(other) { for (let node: FakeElement | null = other; node; node = node.parentElement) if (node === created) return true; return false; },
      getBoundingClientRect: () => {
        // Ancestors' scroll offsets apply up to a fixed box; the window's only when no fixed box is on the way.
        let scrolled = { x: 0, y: 0 };
        let fixed = position(created) === "fixed";
        for (const node of ancestors(created)) {
          if (fixed) break;
          scrolled = { x: scrolled.x + node.scrollLeft, y: scrolled.y + node.scrollTop };
          fixed = position(node) === "fixed";
        }
        if (!fixed) scrolled = { x: scrolled.x + view.scrollX, y: scrolled.y + view.scrollY };
        return { left: box.left - scrolled.x, top: box.top - scrolled.y, width: box.width, height: box.height };
      },
      scrollIntoView() {
        if (position(created) === "fixed") return;
        let centre = box.top + box.height / 2;
        for (const node of clipping(created)) {
          node.scrollTop = Math.max(0, Math.min(node.scrollHeight - node.clientHeight, centre - node.box.top - node.clientHeight / 2));
          centre -= node.scrollTop;
          if (position(node) === "fixed") return;
        }
        view.scrollY = Math.max(0, Math.min(3000 - view.innerHeight, centre - view.innerHeight / 2));
        view.scrollX = Math.max(0, Math.min(root.scrollWidth - view.innerWidth, box.left + box.width / 2 - view.innerWidth / 2));
      },
      scrollTo(options: ScrollOptions) {
        scrolls.push(`element ${options.behavior ?? "auto"}`);
        created.scrollLeft = Math.max(0, Math.min(created.scrollWidth - created.clientWidth, options.left ?? created.scrollLeft));
        created.scrollTop = Math.max(0, Math.min(created.scrollHeight - created.clientHeight, options.top ?? created.scrollTop));
      },
    };
    all.push(created);
    return created;
  };
  const root = element({ left: 0, top: 0, width: 400, height: 3000 }, { style: styles.root ?? { overflowX: "hidden", overflowY: "auto", overflow: "hidden auto" }, scrollHeight: 3000, scrollWidth: styles.pageWidth ?? 400, clientHeight: 300 });
  const body = element({ left: 0, top: 0, width: 400, height: 3000 }, { parent: root, style: styles.body ?? {} });
  document.documentElement = root; document.scrollingElement = root; document.body = body;
  return { view, element, body, scrolls };
}

/** The real-browser cases as element-like objects; each names the anchor and its expected measurement. */
function visibilityCases() {
  const { view, element, body, scrolls } = fakeDocument();
  const box = (top: number, left = 10) => ({ left, top, width: 120, height: 40 });
  // Measured in the browser, `fillable` is always present: what a fill waits for, without judging opacity.
  const result = (over: Partial<Measured> = {}): Measured => ({ ...shown, fillable: true, ...over });
  const visible = element(box(10), { parent: body });
  const displayNone = element({ left: 0, top: 0, width: 0, height: 0 }, { parent: body, style: { display: "none" } });
  const visibilityHidden = element(box(110), { parent: body, style: { visibility: "hidden" } });
  const transparentParent = element(box(160), { parent: body, style: { opacity: "0" } });
  const transparentChild = element(box(160), { parent: transparentParent });
  const hiddenAttribute = element(box(210), { parent: body, attributes: { hidden: "" } });
  const belowFold = element(box(2500), { parent: body });
  const outside = element(box(10, -2000), { parent: body });
  const covered = element(box(260), { parent: body });
  element(box(250), { parent: body }); // an overlay above `covered`
  const childHit = element(box(420), { parent: body });
  element(box(420), { parent: childHit }); // a child filling the anchor
  const positioned = element({ left: 10, top: 480, width: 200, height: 80 }, { parent: body });
  const passThrough = element({ left: 20, top: 500, width: 60, height: 20 }, { parent: positioned, style: { pointerEvents: "none" } });
  // A 140 × 50 carousel the buyer cannot scroll; the anchor sits in its second slide.
  const carousel = element({ left: 250, top: 20, width: 140, height: 50 }, { parent: body, style: { overflow: "hidden" }, scrollHeight: 100 });
  const secondSlide = element({ left: 250, top: 70, width: 140, height: 50 }, { parent: carousel });
  const inSecondSlide = element({ left: 260, top: 75, width: 60, height: 20 }, { parent: secondSlide });
  // A 140 × 50 list the buyer can scroll; the anchor sits 100 px down its content.
  const list = element({ left: 250, top: 100, width: 140, height: 50 }, { parent: body, style: { overflow: "auto" }, scrollHeight: 150 });
  const inList = element({ left: 260, top: 200, width: 60, height: 20 }, { parent: list });
  // Visually hidden text: a 1 × 1 wrapper clipped to nothing inside a sized container.
  const srContainer = element({ left: 250, top: 240, width: 140, height: 40 }, { parent: body });
  const srWrapper = element({ left: 260, top: 250, width: 1, height: 1 }, { parent: srContainer, style: { position: "absolute", overflow: "hidden", clip: "rect(0px, 0px, 0px, 0px)" } });
  const srOnly = element({ left: 260, top: 250, width: 106, height: 18 }, { parent: srWrapper });
  // An ancestor clipped to nothing by `clip-path: inset(50%)`.
  const clipPath = element({ left: 250, top: 280, width: 140, height: 20 }, { parent: body, style: { clipPath: "inset(50%)" } });
  const underClipPath = element({ left: 260, top: 282, width: 60, height: 16 }, { parent: clipPath });
  // A fixed cart bar at the bottom of the viewport, inside a short overflow: hidden page wrapper.
  const shortWrapper = element({ left: 0, top: 0, width: 400, height: 8 }, { parent: body, style: { overflow: "hidden" } });
  const cartBar = element({ left: 0, top: 262, width: 230, height: 36 }, { parent: shortWrapper, style: { position: "fixed" } });
  // An absolute anchor whose positioned containing block lies outside the overflow: hidden wrapper around it.
  const positionedOuter = element({ left: 250, top: 320, width: 140, height: 100 }, { parent: body, style: { position: "relative" } });
  const thinWrapper = element({ left: 250, top: 320, width: 140, height: 20 }, { parent: positionedOuter, style: { overflow: "hidden" } });
  const escaping = element({ left: 260, top: 380, width: 60, height: 20 }, { parent: thinWrapper, style: { position: "absolute" } });
  return {
    view, carousel, list, scrolls,
    cases: [
      ["visible", visible, result()],
      ["display none", displayNone, result({ width: 0, height: 0, hidden: true, coveredAtCentre: true, fillable: false })],
      ["visibility hidden", visibilityHidden, result({ hidden: true, fillable: false })],
      // A styled zero-opacity input: the buyer cannot see it, but a fill can set it.
      ["opacity 0 on an ancestor", transparentChild, result({ transparent: true })],
      ["hidden attribute", hiddenAttribute, result({ hidden: true, fillable: false })],
      ["below the fold, visible after scrolling", belowFold, result()],
      ["outside the scroll area", outside, result({ insideScrollArea: false, coveredAtCentre: true })],
      ["covered by an overlay", covered, result({ coveredAtCentre: true })],
      ["centre hits a child", childHit, result()],
      ["the hit is a positioned ancestor", passThrough, result({ width: 60, height: 20 })],
      ["the second slide of a carousel the buyer cannot scroll", inSecondSlide, result({ width: 60, height: 20, insideScrollArea: false })],
      ["further down a list the buyer can scroll", inList, result({ width: 60, height: 20 })],
      ["inside a visually hidden wrapper", srOnly, result({ width: 106, height: 18, coveredAtCentre: true })],
      ["under an ancestor clipped by clip-path", underClipPath, result({ width: 60, height: 16, coveredAtCentre: true })],
      ["a fixed cart bar inside a short overflow: hidden wrapper", cartBar, result({ width: 230, height: 36 })],
      ["an absolute anchor whose containing block is outside the overflow: hidden wrapper", escaping, result({ width: 60, height: 20 })],
    ] as const,
  };
}

describe("clearClientState over a recording page (H10, H13)", () => {
  const navigation = (log: string[]) => log.filter((entry) => /^(goto|reload|route|unroute|waitForTimeout)/.test(entry));

  it("clears through setStorageState, then the store's session storage, reading the origin first and never navigating (H10)", async () => {
    const fake = fakePage({ context: "full" });
    await createPageHandle(fake.page, { origin: "https://shop.example.test/base/" }).clearClientState!();
    expect(fake.log).toEqual(["evaluateAll :root []", "setStorageState {\"cookies\":[],\"origins\":[]}", "evaluateAll :root [\"sessionStorage\"]"]);
    expect(navigation(fake.log)).toEqual([]);
  });

  it("falls back to clearCookies and clears local and session storage in the page without setStorageState (H10, T0.14)", async () => {
    const fake = fakePage({ context: "cookies" });
    await createPageHandle(fake.page).clearClientState!();
    expect(fake.log).toEqual(["evaluateAll :root []", "clearCookies", "evaluateAll :root [\"localStorage\",\"sessionStorage\"]"]);
    expect(navigation(fake.log)).toEqual([]);
  });

  it("counts any http(s) origin as the store's without options.origin, and leaves session storage alone on a document of no origin", async () => {
    const other = fakePage({ context: "full", documentOrigin: "http://127.0.0.1:4173" });
    await createPageHandle(other.page).clearClientState!();
    expect(other.log.at(-1)).toBe("evaluateAll :root [\"sessionStorage\"]");
    const blank = fakePage({ context: "full", documentOrigin: "null" });
    await createPageHandle(blank.page, { origin: "https://shop.example.test" }).clearClientState!();
    expect(blank.log).toEqual(["evaluateAll :root []", "setStorageState {\"cookies\":[],\"origins\":[]}"]);
    const fallback = fakePage({ context: "cookies", documentOrigin: "null" });
    await createPageHandle(fallback.page, { origin: "https://shop.example.test" }).clearClientState!();
    expect(fallback.log).toEqual(["evaluateAll :root []", "clearCookies", "evaluateAll :root [\"localStorage\"]"]);
  });

  // The table on PageHandle, per path and document: the browser calls each row makes (the in-page clear on a
  // document with no origin meets a SecurityError and clears nothing, which H12 pins).
  const STATE = "setStorageState {\"cookies\":[],\"origins\":[]}";
  it.each([
    ["context path", "the store's origin", "full", "https://shop.example.test", ["evaluateAll :root []", STATE, "evaluateAll :root [\"sessionStorage\"]"]],
    ["context path", "a document with no origin", "full", "null", ["evaluateAll :root []", STATE]],
    ["context path", "another web origin", "full", "https://other.example.test", null],
    ["fallback path", "the store's origin", "cookies", "https://shop.example.test", ["evaluateAll :root []", "clearCookies", "evaluateAll :root [\"localStorage\",\"sessionStorage\"]"]],
    ["fallback path", "a document with no origin", "cookies", "null", ["evaluateAll :root []", "clearCookies", "evaluateAll :root [\"localStorage\"]"]],
    ["fallback path", "another web origin", "cookies", "https://other.example.test", null],
  ] as const)("pins the PageHandle table: the %s on %s (H10, H13)", async (_path, _document, context, documentOrigin, calls) => {
    const fake = fakePage({ context, documentOrigin });
    const cleared = createPageHandle(fake.page, { origin: "https://shop.example.test" }).clearClientState!();
    if (calls === null) {
      await expect(cleared).rejects.toThrow(/^storefront_page_client_state_foreign_origin: /);
      expect(fake.log).toEqual(["evaluateAll :root []"]);
    } else {
      await cleared;
      expect(fake.log).toEqual(calls);
    }
  });

  it("refuses a page without a browser context, or whose context cannot clear cookies, touching nothing (H13, T0.12)", async () => {
    const bare = fakePage();
    await expect(createPageHandle(bare.page).clearClientState!()).rejects.toThrow(
      /^storefront_page_input_invalid: the page has no browser context; pass a Playwright page or a page whose context\(\) offers setStorageState or clearCookies\.$/);
    const neither = fakePage({ context: "neither" });
    await expect(createPageHandle(neither.page).clearClientState!()).rejects.toThrow(/^storefront_page_input_invalid: the page has no browser context; /);
    expect([...bare.log, ...neither.log]).toEqual([]);
  });

  it("refuses a document on another http(s) origin than the store's, naming both and clearing nothing (H13, T0.13)", async () => {
    const fake = fakePage({ context: "full", documentOrigin: "http://127.0.0.1:4174" });
    const refused = createPageHandle(fake.page, { origin: "http://127.0.0.1:4173" }).clearClientState!();
    await expect(refused).rejects.toThrow(/^storefront_page_client_state_foreign_origin: the page is on http:\/\/127\.0\.0\.1:4174 while the store's origin is http:\/\/127\.0\.0\.1:4173 \(options\.origin\)\. Cause: .+ Fix: .+ Recheck: /);
    expect(fake.log).toEqual(["evaluateAll :root []"]);
  });
});

describe("the client storage function is self-contained (H12)", () => {
  const rebuilt = new Function(`return ${clientStorage.toString()}`)() as typeof clientStorage;
  const storage = () => {
    const state = { cleared: 0 };
    return { state, value: { clear() { state.cleared += 1; } } };
  };
  /** A root element whose window has the given origin and storage descriptors. */
  const root = (origin: string, storages: Record<"localStorage" | "sessionStorage", PropertyDescriptor>) => {
    const view = Object.defineProperties({ location: { origin } }, storages);
    return [{ ownerDocument: { defaultView: view } }] as unknown as Element[];
  };

  it("returns the document's origin and clears exactly the storages named", () => {
    const local = storage(), session = storage();
    const elements = root("https://shop.example.test", { localStorage: { value: local.value }, sessionStorage: { value: session.value } });
    expect(rebuilt(elements, [])).toBe("https://shop.example.test");
    expect([local.state.cleared, session.state.cleared]).toEqual([0, 0]);
    expect(rebuilt(elements, ["sessionStorage"])).toBe("https://shop.example.test");
    expect([local.state.cleared, session.state.cleared]).toEqual([0, 1]);
    expect(rebuilt(elements, ["localStorage", "sessionStorage", "indexedDB"])).toBe("https://shop.example.test");
    expect([local.state.cleared, session.state.cleared]).toEqual([1, 2]);
    expect(rebuilt([], ["sessionStorage"])).toBe("null");
  });

  it("swallows a SecurityError from a document of no origin and rethrows any other failure", () => {
    const denied = { get() { throw new DOMException("Access is denied for this document.", "SecurityError"); } };
    expect(rebuilt(root("null", { localStorage: denied, sessionStorage: denied }), ["localStorage", "sessionStorage"])).toBe("null");
    const broken = root("https://shop.example.test", { localStorage: denied, sessionStorage: { value: { clear() { throw new TypeError("broken storage"); } } } });
    expect(() => rebuilt(broken, ["sessionStorage"])).toThrow("broken storage");
  });
});

describe("the visibility function is self-contained (H3)", () => {
  const rebuilt = new Function(`return ${anchorVisibility.toString()}`)() as typeof anchorVisibility;

  it.each(visibilityCases().cases.map(([name]) => name))("measures %s", async (name) => {
    const { view, cases, carousel, list, scrolls } = visibilityCases();
    const [, element, expected] = cases.find(([candidate]) => candidate === name)!;
    view.scrollTo(0, 7);
    list.scrollTop = 10;
    scrolls.length = 0;
    expect(await rebuilt([element as unknown as Element], [])).toEqual([expected]);
    // Restoring must not animate under `scroll-behavior: smooth`, or the next anchor reads a moving page.
    expect(scrolls.length, "every scroll position is restored through scrollTo").toBeGreaterThan(0);
    expect(scrolls.filter((call) => !call.endsWith(" instant")), "every restore is instant").toEqual([]);
    expect([view.scrollX, view.scrollY], "the window scroll position is restored").toEqual([0, 7]);
    expect([carousel.scrollTop, list.scrollTop], "every container's scroll position is restored").toEqual([0, 10]);
  });

  it.each([
    ["the root's overflow: hidden (an app shell)", { root: { overflow: "hidden" } }, false],
    ["the root's overflow-y: hidden", { root: { overflowX: "visible", overflowY: "hidden", overflow: "visible hidden" } }, false],
    ["body's overflow: hidden, propagated to the viewport (a scroll lock)", { root: {}, body: { overflow: "hidden" } }, false],
    ["the root's overflow-x: hidden", { root: { overflowX: "hidden", overflowY: "auto", overflow: "hidden auto" } }, true],
    ["the root's overflow-y: scroll", { root: { overflowX: "auto", overflowY: "scroll", overflow: "auto scroll" } }, true],
    ["no overflow on the root or body", { root: {} }, true],
  ] as const)("treats an anchor below the fold under %s as reachable only when the buyer can scroll the viewport", async (_name, styles, reachable) => {
    const { view, element, body } = fakeDocument(styles);
    const belowFold = element({ left: 10, top: 2500, width: 120, height: 40 }, { parent: body });
    expect(await rebuilt([belowFold as unknown as Element], [])).toEqual([{ ...shown, fillable: true, insideScrollArea: reachable }]);
    expect([view.scrollX, view.scrollY], "the window scroll position is restored").toEqual([0, 0]);
  });

  it.each([
    ["an off-canvas drawer widening the page under the root's overflow-x: hidden", { root: { overflowX: "hidden", overflowY: "auto", overflow: "hidden auto" }, pageWidth: 1100 }, { left: 330, top: 20, width: 60, height: 20 }],
    ["an off-canvas drawer widening the page under body's overflow-x: hidden", { root: {}, body: { overflowX: "hidden", overflowY: "auto", overflow: "hidden auto" }, pageWidth: 1100 }, { left: 330, top: 20, width: 60, height: 20 }],
    ["a body scroll lock, the anchor already on screen", { root: {}, body: { overflow: "hidden" } }, { left: 10, top: 200, width: 120, height: 40 }],
  ] as const)("keeps an anchor already in view reachable under %s, moving nothing", async (_name, styles, box) => {
    const { view, element, body, scrolls } = fakeDocument(styles);
    const anchor = element(box, { parent: body });
    expect(await rebuilt([anchor as unknown as Element], [])).toEqual([{ ...shown, fillable: true, width: box.width, height: box.height }]);
    expect([view.scrollX, view.scrollY]).toEqual([0, 0]);
    expect(scrolls.filter((call) => !call.endsWith(" instant"))).toEqual([]);
  });

  it.each([
    ["an app shell: body overflow: hidden, main overflow: auto", (doc: ReturnType<typeof fakeDocument>) => {
      const main = doc.element({ left: 0, top: 0, width: 400, height: 300 }, { parent: doc.body, style: { overflow: "auto" }, scrollHeight: 2500 });
      return doc.element({ left: 10, top: 2000, width: 120, height: 40 }, { parent: main });
    }, { root: {}, body: { overflow: "hidden" } }],
    ["an app shell: html overflow: hidden, #app overflow: auto", (doc: ReturnType<typeof fakeDocument>) => {
      const app = doc.element({ left: 0, top: 0, width: 400, height: 300 }, { parent: doc.body, style: { overflow: "auto" }, scrollHeight: 1800 });
      return doc.element({ left: 10, top: 1500, width: 120, height: 40 }, { parent: app });
    }, { root: { overflow: "hidden" } }],
    ["a body scroll lock with a fixed, scrollable modal", (doc: ReturnType<typeof fakeDocument>) => {
      const modal = doc.element({ left: 0, top: 0, width: 400, height: 300 }, { parent: doc.body, style: { position: "fixed", overflow: "auto" }, scrollHeight: 1400 });
      return doc.element({ left: 10, top: 1200, width: 120, height: 40 }, { parent: modal });
    }, { root: {}, body: { overflow: "hidden" } }],
    ["an overflow: auto container inside an overflow: hidden one, below both folds", (doc: ReturnType<typeof fakeDocument>) => {
      const outer = doc.element({ left: 0, top: 0, width: 400, height: 300 }, { parent: doc.body, style: { overflow: "hidden" }, scrollHeight: 800 });
      const inner = doc.element({ left: 0, top: 0, width: 400, height: 200 }, { parent: outer, style: { overflow: "auto" }, scrollHeight: 440 });
      return doc.element({ left: 10, top: 400, width: 120, height: 40 }, { parent: inner });
    }, undefined],
  ] as const)("reaches an anchor an inner scroller the buyer can scroll brings into view, under %s", async (_name, build, styles) => {
    const doc = fakeDocument(styles);
    const anchor = build(doc);
    expect(await rebuilt([anchor as unknown as Element], [])).toEqual([{ ...shown, fillable: true }]);
    expect([doc.view.scrollX, doc.view.scrollY]).toEqual([0, 0]);
  });

  it("makes a boxed field under content-visibility: hidden unfillable when the browser's CSS visibility check fails", async () => {
    const { element, body } = fakeDocument();
    const asked: unknown[] = [];
    const section = element({ left: 10, top: 10, width: 120, height: 40 }, { parent: body, style: { contentVisibility: "hidden" } });
    const field = Object.assign(element({ left: 10, top: 10, width: 120, height: 40 }, { parent: section, style: { visibility: "visible" } }), {
      checkVisibility: (options: unknown) => { asked.push(options); return false; },
    });
    expect(await rebuilt([field] as unknown as Element[], [])).toEqual([{ ...shown, hidden: true, fillable: false }]);
    expect(asked).toEqual([
      { checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true },
      { checkVisibilityCSS: true },
    ]);
  });

  it("keeps an opacity-zero field fillable when only the opacity rendering check fails", async () => {
    const { element, body } = fakeDocument();
    const parent = element({ left: 10, top: 10, width: 120, height: 40 }, { parent: body, style: { opacity: "0" } });
    const asked: unknown[] = [];
    const field = Object.assign(element({ left: 10, top: 10, width: 120, height: 40 }, { parent }), {
      checkVisibility: (options: { checkOpacity?: boolean }) => { asked.push(options); return options.checkOpacity !== true; },
    });
    expect(await rebuilt([field] as unknown as Element[], [])).toEqual([{ ...shown, hidden: true, transparent: true, fillable: true }]);
    expect(asked).toEqual([
      { checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true },
      { checkVisibilityCSS: true },
    ]);
  });

  it("measures a batch in order and reads the requested attributes", async () => {
    const { element, body } = fakeDocument();
    const first = element({ left: 0, top: 0, width: 50, height: 20 }, { parent: body, attributes: { "data-openlup-state": "paid" } });
    const second = element({ left: 0, top: 30, width: 50, height: 20 }, { parent: body, attributes: { "data-openlup-action": "start_over" } });
    expect((await rebuilt([first, second] as unknown as Element[], ["data-openlup-state", "data-openlup-action"])).map(({ attributes }) => attributes))
      .toEqual([["paid", null], [null, "start_over"]]);
    expect(await rebuilt([], ["data-openlup-state"])).toEqual([]);
  });
});

it("projects the real settle timeout without storing intercepted request paths in the run", async () => {
  const request = "https://shop.example.test/private-stream-sentinel?token=buyer-sentinel";
  const rawPage = fakePage();
  const raw = createPageHandle(rawPage.page);
  const remove = await raw.intercept(() => "pass");
  await rawPage.send("GET", request).handled;
  const rawFault = raw.settled({ timeoutMs: 1_500, quietMs: 0 }).catch((error: unknown) => error);
  rawPage.expire();
  expect(await rawFault).toMatchObject({ message: expect.stringContaining("GET /private-stream-sentinel") });
  await remove();

  const fake = fakePage({ context: "full" });
  const page = createPageHandle(fake.page);
  const snapshot = vi.spyOn(traceRecorder, "snapshotRunTrace");
  try {
    const run = runStorefrontScenario({
      page, scenario: "duplicate_submit", tier: "fixture_preview", width: 390, profile: "default",
      timeoutMs: 1_500, quietMs: 0, build: { packages: [], clients: [], proofFile: null },
      harness: { runnerVersion: "1.6.0" }, runId: "page-timeout-run", clock: { now: () => 1_000 },
      commands: { create: { method: "POST", path: "/orders" } },
      observer: { kind: "fixture", async ledger() { return { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 }; } },
      adapter: { async arrange() { await fake.send("GET", request).handled; } },
    });
    await flush();
    fake.expire();
    const result = await run;
    expect(result.kind).toBe("verdict");
    if (result.kind !== "verdict") return;
    const trace = snapshot.mock.results[0]?.value;
    expect(trace.passes[0]?.observations).toContainEqual({
      kind: "fault", source: "page", operation: "settled", step: 0,
      diagnostic: "storefront_page_settle_timeout: 1 request did not finish within 1500 ms.",
    });
    expect(result.verdict.findings).toContainEqual(expect.objectContaining({
      code: "page_failed", run: "clean", step: 0,
      observed: expect.stringContaining("storefront_page_settle_timeout: 1 request did not finish within 1500 ms."),
    }));
    expect(JSON.stringify({ trace, result })).toContain("/checkout/pay");
    expect(JSON.stringify({ trace, result })).not.toMatch(/private-stream-sentinel|buyer-sentinel/u);
  } finally {
    snapshot.mockRestore();
  }
});
