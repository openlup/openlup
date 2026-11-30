import type { FulfillmentDispatchRequest } from '../contracts/dispatch.js';
import { nativeCall, type PgExecutor } from '../postgresDispatchStore.js';
import { recoveryIdentity, type RecoveryIdentity } from '../providerDispatchAcceptance.js';
import { applyParcelContact, applyVerifiedDestination, verifiedDestinationCandidates, type VerifiedDestination } from './parcelContact.js';

type CandidateRow = Pick<FulfillmentDispatchRequest, 'requestKey' | 'fulfillmentRef' | 'orderRef' | 'orderNumber' | 'parcelRef'> & {
  lines?: FulfillmentDispatchRequest['lines'];
  contact?: unknown;
  verifiedDestination?: boolean;
  recovery?: boolean;
  recoveryIdentity?: RecoveryIdentity;
};

function mapCandidate(row: CandidateRow) {
  const { verifiedDestination, recoveryIdentity: proof, ...legacy } = row;
  if (verifiedDestination === true) {
    const { requestKey, fulfillmentRef, orderRef, orderNumber, parcelRef, lines } = row;
    const candidate = applyVerifiedDestination({ requestKey, fulfillmentRef, orderRef, orderNumber, parcelRef, lines: lines! }, row.contact as VerifiedDestination);
    verifiedDestinationCandidates.add(candidate);
    return candidate;
  }
  const candidate = applyParcelContact({ ...legacy, lines: legacy.lines ?? [] } as FulfillmentDispatchRequest, legacy.contact);
  if (proof) recoveryIdentity.set(candidate, proof);
  return candidate;
}

/** Native recorded facts only. Structural row refusals withhold that row, never the rest of a batch. */
export function createPostgresFulfillmentDispatchComposition(db: PgExecutor, selection: { portKey: string; providerRef: string }) {
  if (!selection.portKey.trim() || !selection.providerRef.trim()) throw new Error('fulfillment_dispatch_selection_required');
  return {
    readAuthoritative: async (tx: PgExecutor, ref: string) => {
      const row = await nativeCall<CandidateRow | null>(tx, 'fulfillment_native_dispatch_read_candidate', [ref, selection.providerRef]);
      if (!row) return { candidate: null, withheld: true };
      return { candidate: mapCandidate(row), withheld: false };
    },
    async listCandidates(limit: number) {
      const { rows } = await db.query('SELECT response FROM public.fulfillment_native_dispatch_candidates($1,$2,$3)',
        [selection.portKey, selection.providerRef, limit]);
      return rows.map(entry => {
        if (!entry.response) throw new Error('fulfillment_native_response_missing');
        return mapCandidate(entry.response as CandidateRow);
      });
    },
  };
}
