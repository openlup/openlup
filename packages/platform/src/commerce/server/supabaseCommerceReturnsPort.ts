import { returnAmountStateSchema, type ReturnAmountCorrectionPort } from "../commerceReturnsPort.js";
import type {
  CommerceReturnsPort,
  ReturnLifecycleResult,
  ReturnRequestCreateInput,
} from "../commerceReturnsPort.js";

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export interface CommerceReturnsRpcClient {
  rpc(
    fn: string,
    params: Record<string, unknown>,
  ): PromiseLike<{
    data: unknown;
    error: { code?: string; message?: string } | null;
  }>;
}

function parseResult(fn: string, data: unknown): ReturnLifecycleResult {
  const result = (data ?? {}) as Record<string, unknown>;
  if (
    typeof result.returnRequestId !== "string" ||
    typeof result.status !== "string"
  ) {
    throw new Error(`${fn}_unexpected_result`);
  }
  return {
    returnRequestId: result.returnRequestId,
    status: result.status,
    replayed: result.replayed === true,
  };
}

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export function createSupabaseCommerceReturnsPort<Reason extends string = ReturnRequestCreateInput["reasonCode"]>(
  client: CommerceReturnsRpcClient,
): CommerceReturnsPort<Reason> {
  const call = returnCommand(client);
  return {
    createRequest(input) {
      return call("commerce_return_request_create", {
        p_idempotency_key: input.idempotencyKey,
        p_order_id: input.orderId,
        p_lines: input.lines.map((line) => ({
          orderItemId: line.orderItemId,
          sku: line.sku ?? null,
          quantity: line.quantity,
          restockDisposition: line.restockDisposition ?? "restock",
        })),
        p_reason_code: input.reasonCode,
        p_customer_note: input.customerNote ?? null,
        p_requested_by: input.requestedBy ?? null,
      });
    },
    approve(input) {
      return call("commerce_return_approve", {
        p_idempotency_key: input.idempotencyKey,
        p_return_request_id: input.returnRequestId,
        p_approved_by: input.actorUserId ?? null,
        p_refund_mode: input.refundMode,
        p_refund_amount_cents: input.refundAmountCents ?? null,
        p_admin_note: input.adminNote ?? null,
      });
    },
    reject(input) {
      return call("commerce_return_reject", {
        p_idempotency_key: input.idempotencyKey,
        p_return_request_id: input.returnRequestId,
        p_approved_by: input.actorUserId ?? null,
        p_admin_note: input.adminNote ?? null,
      });
    },
  };
}

/** Bind only for an authorized server-side operator workflow. */
export function createSupabaseReturnAmountCorrectionPort(client: CommerceReturnsRpcClient): ReturnAmountCorrectionPort {
  const call = returnCommand(client);
  return {
    async amountState(returnRequestId) {
      const { data, error } = await client.rpc("commerce_return_amount_state", { p_request: returnRequestId });
      if (error) throw new Error("commerce_return_amount_state_failed");
      return returnAmountStateSchema.parse(data);
    },
    correctAmount(input) {
      return call("commerce_return_correct_amount", {
        p_key: input.idempotencyKey,
        p_request: input.returnRequestId,
        p_actor: input.actorUserId,
        p_expected: input.expectedMinor,
        p_revision: input.revision,
        p_amount: input.amountMinor,
        p_reason: input.reason,
      });
    },
  };
}

function returnCommand(client: CommerceReturnsRpcClient) {
  return async function call(
    fn: string,
    params: Record<string, unknown>,
  ): Promise<ReturnLifecycleResult> {
    const { data, error } = await client.rpc(fn, params);
    if (error) {
      if (error.code === "22023" && /^commerce_return_(amount_exceeded|correction_(invalid|conflict|stale)|payment_review)$/.test(error.message ?? "")) {
        throw new Error(error.message);
      }
      throw new Error(`${fn}_failed:${error.code ?? "unknown"}`);
    }
    return parseResult(fn, data);
  };
}
