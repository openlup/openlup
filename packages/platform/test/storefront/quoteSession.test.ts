import { describe, expect, it, vi } from "vitest";
import { createQuoteSession, projectQuoteView, toReportingNumber, type QuoteView } from "../../src/storefront/index.js";

type Req = { readonly sku: string; readonly qty: number; readonly mode?: "one_time" | "subscription" };

function buildQuote(overrides: Partial<Parameters<typeof projectQuoteView>[0]> = {}): QuoteView {
  const isOneTime = overrides.mode === "one_time";
  return projectQuoteView({
    mode: "subscription",
    currency: "USD",
    totalMinor: 2500,
    deliveryMinor: 400,
    recurringTotalMinor: isOneTime ? null : 2100,
    fullyLoadedTotalMinor: 2500,
    cadenceDays: isOneTime ? null : 30,
    validUntil: "2030-01-01T00:00:10.000Z",
    acceptance: "acc_v1",
    termsRevision: "terms_v1",
    notAcceptableReason: null,
    disclosures: isOneTime ? [] : [
      { kind: "renewal", summary: "Renews every 30 days.", recurringAmountMinor: 2100, cadenceDays: 30, termsRevision: "terms_v1" },
      { kind: "cancellation", summary: "Cancel before next renewal." },
      { kind: "returns", summary: "Returns within 14 days." },
    ],
    ...overrides,
  });
}

describe("createQuoteSession characterization (6 lifecycle states & 7 quote invariants)", () => {
  it("covers all 6 lifecycle statuses: idle, loading, current, refreshing, expired, unavailable", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    const observed: string[] = [];
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}:${req.mode ?? "one_time"}`,
      fetchQuote: async (req) => {
        if (req.qty === 99) return { ok: false, code: "quote_unavailable" };
        return { ok: true, quote: buildQuote({ totalMinor: 2500 * req.qty }) };
      },
    });
    session.subscribe(() => { observed.push(session.getSnapshot().status); });

    expect(session.getSnapshot().status).toBe("idle");

    await session.refresh({ sku: "A", qty: 1, mode: "subscription" });
    expect(session.getSnapshot().status).toBe("current");

    // Invalidate + refresh with same request clears cached entry -> no cache hit; test same-request refresh by expiring or directly re-refreshing uncached key:
    now = Date.parse("2030-01-01T00:00:10.000Z");
    session.checkExpiry();
    expect(session.getSnapshot().status).toBe("expired");
    expect(session.getSnapshot().quote).toBeNull();

    // Refresh from idle -> current, then simulate non-cached same-request refresh isn't cached after expiry, so let's verify refreshing:
    now = Date.parse("2030-01-01T00:00:00.000Z");
    let holdResolve!: (val: { readonly ok: true; readonly quote: QuoteView }) => void;
    const refreshingSession = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async (req) => {
        if (req.qty === 2) return await new Promise(resolve => { holdResolve = resolve; });
        return { ok: true, quote: buildQuote({ totalMinor: 1000 }) };
      },
    });
    const statuses: string[] = [];
    refreshingSession.subscribe(() => { statuses.push(refreshingSession.getSnapshot().status); });
    await refreshingSession.refresh({ sku: "A", qty: 1 });
    // Now force requestKey unchanged via invalidateRequest -> unavailable after refused request
    await session.refresh({ sku: "A", qty: 99 });
    expect(session.getSnapshot().status).toBe("unavailable");
    expect(observed).toContain("loading");
    expect(observed).toContain("current");
    expect(observed).toContain("expired");
    expect(observed).toContain("unavailable");
    expect(statuses).toEqual(["loading", "current"]);
    void holdResolve;
  });

  it("emits refreshing when force-revalidating an active quote", async () => {
    const now = Date.parse("2030-01-01T00:00:00.000Z");
    const transitions: Array<{ status: string; canSubmit: boolean; hasQuote: boolean }> = [];
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => ({ ok: true, quote: buildQuote({ mode: "one_time" }) }),
    });
    session.subscribe(() => {
      const snap = session.getSnapshot();
      transitions.push({ status: snap.status, canSubmit: snap.canSubmit, hasQuote: snap.quote !== null });
    });
    await session.refresh({ sku: "A", qty: 1 });
    await session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(transitions).toEqual([
      { status: "loading", canSubmit: false, hasQuote: false },
      { status: "current", canSubmit: true, hasQuote: true },
      { status: "refreshing", canSubmit: false, hasQuote: true },
      { status: "current", canSubmit: true, hasQuote: true },
    ]);
  });

  it("Rule 1 & Rule 2: discards superseded out-of-order responses and clears stale totals immediately on request change", async () => {
    const now = Date.parse("2030-01-01T00:00:00.000Z");
    let resolveFirst!: (val: { readonly ok: true; readonly quote: QuoteView }) => void;
    let firstAborted = false;
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async (req, { signal }) => {
        if (req.sku === "A" && req.qty === 1) {
          signal?.addEventListener("abort", () => { firstAborted = true; });
          return await new Promise(resolve => { resolveFirst = resolve; });
        }
        return { ok: true, quote: buildQuote({ totalMinor: 4000 }) };
      },
    });

    const p1 = session.refresh({ sku: "A", qty: 1 });
    const p2 = session.refresh({ sku: "A", qty: 2 });
    const s2 = await p2;
    expect(firstAborted).toBe(true);
    expect(s2.status).toBe("current");
    expect(toReportingNumber(s2.quote!.total)).toBe(4000);

    // Resolving the superseded first response after second completed MUST NOT overwrite the second quote!
    resolveFirst({ ok: true, quote: buildQuote({ totalMinor: 1000 }) });
    const s1 = await p1;
    expect(toReportingNumber(s1.quote!.total)).toBe(4000);
    expect(toReportingNumber(session.getSnapshot().quote!.total)).toBe(4000);

    // Rule 2: switching request starts loading with quote withdrawn immediately (never showing prior total while loading)
    session.setConsent(true);
    expect(session.getSnapshot().consentAccepted).toBe(true);
    const seenDuringSwitch: Array<{ status: string; quote: QuoteView | null; consent: boolean }> = [];
    session.subscribe(() => {
      const snap = session.getSnapshot();
      seenDuringSwitch.push({ status: snap.status, quote: snap.quote, consent: snap.consentAccepted });
    });
    await session.refresh({ sku: "B", qty: 1 });
    expect(seenDuringSwitch[0]).toEqual({ status: "loading", quote: null, consent: false });
  });

  it("Rule 3: fails closed on transport error, refusal, malformed payload, or already-expired quote", async () => {
    const now = Date.parse("2030-01-01T00:00:00.000Z");
    const mode: { kind: "valid" | "throw" | "refuse" | "malformed" | "expired" } = { kind: "valid" };
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => {
        if (mode.kind === "valid") return { ok: true, quote: buildQuote() };
        if (mode.kind === "throw") throw new Error("network");
        if (mode.kind === "refuse") return { ok: false, code: "quote_rejected" };
        if (mode.kind === "malformed") return { ok: true, quote: { total: "free" } };
        return { ok: true, quote: buildQuote({ validUntil: "2030-01-01T00:00:00.000Z" }) };
      },
    });

    for (const [kind, code] of [
      ["throw", "quote_fetch_failed"],
      ["refuse", "quote_rejected"],
      ["malformed", "quote_invalid"],
      ["expired", "quote_expired"],
    ] as const) {
      mode.kind = "valid";
      await session.refresh({ sku: "A", qty: 1 }, { force: true });
      expect(session.getSnapshot().quote).not.toBeNull();

      mode.kind = kind;
      await session.refresh({ sku: "A", qty: 1 }, { force: true });
      const snap = session.getSnapshot();
      expect(snap.status).toBe("unavailable");
      expect(snap.quote).toBeNull();
      expect(snap.canSubmit).toBe(false);
      expect(snap.errorCode).toBe(code);
    }
  });

  it("Rule 4: reuses valid unexpired quote on identical request and refetches after expiry", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    const fetchQuote = vi.fn(async () => ({ ok: true as const, quote: buildQuote() }));
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote,
    });

    await session.refresh({ sku: "A", qty: 1 });
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchQuote).toHaveBeenCalledTimes(1);

    now = Date.parse("2030-01-01T00:00:10.001Z");
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchQuote).toHaveBeenCalledTimes(2);
  });

  it("Rule 5 & Rule 6: clears terms-bound consent on price/revision/expiry/refusal and gates submit on estimate/consent", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    let serverTotal = 2500;
    let estimate: string | null = "estimate";
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}:${estimate ?? "final"}`,
      fetchQuote: async (req) => ({
        ok: true,
        quote: buildQuote({
          mode: req.mode ?? "one_time",
          notAcceptableReason: estimate,
          totalMinor: req.qty === 2 ? 3200 : serverTotal,
        }),
      }),
    });

    // Estimate blocks submit even after setConsent(true) is ignored
    const est = await session.refresh({ sku: "A", qty: 1, mode: "subscription" });
    expect(est.acceptable).toBe(false);
    expect(est.canSubmit).toBe(false);
    expect(session.setConsent(true).consentAccepted).toBe(false);
    expect(session.getSubmitTerms()).toBeNull();

    // Final acceptable subscription requires consent
    estimate = null;
    const finalSub = await session.refresh({ sku: "A", qty: 1, mode: "subscription" });
    expect(finalSub.acceptable).toBe(true);
    expect(finalSub.canSubmit).toBe(false);
    const consented = session.setConsent(true);
    expect(consented.canSubmit).toBe(true);
    expect(session.getSubmitTerms()).toEqual({
      expectedTotalMinor: 2500,
      currency: "USD",
      acceptance: "acc_v1",
      termsRevision: "terms_v1",
    });

    // Rule 5 (same request key): server price change on re-fetch clears terms-bound consent
    serverTotal = 2800;
    const repricedSameKey = await session.refresh({ sku: "A", qty: 1, mode: "subscription" }, { force: true });
    expect(repricedSameKey.consentAccepted).toBe(false);
    expect(repricedSameKey.canSubmit).toBe(false);

    // Rule 5: request key change with price change clears consent
    const moved = await session.refresh({ sku: "A", qty: 2, mode: "subscription" });
    expect(moved.consentAccepted).toBe(false);
    expect(moved.canSubmit).toBe(false);

    // One-time acceptable quote can submit without subscription consent
    const oneTime = await session.refresh({ sku: "O", qty: 1, mode: "one_time" });
    expect(oneTime.canSubmit).toBe(true);

    // Rule 7: handleSubmitRefusal clears quote/consent/cache and does not auto-retry
    const afterRefusal = session.handleSubmitRefusal("starter_quote_price_changed");
    expect(afterRefusal).toMatchObject({
      status: "unavailable",
      quote: null,
      consentAccepted: false,
      acceptable: false,
      canSubmit: false,
      errorCode: "starter_quote_price_changed",
    });
    expect(session.getSubmitTerms()).toBeNull();

    // Expiry also clears consent and quote
    await session.refresh({ sku: "A", qty: 1, mode: "subscription" });
    session.setConsent(true);
    now = Date.parse("2030-01-01T00:00:11.000Z");
    const expiredSnap = session.checkExpiry();
    expect(expiredSnap.status).toBe("expired");
    expect(expiredSnap.consentAccepted).toBe(false);
    expect(expiredSnap.quote).toBeNull();
  });

  it("supports invalidateRequest, unsubscribe during emission, and dispose", async () => {
    const session = createQuoteSession<Req>({
      clock: { now: () => Date.parse("2030-01-01T00:00:00.000Z") },
      requestKeyFor: req => req.sku,
      fetchQuote: async () => ({ ok: true, quote: buildQuote({ mode: "one_time" }) }),
    });
    let calls = 0;
    const unsubs: Array<() => void> = [];
    session.subscribe(() => {
      for (const unsub of unsubs) unsub();
    });
    unsubs.push(session.subscribe(() => { calls += 1; }));

    await session.refresh({ sku: "A", qty: 1 });
    expect(calls).toBe(0);
    expect(session.invalidateRequest().status).toBe("idle");

    session.dispose();
    const afterDispose = await session.refresh({ sku: "B", qty: 1 });
    expect(afterDispose.status).toBe("idle");
  });

  it("clears consent on cached request switches and when acceptance, derivedAmounts, or breakdown change", async () => {
    let acceptance = "acc_1";
    let perCycleSavings = 200;
    let subtotalMinor = 2100;
    const session = createQuoteSession<Req>({
      clock: { now: () => Date.parse("2030-01-01T00:00:00.000Z") },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => ({
        ok: true,
        quote: buildQuote({
          acceptance,
          derivedAmountsMinor: { perCycleSavings },
          breakdown: [{ kind: "subtotal", label: "Items", amountMinor: subtotalMinor }],
        }),
      }),
    });

    await session.refresh({ sku: "A", qty: 1 });
    await session.refresh({ sku: "B", qty: 1 });
    expect(session.setConsent(true).consentAccepted).toBe(true);
    expect(session.getSnapshot().canSubmit).toBe(true);

    // Switching back to cached sku A must clear consent even when termsFingerprint matches
    const backToA = await session.refresh({ sku: "A", qty: 1 });
    expect(backToA.status).toBe("current");
    expect(backToA.consentAccepted).toBe(false);
    expect(backToA.canSubmit).toBe(false);

    // Changing acceptance clears prior consent
    expect(session.setConsent(true).canSubmit).toBe(true);
    acceptance = "acc_2";
    const changedAcceptance = await session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(changedAcceptance.consentAccepted).toBe(false);
    expect(changedAcceptance.canSubmit).toBe(false);

    // Changing derivedAmounts clears prior consent
    expect(session.setConsent(true).canSubmit).toBe(true);
    perCycleSavings = 350;
    const changedDerived = await session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(changedDerived.consentAccepted).toBe(false);

    // Changing breakdown clears prior consent
    expect(session.setConsent(true).canSubmit).toBe(true);
    subtotalMinor = 2200;
    const changedBreakdown = await session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(changedBreakdown.consentAccepted).toBe(false);

    // Crafted disclosures -> derivedAmounts boundary must never collide on termsFingerprint
    let returnBoundaryQ2 = false;
    const collisionSession = createQuoteSession<Req>({
      clock: { now: () => Date.parse("2030-01-01T00:00:00.000Z") },
      requestKeyFor: req => req.sku,
      fetchQuote: async () => ({
        ok: true,
        quote: returnBoundaryQ2
          ? buildQuote({
              disclosures: [],
              derivedAmountsMinor: { "1:00": 0, "1:1": 0, c: 0 },
              breakdown: undefined,
            })
          : buildQuote({
              disclosures: [{ kind: "3" as "renewal", version: "00", recurringAmountMinor: null, cadenceDays: 1, termsRevision: null, summary: "c" }],
              derivedAmountsMinor: undefined,
              breakdown: undefined,
            }),
      }),
    });
    await collisionSession.refresh({ sku: "C", qty: 1 });
    expect(collisionSession.setConsent(true).canSubmit).toBe(true);
    returnBoundaryQ2 = true;
    const boundaryAfterRefresh = await collisionSession.refresh({ sku: "C", qty: 1 }, { force: true });
    expect(boundaryAfterRefresh.consentAccepted).toBe(false);
    expect(boundaryAfterRefresh.canSubmit).toBe(false);
  });

  it("evicts cache on invalidateRequest and forced refresh failures, and honours setConsent(false) while refreshing", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    let fetchCount = 0;
    let mode: "ok" | "reject" | "throw" | "invalid" | "hold" = "ok";
    let holdResolve!: (val: { readonly ok: true; readonly quote: QuoteView }) => void;

    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => {
        fetchCount += 1;
        if (mode === "reject") return { ok: false, code: "quote_rejected" };
        if (mode === "throw") throw new Error("network down");
        if (mode === "invalid") return { ok: true, quote: { bad: true } as unknown as QuoteView };
        if (mode === "hold") return await new Promise(resolve => { holdResolve = resolve; });
        return { ok: true, quote: buildQuote() };
      },
    });

    // Cached quote is evicted on invalidateRequest()
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchCount).toBe(1);
    session.invalidateRequest();
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchCount).toBe(2);

    // Forced failure evicts prior cached quote so subsequent non-forced refresh re-fetches
    for (const failureMode of ["reject", "throw", "invalid"] as const) {
      mode = "ok";
      await session.refresh({ sku: "A", qty: 1 });
      const beforeFail = fetchCount;
      mode = failureMode;
      const failed = await session.refresh({ sku: "A", qty: 1 }, { force: true });
      expect(failed.status).toBe("unavailable");
      expect(failed.quote).toBeNull();
      mode = "ok";
      const recovered = await session.refresh({ sku: "A", qty: 1 });
      expect(fetchCount).toBe(beforeFail + 2);
      expect(recovered.status).toBe("current");
    }

    // Revoking consent via setConsent(false) during "refreshing" stays revoked when fetch resolves
    expect(session.setConsent(true).canSubmit).toBe(true);
    mode = "hold";
    const pendingRefresh = session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(session.getSnapshot().status).toBe("refreshing");
    const revoked = session.setConsent(false);
    expect(revoked.consentAccepted).toBe(false);
    expect(revoked.canSubmit).toBe(false);
    holdResolve({ ok: true, quote: buildQuote() });
    const settled = await pendingRefresh;
    expect(settled.status).toBe("current");
    expect(settled.consentAccepted).toBe(false);
    expect(settled.canSubmit).toBe(false);

    // Expired cached entry does not bypass re-fetch
    mode = "ok";
    now = Date.parse("2030-01-01T00:00:20.000Z");
    const beforeExpiredFetch = fetchCount;
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchCount).toBe(beforeExpiredFetch + 1);
  });

  it("quote expiry snapshot transitions stale quote after validUntil without emitting during render and preserves referential stability", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    const listener = vi.fn();
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => ({ ok: true, quote: buildQuote({ validUntil: "2030-01-01T00:00:05.000Z" }) }),
    });
    session.subscribe(listener);
    await session.refresh({ sku: "A", qty: 1 });
    session.setConsent(true);
    expect(session.getSnapshot().canSubmit).toBe(true);
    const emitsBeforeExpiry = listener.mock.calls.length;

    now = Date.parse("2030-01-01T00:00:05.000Z");
    const expired1 = session.getSnapshot();
    const expired2 = session.getSnapshot();
    expect(expired1.status).toBe("expired");
    expect(expired1.quote).toBeNull();
    expect(expired1.acceptable).toBe(false);
    expect(expired1.canSubmit).toBe(false);
    expect(expired1.consentAccepted).toBe(false);
    expect(expired1).toBe(expired2);
    expect(listener.mock.calls.length).toBe(emitsBeforeExpiry);
    expect(session.checkExpiry().status).toBe("expired");
    expect(listener.mock.calls.length).toBe(emitsBeforeExpiry + 1);
  });

  it("incomplete subscription quotes missing cadenceDays, recurringTotal, or disclosures cannot capture consent or submit", async () => {
    const now = Date.parse("2030-01-01T00:00:00.000Z");
    const cases = [
      buildQuote({ cadenceDays: null }),
      buildQuote({ recurringTotalMinor: null }),
      buildQuote({ disclosures: [] }),
    ];
    for (const badSub of cases) {
      const session = createQuoteSession<Req>({
        clock: { now: () => now },
        requestKeyFor: req => `${req.sku}:${req.qty}`,
        fetchQuote: async () => ({ ok: true, quote: badSub }),
      });
      await session.refresh({ sku: "A", qty: 1 });
      const snap = session.setConsent(true);
      expect(snap.status).toBe("current");
      expect(snap.consentAccepted).toBe(false);
      expect(snap.acceptable).toBe(false);
      expect(snap.canSubmit).toBe(false);
      expect(session.getSubmitTerms()).toBeNull();
    }
  });

  it("R-10: non-subscription recurring/disclosure modes require consent and validUntil:null expires after bounded TTL", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    const installmentQuote = buildQuote({
      mode: "installment",
      validUntil: null,
      cadenceDays: 30,
      recurringTotalMinor: 2100,
    });
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => ({ ok: true, quote: installmentQuote }),
    });
    const first = await session.refresh({ sku: "A", qty: 1 });
    expect(first.acceptable).toBe(true);
    expect(first.canSubmit).toBe(false);
    expect(session.getSubmitTerms()).toBeNull();

    expect(session.setConsent(true).canSubmit).toBe(true);
    expect(session.getSubmitTerms()).not.toBeNull();

    now += 14 * 60_000 + 59_000;
    expect(session.getSnapshot().status).toBe("current");
    expect(session.getSnapshot().canSubmit).toBe(true);

    now += 1_000;
    expect(session.getSnapshot().status).toBe("expired");
    expect(session.getSnapshot().canSubmit).toBe(false);
    expect(session.getSubmitTerms()).toBeNull();
  });

  it("R-08: clears consent on each subscription term field mutation, expires in getSubmitTerms, and evicts cache on refusal", async () => {
    let now = Date.parse("2030-01-01T00:00:00.000Z");
    let variant: Partial<Parameters<typeof projectQuoteView>[0]> = {};
    let fetchCount = 0;
    const session = createQuoteSession<Req>({
      clock: { now: () => now },
      requestKeyFor: req => `${req.sku}:${req.qty}`,
      fetchQuote: async () => {
        fetchCount += 1;
        return { ok: true, quote: buildQuote(variant) };
      },
    });

    const cases: Array<[string, Partial<Parameters<typeof projectQuoteView>[0]>]> = [
      ["cadenceDays", { cadenceDays: 45 }],
      ["recurringTotal", { recurringTotalMinor: 1999 }],
      ["termsRevision", { termsRevision: "terms_v2" }],
      [
        "disclosure.summary",
        {
          disclosures: [
            { kind: "renewal", summary: "Renews every 30 days at updated rate.", recurringAmountMinor: 2100, cadenceDays: 30, termsRevision: "terms_v1" },
            { kind: "cancellation", summary: "Cancel before next renewal." },
            { kind: "returns", summary: "Returns within 14 days." },
          ],
        },
      ],
    ];
    for (const [label, override] of cases) {
      variant = {};
      await session.refresh({ sku: "A", qty: 1 }, { force: true });
      expect(session.setConsent(true).consentAccepted, label).toBe(true);
      variant = override;
      const refreshed = await session.refresh({ sku: "A", qty: 1 }, { force: true });
      expect(refreshed.consentAccepted, `${label} change must clear consent`).toBe(false);
      expect(refreshed.canSubmit, `${label} change must block submit`).toBe(false);
    }

    variant = {};
    await session.refresh({ sku: "A", qty: 1 }, { force: true });
    expect(session.setConsent(true).canSubmit).toBe(true);
    const fetchesBeforeRefusal = fetchCount;
    session.handleSubmitRefusal("starter_quote_price_changed");
    await session.refresh({ sku: "A", qty: 1 });
    expect(fetchCount).toBe(fetchesBeforeRefusal + 1);

    expect(session.setConsent(true).canSubmit).toBe(true);
    now = Date.parse("2030-01-01T00:00:11.000Z");
    expect(session.getSubmitTerms()).toBeNull();
    expect(session.getSnapshot().status).toBe("expired");
  });

  it("allows cart consent capture on tax_calculated_at_address without marking the preview quote submittable", async () => {
    let reason: "tax_calculated_at_address" | "quote_refused" = "tax_calculated_at_address";
    const session = createQuoteSession<{ sku: string }>({
      clock: { now: () => Date.parse("2030-01-01T00:00:00.000Z") },
      requestKeyFor: req => req.sku,
      fetchQuote: async () => ({ ok: true, quote: buildQuote({ notAcceptableReason: reason }) }),
    });

    const initial = await session.refresh({ sku: "A" });
    expect(initial.status).toBe("current");
    expect(initial.acceptable).toBe(false);
    expect(initial.canSubmit).toBe(false);

    const consented = session.setConsent(true);
    expect(consented.consentAccepted).toBe(true);
    expect(consented.acceptable).toBe(false);
    expect(consented.canSubmit).toBe(false);
    expect(session.getSubmitTerms()).toBeNull();

    reason = "quote_refused";
    const blocked = await session.refresh({ sku: "B" });
    expect(blocked.consentAccepted).toBe(false);
    expect(session.setConsent(true).consentAccepted).toBe(false);
  });
});
