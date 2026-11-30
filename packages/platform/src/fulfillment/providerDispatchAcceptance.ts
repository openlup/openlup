import { isDeepStrictEqual } from "node:util";
import type { DispatchRecord, FulfillmentDispatchRequest, FulfillmentDispatchResult, FulfillmentStorePort } from "./contracts/index.js";
import { durableStrings, dispatchEvidence, dispatchResult, localFailureReason } from "./dispatchProjection.js";

export type RecoveryIdentity = Pick<DispatchRecord,
  "requestKey" | "dispatchRef" | "fulfillmentRef" | "orderRef" | "parcelRef" | "mode" | "externalRef"> & { providerRef: string };
export const recoveryIdentity = new WeakMap<FulfillmentDispatchRequest, RecoveryIdentity>();
export const nativeRecovery = new WeakMap<FulfillmentStorePort, (record: DispatchRecord) => ReturnType<FulfillmentStorePort["acknowledge"]>>();

function sameDispatch(a: DispatchRecord, b: DispatchRecord) {
  return a.dispatchRef === b.dispatchRef && a.requestKey === b.requestKey && a.mode === b.mode
    && a.orderRef === b.orderRef && a.fulfillmentRef === b.fulfillmentRef && a.parcelRef === b.parcelRef
    && isDeepStrictEqual(a.evidence, b.evidence);
}

export function acknowledgeAcceptedDispatch(input: {
  store: FulfillmentStorePort;
  record: DispatchRecord & { externalRef: string };
  keys: { providerAttemptKey: string; labelKey: string };
  candidate: FulfillmentDispatchRequest;
  requestKey: string;
  expected?: DispatchRecord;
}) {
  const recover = nativeRecovery.get(input.store);
  if (recover) {
    const { record, candidate, requestKey, keys } = input;
    const identity = recoveryIdentity.get(candidate);
    const acceptance = record.acceptance;
    const actual = { requestKey: record.requestKey, dispatchRef: record.dispatchRef, fulfillmentRef: record.fulfillmentRef,
      orderRef: record.orderRef, parcelRef: record.parcelRef, mode: record.mode, externalRef: record.externalRef, providerRef: record.evidence.providerRef };
    if (record.requestKey !== requestKey || record.fulfillmentRef !== candidate.fulfillmentRef || record.orderRef !== candidate.orderRef
      || (identity ? !isDeepStrictEqual(actual, identity) : record.parcelRef !== candidate.parcelRef || record.evidence.providerRef !== candidate.selection.providerRef)
      || (input.expected && !sameDispatch(record, input.expected))
      || (record.mode !== "stage" && record.mode !== "live")
      || acceptance?.kind !== "accepted" || acceptance.externalRef !== record.externalRef || !isDeepStrictEqual(record.evidence, acceptance.evidence)
      || !keys.providerAttemptKey.trim() || !keys.labelKey.trim() || keys.providerAttemptKey === keys.labelKey
      || acceptance.providerAttemptKey !== keys.providerAttemptKey || acceptance.labelKey !== keys.labelKey
      || (acceptance.receiptKey !== undefined && acceptance.receiptKey !== keys.labelKey)) {
      throw new Error("fulfillment_dispatch_ack_key_conflict");
    }
    return recover(record);
  }
  return input.store.acknowledge({ dispatchRef: input.record.dispatchRef, acceptance: {
    ...(input.record.acceptance ? dispatchResult(input.record.acceptance) : {}),
    ...(input.record.status === "uncertain" ? { recovery: { source: "persisted_acceptance" as const, proof: "persisted_external_ref" as const, noProviderPost: true as const } } : {}),
    kind: "accepted", externalRef: input.record.externalRef, evidence: dispatchEvidence(input.record.evidence), ...input.keys,
    ...(input.record.acceptance?.receiptKey !== undefined ? { receiptKey: input.keys.labelKey } : {}),
  } });
}

export async function recoverDispatchAcceptanceWrite(input: {
  store: FulfillmentStorePort; dispatch: DispatchRecord;
  acceptance: Extract<FulfillmentDispatchResult, { kind: "accepted" }>; error: unknown;
}): Promise<{ committed: boolean; readBacks: number }> {
  let record = await input.store.read(input.dispatch.requestKey).catch(() => null);
  let readBacks = record ? 1 : 0;
  const strict = nativeRecovery.has(input.store);
  const committed = () => record?.status === "created" && record.externalRef === input.acceptance.externalRef
    && (!strict || (sameDispatch(record, input.dispatch)
      && isDeepStrictEqual(record.acceptance, dispatchResult(input.acceptance))));
  if (committed()) return { committed: true, readBacks };
  if (strict && (record?.status === "created" || record?.acceptance)) return { committed: false, readBacks };
  const privacy = durableStrings();
  const cause = localFailureReason("ack", input.error, privacy);
  try {
    // Accepted proof survives a failed atomic ACK; finalization records uncertainty,
    // and the next worker repairs the ACK locally without another provider call.
    record = await input.store.finalize({ dispatchRef: input.dispatch.dispatchRef, result: { ...input.acceptance, error: {
      code: "dispatch_acceptance_write_failed", cause, ...(privacy.redactedFieldCount ? { redactedFieldCount: privacy.redactedFieldCount } : {}), status: null, retryable: false, mayHaveSucceeded: true,
    } } });
    readBacks += 1;
  } catch {
    // Submitting remains fenced; the stale sweep moves it to uncertain.
  }
  return { committed: committed(), readBacks };
}
