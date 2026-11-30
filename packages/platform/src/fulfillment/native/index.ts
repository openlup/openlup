import { createFulfillmentServices, createPostgresFulfillmentDispatchStore } from '../index.js';
import type { FulfillmentDispatchRequest, FulfillmentServicesOptions, FulfillmentStorePort } from '../contracts/index.js';
import type { RequiredSchema } from '@openlup/core/readiness';
import { applyParcelContact, parcelContact, applyFrozenParcel, verifiedDestinationCandidates } from './parcelContact.js';
import { createPostgresFulfillmentDispatchComposition } from './dispatchComposition.js';
import { nativeCall } from '../postgresDispatchStore.js';
import { nativeRecovery } from '../providerDispatchAcceptance.js';

type Executor = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
type Attribution = { fulfillmentRef: string; actorUserId: string; idempotencyKey: string };

/** Inert, explicit native composition. Secrets and source mapping belong to host closures. */
export function createNativeFulfillmentBinding(input: {
  enabled?: boolean;
  transactions: {
    run<T>(work: (db: unknown) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  } | null;
  preparation?: {
    /** Read authoritative contact/selection/withholding using this locked transaction only. */
    readAuthoritative(db: Executor, fulfillmentRef: string): Promise<{ candidate: FulfillmentDispatchRequest | null; withheld: boolean }>;
  };
  /** Opt in to recorded native candidates, preparation and final admission. */
  nativeDispatch?: { portKey: string; providerRef: string };
  services: Omit<FulfillmentServicesOptions, 'enabled' | 'store' | 'listCandidates'> & {
    listCandidates?: FulfillmentServicesOptions['listCandidates'];
  };
  version: string;
  requiredSchema: RequiredSchema;
}) {
  const { transactions } = input;
  const run = <T>(work: (db: Executor) => Promise<T>) => transactions!.run(gateway => work(gateway as Executor));
  const executor: Executor = { query: (sql, values) => run(db => db.query(sql, values)) };
  const native = input.nativeDispatch ? createPostgresFulfillmentDispatchComposition(executor, input.nativeDispatch) : null;
  const preparation = native ?? input.preparation;
  const listCandidates = native?.listCandidates ?? input.services.listCandidates;
  const bound = typeof transactions?.run === 'function' && typeof preparation?.readAuthoritative === 'function' && typeof listCandidates === 'function';
  async function guard(db: Executor, ref: string, phase: 'prepare' | 'edited') {
    const { rows } = await db.query(`SELECT public.fulfillment_marked_dispatch_decision(id,order_id,NULL,NULL,$2) AS marked
      FROM public.fulfillment_shipments WHERE id=$1`, [ref, phase]);
    return rows[0]?.marked === true;
  }
  async function lock(db: Executor, ref: string) {
    const marked = await guard(db, ref, 'prepare');
    if (marked && !native) throw Object.assign(new Error('not_dispatchable'), { code: '22023' });
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('native-dispatch|' || $1::uuid::text,0))", [ref]);
    const { rows } = await db.query('SELECT id, order_id, replaces_shipment_id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE', [ref]);
    if (!rows[0]) throw new Error('fulfillment_preparation_shipment_missing');
    return rows[0];
  }
  async function synchronize(db: Executor, ref: string, order: unknown, replacement: unknown, sourceEdit = false, readContact = false):
  Promise<{ candidate: FulfillmentDispatchRequest | null; disposition: 'ready' | 'withheld'; contactRevision: number | null }> {
    const prepared = await preparation!.readAuthoritative(db, ref);
    let candidate = prepared.candidate;
    const { withheld } = prepared;
    if (!candidate) {
      await db.query('DELETE FROM public.fulfillment_dispatch_contexts WHERE shipment_id=$1', [ref]);
      return { candidate: null, disposition: 'withheld' as const, contactRevision: null };
    }
    const verified = native !== null && verifiedDestinationCandidates.has(candidate);
    if (!verified && candidate.contactRevision.schemaVersion === 2) throw new Error('fulfillment_preparation_identity_invalid');
    if (replacement && !verified) {
      const result = await db.query('SELECT public.fulfillment_read_replacement_preparation($1::uuid) AS value', [ref]);
      candidate = applyFrozenParcel(candidate, result.rows[0]?.value);
    }
    const revision = candidate.contactRevision;
    const provider = candidate.selection.providerRef;
    if (candidate.fulfillmentRef !== ref || candidate.orderRef !== order || !provider?.trim()
      || !Number.isSafeInteger(revision.revision) || revision.revision < 0
      || !Number.isSafeInteger(revision.schemaVersion) || revision.schemaVersion < 1 || !revision.source.trim()
      || typeof withheld !== 'boolean') throw new Error('fulfillment_preparation_identity_invalid');
    // Operational revision and withholding remain authoritative host facts.
    // Only an explicit source edit can reroute an existing context.
    let pinned = { schemaVersion: revision.schemaVersion, source: revision.source, revision: revision.revision };
    await db.query(`INSERT INTO public.fulfillment_dispatch_contexts(shipment_id,contact_revision,provider_ref,withheld)
      VALUES($1,$2,$3,$4) ON CONFLICT(shipment_id) DO UPDATE
      SET contact_revision=EXCLUDED.contact_revision,${sourceEdit ? 'provider_ref=EXCLUDED.provider_ref,' : ''}withheld=EXCLUDED.withheld`,
    [ref, JSON.stringify(pinned), provider, withheld]);
    if (verified) return { candidate: readContact ? candidate : null,
      disposition: withheld ? 'withheld' as const : 'ready' as const, contactRevision: pinned.revision };
    // Ordinary first capture is immutable. A correction supplies payload and
    // revision together before this transaction can return to claim or begin.
    const captured = await db.query('SELECT public.fulfillment_capture_parcel_contact($1::uuid,$2::jsonb) AS value', [ref, JSON.stringify(parcelContact(candidate))]);
    const contact = captured.rows[0]?.value as { erased?: boolean; contact?: unknown };
    if (contact?.erased) {
      await db.query('DELETE FROM public.fulfillment_dispatch_contexts WHERE shipment_id=$1', [ref]);
      return { candidate: null, disposition: 'withheld' as const, contactRevision: null };
    }
    const source = (contact?.contact as { source?: unknown } | undefined)?.source;
    if (source === 'oms_parcel_correction' || source === 'oms_order_override') {
      candidate = applyParcelContact(candidate, contact.contact);
      const corrected = candidate.contactRevision;
      if (!Number.isSafeInteger(corrected.revision) || corrected.revision < 1
        || !Number.isSafeInteger(corrected.schemaVersion) || corrected.schemaVersion < 1 || !corrected.source.trim()) {
        throw new Error('fulfillment_preparation_identity_invalid');
      }
      pinned = { schemaVersion: corrected.schemaVersion, source: corrected.source, revision: corrected.revision };
      await db.query('UPDATE public.fulfillment_dispatch_contexts SET contact_revision=$2::jsonb WHERE shipment_id=$1::uuid', [ref, JSON.stringify(pinned)]);
    }
    let frozen: FulfillmentDispatchRequest | null = null;
    if (readContact) {
      if (!contact || !('contact' in contact)) throw new Error('fulfillment_preparation_contact_missing');
      frozen = { ...applyParcelContact(candidate, contact.contact), contactRevision: pinned };
    }
    return { candidate: frozen, disposition: withheld ? 'withheld' as const : 'ready' as const, contactRevision: pinned.revision };
  }
  const readPrepared = (ref: string, readContact = false) => run(async db => {
    const shipment = await lock(db, ref);
    return synchronize(db, ref, shipment.order_id, shipment.replaces_shipment_id, false, readContact);
  });
  const store = bound ? createPostgresFulfillmentDispatchStore(executor, {
    intakeMode: input.services.capability?.intakeMode,
    ...(native ? { begin: (v: { dispatchRef: string; commandFingerprint: string }) => nativeCall<Awaited<ReturnType<FulfillmentStorePort['begin']>>>(executor, 'fulfillment_native_dispatch_begin', [v.dispatchRef, v.commandFingerprint]) } : {}),
    async prepare(ref) { const { disposition, contactRevision } = await readPrepared(ref); return { disposition, contactRevision }; },
    async readCandidate(ref) { return (await readPrepared(ref, true)).candidate; },
    async prepareCandidate(ref) { return readPrepared(ref, true); },
  }) : null;
  if (store) nativeRecovery.set(store, record => nativeCall(executor, 'fulfillment_dispatch_recover_ack',
    [JSON.stringify(record), input.services.capability?.intakeMode === 'polling' ? 'poll' : 'push']));
  const services = createFulfillmentServices({ ...input.services, listCandidates: listCandidates ?? (async () => []), enabled: input.enabled, store });
  async function whenReady<T>(work: () => Promise<T>) {
    const state = await services.readiness();
    if (!state.ready) return 'kind' in state.refusal ? state.refusal : { kind: 'refused' as const, refusal: state.refusal };
    return work();
  }
  return {
    services, version: input.version, requiredSchema: input.requiredSchema, dispatch: bound ? services.runDispatch : null,
    /** No scheduler is registered. Preparation itself is also off until explicitly selected. */
    async prepare(ref: string) {
      return whenReady(async () => {
        const { disposition, contactRevision } = await readPrepared(ref);
        return { disposition, contactRevision };
      });
    },
    /** Host edit, attribution/replay receipt and context update commit or roll back together. */
    async editAuthoritative(attribution: Attribution, apply: (db: Executor, attribution: Attribution) => Promise<void>) {
      return whenReady(async () => {
        if (!attribution.actorUserId.trim() || !attribution.idempotencyKey.trim()) throw new Error('fulfillment_preparation_attribution_required');
        return run(async db => {
          const shipment = await lock(db, attribution.fulfillmentRef);
          await apply(db, attribution);
          const marked = await guard(db, attribution.fulfillmentRef, 'edited');
          if (marked && !native) throw Object.assign(new Error('not_dispatchable'), { code: '22023' });
          const { disposition, contactRevision } = await synchronize(db, attribution.fulfillmentRef, shipment.order_id, shipment.replaces_shipment_id, true);
          return { disposition, contactRevision };
        });
      });
    },
  };
}

export { createPostgresFulfillmentCommerceReadPort, nativeFulfillmentCommerceResponseSchemas, type NativeFulfillmentCommerceOrder, type NativeFulfillmentCommerceReadPort } from "./commerceReads.js";

export { createPostgresFulfillmentOperatorPort, createPostgresParcelReservationConsumption } from "./operatorMutations.js";
export { createPostgresCustomerAlignmentRowsReader } from './customerAlignment.js';

export { createPostgresFulfillmentShipmentCommandPort } from './shipmentCommands.js';
export { createPostgresDeliveryContactReadPort } from './deliveryContact.js';
export { createPostgresFulfillmentCommerceMutationPort } from './commerceMutations.js';
export { createPostgresFulfillmentDispatchComposition } from './dispatchComposition.js';
export { createPostgresFulfillmentProviderIntake, type NativeFulfillmentProviderIntakeOptions, type NativeFulfillmentProviderIntake, type NativeFulfillmentReconciliationJob, type NativeFulfillmentReconciliationResult } from './providerIntake.js';
