import { returnAmountStateSchema, type ReturnAmountCorrectionPort } from "../../commerceReturnsPort.js";
import type {
  CommerceReturnsPort,
  ReturnLifecycleResult,
} from "../../commerceReturnsPort.js";
import type { PgQueryExecutor } from "../../../data/index.js";

export function createPostgresCommerceReturnsPort<Reason extends string = string>(
  executor: PgQueryExecutor,
): CommerceReturnsPort<Reason> {
  const call = returnCommand(executor);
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
export function createPostgresReturnAmountCorrectionPort(executor: PgQueryExecutor): ReturnAmountCorrectionPort {
  const call = returnCommand(executor);
  return {
    async amountState(returnRequestId) {
      const { rows } = await executor.query("SELECT public.commerce_return_amount_state($1) AS value", [returnRequestId]);
      return returnAmountStateSchema.parse(rows[0]?.value);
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

function returnCommand(executor: PgQueryExecutor) {
  return async (
    functionName: string,
    args: Record<string, unknown>,
  ): Promise<ReturnLifecycleResult> => {
    const keys = Object.keys(args);
    const namedArgs = keys
      .map((key, index) => `"${key}" => $${index + 1}`)
      .join(", ");
    const { rows } = await executor.query(
      `SELECT ${functionName}(${namedArgs}) AS value`,
      keys.map((key) => parameter(args[key])),
    );
    const value = rows[0]?.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${functionName}_unexpected_result`);
    }
    const result = value as Record<string, unknown>;
    if (
      typeof result.returnRequestId !== "string" ||
      typeof result.status !== "string"
    ) {
      throw new Error(`${functionName}_unexpected_result`);
    }
    return {
      returnRequestId: result.returnRequestId,
      status: result.status,
      replayed: result.replayed === true,
    };
  };
}

function parameter(value: unknown): unknown {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
}
