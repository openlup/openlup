import type { Pool } from 'pg';
import type { OperationInput, OperationValue } from '../shared/api.ts';

type Decision = OperationValue<'operator.returnDecideStock'>;

// The stock owner resolves the original item and atomically records one final
// disposition per key. A conflicting decision must never move stock again.
export type ReturnStockOwner = (command: Decision & {
  orderId: string;
  receivedCondition: OperationInput<'operator.returnRecordReceipt'>['receivedCondition'];
  actorUserId: string;
  idempotencyKey: string;
}) => Promise<{ ok: true; replayed: boolean } |
  { ok: false; code: 'return_stock_conflict' | 'return_stock_ineligible' | 'return_stock_unknown' }>;

export type ReturnStockBinding = {
  readCondition: (returnRequestId: string) => Promise<OperationInput<'operator.returnRecordReceipt'>['receivedCondition'] | null>;
  decide: ReturnStockOwner;
  // Warehouse readback is independent of command acceptance. Return only recorded facts.
  readDecision?: (returnRequestId: string, orderItemId: string) => Promise<(Decision & {
    movement: 'confirmed' | 'pending' | 'unknown';
  }) | null>;
};

export async function decideStock(pool: Pool, owner: ReturnStockBinding, actorUserId: string,
  { returnRef, orderItemId, disposition }: OperationInput<'operator.returnDecideStock'>) {
  // The committed receipt fixes the exact quantity. Ignore requested SKU and disposition.
  const [line] = (await pool.query(`
    SELECT r.id, r.order_id, (item->>'orderItemId')::uuid AS item_id, (item->>'quantity')::integer AS quantity
      FROM public.commerce_return_requests r
      CROSS JOIN LATERAL public.commerce_return_contents(r.id) AS contents
      CROSS JOIN LATERAL jsonb_array_elements(contents->'lines') AS item
     WHERE r.id=$1 AND contents->>'receivedAt' IS NOT NULL AND (item->>'orderItemId')::uuid=$2`, [returnRef, orderItemId])).rows;
  const receivedCondition = line && await owner.readCondition(line.id);
  if (!receivedCondition || (disposition === 'restock' && receivedCondition !== 'intact'))
    return { ok: false, code: 'return_stock_ineligible' } as const;

  const value: Decision = { returnRequestId: line.id, orderItemId: line.item_id, quantity: line.quantity, disposition };
  const result = await owner.decide({ ...value, actorUserId, orderId: line.order_id, receivedCondition,
    idempotencyKey: 'return-stock:' + line.id + ':' + line.item_id });
  return result.ok ? { ok: true as const, value, replayed: result.replayed } : result;
}
