export { renewalIdentity } from "./renewalIdentity.js";
export { selectCatalogProfileCadence, type CatalogProfileCadenceInput, type CatalogProfileCadenceResult } from "./catalogProfileBinding.js";
export { NATIVE_SUBSCRIPTION_CAPABILITIES } from "./services.js";
export { executeRenewalCycle, prepareRenewalAttempt, checkRenewalDeliveryAdmission, createDefaultRenewalCyclePolicy, classifyManagedRenewalPayment } from "./renewalCycleMechanism.js";
export type { RenewalCyclePolicy, ManagedRenewalPaymentEvidence, ManagedRenewalPaymentClassification } from "./renewalCycleMechanism.js";
export { recordRenewalPreflightBlock, RENEWAL_SELECTION_STALE_REASON, replayRenewalAttempt, declinedRenewalOutcome, requiresActionRenewalOutcome, createDefaultRenewalPreflightPolicy } from "./renewalCycleRefusalMechanism.js";
export type { RenewalPreflightPolicy, RenewalReplayPolicy, RenewalOutcomePolicy } from "./renewalCycleRefusalMechanism.js";
export { propagateRenewalFailure, createDefaultRenewalFailurePolicy } from "./renewalCycleFailureMechanism.js";
export type { RenewalFailurePolicy } from "./renewalCycleFailureMechanism.js";
export {
  RENEWAL_TAX_DEFERRAL_CAP_MS,
  isRenewalTaxQuoteExpired,
  isRenewalTaxDeferralCapExceeded,
  runAutomaticSubscriptionRenewals,
  runOneAutomaticSubscriptionRenewal,
  correlatedLogicalCycle,
} from "./automaticRenewal.js";
export type { AutomaticRenewalRunStatus, AutomaticRenewalRunResult, AutomaticRenewalRunDeps, AutomaticRenewalPolicy } from "./automaticRenewal.js";
export { createPostgresRenewalStore } from "./postgresRenewalStore.js";
export type { NativeRenewalCodec, SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
export { NativeRenewalCadenceError } from "./nativeRenewalCadence.js";
export { createNativeRenewalCodec } from "./nativeRenewalCodec.js";
export { createPostgresPurchaseRenewalWriter, activateNativePurchaseWithRenewal } from "./nativePurchaseRenewal.js";
export { activateNativePurchaseGroups, resumeNativePurchaseGroups, resolveNativePurchaseGroupRefund, simulateNativePurchaseGroupRefund } from "./nativePurchaseGroups.js";
export type { NativeRenewalPurchaseFacts, SandboxMethodHealth } from "./nativePurchaseRenewal.js";
export { createPostgresSandboxRenewalRail, createSandboxRenewalPolicy } from "./sandboxRenewalRail.js";
export type { SandboxRenewalScenario } from "./sandboxRenewalRail.js";
export { createNativeSubscriptionBinding } from "./nativeSubscriptionBinding.js";
export { createPostgresProviderRenewalBinding } from "./postgresProviderRenewalBinding.js";
export { createPostgresProviderRenewalSettle } from "./postgresRenewalSettle.js";
export type { ProviderRenewalSettle, ProviderRenewalSettleResult } from "./postgresRenewalSettle.js";
export { createPostgresProviderRenewalPaymentRecorder } from "./postgresProviderRenewalPayment.js";
export type { ProviderRenewalPaymentRecorder, ProviderRenewalPaymentRecorderOptions, ProviderRenewalRecordRefusal, ProviderRenewalRecordResult } from "./postgresProviderRenewalPayment.js";
export type { PostgresProviderRenewalBinding, ProviderRenewalPaymentPorts, ProviderRenewalResultInput } from "./postgresProviderRenewalBinding.js";
export { createNativeRetryDriver } from "./nativeRetryDriver.js";
export type { NativeRetryDiagnosticReason, NativeRetryDriverOptions, NativeRetryPreparedEscalationAlert } from "./nativeRetryDriver.js";
export { nativeSubscriptionSchema } from "./nativeSubscriptionSchema.js";
export { withNativeDeliveryAlignmentRenewalAdmission } from "./postgresDeliveryAlignmentStore.js";
export { createPostgresRenewalSettlementPort } from "./postgresRenewalSettlement.js";

export { createPostgresRetryStore } from "./postgresRetryStore.js";
export type { NativeRetryFailure, NativeRetryRequest, NativeRetryPositive, NativeRetryPreparation, NativeRetryRow } from "./postgresRetryStore.js";
export { createPostgresRetryLifecycleBinding } from "./postgresRetryStore.js";
export type { NativeRetryLifecycleBinding } from "./postgresRetryStore.js";

export { createPostgresSubscriptionCommandStore, createPostgresSubscriptionCommands, pausePostgresSubscriptionAfterExhaustion } from "./postgresCommandStore.js";
export { createPostgresSubscriptionSaveOfferAcceptor } from "./postgresCommandStore.js";
export type { NativeSubscriptionCommand, NativeSubscriptionCommandBinding } from "./postgresCommandStore.js";

export { resolveCancelOffers, slideTarget } from "./cancelOfferPolicy.js";
export type {
  CancelOffer, CancelOfferAvailability, CancelOfferContext, CancelOfferPolicy, CancelOfferSlideWindow, ResolvedCancelOffer,
} from "./cancelOfferPolicy.js";

export { createPostgresStockWaitReads, stockWaitHealth, stockWaitTimeline } from "./postgresStockWaitReads.js";
export type { StockWaitReadState, StockWaitReadNotice, StockWaitReadProjection, StockWaitOperatorSummary, StockWaitAdminPage } from "./contracts/stockWaitReads.js";
export { createPostgresStockWaitStore } from "./postgresStockWaitStore.js";
export type { NativeStockWaitBinding, NativeStockWaitAdmission } from "./postgresStockWaitStore.js";

/** Managed SQL is exposed for service-role hosts; no StockWaitStorePort
 * TypeScript adapter is composed for this graph. A NewPurchaseStockReadPort
 * adapter is available in ../inventory for managed service-role hosts.
 * SQL behavior is proved by the managed pgTAP/real-PostgreSQL witnesses.
 */
export const MANAGED_SUBSCRIPTION_STOCK_CAPABILITIES = Object.freeze({
  graph: "managed",
  stockRecovery: "unavailable",
  stockWaitSurface: "sql",
  stockAvailabilitySurface: "sql",
  defaultEnabled: false,
} as const);

export { runRenewalBatchRows, type RunRenewalBatchOptions } from "./automaticRenewalExecution.js";
export type { SubscriptionLifecycleFact } from "./contracts/messages.js";

export { subscriptionLifecycleTemplate, createSubscriptionLifecycleMessages } from "./lifecycleMessages.js";
export { createPostgresLifecycleMessages, readStarterRenewalEstimate, type NativeLifecycleMessagesOptions, type NativeLifecycleNotice } from "./postgresLifecycleMessages.js";
export { createSubscriptionCommandExamples } from "./commandExamples.js";
export { createSubscriptionServices } from "./services.js";
export { createPostgresSubscriptionWinback } from "./postgresWinback.js";
export type { NativeWinbackOptions, SubscriberWinbackPolicy } from "./postgresWinback.js";

export { createClassicPackageRepricer, hashPackageEditQuote } from "./classicPackageQuote.js";
export { createPostgresPackageEditReadPort } from "./packageEditRead.js";
export { createPostgresPackageEditor } from "./packageEditor.js";
export { createPostgresSizedEditor, createOfferDispatchedSubscriptionEditor, mapSizedEditError } from "./sizedEditor.js";
export { createSizedParcelProjection } from "./sizedParcelProjection.js";
export type { SizedParcelProjectionPorts } from "./sizedParcelProjection.js";
export { createSizedEditContextScope, readSizedEditContext, sizedEditPhase, isSizedOptIn, normalizeSizedEdit } from "./sizedEditContext.js";
export { createSizedCompositionRules } from "./sizedComposition.js";
export { quoteSizedEdit, selectSizedAgreements, sizedCandidateCompatibility } from "./sizedEditQuote.js";
export { splitBySubscriptionAgreement, agreedSubscriptionTotal, mergeSubscriptionAgreedQuote } from "./agreedPlanQuote.js";
export type { SizedEditorOptions, SizedHostPorts, SizedSubjectFacts, SizedCatalogFact } from "./sizedEditPorts.js";
export { SIZED_PARCEL_LEVER_KIND } from "./sizedParcelLever.js";
export type { SizedParcelLeverKind, SizedEditAction, SizedEditRequest, SizedEditPhase, SizedAgreedLine, SizedEditContext, SizedEditPolicy,
  SizedPricedLine, SizedEditQuote, SizedEditPreview, SizedEditApplyResult, SizedQuoteLine, SizedRecurringQuote, SizedQuoteRequest } from "./contracts/sizedEdit.js";
export { mapPackageEditError } from "./packageEditErrors.js";
export type { PackageEditErrorMapping } from "./packageEditErrors.js";
export type { SubscriptionEditTerms, SubscriptionTermsAdmission, PackageEditMoney, PackageEditLine, PackageEditQuoteLine, PackageEditPricedLine, PackageEditRequest, PackageEditQuote,
  PackageEditSubscription, PackageEditCurrentLine, PackageEditConstraintMapper, PackageEditReadPort, PackageEditQuotePorts,
  PackageEditLimits, PackageEditorOptions, PackageEditActor, PackageEditBlockedReason, PackageEditPreview, PackageEditApplyResult } from "./packageEditContracts.js";

export type { ExactSubscriptionEditAction, ExactSubscriptionEditRequest, SubscriptionEditRequest, ExactSubscriptionEditPreview,
  ExactSubscriptionEditApplyResult, ExactSubscriptionEditPricedLine, ExactSubscriptionEditQuote, SubscriptionPortionModes } from "./contracts/exactEdit.js";
export { createExactSubscriptionRepricer } from "./exactEditQuote.js";
export { createSubscriptionSizingRules, apportionSubscriptionUnits } from "./subscriptionSizing.js";
export type { SubscriptionSizingUnit, SubscriptionSizingPolicy } from "./subscriptionSizing.js";
export { createPostgresSubscriptionAutoResume } from "./postgresAutoResume.js";
export { createPostgresNativeCheckoutSubscriptionPort } from "./postgresNativeCheckoutSubscriptionPort.js";
export type { PostgresNativeCheckoutSubscriptionPort } from "./postgresNativeCheckoutSubscriptionPort.js";
export {
  DEFAULT_SUBSCRIPTION_RETRY_BACKOFF_HOURS,
  validateSubscriptionRetrySchedule,
  installSubscriptionRetrySchedulePolicy,
  readSubscriptionRetryScheduleOverride,
  readSubscriptionRetrySchedulePolicy,
} from "./retrySchedulePolicy.js";
export type { SubscriptionRetrySchedulePolicy } from "./retrySchedulePolicy.js";
export {
  DEFAULT_SUBSCRIPTION_EDIT_QUOTE_TTL_MINUTES,
  resolveSubscriptionEditQuoteTtlMinutes,
  validateSubscriptionEditQuoteTtlMinutes,
  installSubscriptionEditQuoteTtlMinutesPolicy,
  readSubscriptionEditQuoteTtlMinutesOverride,
  readSubscriptionEditQuoteTtlMinutesPolicy,
} from "./editQuoteTtlPolicy.js";
export type { SubscriptionEditQuoteTtlMinutesPolicy } from "./editQuoteTtlPolicy.js";
export {
  DEFAULT_SUBSCRIPTION_RESCHEDULE_TIMEZONE,
  validateSubscriptionRescheduleTimeZone,
  installSubscriptionRescheduleTimeZonePolicy,
  readSubscriptionRescheduleTimeZoneOverride,
  readSubscriptionRescheduleTimeZonePolicy,
} from "./rescheduleTimeZonePolicy.js";
export type { SubscriptionRescheduleTimeZonePolicy } from "./rescheduleTimeZonePolicy.js";
export {
  GOVERNED_US_CADENCE_DAYS,
  MAX_SUBSCRIPTION_DISCLOSURE_BYTES,
  GovernedSubscriptionPolicyError,
  assertGovernedSubscriptionOffer,
  assertSubscriptionDisclosure,
  assertActiveSubscriptionRepriceAllowed,
} from "./governedSubscriptionPolicy.js";
export type {
  GovernedPricingMode,
  GovernedSubscriptionPolicyErrorCode,
  GovernedSubscriptionOfferInput,
  ValidatedSubscriptionDisclosure,
} from "./governedSubscriptionPolicy.js";
export {
  buildDunningRetryAttemptKeys,
  classifyDunningRetryPrepareTransition,
  type DunningRetryAttemptKeys,
  type DunningRetryPrepareTransition,
} from "./dunningRetryAttempt.js";

