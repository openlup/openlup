import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { buildOutboxEnqueue } from '@openlup/outbox';
import { createPostgresFulfillmentShipmentCommandPort } from '@openlup/platform/fulfillment/native';
import { createFulfillmentProviderRegistry } from '@openlup/platform/fulfillment';
import type {
  FulfillmentProviderAdapter,
  FulfillmentProviderRegistry,
} from '@openlup/platform/fulfillment/contracts';

export type OwnedFulfillmentStockAuthority = 'manual' | 'provider';

export interface OwnedFulfillmentComposition {
  readonly mode: 'sandbox' | 'provider';
  readonly registry: FulfillmentProviderRegistry | null;
  readonly stockAuthority?: OwnedFulfillmentStockAuthority;
}

export interface OwnedFulfillmentOptions {
  /** Optional fulfillment provider adapters mounted by the adopter (e.g. `owned/adapters/fulfillment/amazon-mcf`). */
  readonly adapters?: readonly FulfillmentProviderAdapter[];
}

/**
 * Application-owned fulfillment adapter composition seam.
 *
 * By default (no adapters supplied), the starter remains in zero-credential sandbox mode
 * and declares manual operator stock ownership (`stockAuthority: 'manual'`).
 * To mount external 3PL or carrier fulfillment recipes, register their adapters here.
 * If an external stock sync owns inventory while fulfillment remains in sandbox mode,
 * set `stockAuthority: 'provider'` so manual counts cannot reopen sales.
 */
export function createOwnedFulfillmentRegistry(
  options: OwnedFulfillmentOptions = {},
): OwnedFulfillmentComposition {
  const adapters = options.adapters ?? [];
  if (adapters.length === 0) {
    return { mode: 'sandbox', registry: null, stockAuthority: 'manual' };
  }
  return {
    mode: 'provider',
    registry: createFulfillmentProviderRegistry(adapters),
    stockAuthority: 'provider',
  };
}

// Keep a versioned, public projection in the accepted order. Never store provider payloads here.
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
const carrierParcel = z.object({
  version: z.literal(1), providerRef: reference, packaging: reference,
  country: z.string().regex(/^[A-Z]{2}$/), currency: z.string().regex(/^[A-Z]{3}$/),
  grams: z.number().int().positive(), amountMinor: z.number().int().nonnegative(),
}).strict();
type Parcel = z.infer<typeof carrierParcel>;
export type CarrierRecipe = Pick<Parcel, 'providerRef' | 'country' | 'currency'> & {
  packageFor(grams: number): string | null;
  rate(parcel: Readonly<Omit<Parcel, 'amountMinor'>>): Promise<Pick<Parcel, 'amountMinor' | 'currency'>>;
};

/** Trusted catalogue weight in whole grams. Compose promotions separately over the returned rate. */
export async function quoteCarrierParcel(recipe: CarrierRecipe, input: Pick<Parcel, 'country' | 'currency' | 'grams'>): Promise<Parcel> {
  const { country, currency, grams } = input;
  if (country !== recipe.country || currency !== recipe.currency || !Number.isSafeInteger(grams) || grams <= 0) {
    throw new Error('carrier_route_unsupported');
  }
  const route = carrierParcel.omit({ amountMinor: true }).safeParse({
    version: 1, providerRef: recipe.providerRef, country, currency, grams, packaging: recipe.packageFor(grams),
  });
  if (!route.success) throw new Error('carrier_route_unsupported');
  const rate = await recipe.rate(Object.freeze(route.data));
  const result = carrierParcel.safeParse({ ...route.data, amountMinor: rate.amountMinor });
  if (!result.success || rate.currency !== currency) throw new Error('carrier_rate_invalid');
  return result.data;
}

type Subject = { shipmentId: string; orderId: string };
/** After authorization, read the immutable order context for this exact shipment, never the active recipe. */
export async function readCarrierParcel(db: Pool | PoolClient, subject: Subject): Promise<Parcel> {
  const { rows: [row] } = await db.query(
    `SELECT o.metadata#>'{orderDraftSnapshot,context,carrierParcel}' AS parcel, o.currency_code
       FROM public.fulfillment_shipments s JOIN public.commerce_orders o ON o.id=s.order_id
      WHERE s.id=$1 AND o.id=$2 AND o.status IN ('paid','fulfillment_pending','fulfilled')`,
    [subject.shipmentId, subject.orderId]);
  const result = carrierParcel.safeParse(row?.parcel);
  if (!result.success || result.data.currency !== row.currency_code) throw new Error('carrier_parcel_unavailable');
  return result.data;
}

export const carrierLabelEvent = (receiver: 'operator' | 'export') => 'carrier.label.v1.' + receiver;

/** Record an authenticated label result, with one durable obligation per independent receiver.
 * This recipe covers a single parcel per order and one label per parcel. Never call a provider here. */
export async function recordCarrierLabel(pool: Pool, input: Subject & { providerRef: string; trackingId: string; actorUserId: string }) {
  const shipmentId = z.uuid().parse(input.shipmentId).toLowerCase();
  const orderId = z.uuid().parse(input.orderId).toLowerCase();
  const { trackingId, actorUserId, providerRef } = input;
  const key = 'carrier-label:' + shipmentId;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const parcel = await readCarrierParcel(db, { shipmentId, orderId });
    if (parcel.providerRef !== providerRef) throw new Error('carrier_provider_mismatch');
    const result = await createPostgresFulfillmentShipmentCommandPort(db).recordCommerceFulfillmentLabel({
      fulfillmentOrderId: shipmentId, actorUserId, idempotencyKey: key,
      providerKind: parcel.providerRef, providerTrackingId: trackingId, metadata: { parcel },
    });
    if (result.orderId !== orderId || result.fulfillmentOrderId !== shipmentId) throw new Error('carrier_label_conflict');
    if (result.replayed) {
      const known = await db.query(`SELECT 1 FROM public.fulfillment_shipment_operations
        WHERE shipment_id=$1 AND payload->>'providerKind'=$2 AND payload->>'providerTrackingId'=$3
          AND idempotency_key=$4`,
      [shipmentId, parcel.providerRef, trackingId, key + ':operation']);
      if (!known.rowCount) throw new Error('carrier_label_conflict');
    } else {
      for (const receiver of ['operator', 'export'] as const) {
        const eventType = carrierLabelEvent(receiver);
        const event = buildOutboxEnqueue({ eventType, aggregateType: eventType, aggregateId: shipmentId,
          idempotencyKey: key, payload: { shipmentId, orderId, parcel } });
        const inserted = await db.query(event.text, [...event.values]);
        if (!inserted.rowCount) throw new Error('carrier_label_conflict');
      }
    }
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}
