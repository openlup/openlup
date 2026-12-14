import {
  purchaseContinuationFlow as continuationFlow, evaluateStorefrontFlow as evaluateFlow,
  type StorefrontFlowDescriptor as FlowDescriptor, type StorefrontFlowReadiness as FlowReadiness,
} from "../../lifecycle/index.js";

export type { PageHandle, StorefrontAdapter, StorefrontCommandMatcher, StorefrontObserver, StorefrontScenario } from "./contracts.js";
export { createPageHandle } from "./pageHandle.js";
export { createPostgresStorefrontObserver, readPostgresStorefrontPurchase, readPostgresStorefrontRenewal } from "./postgresObserver.js";
export {
  agePostgresSubjectRecords,
  type AgePostgresSubjectOptions,
  type AgePostgresSubjectResult,
} from "./ageSubjectRecords.js";
export { runStorefrontScenario } from "./runner.js";
export { storefrontScenarios } from "./scenarios.js";
export { serializeStorefrontVerdict } from "./serialize.js";
export {
  checkStorefrontProductDocument,
  type StorefrontDocumentCheckResult,
  type StorefrontDocumentFinding,
  type StorefrontDocumentInput,
  type StorefrontExpectedOffer,
} from "./ssrDocumentCheck.js";
export { createFixtureBindings } from "./fixtureBindings.js";
export { storefrontFixtureStates } from "./fixtureStates.js";
export type { StorefrontFixtureState } from "./fixtureStates.js";
/** The installed purchase continuation operations and proof obligations. @experimental */
export const purchaseContinuationFlow: FlowDescriptor = continuationFlow;
/** Compare supplied observations for a flow without executing it. @experimental */
export const evaluateStorefrontFlow: typeof evaluateFlow = evaluateFlow;
/** The installed proof obligations for one flow. @experimental */
export type StorefrontFlowDescriptor = FlowDescriptor;
/** Separate installed, host and proof facts for one flow. @experimental */
export type StorefrontFlowReadiness = FlowReadiness;

/** Validate an opt-in checkout proof without trusting its summary status. @experimental */
export { hasStorefrontPurchaseEvidence } from "../../lifecycle/index.js";
