import { toReportingNumber } from "./displayAmount.js";
import { parseIsoInstantMs, quoteViewSchema, type QuoteView } from "./quoteView.js";

/**
 * Snapshot exposed by `createQuoteSession`.
 *
 * - `status`: `idle` | `loading` | `current` | `refreshing` | `expired` | `unavailable`.
 * - `quote`: non-null only when validated for the active request and not discarded/failed/changed.
 * - `consentAccepted`: bound strictly to `quote` terms; clears on terms change, expiry, request change, or submit refusal.
 * - `canSubmit`: true only when `status === "current"`, `quote.notAcceptableReason === null`, unexpired at check, and consent rules hold.
 */
export interface QuoteSessionSnapshot {
  readonly status: "idle" | "loading" | "current" | "refreshing" | "expired" | "unavailable";
  readonly requestKey: string | null;
  readonly quote: QuoteView | null;
  readonly consentAccepted: boolean;
  readonly acceptable: boolean;
  readonly canSubmit: boolean;
  readonly errorCode: string | null;
}

/**
 * Bindings supplied by a host to drive one independent quote session.
 */
export interface QuoteSessionBindings<TRequest> {
  readonly clock: { readonly now: () => number };
  readonly requestKeyFor: (request: TRequest) => string;
  readonly fetchQuote: (
    request: TRequest,
    context: { readonly signal?: AbortSignal },
  ) => Promise<{ readonly ok: true; readonly quote: unknown } | { readonly ok: false; readonly code: string }>;
  readonly requiresConsent?: (quote: QuoteView) => boolean;
}

/**
 * Controller for one independent browser quote review lifecycle.
 */
export interface QuoteSession<TRequest> {
  readonly getSnapshot: () => QuoteSessionSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: (request: TRequest, options?: { readonly force?: boolean }) => Promise<QuoteSessionSnapshot>;
  readonly invalidateRequest: () => QuoteSessionSnapshot;
  readonly setConsent: (accepted: boolean) => QuoteSessionSnapshot;
  readonly handleSubmitRefusal: (code: string) => QuoteSessionSnapshot;
  readonly checkExpiry: () => QuoteSessionSnapshot;
  readonly getSubmitTerms: () => {
    readonly expectedTotalMinor: number;
    readonly currency: string;
    readonly acceptance: string | null;
    readonly termsRevision: string | null;
  } | null;
  readonly dispose: () => void;
}

function encodePart(value: string): string {
  return `${value.length}:${value}`;
}

function termsFingerprint(quote: QuoteView): string {
  const opt = (value: string | number | null | undefined): string =>
    value === null || value === undefined ? "0" : `1:${String(value)}`;
  const derivedEntries = Object.entries(quote.derivedAmounts ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([key, amount]) => [key, String(toReportingNumber(amount))]);
  const breakdownEntries = (quote.breakdown ?? []).flatMap(entry => [
    entry.kind,
    opt(entry.label),
    String(toReportingNumber(entry.amount)),
  ]);
  const parts = [
    quote.mode,
    quote.currency,
    String(toReportingNumber(quote.total)),
    quote.deliveryAmount ? opt(toReportingNumber(quote.deliveryAmount)) : opt(null),
    quote.recurringTotal ? opt(toReportingNumber(quote.recurringTotal)) : opt(null),
    String(toReportingNumber(quote.fullyLoadedTotal)),
    opt(quote.cadenceDays),
    opt(quote.acceptance),
    opt(quote.termsRevision),
    opt(quote.notAcceptableReason),
    String(quote.disclosures.length),
    ...quote.disclosures.flatMap(disclosure => [
      disclosure.kind,
      opt(disclosure.version),
      disclosure.recurringAmount ? opt(toReportingNumber(disclosure.recurringAmount)) : opt(null),
      opt(disclosure.cadenceDays),
      opt(disclosure.termsRevision),
      disclosure.summary,
    ]),
    String(derivedEntries.length / 2),
    ...derivedEntries,
    String((quote.breakdown ?? []).length),
    ...breakdownEntries,
  ];
  return parts.map(encodePart).join("|");
}

const DEFAULT_NULL_VALID_UNTIL_TTL_MS = 15 * 60_000;

function isExpired(quote: QuoteView, nowMs: number, fetchedAtMs?: number | null): boolean {
  if (!Number.isFinite(nowMs)) return true;
  if (quote.validUntil === null) {
    return fetchedAtMs !== null && fetchedAtMs !== undefined && nowMs - fetchedAtMs >= DEFAULT_NULL_VALID_UNTIL_TTL_MS;
  }
  const deadline = parseIsoInstantMs(quote.validUntil);
  return deadline === null || deadline <= nowMs;
}

/**
 * Creates one independent quote review session upholding the seven storefront quote invariants:
 * superseded-response discard, immediate withdrawal of stale totals on request change, fail-closed
 * withholding (never zero/free on error or malformed payloads), identical-request reuse, terms-bound
 * consent clearing on change/expiry/refusal, submit withholding unless reviewed/acceptable, and no
 * automatic submit retry after a price-moved refusal.
 */
export function createQuoteSession<TRequest>(bindings: QuoteSessionBindings<TRequest>): QuoteSession<TRequest> {
  const listeners = new Set<() => void>();
  const cache = new Map<string, { readonly quote: QuoteView; readonly fingerprint: string; readonly fetchedAtMs: number }>();
  let generation = 0;
  let disposed = false;
  let activeController: AbortController | undefined;
  let reviewedFingerprint: string | null = null;
  let snapshotFetchedAtMs: number | null = null;
  let expiredProjection: { readonly base: QuoteSessionSnapshot; readonly view: QuoteSessionSnapshot } | null = null;
  let snapshot: QuoteSessionSnapshot = Object.freeze({
    status: "idle",
    requestKey: null,
    quote: null,
    consentAccepted: false,
    acceptable: false,
    canSubmit: false,
    errorCode: null,
  });

  const emit = (next: QuoteSessionSnapshot): QuoteSessionSnapshot => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
    return snapshot;
  };

  const hasCompleteSubscriptionTerms = (quote: QuoteView): boolean =>
    quote.mode !== "subscription"
    || (quote.cadenceDays !== null && quote.recurringTotal !== null && quote.disclosures.length > 0);

  const evaluateSubmit = (
    quote: QuoteView | null,
    consentAccepted: boolean,
    status: QuoteSessionSnapshot["status"],
    fetchedAtMs: number | null = snapshotFetchedAtMs,
  ): {
    acceptable: boolean;
    canSubmit: boolean;
  } => {
    if (!quote || status !== "current" || isExpired(quote, bindings.clock.now(), fetchedAtMs) || !hasCompleteSubscriptionTerms(quote)) {
      return { acceptable: false, canSubmit: false };
    }
    const acceptable = quote.notAcceptableReason === null;
    if (!acceptable) return { acceptable: false, canSubmit: false };
    const defaultConsentRequired = quote.mode !== "one_time" || quote.recurringTotal !== null || quote.disclosures.length > 0;
    const consentRequired = bindings.requiresConsent ? bindings.requiresConsent(quote) : defaultConsentRequired;
    return { acceptable: true, canSubmit: !consentRequired || consentAccepted };
  };

  const expireInPlace = (): boolean => {
    if (disposed || !snapshot.quote || !isExpired(snapshot.quote, bindings.clock.now(), snapshotFetchedAtMs)) return false;
    if (snapshot.requestKey !== null) cache.delete(snapshot.requestKey);
    reviewedFingerprint = null;
    snapshotFetchedAtMs = null;
    snapshot = Object.freeze({
      status: "expired",
      requestKey: snapshot.requestKey,
      quote: null,
      consentAccepted: false,
      acceptable: false,
      canSubmit: false,
      errorCode: snapshot.errorCode,
    });
    return true;
  };

  const checkExpiry = (): QuoteSessionSnapshot => {
    if (!expireInPlace()) return snapshot;
    return emit(snapshot);
  };

  const invalidateRequest = (): QuoteSessionSnapshot => {
    if (disposed) return snapshot;
    generation += 1;
    activeController?.abort();
    activeController = undefined;
    cache.clear();
    reviewedFingerprint = null;
    snapshotFetchedAtMs = null;
    return emit({
      status: "idle",
      requestKey: null,
      quote: null,
      consentAccepted: false,
      acceptable: false,
      canSubmit: false,
      errorCode: null,
    });
  };

  const refresh = async (request: TRequest, options?: { readonly force?: boolean }): Promise<QuoteSessionSnapshot> => {
    if (disposed) return snapshot;
    const key = bindings.requestKeyFor(request);
    const requestChanged = snapshot.requestKey !== null && snapshot.requestKey !== key;
    const cached = options?.force ? undefined : cache.get(key);
    if (cached && isExpired(cached.quote, bindings.clock.now(), cached.fetchedAtMs)) {
      cache.delete(key);
    } else if (cached) {
      generation += 1;
      activeController?.abort();
      activeController = undefined;
      const keepConsent = !requestChanged && snapshot.consentAccepted && reviewedFingerprint === cached.fingerprint;
      reviewedFingerprint = cached.fingerprint;
      snapshotFetchedAtMs = cached.fetchedAtMs;
      const flags = evaluateSubmit(cached.quote, keepConsent, "current", cached.fetchedAtMs);
      return emit({
        status: "current",
        requestKey: key,
        quote: cached.quote,
        consentAccepted: keepConsent && flags.acceptable,
        acceptable: flags.acceptable,
        canSubmit: flags.canSubmit,
        errorCode: null,
      });
    }

    const ownGeneration = ++generation;
    activeController?.abort();
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    activeController = controller;

    if (requestChanged) reviewedFingerprint = null;
    const keepingQuote = !requestChanged && snapshot.quote !== null && !isExpired(snapshot.quote, bindings.clock.now(), snapshotFetchedAtMs)
      ? snapshot.quote
      : null;

    emit({
      status: keepingQuote ? "refreshing" : "loading",
      requestKey: key,
      quote: keepingQuote,
      consentAccepted: requestChanged ? false : snapshot.consentAccepted && keepingQuote !== null,
      acceptable: false,
      canSubmit: false,
      errorCode: null,
    });

    let answer: Awaited<ReturnType<QuoteSessionBindings<TRequest>["fetchQuote"]>>;
    try {
      answer = await bindings.fetchQuote(request, { signal: controller?.signal });
    } catch {
      if (disposed || ownGeneration !== generation) return snapshot;
      cache.delete(key);
      reviewedFingerprint = null;
      return emit({
        status: "unavailable",
        requestKey: key,
        quote: null,
        consentAccepted: false,
        acceptable: false,
        canSubmit: false,
        errorCode: "quote_fetch_failed",
      });
    }

    if (disposed || ownGeneration !== generation || controller?.signal.aborted) {
      return snapshot;
    }

    if (!answer.ok) {
      cache.delete(key);
      reviewedFingerprint = null;
      return emit({
        status: "unavailable",
        requestKey: key,
        quote: null,
        consentAccepted: false,
        acceptable: false,
        canSubmit: false,
        errorCode: answer.code,
      });
    }

    const nowMs = bindings.clock.now();
    const parsed = quoteViewSchema.safeParse(answer.quote);
    if (!parsed.success || isExpired(parsed.data, nowMs)) {
      cache.delete(key);
      reviewedFingerprint = null;
      snapshotFetchedAtMs = null;
      return emit({
        status: "unavailable",
        requestKey: key,
        quote: null,
        consentAccepted: false,
        acceptable: false,
        canSubmit: false,
        errorCode: parsed.success ? "quote_expired" : "quote_invalid",
      });
    }

    const nextQuote = parsed.data;
    const nextFingerprint = termsFingerprint(nextQuote);
    const sameTerms = reviewedFingerprint !== null && reviewedFingerprint === nextFingerprint;
    const nextConsent = sameTerms && snapshot.consentAccepted && nextQuote.notAcceptableReason === null;
    reviewedFingerprint = nextFingerprint;
    snapshotFetchedAtMs = nowMs;
    cache.set(key, { quote: nextQuote, fingerprint: nextFingerprint, fetchedAtMs: nowMs });
    const flags = evaluateSubmit(nextQuote, nextConsent, "current", nowMs);
    return emit({
      status: "current",
      requestKey: key,
      quote: nextQuote,
      consentAccepted: nextConsent,
      acceptable: flags.acceptable,
      canSubmit: flags.canSubmit,
      errorCode: null,
    });
  };

  const canRecordConsent = (quote: QuoteView): boolean =>
    quote.notAcceptableReason === null || quote.notAcceptableReason === "tax_calculated_at_address";

  const setConsent = (accepted: boolean): QuoteSessionSnapshot => {
    if (disposed) return snapshot;
    checkExpiry();
    if (!accepted) {
      if (!snapshot.consentAccepted) return snapshot;
      if (snapshot.status === "current" && snapshot.quote && canRecordConsent(snapshot.quote)) {
        const flags = evaluateSubmit(snapshot.quote, false, snapshot.status);
        return emit({
          ...snapshot,
          consentAccepted: false,
          acceptable: flags.acceptable,
          canSubmit: flags.canSubmit,
        });
      }
      return emit({
        ...snapshot,
        consentAccepted: false,
        acceptable: false,
        canSubmit: false,
      });
    }
    if (
      !snapshot.quote
      || snapshot.status !== "current"
      || !canRecordConsent(snapshot.quote)
      || !hasCompleteSubscriptionTerms(snapshot.quote)
    ) {
      return snapshot;
    }
    const flags = evaluateSubmit(snapshot.quote, true, snapshot.status);
    return emit({
      ...snapshot,
      consentAccepted: true,
      acceptable: flags.acceptable,
      canSubmit: flags.canSubmit,
    });
  };

  const handleSubmitRefusal = (code: string): QuoteSessionSnapshot => {
    if (disposed) return snapshot;
    generation += 1;
    activeController?.abort();
    activeController = undefined;
    if (snapshot.requestKey !== null) cache.delete(snapshot.requestKey);
    reviewedFingerprint = null;
    snapshotFetchedAtMs = null;
    return emit({
      status: "unavailable",
      requestKey: snapshot.requestKey,
      quote: null,
      consentAccepted: false,
      acceptable: false,
      canSubmit: false,
      errorCode: code,
    });
  };

  const getSubmitTerms = (): ReturnType<QuoteSession<TRequest>["getSubmitTerms"]> => {
    checkExpiry();
    if (!snapshot.canSubmit || !snapshot.quote || snapshot.status !== "current") return null;
    return {
      expectedTotalMinor: toReportingNumber(snapshot.quote.total),
      currency: snapshot.quote.currency,
      acceptance: snapshot.quote.acceptance,
      termsRevision: snapshot.quote.termsRevision,
    };
  };

  const projectSnapshot = (): QuoteSessionSnapshot => {
    if (
      disposed
      || !snapshot.quote
      || snapshot.status === "expired"
      || snapshot.status === "unavailable"
      || !isExpired(snapshot.quote, bindings.clock.now(), snapshotFetchedAtMs)
    ) {
      expiredProjection = null;
      return snapshot;
    }
    if (expiredProjection?.base === snapshot) return expiredProjection.view;
    const view = Object.freeze({
      status: "expired" as const,
      requestKey: snapshot.requestKey,
      quote: null,
      consentAccepted: false,
      acceptable: false,
      canSubmit: false,
      errorCode: snapshot.errorCode,
    });
    expiredProjection = { base: snapshot, view };
    return view;
  };

  return {
    getSnapshot: projectSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    invalidateRequest,
    setConsent,
    handleSubmitRefusal,
    checkExpiry,
    getSubmitTerms,
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      activeController?.abort();
      activeController = undefined;
      listeners.clear();
      cache.clear();
    },
  };
}
