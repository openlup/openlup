import { z } from "zod";
import type { PaymentProviderExecutor } from "./postgresPreparedAttempt.js";

const capture = z.object({
  eventId: z.guid(), orderId: z.guid(), orderStatus: z.enum(["cancelled", "expired"]),
  intentId: z.guid(), attemptId: z.guid(), provider: z.string().min(1), providerPaymentId: z.string().min(1),
  amountMinor: z.string().regex(/^[1-9][0-9]*$/), currency: z.string().length(3), fingerprint: z.string().min(1),
});
const reference = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/);
const review = z.object({
  capture, replayed: z.boolean(), status: z.enum(["open", "proposed", "resolved"]),
  proposal: z.object({
    id: z.guid(), capture, proposer: z.guid(), proposedAt: z.string(),
    accountRef: reference, refundRef: reference, confirmedBy: z.guid().nullable(), confirmedAt: z.string().nullable(),
  }).nullable(),
});
const refund = capture.pick({ provider: true, providerPaymentId: true, amountMinor: true, currency: true })
  .extend({ status: z.literal("fully_refunded"), accountRef: reference, refundRef: reference });

/** Trusted server binding, scoped to one authenticated principal per request.
 * Read a final full refund in the store's provider account. Return null for
 * unknown, disputed, partial or ambiguous evidence. Never initiate a refund. */
export function createPostgresCaptureReview(
  db: PaymentProviderExecutor,
  principalId: string,
  readFullRefund: (payment: Readonly<z.infer<typeof capture>>) => Promise<z.infer<typeof refund> | null>,
) {
  const actor = z.guid().parse(principalId);
  async function run(eventId: string, action: "read" | "propose" | "confirm", id: string | null = null,
    previous: string | null = null, payment?: z.infer<typeof capture>, evidence?: z.infer<typeof refund>) {
    const result = await db.query(
      "SELECT public.payment_capture_review($1,$2,$3,$4,$5,$6,$7,$8) AS review",
      [eventId, actor, action, id, previous, payment ?? null, evidence?.accountRef ?? null, evidence?.refundRef ?? null],
    );
    return review.parse(result.rows[0]?.review);
  }
  async function verify(payment: z.infer<typeof capture>) {
    const result = refund.safeParse(await readFullRefund(Object.freeze({ ...payment })));
    if (!result.success || result.data.provider !== payment.provider || result.data.providerPaymentId !== payment.providerPaymentId
      || result.data.amountMinor !== payment.amountMinor || result.data.currency !== payment.currency) {
      throw new Error("capture_review_full_refund_unverified");
    }
    return result.data;
  }
  return {
    read: (eventId: string) => run(eventId, "read"),
    async propose(eventId: string, proposalId: string, previousId: string | null = null) {
      const current = await run(eventId, "read");
      if (current.status === "resolved") throw new Error("capture_review_closed");
      return run(eventId, "propose", proposalId, previousId, current.capture, await verify(current.capture));
    },
    async confirm(eventId: string, proposalId: string) {
      const current = await run(eventId, "read");
      if (current.proposal?.id !== proposalId) throw new Error("capture_review_stale");
      if (current.status === "resolved") return run(eventId, "confirm", proposalId);
      return run(eventId, "confirm", proposalId, null, current.capture, await verify(current.capture));
    },
  };
}
