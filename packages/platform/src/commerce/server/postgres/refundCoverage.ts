import { createHash } from "node:crypto";

export type Refund = {
  id: string; amount: string; same: boolean; sameScope: boolean | null; state: string; kind: string; ref: string; recordedAt: string;
  typedShape: boolean; typedKind: string | null; original: string | null; originalCurrency: string | null; operation: string | null;
  refund: string | null; refundCurrency: string | null; reason: string | null;
};
type RefundFact = { total: string; currency: string | null; refunds: Refund[] | null };
const minor = (value: string | null): value is string => value !== null && /^(0|[1-9][0-9]{0,18})$/.test(value);

export function refundBalance(f: RefundFact) {
  const unknown = { refundedMinor: null, refundStatus: "unknown" } as const;
  const conflict = { refundedMinor: null, refundStatus: "conflict" } as const;
  const deltas = new Map<string, bigint>();
  const snapshots = new Map<string, bigint>();
  for (const r of f.refunds ?? []) {
    if (!r.same || !minor(r.amount) || BigInt(r.amount) > BigInt(f.total)) return conflict;
    if (r.state === "ignored") continue;
    if (r.sameScope === false || !r.typedShape) return conflict;
    if (r.state !== "accepted" || r.sameScope !== true) return unknown;
    const amount = BigInt(r.amount);
    if (r.kind === "cumulative-snapshot") {
      if (r.typedKind !== null && (r.typedKind !== r.kind || !r.operation?.trim() || r.operation !== r.ref ||
          r.original !== f.total || r.originalCurrency !== f.currency || r.refund !== r.amount || r.refundCurrency !== f.currency)) {
        return conflict;
      }
      snapshots.set(r.ref, amount > (snapshots.get(r.ref) ?? 0n) ? amount : snapshots.get(r.ref)!);
      continue;
    }
    if (r.kind !== "event-delta" || !r.operation?.trim() || r.original !== f.total || r.originalCurrency !== f.currency) return unknown;
    if (r.typedKind === "full-reversal") {
      if (r.refund !== null || r.refundCurrency !== null) return conflict;
      if (r.reason !== "refund" || r.amount !== f.total) return unknown;
    } else if (r.typedKind !== "event-delta" || r.refund !== r.amount || r.refundCurrency !== f.currency) return unknown;
    const prior = deltas.get(r.operation);
    if (prior !== undefined && prior !== amount) return conflict;
    deltas.set(r.operation, amount);
  }
  // With no durable coverage link there is no safe way to add deltas to a cumulative observation.
  if (snapshots.size > 1 || (snapshots.size && deltas.size) || (!snapshots.size && !deltas.size)) return unknown;
  const amount = [...snapshots.values(), ...deltas.values()].reduce((sum, value) => sum + value, 0n);
  if (amount > BigInt(f.total)) return conflict;
  return { refundedMinor: String(amount), refundStatus: "evidenced" } as const;
}

export type CaptureScope = Readonly<{
  installation: string; mode: "test" | "live"; provider: string; account: string | null;
  orderId: string; intent: string; evidenceId: string; attemptId: string | null;
  renewalId: string | null; occurredAt: string;
}>;

export type RefundCoverage = Readonly<{
  capture: CaptureScope & { currency: string; total: string };
  receiptId: string;
  asOf: string;
  complete: true;
  operations: readonly { operationId: string; amountMinor: string }[];
  snapshots: readonly { evidenceId: string; operationIds: readonly string[] }[];
}>;

const unknown = { refundStatus: "unknown", refundedMinor: null, refundReceiptId: null,
  refundAsOf: null, refundCoverageDigest: null } as const;
const conflict = { ...unknown, refundStatus: "conflict" } as const;

const reference = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 512 && id === id.trim() && !/\p{Cc}/u.test(id);

// Preserve PostgreSQL microseconds. Date alone would admit a stale same-millisecond statement.
function instant(value: string) {
  const match = typeof value === "string" && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match) return null;
  const time = match[1] + ".000Z";
  const parsed = new Date(time);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString() === time
    ? match[1] + "." + (match[2] ?? "").padEnd(6, "0") + "Z" : null;
}

type BoundCapture = CaptureScope & RefundFact;
const keys = ["installation", "mode", "provider", "account", "orderId", "intent", "evidenceId",
  "attemptId", "renewalId", "occurredAt", "currency", "total"] as const;

/** Only the trusted statement source can attest completeness. The local ledger can disprove it. */
export function reconcileRefundCoverage(f: BoundCapture, proof: RefundCoverage | undefined, readAt: string) {
  if (!proof || proof.complete !== true) return unknown;
  const start = instant(f.occurredAt), end = instant(readAt), cutoff = instant(proof.asOf);
  if (!proof.capture || !keys.every(key => f[key] === proof.capture[key]) ||
      !reference(proof.receiptId) || !start || !end || !cutoff || cutoff > end ||
      !Array.isArray(proof.operations) || !Array.isArray(proof.snapshots)) return conflict;
  if (cutoff < start || proof.operations.length > 1000 || proof.snapshots.length > 1000) return unknown;

  const operations = new Map<string, bigint>();
  let total = 0n;
  for (const op of proof.operations) {
    if (!reference(op?.operationId) || operations.has(op.operationId) ||
        typeof op.amountMinor !== "string" || !minor(op.amountMinor) || op.amountMinor === "0") return conflict;
    const value = BigInt(op.amountMinor);
    operations.set(op.operationId, value);
    total += value;
  }
  if (total > BigInt(f.total)) return conflict;

  const links = new Map<string, Set<string>>();
  let members = 0;
  for (const link of proof.snapshots) {
    if (!reference(link?.evidenceId) || links.has(link.evidenceId) || !Array.isArray(link.operationIds)) return conflict;
    members += link.operationIds.length;
    if (members > 10000) return unknown;
    const ids = new Set<string>(link.operationIds);
    if (ids.size !== link.operationIds.length || [...ids].some(id => !operations.has(id))) return conflict;
    links.set(link.evidenceId, ids);
  }

  const seen = new Set<string>();
  const cumulative: Set<string>[] = [];
  let charge: string | undefined;
  for (const row of f.refunds ?? []) {
    const recorded = instant(row.recordedAt);
    if (!reference(row.id) || seen.has(row.id) || !recorded ||
        typeof row.amount !== "string" || !minor(row.amount) || row.amount === "0") return conflict;
    seen.add(row.id);
    if (recorded > cutoff) return unknown;
    // Reuse the V1 shape and money checks even for delayed, ignored snapshots.
    const snapshot = row.kind === "cumulative-snapshot";
    const validated = snapshot && row.state === "ignored" ? { ...row, state: "accepted" } : row;
    const check = refundBalance({ ...f, refunds: [validated] });
    if (check.refundStatus !== "evidenced") return check.refundStatus === "conflict" ? conflict : unknown;
    if (!snapshot) {
      if (!row.operation || operations.get(row.operation) !== BigInt(row.amount)) return conflict;
      continue;
    }
    if (!reference(row.ref) || (charge !== undefined && charge !== row.ref)) return conflict;
    charge = row.ref;
    const ids = links.get(row.id);
    if (!ids) return unknown;
    if ([...ids].reduce((sum, id) => sum + operations.get(id)!, 0n) !== BigInt(row.amount)) return conflict;
    cumulative.push(ids);
  }
  if (cumulative.length !== links.size) return conflict;
  // A monotone snapshot can only gain members, even when observations arrive out of order.
  cumulative.sort((a, b) => a.size - b.size);
  for (let i = 1; i < cumulative.length; i++) {
    for (const id of cumulative[i - 1]!) if (!cumulative[i]!.has(id)) return conflict;
  }
  const digest = createHash("sha256").update(JSON.stringify([
    "refund-coverage.v1", keys.map(key => f[key]), proof.receiptId, cutoff,
    [...operations.keys()].sort().map(id => [id, String(operations.get(id))]),
    [...links.keys()].sort().map(id => [id, [...links.get(id)!].sort()]),
  ])).digest("hex");
  return { refundStatus: "complete", refundedMinor: String(total), refundReceiptId: proof.receiptId,
    refundAsOf: cutoff, refundCoverageDigest: digest } as const;
}
