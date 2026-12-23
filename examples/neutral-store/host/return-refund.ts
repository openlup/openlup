import { createPostgresCommerceReconciliationReadPort } from '@openlup/platform/commerce/server/postgres';
import { createPostgresOrderRefunds } from '@openlup/platform/payments';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import type { Pool } from 'pg';
import { requestNextKey, type RefundTax } from './order-refund.ts';
import type { RecoveryReporting } from './renewal-review.ts';

type RefundRail = {
  provider: string;
  mode: 'live' | 'test';
  adapter: Pick<PaymentAdapter, 'accountScope'> & Parameters<typeof createPostgresOrderRefunds>[0]['adapter'];
};

// A full approval on one component is not authority to refund a whole order.
// Only a receipt covering the entire original order includes paid delivery.
export function composeReturnRefunds(pool: Pool, rail?: RefundRail, reporting?: RecoveryReporting, taxPosting?: RefundTax) {
  if (!rail || !reporting) return {};
  const { adapter, mode, provider } = rail;
  const { scope } = reporting;
  if (!scope.account || scope.account !== adapter.accountScope?.accountRef || scope.mode !== mode
    || mode !== adapter.accountScope.mode || scope.provider !== provider || provider !== adapter.capabilities.providerKind
    || adapter.capabilities.refundCreate !== 'supported' || adapter.capabilities.refundObservation !== 'supported'
    || !adapter.createRefund) return {};
  const reader = createPostgresCommerceReconciliationReadPort(reporting.pool, { ...scope, provider });
  const refunds = createPostgresOrderRefunds({ db: pool, adapter });
  const review = { ok: false, code: 'return_refund_review_required' } as const;

  return {
    supportsReturnRefundReplay: true as const,
    async issueReturnRefund({ returnRef, amountMinor }: { returnRef: string; amountMinor?: number }) {
      if (amountMinor !== undefined) return review;
      const row = (await pool.query(`SELECT r.id, o.id AS order_id,
          o.metadata#>'{quoteSnapshot,quote,taxIncluded}'='false'::jsonb AS exclusive
        FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
        CROSS JOIN LATERAL public.commerce_return_contents(r.id) contents
        WHERE r.id=$1 AND r.status='approved' AND r.refund_mode='full' AND o.renewal_operation_id IS NULL
          AND contents->>'receivedAt' IS NOT NULL
          AND (SELECT jsonb_object_agg(i.id,i.quantity) FROM public.commerce_order_items i WHERE i.order_id=o.id)
            = (SELECT jsonb_object_agg(line->>'orderItemId',line->'quantity') FROM jsonb_array_elements(contents->'lines') line)`,
      [returnRef])).rows[0];
      if (!row) return review;
      const [capture] = (await reader.read([row.order_id])).rows;
      if (!capture?.eligible || capture.renewalId || capture.disputeObservations.length) return review;
      // Separate sales tax follows a refund only in test mode. A live refund keeps the reviewed procedure.
      if (row.exclusive && (mode !== 'test' || !await taxPosting?.corrects(row.order_id))) return review;
      try {
        const receipt = await requestNextKey('return:' + row.id, idempotencyKey => refunds.request({ orderId: row.order_id, idempotencyKey,
          target: { kind: 'remaining' }, taxFollows: row.exclusive === true, returnRequestId: row.id }));
        if (receipt.status === 'unsupported') return review;
        if (receipt.status === 'settled') await taxPosting?.correct(row.order_id).catch(() => undefined);
        return { ok: true as const, status: receipt.status, replayed: receipt.replayed,
          refundedAmountMinor: receipt.status === 'settled' ? receipt.amountMinor : null };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('payment_refund_')) return review;
        throw error;
      }
    },
  };
}
