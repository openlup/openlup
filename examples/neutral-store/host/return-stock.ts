import type { Pool } from 'pg';
import { createPostgresFulfillmentStockSyncPort, FulfillmentStockReplayConflictError } from '@openlup/platform/fulfillment';
import type { OperationInput, OperationValue } from '../shared/api.ts';

type Decision = OperationValue<'operator.returnDecideStock'>;
type Disposition = Decision['disposition'];
type ReceivedCondition = OperationInput<'operator.returnRecordReceipt'>['receivedCondition'];

export type StockCountAuthority =
  | { readonly kind: 'manual' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unmarked' }
  | { readonly kind: 'provider_owned' };

export type ReturnStockOwnerRefusal = {
  readonly ok: false;
  readonly code: 'return_stock_owner_required';
  readonly reason?: string;
  readonly path?: string;
  readonly fix?: string;
  readonly message?: string;
};

export function returnStockOwnerRefusal(authority: StockCountAuthority): ReturnStockOwnerRefusal | undefined {
  if (authority.kind === 'manual') return undefined;
  const path = 'owned/fulfillment-adapter.ts';
  const details = authority.kind === 'unavailable'
    ? {
      reason: 'fulfillment_adapter_unavailable',
      observed: 'owned/fulfillment-adapter.ts is absent or does not export createOwnedFulfillmentRegistry().',
      cause: 'The host allows operator.returnDecideStock to restock returned units only when manual stock ownership is positively declared.',
      fix: 'Restore createOwnedFulfillmentRegistry() in owned/fulfillment-adapter.ts returning { mode: "sandbox", registry: null, stockAuthority: "manual" } for manual stock, or record return stock decisions in your warehouse system.',
      recheck: 'Restart the host and retry operator.returnDecideStock.',
    }
    : authority.kind === 'provider_owned'
      ? {
        reason: 'provider_owned_stock',
        observed: 'Stock ownership is declared as provider-owned rather than manual starter stock.',
        cause: 'Restocking a returned item locally would override warehouse or fulfillment provider stock authority.',
        fix: 'Record return restock decisions through the warehouse or stock sync adapter that owns this source, or return { mode: "sandbox", registry: null, stockAuthority: "manual" } from owned/fulfillment-adapter.ts only when no external sync owns stock.',
        recheck: 'Confirm return stock handling in the authoritative warehouse and recheck availability.',
      }
      : {
        reason: 'stock_owner_unmarked',
        observed: 'Stock ownership is not explicitly declared as manual in owned/fulfillment-adapter.ts.',
        cause: 'Upgraded or customized fulfillment seams must positively declare stockAuthority: "manual" before operator.returnDecideStock may restock returned units.',
        fix: 'Return { mode: "sandbox", registry: null, stockAuthority: "manual" } from createOwnedFulfillmentRegistry() in owned/fulfillment-adapter.ts if operators own stock, or return stockAuthority: "provider" and record return decisions in your warehouse.',
        recheck: 'Restart the host and retry operator.returnDecideStock.',
      };
  return {
    ok: false,
    code: 'return_stock_owner_required',
    reason: details.reason,
    path,
    fix: details.fix,
    message: `Observed: ${details.observed}\nCause: ${details.cause}\nFix: ${details.fix}\nRecheck: ${details.recheck}`,
  };
}

// The stock owner resolves the original item and atomically records one final
// disposition per key. A conflicting decision must never move stock again.
export type ReturnStockOwner = (command: Decision & {
  orderId: string;
  receivedCondition: OperationInput<'operator.returnRecordReceipt'>['receivedCondition'];
  actorUserId: string;
  idempotencyKey: string;
}) => Promise<{ ok: true; replayed: boolean }
  | { ok: false; code: 'return_stock_conflict' | 'return_stock_ineligible' | 'return_stock_unknown' }
  | ReturnStockOwnerRefusal>;

export type ReturnStockBinding = {
  readonly mode?: never;
  readonly manualOnly?: true;
  readCondition: (returnRequestId: string) => Promise<OperationInput<'operator.returnRecordReceipt'>['receivedCondition'] | null>;
  decide: ReturnStockOwner;
  // Warehouse readback is independent of command acceptance. Return only recorded facts.
  readDecision?: (returnRequestId: string, orderItemId: string) => Promise<(Decision & {
    movement: 'confirmed' | 'pending' | 'unknown';
  }) | null>;
};

export interface ManualReturnStockMount {
  readonly mode: 'manual';
  readonly readCondition?: ReturnStockBinding['readCondition'];
  readonly now?: () => string;
}

export type StoreReturnStockBinding = ReturnStockBinding | ManualReturnStockMount;

const dispositionToOperation: Readonly<Record<Disposition, string>> = {
  restock: 'return_restock',
  quarantine: 'return_quarantine',
  write_off: 'return_write_off',
};

const operationToDisposition: Readonly<Record<string, Disposition>> = {
  return_restock: 'restock',
  return_quarantine: 'quarantine',
  return_write_off: 'write_off',
};

function parseRecordedDecision(movement: unknown): (Decision & { movement: 'confirmed' }) | null {
  if (!movement || typeof movement !== 'object' || Array.isArray(movement)) return null;
  const record = movement as Record<string, unknown>;
  const disposition = typeof record.operationType === 'string' ? operationToDisposition[record.operationType] : undefined;
  if (!disposition || typeof record.documentRef !== 'string' || typeof record.lotRef !== 'string'
    || typeof record.quantity !== 'number' || !Number.isInteger(record.quantity) || record.quantity <= 0) return null;
  return {
    returnRequestId: record.documentRef,
    orderItemId: record.lotRef,
    quantity: record.quantity,
    disposition,
    movement: 'confirmed',
  };
}

function parseReceivedCondition(value: unknown): ReceivedCondition | null {
  return value === 'intact' || value === 'opened' || value === 'damaged' ? value : null;
}

function defaultReadCondition(pool: Pool): ReturnStockBinding['readCondition'] {
  return async returnRequestId => {
    const { rows: [row] } = await pool.query<{ condition: unknown }>(
      "SELECT public.commerce_return_contents($1::uuid)->>'receivedCondition' AS condition",
      [returnRequestId],
    );
    return parseReceivedCondition(row?.condition);
  };
}

/** Manual-only return stock owner backed by native fulfillment_stock_movements and fulfillment_stock_current. */
export function createManualReturnStockBinding(options: {
  pool: Pool;
  sourceKey: string;
  providerRef: string;
  staleAfter: string;
  stockCountAuthority?: StockCountAuthority;
  readCondition?: ReturnStockBinding['readCondition'];
  now?: () => string;
}): ReturnStockBinding {
  const authority: StockCountAuthority = options.stockCountAuthority ?? { kind: 'unmarked' };
  const now = options.now ?? (() => new Date().toISOString());
  const readCondition = options.readCondition ?? defaultReadCondition(options.pool);
  return {
    manualOnly: true,
    readCondition,
    async readDecision(returnRequestId, orderItemId) {
      const requestId = returnRequestId.toLowerCase();
      const itemId = orderItemId.toLowerCase();
      const key = `return-stock:${requestId}:${itemId}`;
      const { rows: [row] } = await options.pool.query<{ movement: unknown }>(
        'SELECT movement FROM public.fulfillment_stock_movements WHERE source_key=$1 AND request_key=$2',
        [options.sourceKey, key],
      );
      const decision = parseRecordedDecision(row?.movement);
      return decision && decision.returnRequestId === requestId && decision.orderItemId === itemId ? decision : null;
    },
    async decide(command) {
      const authorityRefusal = returnStockOwnerRefusal(authority);
      if (authorityRefusal) return authorityRefusal;
      if (command.disposition === 'restock' && command.receivedCondition !== 'intact') {
        return { ok: false, code: 'return_stock_ineligible' };
      }
      const db = await options.pool.connect();
      try {
        await db.query('BEGIN');
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [command.idempotencyKey]);
        const existing = (await db.query<{ movement: unknown }>(
          'SELECT movement FROM public.fulfillment_stock_movements WHERE source_key=$1 AND request_key=$2',
          [options.sourceKey, command.idempotencyKey],
        )).rows[0];
        if (existing) {
          const prior = parseRecordedDecision(existing.movement);
          await db.query('COMMIT');
          if (prior && prior.disposition === command.disposition && prior.quantity === command.quantity
            && prior.returnRequestId === command.returnRequestId && prior.orderItemId === command.orderItemId) {
            return { ok: true, replayed: true };
          }
          return { ok: false, code: 'return_stock_conflict' };
        }
        const [line] = (await db.query<{ received_at: string | null; sku: string | null; quantity: number }>(
          `SELECT contents->>'receivedAt' AS received_at, item->>'sku' AS sku, (item->>'quantity')::integer AS quantity
             FROM public.commerce_return_requests r
             CROSS JOIN LATERAL public.commerce_return_contents(r.id) AS contents
             CROSS JOIN LATERAL jsonb_array_elements(contents->'lines') AS item
            WHERE r.id=$1 AND contents->>'receivedAt' IS NOT NULL AND (item->>'orderItemId')::uuid=$2`,
          [command.returnRequestId, command.orderItemId],
        )).rows;
        if (!line?.sku || !line.received_at || line.quantity !== command.quantity) {
          await db.query('ROLLBACK');
          return { ok: false, code: 'return_stock_ineligible' };
        }
        const port = createPostgresFulfillmentStockSyncPort(db, { sourceKey: options.sourceKey, readLocalInventoryStock: async () => [] });
        const movement = {
          providerRef: options.providerRef,
          syncRunId: `return-stock:${command.returnRequestId}`,
          collectedAt: line.received_at,
          sourceRevision: null,
          revisionSource: 'collection' as const,
          skuRef: line.sku,
          quantityKind: 'movement' as const,
          quantity: command.quantity,
          occurredAt: line.received_at,
          operationType: dispositionToOperation[command.disposition],
          documentRef: command.returnRequestId,
          lotRef: command.orderItemId,
          expirationDate: null,
        };
        if (command.disposition === 'restock') {
          const restockedAt = now();
          if (Date.parse(options.staleAfter) <= Date.parse(restockedAt)) {
            await db.query('ROLLBACK');
            return { ok: false, code: 'return_stock_ineligible' };
          }
          type StockRow = {
            for_sale_quantity: number;
            sale_ceiling: number | null;
            reserved_unavailable_quantity: number;
            inventory_class: string | null;
            movement_id: string | null;
          };
          const readStock = async (): Promise<StockRow | undefined> => (await db.query<StockRow>(
            `SELECT for_sale_quantity::int, sale_ceiling::int, reserved_unavailable_quantity::int,
                    inventory_class, last_consumed_reservation_id AS movement_id
               FROM public.fulfillment_stock_current
              WHERE source_key=$1 AND sku=$2 FOR UPDATE`,
            [options.sourceKey, line.sku],
          )).rows[0];
          let stock = await readStock();
          if (!stock) {
            await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`starter-stock:${line.sku}`]);
            stock = await readStock();
          }
          const inventoryClass = (await port.readSkuInventoryClasses([line.sku])).get(line.sku) ?? null;
          if (inventoryClass !== 'sellable' || (stock && stock.inventory_class !== 'sellable')) {
            await db.query('ROLLBACK');
            return { ok: false, code: 'return_stock_ineligible' };
          }
          const currentSellable = !stock
            ? 0
            : stock.sale_ceiling === null
              ? stock.for_sale_quantity
              : Math.min(stock.for_sale_quantity, stock.sale_ceiling);
          const reservedOrUnavailable = stock?.reserved_unavailable_quantity ?? 0;
          const nextForSale = currentSellable + command.quantity;
          await port.recordMovement({ requestKey: command.idempotencyKey, movement });
          await port.recordProviderStockCurrent({
            requestKey: command.idempotencyKey,
            snapshot: {
              providerRef: options.providerRef,
              collectedAt: restockedAt,
              sourceRevision: null,
              revisionSource: 'collection',
              quantityKind: 'snapshot',
              skuRef: line.sku,
              totalQuantity: nextForSale + reservedOrUnavailable,
              forSaleQuantity: nextForSale,
              reservedOrUnavailableQuantity: reservedOrUnavailable,
              syncRunId: `operator:${command.actorUserId}`,
            },
            inventoryClass,
            lastSyncedAt: restockedAt,
            staleAfter: options.staleAfter,
          });
          if (stock?.movement_id) {
            await db.query('SELECT public.inventory_confirm_stock_count($1,$2,$3,$4)',
              [options.sourceKey, line.sku, command.idempotencyKey, stock.movement_id]);
          }
        } else {
          await port.recordMovement({ requestKey: command.idempotencyKey, movement });
        }
        await db.query('COMMIT');
        return { ok: true, replayed: false };
      } catch (error) {
        await db.query('ROLLBACK').catch(() => undefined);
        if (error instanceof FulfillmentStockReplayConflictError) return { ok: false, code: 'return_stock_conflict' };
        if (error instanceof Error && error.message === 'fulfillment_movement_key_conflict') return { ok: false, code: 'return_stock_conflict' };
        throw error;
      } finally {
        db.release();
      }
    },
  };
}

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
