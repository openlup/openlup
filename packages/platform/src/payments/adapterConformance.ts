import { projectVerifiedEvidence } from "./verifiedEvidenceProjection.js";
import type {
  PaymentAdapterConformanceEvidence,
  PaymentAttemptIdentity, PaymentMoney,
} from "./contracts/index.js";

import type { PaymentAdapterTestSubject } from "./paymentTestingScenarios.js";
import { runPaymentStarterScenario } from "./starterConformance.js";
import { assertPaymentExecution, runPaymentSafetyConformance } from "./paymentSafetyConformance.js";

/** Runner-independent adapter proof. Verification fixtures are owned by each adapter. */
export async function runPaymentAdapterConformance(
  subjects: readonly PaymentAdapterTestSubject[],
): Promise<PaymentAdapterConformanceEvidence> {
  const observations: PaymentAdapterConformanceEvidence["subjects"][number][] = [];
  const cases: PaymentAdapterConformanceEvidence["cases"][number][] = [];
  for (const subject of subjects) {
    const { adapter, executionInput, readbackInput } = subject;
    const provider = adapter.capabilities.providerKind;
    requireFact(executionInput.money.currency.length > 0, "configured currency");
    if (executionInput.methodSelection?.family === "ach") {
      requireFact(adapter.capabilities.captureFlows.some(flow => flow.methodFamilies.includes("ach")), "ach capture flow declared");
    }
    adapter.attemptPort.validateInput(executionInput);
    const result = await adapter.attemptPort.execute(executionInput);
    const { handoff, ...execution } = result;
    const sensitiveValues = [executionInput.payer?.email, executionInput.payer?.name, executionInput.customerAuthorization,
      handoff?.kind === "client-confirmed" ? handoff.payload : handoff?.url].filter((v): v is NonNullable<typeof v> => v !== undefined && v.length > 0);
    const sensitiveForms = sensitiveValues.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
    assertPaymentExecution(subject, executionInput, result);
    if (executionInput.purpose === "renewal-unattended" && adapter.capabilities.payerContext.requiresPayerBlock && !executionInput.payer) {
      requireFact(result.dispatch.kind === "notDispatched" && result.dispatch.evidence.exact
        && result.dispatch.evidence.phase === "before-dispatch", "missing required input exact notDispatched");
    }
    const returned = await adapter.readbackPort.readPayment(readbackInput);
    const { handoff: readbackHandoff, ...readback } = "handoff" in returned ? returned : { ...returned, handoff: undefined };
    requireFact(!sensitiveForms.some(value => JSON.stringify(readback).includes(value)), "readback secret redaction");
    requireFact(sameIdentity(readback.identity, readbackInput.identity) && sameMoney(readback.expectedMoney, readbackInput.expectedMoney), "readback exact identity and money");
    requireFact(adapter.capabilities.readback === "supported" ? returned.kind !== "unsupported" : returned.kind === "unsupported", "readback capability");
    if ("observedMoney" in returned) requireFact(sameMoney(returned.observedMoney, readbackInput.expectedMoney), "observed money");
    if (adapter.capabilities.close === "supported") {
      requireFact(typeof adapter.readbackPort.close === "function", "close method present");
      const closed = await adapter.readbackPort.close!(readbackInput);
      requireFact(closed.kind !== "unsupported" && sameIdentity(closed.identity, readbackInput.identity)
        && sameMoney(closed.expectedMoney, readbackInput.expectedMoney), "close exact identity and money");
    } else if (adapter.readbackPort.close) {
      requireFact((await adapter.readbackPort.close(readbackInput)).kind === "unsupported", "close refuses");
    }
    let absence;
    if (adapter.capabilities.exactAbsence === "supported") requireFact(adapter.absencePort !== undefined, "absence port present");
    if (adapter.absencePort) {
      requireFact(subject.absenceInput !== undefined, "absence input present");
      absence = await adapter.absencePort.proveAbsence(subject.absenceInput!);
      requireFact(sameIdentity(absence.identity, subject.absenceInput!.identity)
        && sameMoney(absence.expectedMoney, subject.absenceInput!.expectedMoney), "absence exact identity and money");
      requireFact(adapter.capabilities.exactAbsence === "supported" ? absence.kind !== "unsupported" : absence.kind === "unsupported", "absence capability");
      if (absence.kind === "absent") requireFact(absence.evidence.exact && absence.evidence.complete
        && absence.evidence.lookupReference.trim().length > 0, "complete absence evidence");
    }
    const fingerprints = new Map<string, { fingerprint: string; outcome: string }>();
    const moneyEvents: { reference: string; outcome: string; eventId: string; fingerprint: string }[] = [];
    for (const fixture of subject.verification) {
      const verified = await adapter.verifyPort.verifyAndNormalize(fixture.input);
      requireFact(JSON.stringify(verified) === JSON.stringify(fixture.expected), "verified fixture");
      if (verified.kind !== "refusal") {
        requireFact(verified.provider === provider, "verified provider identity");
        if (verified.kind === "money" && ["refunded", "disputed"].includes(verified.outcome)) {
          requireFact(adapter.capabilities.refundObservation === "supported", "refund observation capability");
        }
        requireFact(verified.kind !== "money" || (verified.money !== null
          && Number.isSafeInteger(verified.money.amountMinor) && verified.money.amountMinor > 0
          && verified.money.currency.trim().length > 0)
          || (verified.outcome !== "succeeded" && verified.outcome !== "refunded" && verified.outcome !== "disputed"),
          "settling outcome requires positive money");
        if (verified.kind === "money" && verified.money) {
          requireFact(adapter.capabilities.supportedCurrencies.includes(verified.money.currency), "settling currency declared");
        }
        if (verified.kind === "money" && verified.refund?.kind === "event-delta") {
          const { operationId, originalPaymentMoney, refundedMoney } = verified.refund;
          requireFact(operationId.trim().length > 0
            && Number.isSafeInteger(originalPaymentMoney.amountMinor) && originalPaymentMoney.amountMinor > 0
            && Number.isSafeInteger(refundedMoney.amountMinor) && refundedMoney.amountMinor > 0
            && refundedMoney.amountMinor <= originalPaymentMoney.amountMinor
            && refundedMoney.currency === originalPaymentMoney.currency,
          "event-delta refund observation valid");
          const projected = projectVerifiedEvidence(verified, fixture.input, "require-evidence");
          const expectedKind = refundedMoney.amountMinor < originalPaymentMoney.amountMinor ? "partial" : "full";
          requireFact(projected.refundKind === expectedKind, "event-delta refund classification");
        }
        requireFact(!sensitiveForms.some(value => JSON.stringify({ payload: projectVerifiedEvidence(verified, fixture.input, "require-evidence").rawPayload, diagnostics: result.diagnostics }).includes(value)),
          "audit payload secret redaction");
        const outcome = verified.kind + ":" + verified.outcome;
        const previous = fingerprints.get(verified.providerEventId);
        if (previous) requireFact(previous.outcome === outcome && previous.fingerprint === verified.fingerprint, "replay identity fingerprint");
        if (verified.kind === "money") {
          for (const event of moneyEvents) {
            if (event.reference === verified.providerPaymentRef && event.outcome !== outcome) {
              requireFact(event.eventId !== verified.providerEventId && event.fingerprint !== verified.fingerprint, "changing outcome identity");
            }
          }
          moneyEvents.push({ reference: verified.providerPaymentRef, outcome, eventId: verified.providerEventId, fingerprint: verified.fingerprint });
        }
        fingerprints.set(verified.providerEventId, { fingerprint: verified.fingerprint, outcome });
      }
    }
    if (adapter.capabilities.refundCreate === "supported") {
      requireFact(typeof adapter.createRefund === "function", "refundCreate method present");
      requireFact(subject.refundCreateInput !== undefined, "refundCreate input present");
      const refundInput = subject.refundCreateInput!;
      requireFact(refundInput.providerIdempotencyKey.trim().length > 0, "refundCreate idempotency key");
      const refundResult = await adapter.createRefund!(refundInput);
      requireFact(refundResult.kind === "accepted" && refundResult.providerRefundRef.trim().length > 0
        && sameMoney(refundResult.money, refundInput.money), "refundCreate accepted");
      for (const badAmount of [0, -100]) {
        let refused = false;
        try {
          const bad = await adapter.createRefund!({
            ...refundInput,
            providerIdempotencyKey: `${refundInput.providerIdempotencyKey}:invalid-${badAmount}`,
            money: { ...refundInput.money, amountMinor: badAmount },
          });
          refused = bad.kind === "refused";
        } catch {
          refused = true;
        }
        requireFact(refused, "refundCreate refuses non-positive amount");
      }
      let emptyKeyRefused = false;
      try {
        const bad = await adapter.createRefund!({ ...refundInput, providerIdempotencyKey: "" });
        emptyKeyRefused = bad.kind === "refused";
      } catch {
        emptyKeyRefused = true;
      }
      requireFact(emptyKeyRefused, "refundCreate refuses empty idempotency key");
      cases.push({ subjectIds: [subject.subjectId], name: "refundCreate capability and refusals", passed: true });
    }
    if (adapter.capabilities.authorizationCaptureSplit === "supported") {
      requireFact(typeof adapter.captureAuthorization === "function", "authorizationCaptureSplit method present");
      requireFact(subject.authorizationCaptureInput !== undefined, "authorizationCaptureSplit input present");
      const captureInput = subject.authorizationCaptureInput!;
      requireFact(captureInput.providerIdempotencyKey.trim().length > 0, "authorizationCaptureSplit idempotency key");
      const captureResult = await adapter.captureAuthorization!(captureInput);
      requireFact(captureResult.kind === "captured" && captureResult.providerCaptureRef.trim().length > 0
        && sameMoney(captureResult.money, captureInput.money), "authorizationCaptureSplit captured");
      for (const badAmount of [0, -100]) {
        let refused = false;
        try {
          const bad = await adapter.captureAuthorization!({
            ...captureInput,
            providerIdempotencyKey: `${captureInput.providerIdempotencyKey}:invalid-${badAmount}`,
            money: { ...captureInput.money, amountMinor: badAmount },
          });
          refused = bad.kind === "refused";
        } catch {
          refused = true;
        }
        requireFact(refused, "authorizationCaptureSplit refuses non-positive amount");
      }
      let emptyKeyRefused = false;
      try {
        const bad = await adapter.captureAuthorization!({ ...captureInput, providerIdempotencyKey: "" });
        emptyKeyRefused = bad.kind === "refused";
      } catch {
        emptyKeyRefused = true;
      }
      requireFact(emptyKeyRefused, "authorizationCaptureSplit refuses empty idempotency key");
      const ceiling = captureInput.authorizedMoney ?? captureInput.money;
      let exceedRefused = false;
      try {
        const exceeded = await adapter.captureAuthorization!({
          ...captureInput,
          providerIdempotencyKey: `${captureInput.providerIdempotencyKey}:exceed-auth`,
          authorizedMoney: ceiling,
          money: { ...ceiling, amountMinor: ceiling.amountMinor + 1 },
        });
        exceedRefused = exceeded.kind === "refused";
      } catch {
        exceedRefused = true;
      }
      requireFact(exceedRefused, "authorizationCaptureSplit refuses capture exceeding authorization");
      cases.push({ subjectIds: [subject.subjectId], name: "authorizationCaptureSplit capability and refusals", passed: true });
    }
    for (const name of await runPaymentSafetyConformance(subject, subjects)) {
      cases.push({ subjectIds: [subject.subjectId], name, passed: true });
    }
    if (subject.starter) {
      await runPaymentStarterScenario(subject, subject.starter);
      cases.push({ subjectIds: [subject.subjectId], name: "starter purchases and renewal", passed: true });
    }
    // Transient handoffs are deliberately excluded from the returned evidence.
    void readbackHandoff;
    observations.push({ subjectId: subject.subjectId, execution, readback, ...(absence ? { absence } : {}) });
    cases.push({ subjectIds: [subject.subjectId], name: "execution, verification, capability and exact readback", passed: true });
  }
  const withoutStarter = subjects.filter(subject => !subject.starter).map(subject => subject.subjectId);
  return { subjects: observations, cases, ...(withoutStarter.length ? { withoutStarter } : {}) };
}

function requireFact(value: boolean, label: string): void {
  if (!value) throw new Error(`payment_adapter_conformance:${label}`);
}
function sameMoney(left: PaymentMoney, right: PaymentMoney): boolean {
  return left.amountMinor === right.amountMinor && left.currency === right.currency;
}
function sameIdentity(left: PaymentAttemptIdentity, right: typeof left): boolean {
  return left.provider === right.provider && left.providerPaymentRef === right.providerPaymentRef
    && left.intentRef === right.intentRef && left.attemptRef === right.attemptRef;
}
