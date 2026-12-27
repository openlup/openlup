export { createAccountReadFacade } from "./accountReadFacade.js";
export { CustomerAccountReadModelError, withCustomerAccountReadStage, customerAccountReadFailureDetails, logCustomerAccountReadFailure } from "./customerAccountReadDiagnostics.js";
export type { CustomerAccountReadStage } from "./customerAccountReadDiagnostics.js";
export type * from "./contracts/index.js";
export {
  CUSTOMER_ACCOUNT_V2_CONTRACT_VERSION,
  readAccountSnapshot,
  isCustomerVisibleSubscription,
  subscriptionScheduleState,
  recurringPrice,
  computeEditState,
  editCutoff,
  buildActionRequired
} from "./accountReadModels.js";
export type {
  AccountReadSources,
  AccountReadProjectionPolicy,
  CustomerSubscriptionEligibilityInput,
  CustomerSubscriptionEligibility,
  SubscriptionActionState
} from "./accountReadModels.js";
export {
  CUSTOMER_ORDERS_CONTRACT_VERSION,
  encodeCustomerOrderCursor,
  decodeCustomerOrderCursor,
  orderPurchaseLines,
  readCustomerOrderSummaries,
  readCustomerOrderSummariesPage,
  readCustomerOrderDetail,
  customerOrderMoney,
  toOrderMoneyHeader,
  toOrderMoneyItem,
  mapCustomerOrderLines,
  lineListTotalMinor
} from "./orderHistory.js";
export type {
  CustomerOrderCursorPageInput,
  CustomerOrderCursorPage,
  CustomerOrderHistoryRow,
  CustomerOrderHistoryReadStore,
  CustomerOrderLinePresentationPort,
  CustomerOrderHistoryProjectionPort
} from "./orderHistory.js";
export {
  SUPPORT_CUSTOMER_360_CONTRACT_VERSION,
  projectCustomer360Snapshot,
  deriveContactHealth,
  boundedCustomerJourneyAudit,
  createCustomer360ReadFacade
} from "./customer360.js";
export type {
  Customer360ProjectionInput,
  Customer360ProjectionPolicy,
  ContactHealthDelivery,
  CustomerJourneyAuditEvent
} from "./customer360.js";
export { createInvoiceAccess, downloadOwnedInvoicePdf, deriveCustomerDocumentDeliveryStatus } from "./invoiceAccess.js";
export type {
  InvoiceOwnerAccessPort,
  InvoiceArtifactDownloadPort,
  InvoiceAccessOptions,
  CustomerInvoiceDocumentStatusInput
} from "./invoiceAccess.js";
export { createSelfServiceCommandFacade } from "./selfService.js";
export { encodeNativeSubscriptionCommand, decodeNativeSubscriptionPreview, createNativeSubscriptionDriver } from "./subscriptionCommandCodec.js";
export { createPaymentMethodComposition } from "./paymentMethodComposition.js";
export { createOperatorRecovery, moveIdentityForEmailCorrection, OperatorIdentityMoveRefusedError, executeOperatorAccountLink, linkThenApply } from "./operatorRecovery.js";
export type { OperatorRecoverySelection } from "./operatorRecovery.js";
export { createManagedOperatorAuthority, withManagedOperatorDeadlockRetry, operatorAuthorityCapabilities, CustomerSupportCommandInvalidError,
  CustomerSupportCommandIdempotencyConflictError, OperatorSubscriptionAuthorityUnavailableError,
  CustomerSupportCommandRequiresHumanError, CustomerSupportOperatorInactiveError, CustomerSupportOperatorNotProvisionedError } from "./operatorAuthority.js";
export type { OperatorRpcExecutor, OperatorAuthorityOptions, ManagedOperatorDeadlockRetryOptions } from "./operatorAuthority.js";
export { createPostgresOperatorAuthority } from "./postgresOperatorAuthority.js";
export type { OperatorQueryExecutor, OperatorTransactionExecutor } from "./postgresOperatorAuthority.js";
export { ACCOUNT_SUPPORT_MIGRATIONS } from "./migrations.js";
export { createAccountSupportBindings } from "./bindings.js";
export type { AccountSupportCallable, AccountSupportOperations, AccountSupportHostBindingRequired } from "./bindings.js";
export { createAccountSupportServices } from "./contribution.js";
export type { AccountSupportBindingRefusal, AccountSupportReadiness, GuardedAccountSupportOperation, GuardedAccountSupportOperations } from "./contribution.js";

export { createPostgresCustomerOrderHistoryReadStore } from "./postgresOrderHistory.js";
export type { NativeOrderHistoryOptions } from "./postgresOrderHistory.js";
export { createPostgresAccountReadSources } from "./postgresAccountSources.js";
export type { NativeAccountPaymentEvidence, NativeAccountAdditionalSources, NativeAccountSourcesOptions } from "./postgresAccountSources.js";
export { readPostgresCustomerAccountClient } from "./postgresAccountReadScope.js";
export type { NativeAccountReadScope, NativePaidActivationGap, NativePaidActivationGapReadSource } from "./postgresAccountReadScope.js";
export { createPostgresCustomerSubscriptionSnapshotPort, createPostgresCustomerNewsletterPreferencesPort } from "./postgresCustomerActorReads.js";
export type { NativeAccountRpcExecutor } from "./postgresCustomerActorReads.js";
export { createCustomerAccountMutationSchemas } from "./customerAccount/accountMutationSchemas.js";
export type { CustomerAccountMutationSchemas } from "./customerAccount/accountMutationSchemas.js";
export { createPostgresCustomerAccountMutationPort, CustomerAccountMutationRefused } from "./customerAccount/postgresAccountMutations.js";
export { createCustomerAccountMutationHandlers } from "./customerAccount/accountMutationHandlers.js";
export type { CustomerAccountMutationHandlerDependencies, CustomerAccountMutationHandlerRequest, CustomerAccountMutationHandlerResponder } from "./customerAccount/accountMutationHandlers.js";
export { createAccountEventPrivacyContributor } from "./customerAccount/accountEventPrivacy.js";
export type { AccountEventPrivacyJson, AccountEventPrivacyObligation, AccountEventPrivacyDocument, AccountEventPrivacySubject, AccountEventPrivacyAssessment, AccountEventPrivacyContributor, AccountEventPrivacyDependencies } from "./customerAccount/accountEventPrivacy.js";

export { createPostgresCustomerBillingProfilePort, createCustomerBillingProfileSchemas, createCustomerBillingProfilesHandler } from "./customerAccount/billingProfiles.js";
export type { BillingProfileTaxPolicy } from "./customerAccount/billingProfiles.js";
export {
  DEFAULT_ACCOUNT_SUPPORT_OPERATOR_SLIDE_MAX_DAYS,
  validateAccountSupportOperatorSlideMaxDays,
  installAccountSupportOperatorSlideMaxDaysPolicy,
  readAccountSupportOperatorSlideMaxDaysOverride,
  readAccountSupportOperatorSlideMaxDaysPolicy,
} from "./operatorSlideMaxDaysPolicy.js";
export type { AccountSupportOperatorSlideMaxDaysPolicy } from "./operatorSlideMaxDaysPolicy.js";
export { runHelpdeskPortConformance } from "./helpdeskConformance.js";
export type {
  HelpdeskScenarioHarness,
  HelpdeskPortTestSubject,
  HelpdeskConformanceLedgerEntry,
  HelpdeskConformanceEvidence,
} from "./helpdeskConformance.js";
