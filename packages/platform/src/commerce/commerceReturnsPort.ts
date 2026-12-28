// Provider-neutral Commerce Returns contracts and validation.

import { z } from "zod";

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export const returnRequestLineSchema = z.object({
  orderItemId: z.guid(),
  sku: z.string().trim().min(1).max(120).optional(),
  quantity: z.number().int().positive(),
  restockDisposition: z.enum(["restock", "quarantine", "scrap"]).optional(),
});

/** Bind host reason codes for request/approve/reject only; restock/refund fields record intent, without execution. */
export function createCommerceReturnsSchemas<const Reasons extends readonly [string, ...string[]]>(reasonCodes: Reasons) {
  return {
    returnRequestCreateSchema: z.object({
      idempotencyKey: z.string().trim().min(8).max(200),
      orderId: z.guid(),
      reasonCode: z.enum(reasonCodes),
      lines: z.array(returnRequestLineSchema).min(1).superRefine((lines, context) => {
        const seen = new Set<string>();
        for (const [index, line] of lines.entries()) {
          const item = line.orderItemId.toLowerCase();
          if (seen.has(item)) context.addIssue({ code: "custom", path: [index, "orderItemId"],
            message: "commerce_return_request_create_duplicate_line" });
          seen.add(item);
        }
      }),
      customerNote: z.string().trim().max(2000).optional(),
    }),
  };
}

/** Neutral default reasons for request/approve/reject only; restock/refund fields record intent, without execution. */
export const { returnRequestCreateSchema } = createCommerceReturnsSchemas([
  "damaged", "wrong_item", "not_as_described", "changed_mind", "other",
]);

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export const returnApproveSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  returnRequestId: z.guid(),
  refundMode: z.enum(["full", "partial", "none"]).default("full"),
  refundAmountCents: z.number().int().nonnegative().optional(),
  adminNote: z.string().trim().max(2000).optional(),
});

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export const returnRejectSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  returnRequestId: z.guid(),
  adminNote: z.string().trim().max(2000).optional(),
});

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export type ReturnRequestCreateInput<Reason extends string = z.infer<typeof returnRequestCreateSchema>["reasonCode"]> =
  Omit<z.infer<typeof returnRequestCreateSchema>, "reasonCode"> & { reasonCode: Reason; requestedBy?: string | null };
/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export type ReturnApproveInput = z.infer<typeof returnApproveSchema> & { actorUserId?: string | null };
/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export type ReturnRejectInput = z.infer<typeof returnRejectSchema> & { actorUserId?: string | null };

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export interface ReturnLifecycleResult {
  returnRequestId: string;
  status: string;
  replayed: boolean;
}

/** Return decisions record intent only. Restock and refund fields record intent; no receive, restock or refund execution. */
export interface CommerceReturnsPort<Reason extends string = ReturnRequestCreateInput["reasonCode"]> {
  createRequest(input: ReturnRequestCreateInput<Reason>): Promise<ReturnLifecycleResult>;
  approve(input: ReturnApproveInput): Promise<ReturnLifecycleResult>;
  reject(input: ReturnRejectInput): Promise<ReturnLifecycleResult>;
}

/** Compare the version and the amount from the same authorized read. */
export const returnAmountCorrectionSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  returnRequestId: z.guid(),
  expectedMinor: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  amountMinor: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(500),
}).strict();

export const returnAmountStateSchema = returnAmountCorrectionSchema.pick({ amountMinor: true, revision: true }).nullable();

/** Optional server capability for correcting approved partial intent without issuing a refund. */
export interface ReturnAmountCorrectionPort {
  amountState(returnRequestId: string): Promise<z.infer<typeof returnAmountStateSchema>>;
  correctAmount(input: z.infer<typeof returnAmountCorrectionSchema> & { actorUserId: string }): Promise<ReturnLifecycleResult>;
}
