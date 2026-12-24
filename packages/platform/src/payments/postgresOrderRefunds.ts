import { z } from "zod";
import { PAYMENT_FAILURE_CLASSES } from "@openlup/core/payment";
import type { PaymentAdapter, PaymentRefundCreateResult } from "./contracts/adapter.js";
import type { PaymentProviderExecutor } from "./postgresPreparedAttempt.js";

/** @experimental */
export type OrderRefundTarget =
  | { kind: "remaining" }
  | { kind: "lines"; lines: readonly { sourceOrdinal: number; quantity: number }[] };

/** @experimental */
export interface OrderRefundCommand {
  orderId: string;
  idempotencyKey: string;
  target: OrderRefundTarget;
}

/** @experimental */
export interface OrderRefundPosition {
  /** One-based source line. Zero is reserved for delivery VAT buckets. */
  sourceOrdinal: number;
  lineKey: string;
  quantity: number;
  amountMinor: number;
  vatRateBps: number;
  netDeltaMinor: number;
  taxDeltaMinor: number;
}

/** @experimental */
export interface OrderRefundSummary {
  status: "pending" | "unknown" | "settled";
  currency: string;
  amountMinor: number;
  positions: OrderRefundPosition[];
}

/** @experimental */
export interface OrderRefundReceipt extends Omit<OrderRefundSummary, "status"> {
  id: string;
  status: OrderRefundSummary["status"] | "refused";
  replayed: boolean;
  /** Only settled refunds have a tax correction. The host owns posting and recovery. */
  correction: {
    currency: string;
    fromMinor: number;
    toMinor: number;
    refundEvidenceRef: string;
    reversalRef: string;
    positions: { originalPositionRef: string; netDeltaMinor: number; taxDeltaMinor: number; feeDeltaMinor: 0 }[];
  } | null;
}

/**
 * What a target would return, before anything is reserved.
 * @experimental
 */
export interface OrderRefundPreview {
  /** Settled refunds before this one. */
  refundedMinor: number;
  amountMinor: number;
  currency: string;
  positions: OrderRefundPosition[];
}

/** @experimental */
export type OrderRefundConfirmation = Pick<OrderRefundPreview, "refundedMinor" | "amountMinor">;

type Key = Pick<OrderRefundCommand, "orderId" | "idempotencyKey">;
type RefundAdapter = Pick<PaymentAdapter, "createRefund" | "findRefund"> & {
  capabilities: Pick<PaymentAdapter["capabilities"], "providerKind" | "supportedCurrencies" | "refundCreate" | "refundObservation">;
};

/** @experimental */
export interface PostgresOrderRefunds {
  /**
   * With `confirmed`, a different amount or earlier total refuses before the provider is called.
   * Set `taxFollows` only when the host reverses separately added tax after the refund settles.
   * Without it, an order with such tax is refused before the provider is called.
   * `returnRequestId` names the received return that this refund pays. The database then refuses other items,
   * another amount than the approved one and a second payout. The key `return:<id>` names the return as well.
   */
  request(input: OrderRefundCommand & { confirmed?: OrderRefundConfirmation; taxFollows?: boolean; returnRequestId?: string }): Promise<OrderRefundReceipt | { status: "unsupported" }>;
  /** Match the open request with an applied signed event. Returns null without an open request. */
  settle(input: { orderId: string }): Promise<OrderRefundReceipt | null>;
  /** Resolve a lost reply, or an accepted refund that failed later, by lookup, then settle. Never sends a refund. */
  recheck(input: { orderId: string }): Promise<OrderRefundReceipt | null>;
  /** Unknown dispatches require the provider-confirmed key as verified providerAuditPayload.refundIdempotencyKey. */
  reconcile(input: Key & { providerEventId: string; providerRefundRef: string }): Promise<OrderRefundReceipt>;
  /** Assign verified externally initiated money. Never dispatches a refund. */
  recordExternal(input: OrderRefundCommand & { providerEventId: string }): Promise<OrderRefundReceipt>;
  forAccount(input: { principalId: string; clientId: string; orderId: string }): Promise<OrderRefundSummary[] | null>;
  forOperator(input: { orderId: string }): Promise<OrderRefundSummary[] | null>;
}

const minor = z.number().int().nonnegative();
const position = z.object({
  sourceOrdinal: minor, lineKey: z.string().min(1), quantity: minor.positive(), amountMinor: minor,
  vatRateBps: minor.max(10_000), netDeltaMinor: z.number().int().nonpositive(), taxDeltaMinor: z.number().int().nonpositive(),
});
const summary = z.object({
  status: z.enum(["unknown", "pending", "settled"]),
  currency: z.string().length(3),
  amountMinor: minor.positive(),
  positions: z.array(position).min(1),
});
const response = summary.extend({
  positions: z.array(position.extend({ originalPositionRef: z.string().min(1).optional() })).min(1),
  status: z.enum(["unknown", "pending", "settled", "refused"]),
  id: z.guid(), dispatch: z.boolean(), providerPaymentRef: z.string().min(1), fromMinor: minor,
  replayed: z.boolean(), evidenceId: z.guid().nullable(),
});

const preview = z.object({ refundedMinor: minor, amountMinor: minor, currency: z.string().length(3), positions: z.array(position) });

/** The reservation reads the return from its target argument and stores the target without it. */
const targetArgument = ({ target, returnRequestId }: { target: OrderRefundTarget; returnRequestId?: string }) =>
  JSON.stringify(returnRequestId === undefined ? target : { ...target, returnRequestId });

/**
 * @experimental
 * Read the exact amount for the operator's confirmation. Authorize in the host.
 */
export async function previewOrderRefund(db: PaymentProviderExecutor,
  input: { orderId: string; target: OrderRefundTarget }): Promise<OrderRefundPreview> {
  const result = await db.query("SELECT public.payment_order_refund_preview($1::uuid,$2::jsonb) AS preview",
    [input.orderId, JSON.stringify(input.target)]);
  return preview.parse(result.rows[0]?.preview);
}

/**
 * @experimental
 * Refund a purchase that the built-in simulator captured. No money moves, so
 * the receipt is settled at once in one transaction. A repeated key returns it.
 * `returnRequestId` works as for `PostgresOrderRefunds.request`.
 */
export async function refundSimulatedOrder(db: PaymentProviderExecutor,
  input: OrderRefundCommand & { confirmed: OrderRefundConfirmation; returnRequestId?: string }): Promise<OrderRefundSummary & { id: string; replayed: boolean }> {
  const result = await db.query("SELECT public.payment_simulator_refund_request($1::uuid,$2,$3::jsonb,$4,$5) AS receipt",
    [input.orderId, input.idempotencyKey, targetArgument(input), input.confirmed.refundedMinor, input.confirmed.amountMinor]);
  return summary.extend({ id: z.guid(), replayed: z.boolean() }).parse(result.rows[0]?.receipt);
}

function receipt(row: z.infer<typeof response>): OrderRefundReceipt {
  const { id, status, currency, amountMinor, positions, replayed, evidenceId, fromMinor } = row;
  return { id, status, currency, amountMinor, positions: summary.shape.positions.parse(positions), replayed,
    correction: evidenceId && status === "settled" ? {
      currency, fromMinor, toMinor: fromMinor + amountMinor, refundEvidenceRef: evidenceId, reversalRef: id,
      positions: positions.map(({ originalPositionRef, sourceOrdinal, vatRateBps, netDeltaMinor, taxDeltaMinor }) => ({
        originalPositionRef: originalPositionRef ?? (sourceOrdinal ? `line:${sourceOrdinal}` : `delivery:${vatRateBps}`),
        netDeltaMinor, taxDeltaMinor, feeDeltaMinor: 0,
      })),
    } : null,
  };
}

/**
 * @experimental
 * Bind an auto-committing executor. Never wrap dispatch in a caller transaction.
 * Authorize operator commands/readback in the host and pass verified account IDs only.
 * A reservation commits before the only call to createRefund. Even "succeeded"
 * awaits verified ingress and explicit reconciliation against the same operation.
 */
export function createPostgresOrderRefunds({ db, adapter }: {
  db: PaymentProviderExecutor;
  adapter: RefundAdapter;
}): PostgresOrderRefunds {
  const { capabilities } = adapter;
  const apply = async (input: Key, action: "reserve" | "reserve-taxed" | "accept" | "refuse" | "fail" | "absent" | "reconcile" | "external",
    target?: string, event?: string, ref?: string) => {
    const result = await db.query(
      "SELECT public.payment_order_refund($1::uuid,$2,$3,$4,$5::jsonb,$6,$7,$8::text[]) AS result",
      [input.orderId, input.idempotencyKey, capabilities.providerKind, action, target ?? null,
        event ?? null, ref ?? null, capabilities.supportedCurrencies],
    );
    return response.parse(result.rows[0]?.result);
  };
  const read = async (orderId: string, owner?: { principalId: string; clientId: string }) => {
    const result = await db.query(`SELECT public.payment_order_refunds(o.id) AS refunds FROM public.commerce_orders o
      WHERE o.id=$1::uuid AND ($2::boolean OR EXISTS (SELECT 1 FROM public.clients c
        WHERE c.id=o.client_id AND c.id=$3::uuid AND c.principal_id=$4::uuid))`,
    [orderId, !owner, owner?.clientId ?? null, owner?.principalId ?? null]);
    return result.rows[0] ? summary.array().parse(result.rows[0].refunds ?? []) : null;
  };
  const settle = async (orderId: string) => {
    const result = await db.query("SELECT public.payment_order_refund_settle($1::uuid) AS result", [orderId]);
    const row: unknown = result.rows[0]?.result;
    return row ? response.extend({ idempotencyKey: z.string().min(1) }).parse(row) : null;
  };
  return {
    async request(input) {
      if (capabilities.refundCreate !== "supported" || capabilities.refundObservation !== "supported"
        || !adapter.createRefund) return { status: "unsupported" };
      const key = { orderId: input.orderId, idempotencyKey: input.idempotencyKey };
      const held = await apply(key, input.taxFollows ? "reserve-taxed" : "reserve", targetArgument(input));
      if (!held.dispatch) return receipt(held);
      if (input.confirmed && (input.confirmed.amountMinor !== held.amountMinor || input.confirmed.refundedMinor !== held.fromMinor)) {
        await apply(key, "refuse");
        throw new Error("payment_refund_amount_changed");
      }
      let result: PaymentRefundCreateResult;
      try {
        result = await adapter.createRefund({
          providerPaymentRef: held.providerPaymentRef,
          providerIdempotencyKey: held.id,
          money: { amountMinor: held.amountMinor, currency: held.currency },
        });
      } catch {
        return receipt(held);
      }
      if (result?.kind === "unsupported" || (result?.kind === "refused" && PAYMENT_FAILURE_CLASSES.includes(result.refusal?.code)
        && result.refusal.code !== "indeterminate")) {
        return receipt(await apply(key, "refuse"));
      }
      if (result?.kind !== "accepted" || result.money?.amountMinor !== held.amountMinor
        || result.money.currency !== held.currency || typeof result.providerRefundRef !== "string"
        || !result.providerRefundRef.trim()) return receipt(held);
      // The provider has accepted the refund. A dispute or an event that does not match must not
      // turn this request into a failure, so it stays open for review.
      const accepted = await apply(key, "accept", undefined, undefined, result.providerRefundRef).catch(() => held);
      // The signed event can arrive before the provider's reply.
      const settled = accepted.status === "pending" ? await settle(input.orderId).catch(() => null) : null;
      return receipt({ ...accepted, ...settled, replayed: accepted.replayed });
    },
    async settle(input) {
      const row = await settle(input.orderId);
      return row && receipt(row);
    },
    async recheck(input) {
      const open = await settle(input.orderId);
      if (!open || (open.status !== "unknown" && open.status !== "pending") || !adapter.findRefund) return open && receipt(open);
      const key = { orderId: input.orderId, idempotencyKey: open.idempotencyKey };
      const lookup = { providerPaymentRef: open.providerPaymentRef, providerIdempotencyKey: open.id };
      if (open.status === "pending") {
        // The provider took this refund. Only its own report that exactly this refund failed frees the balance.
        const held = await adapter.findRefund(lookup).catch(() => null);
        return receipt(held?.kind === "found" && held.status === "failed" && held.providerRefundRef.trim()
          && held.money.amountMinor === open.amountMinor && held.money.currency === open.currency
          ? await apply(key, "fail", undefined, undefined, held.providerRefundRef) : open);
      }
      const found = await adapter.findRefund(lookup);
      if (found.kind === "absent") return receipt(await apply(key, "absent"));
      if (found.kind !== "found" || !found.providerRefundRef.trim() || found.money.amountMinor !== open.amountMinor
        || found.money.currency !== open.currency) return receipt(open);
      if (found.status === "failed") return receipt(await apply(key, "refuse"));
      const accepted = await apply(key, "accept", undefined, undefined, found.providerRefundRef);
      return receipt(await settle(input.orderId) ?? accepted);
    },
    async reconcile(input) {
      return receipt(await apply(input, "reconcile", undefined, input.providerEventId, input.providerRefundRef));
    },
    async recordExternal(input) {
      if (capabilities.refundObservation !== "supported") throw new Error("payment_refund_observation_unsupported");
      return receipt(await apply(input, "external", JSON.stringify(input.target), input.providerEventId));
    },
    forAccount(input) { return read(input.orderId, input); },
    forOperator(input) { return read(input.orderId); },
  };
}
