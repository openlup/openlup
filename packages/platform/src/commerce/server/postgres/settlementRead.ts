import { createHash } from "node:crypto";
import type { PgQueryExecutor } from "../../../data/index.js";
import { refundBalance, reconcileRefundCoverage, type Refund, type RefundCoverage } from "./refundCoverage.js";
import { projectSettlementAdjustments, type AdjustmentFact } from "./settlementAdjustments.js";
import { reconciliationQuery, settlementQuery } from "./settlementQuery.js";

type Scope = Readonly<{ installation: string; mode: "test" | "live"; provider?: string; account?: string }>;
type Fact = Record<"currency" | "intent" | "evidenceId" | "truthId" | "attemptId" | "occurredAt" |
  "cycleId" | "renewalId" | "version" | "readKind" | "taxV2" | "feeV2" | "deliveryV2" | "taxHeader" |
  "goods" | "quoteCurrency" | "quoteTotal" | "included" | "tax" | "subtotal" | "discount" | "shipping" |
  "cycleSubtotal" | "cycleShipping" | "shippingDiscount" | "mode" | "orderStatus", string | null> & {
  orderId: string; total: string; present: boolean; bound: boolean | null; review: boolean;
  scoped: boolean | null; activated: boolean; draft: boolean; environment: "unknown" | "test" | "live";
  refunds: Refund[] | null;
};

const minor = (value: string | null): value is string => value !== null && /^(0|[1-9][0-9]{0,18})$/.test(value);

function components(f: Fact) {
  let tax, delivery, fee;
  if (f.version !== null) {
    if (f.readKind !== "paid" || !minor(f.taxV2) || !minor(f.feeV2)) return null;
    tax = BigInt(f.taxV2);
    fee = BigInt(f.feeV2);
    delivery = BigInt(f.deliveryV2 ?? "0");
  } else if (f.renewalId) {
    if (!f.cycleId || !minor(f.cycleSubtotal) || !minor(f.cycleShipping) || !minor(f.taxHeader)) return null;
    tax = BigInt(f.taxHeader);
    delivery = BigInt(f.cycleShipping);
    fee = 0n;
    if (BigInt(f.cycleSubtotal) + delivery + tax !== BigInt(f.total)) return null;
  } else {
    if (!f.draft || f.included !== "false" || f.quoteCurrency !== f.currency || f.quoteTotal !== f.total ||
        f.tax !== f.taxHeader || !minor(f.tax) || !minor(f.subtotal) || !minor(f.discount) || !minor(f.goods) ||
        !minor(f.shipping ?? "0") || !minor(f.shippingDiscount ?? "0")) return null;
    delivery = BigInt(f.shipping ?? "0") - BigInt(f.shippingDiscount ?? "0");
    tax = BigInt(f.tax);
    fee = 0n;
    if (BigInt(f.subtotal) - BigInt(f.discount) !== BigInt(f.goods) || BigInt(f.goods) + delivery + tax !== BigInt(f.total)) return null;
  }
  const goods = BigInt(f.total) - delivery - tax - fee;
  return goods < 0n || delivery < 0n ? null : {
    merchandiseNetMinor: String(goods), deliveryNetMinor: String(delivery), taxMinor: String(tax), feeMinor: String(fee),
  };
}

function project(f: Fact, scope: Scope) {
  const status = !f.present ? "unavailable" : f.review ? "requires_review" :
    f.bound ? "observed" : f.readKind === "refused" ? "conflict" : "unknown";
  const observed = status === "observed";
  const eligible = observed && f.environment === scope.mode && f.scoped === true;
  const breakdown = observed ? components(f) : null;
  const refund = observed ? refundBalance(f) : { refundedMinor: null, refundStatus: "unknown" };
  return {
    orderId: f.orderId, status, mode: f.environment,
    eligible, qualification: !observed ? status : f.environment !== scope.mode ? "mode_mismatch" :
      !eligible ? "account_unverified" : "matched",
    intentId: f.intent, evidenceId: f.evidenceId, truthId: f.truthId, attemptId: f.attemptId,
    occurredAt: f.occurredAt, currency: f.currency, capturedMinor: observed ? f.total : null,
    breakdown, breakdownStatus: breakdown ? "known" : "unknown",
    allocationStatus: "unsupported" as const,
    cycleId: f.cycleId, renewalId: f.renewalId, purchase: f.renewalId ? "renewal" :
      f.activated ? "activation" : f.mode === "one_time" ? "one_time" : "unknown",
    ...refund, refundObservations: (f.refunds ?? []).map(({ id, kind, recordedAt, state }) => ({ id, kind, recordedAt, state })),
    capturedLessEvidencedRefundMinor: refund.refundedMinor === null ? null : String(BigInt(f.total) - BigInt(refund.refundedMinor)),
  };
}

function validate(input: Scope) {
  const scope = { ...input };
  if (!scope.installation.trim() || !["test", "live"].includes(scope.mode) ||
    (scope.provider !== undefined && !scope.provider.trim()) || (scope.account !== undefined && !scope.account.trim())) {
    throw new Error("settlement_scope_invalid");
  }
  return scope;
}

async function load(executor: PgQueryExecutor, scope: Scope, orderIds: readonly string[], sql: string) {
  const ids = [...new Set(orderIds)].sort();
  if (!ids.length || ids.length > 100 || ids.length !== orderIds.length ||
    ids.some(id => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
    throw new Error("settlement_batch_invalid");
  }
  const result = await executor.query(sql, [ids, scope.provider ?? null, scope.account ?? null]);
  if (result.rows.length !== ids.length || result.rows.some((row, i) => row.orderId !== ids[i])) {
    throw new Error("settlement_batch_incomplete");
  }
  return result.rows as Fact[];
}

function summarize(rows: Pick<ReturnType<typeof project>, "currency" | "eligible" | "breakdown" |
  "capturedMinor" | "refundedMinor" | "capturedLessEvidencedRefundMinor">[]) {
  const excluded = rows.filter(row => !row.eligible).length;
  const currencies = [...new Set(rows.flatMap(row => row.eligible && row.currency ? [row.currency] : []))].sort();
  const totals = currencies.map(currency => {
    const group = rows.filter(row => row.eligible && row.currency === currency);
    const sum = (values: Array<string | null>) => values.some(value => value === null)
      ? null : String(values.reduce((acc, value) => acc + BigInt(value!), 0n));
    return {
      currency, observations: group.length,
      capturedMinor: sum(group.map(row => row.capturedMinor)),
      refundedMinor: sum(group.map(row => row.refundedMinor)),
      capturedLessEvidencedRefundMinor: sum(group.map(row => row.capturedLessEvidencedRefundMinor)),
      merchandiseNetMinor: sum(group.map(row => row.breakdown?.merchandiseNetMinor ?? null)),
      deliveryNetMinor: sum(group.map(row => row.breakdown?.deliveryNetMinor ?? null)),
      taxMinor: sum(group.map(row => row.breakdown?.taxMinor ?? null)),
      feeMinor: sum(group.map(row => row.breakdown?.feeMinor ?? null)),
    };
  });
  return { coverage: { requested: rows.length, excluded, eligible: rows.length - excluded }, totals };
}

/** Installation-scoped reporting connection only. A batch replaces the same scope on replay. */
export function createPostgresCommerceSettlementReadPort(executor: PgQueryExecutor, input: Scope) {
  const scope = validate(input);
  return {
    async read(orderIds: readonly string[]) {
      const facts = await load(executor, scope, orderIds, settlementQuery);
      const rows = facts.map(f => project(f, scope));
      const { coverage, totals } = summarize(rows);
      const batch = {
        schemaVersion: 1 as const, installation: scope.installation, mode: scope.mode,
        coverage, totals, rows,
      };
      const digest = createHash("sha256").update(JSON.stringify(batch)).digest("hex");
      return { ...batch, digest, readAt: new Date().toISOString() };
    },
  };
}

type LocalRow = Awaited<ReturnType<ReturnType<typeof createPostgresCommerceSettlementReadPort>["read"]>>["rows"][number];
export type ReconciliationRow = Omit<LocalRow, "capturedLessEvidencedRefundMinor" | "refundStatus" | "allocationStatus"> & {
  evidencedRefundMinor: string | null;
  refundStatus: "unknown" | "conflict" | "complete";
  refundReceiptId: string | null;
  refundAsOf: string | null;
  refundCoverageDigest: string | null;
  capturedLessRefundsMinor: string | null;
  disputeObservations: { evidenceId: string; kind: "dispute" | "chargeback"; amountMinor: string | null }[];
  allocationStatus: "unknown" | "conflict" | "partial" | "complete";
  refundAllocations: { requestId: string; evidenceId: string; amountMinor: string }[];
};

type Capture = RefundCoverage["capture"];
/** Trusted server adapter for immutable, complete statements. Never accept caller-supplied receipts. */
export type RefundCoverageSource = {
  load(captures: readonly Capture[]): Promise<readonly RefundCoverage[]>;
};

type ReconciliationFact = Fact & AdjustmentFact & { observedAt: string; unappliedRefund: boolean };
type ReportingScope = Scope & { provider: string };

function identify(f: ReconciliationFact, scope: ReportingScope): Capture | null {
  if (!f.intent || !f.evidenceId || !f.occurredAt || !f.currency || !(f.attemptId || f.renewalId)) return null;
  return {
    installation: scope.installation, mode: scope.mode, provider: scope.provider, account: scope.account ?? null,
    orderId: f.orderId, intent: f.intent, evidenceId: f.evidenceId, attemptId: f.attemptId,
    renewalId: f.renewalId, occurredAt: f.occurredAt, currency: f.currency, total: f.total,
  };
}

async function statements(captures: Capture[], source?: RefundCoverageSource) {
  const proofs = new Map<string, RefundCoverage>();
  if (!source || !captures.length) return proofs;
  const requested = new Set(captures.map(c => c.orderId));
  const result = await source.load(captures.map(c => ({ ...c })));
  if (!Array.isArray(result)) throw new Error("settlement_coverage_invalid");
  for (const proof of result) {
    if (!requested.delete(proof?.capture?.orderId)) throw new Error("settlement_coverage_invalid");
    proofs.set(proof.capture.orderId, proof);
  }
  return proofs;
}

/** Reconcile each eligible capture against a complete statement at its declared cutoff. */
export function createPostgresCommerceReconciliationReadPort(
  executor: PgQueryExecutor, input: ReportingScope, source?: RefundCoverageSource,
) {
  const scope = { ...input };
  validate(scope);
  if (!scope.provider || (scope.provider === "sandbox" ? scope.account !== undefined : !scope.account)) {
    throw new Error("settlement_scope_invalid");
  }
  const scopeDigest = createHash("sha256").update(JSON.stringify([
    scope.installation, scope.mode, scope.provider, scope.account ?? null,
  ])).digest("hex");
  return {
    async read(orderIds: readonly string[]) {
      const facts = await load(executor, scope, orderIds, reconciliationQuery) as ReconciliationFact[];
      const readAt = facts[0]!.observedAt;
      const inputs = facts.map(f => {
        const row = project(f, scope);
        return { f, row, capture: row.eligible ? identify(f, scope) : null };
      });
      const proofs = await statements(inputs.flatMap(({ capture }) => capture ? [capture] : []), source);
      const reconciled = inputs.map(({ f, row, capture }) => {
        const balance = capture && !f.unappliedRefund
          ? reconcileRefundCoverage({ ...capture, refunds: f.refunds }, proofs.get(f.orderId), readAt)
          : { refundStatus: "unknown" as const, refundedMinor: null, refundReceiptId: null,
              refundAsOf: null, refundCoverageDigest: null };
        const net = balance.refundedMinor === null ? null : String(BigInt(f.total) - BigInt(balance.refundedMinor));
        return { ...row, ...balance, capturedLessEvidencedRefundMinor: net };
      });
      const { coverage, totals } = summarize(reconciled);
      const rows = reconciled.map<ReconciliationRow>(({ capturedLessEvidencedRefundMinor, ...row }, i) => {
        const { f, row: local } = inputs[i]!;
        return {
          ...row, evidencedRefundMinor: local.refundedMinor, capturedLessRefundsMinor: capturedLessEvidencedRefundMinor,
          ...projectSettlementAdjustments(f, row.refundedMinor ?? local.refundedMinor),
        };
      });
      const batch = {
        schemaVersion: 2 as const, installation: scope.installation, mode: scope.mode, scopeDigest, coverage,
        totals: totals.map(({ capturedLessEvidencedRefundMinor, ...total }) =>
          ({ ...total, capturedLessRefundsMinor: capturedLessEvidencedRefundMinor })),
        rows,
      };
      return { ...batch, digest: createHash("sha256").update(JSON.stringify(batch)).digest("hex"), readAt };
    },
  };
}
