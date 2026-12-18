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

type Key = Pick<OrderRefundCommand, "orderId" | "idempotencyKey">;
type RefundAdapter = Pick<PaymentAdapter, "createRefund"> & {
  capabilities: Pick<PaymentAdapter["capabilities"], "providerKind" | "supportedCurrencies" | "refundCreate" | "refundObservation">;
};

/** @experimental */
export interface PostgresOrderRefunds {
  request(input: OrderRefundCommand): Promise<OrderRefundReceipt | { status: "unsupported" }>;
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
  const apply = async (input: Key, action: "reserve" | "accept" | "refuse" | "reconcile" | "external",
    target?: OrderRefundTarget, event?: string, ref?: string) => {
    const result = await db.query(
      "SELECT public.payment_order_refund($1::uuid,$2,$3,$4,$5::jsonb,$6,$7,$8::text[]) AS result",
      [input.orderId, input.idempotencyKey, capabilities.providerKind, action, target ? JSON.stringify(target) : null,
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
  return {
    async request(input) {
      if (capabilities.refundCreate !== "supported" || capabilities.refundObservation !== "supported"
        || !adapter.createRefund) return { status: "unsupported" };
      const key = { orderId: input.orderId, idempotencyKey: input.idempotencyKey };
      const held = await apply(key, "reserve", input.target);
      if (!held.dispatch) return receipt(held);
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
      return receipt(await apply(key, "accept", undefined, undefined, result.providerRefundRef));
    },
    async reconcile(input) {
      return receipt(await apply(input, "reconcile", undefined, input.providerEventId, input.providerRefundRef));
    },
    async recordExternal(input) {
      if (capabilities.refundObservation !== "supported") throw new Error("payment_refund_observation_unsupported");
      return receipt(await apply(input, "external", input.target, input.providerEventId));
    },
    forAccount(input) { return read(input.orderId, input); },
    forOperator(input) { return read(input.orderId); },
  };
}
