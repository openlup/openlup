export type {
  CustomerContext,
  AccountReadRefusal,
  AccountReadPort,
  AccountProfile,
  AccountAddress,
  AccountBillingProfile,
  AccountPaymentPreference,
  AccountPickupPoint,
  AccountDeliverySelection,
  AccountDeliveryPreference,
  AccountEvent,
  AccountSubscriptionLine,
  AccountSubscription,
  AccountTrackingReference,
  AccountTrackingEvent,
  AccountInvoiceSummary,
  AccountInvoiceDocument,
  AccountOrderSummary,
  AccountOrderLine,
  AccountFulfillmentSummary,
  AccountOrderDetail,
  AccountOrderList,
  AccountOrderDetailResponse,
  AccountActionRequired,
  AccountActionMessage,
  AccountSnapshot
} from "./account.js";
export type {
  OperatorContext,
  Customer360Lookup,
  Customer360ReadPort,
  Customer360LifecycleStage,
  Customer360Subject,
  Customer360Order,
  Customer360Subscription,
  Customer360PaymentTruth,
  Customer360DunningCase,
  Customer360Recovery,
  Customer360ContactHealth,
  Customer360Address,
  Customer360AuditEvent,
  Customer360LookupResult,
  Customer360SearchResponse,
  Customer360Snapshot,
  Customer360SummaryReadPort,
  DiagnosticHistoryReadPort
} from "./customer360.js";
export type {
  SubscriptionCommandContext,
  SubscriptionCommand,
  SubscriptionBundleLine,
  SubscriptionCommandReceipt,
  SubscriptionCommandRefusal,
  SubscriptionUnsupportedCode,
  SubscriptionUnsupported,
  SubscriptionCapabilities,
  NativeSubscriptionCommand,
  SelfServiceCommandFacade,
  AccountSupportMoney,
  SubscriptionPaymentMethodStatus,
  SubscriptionRenewalBlockStatus,
  EligibilityRefusal,
  LegacySubscriptionPreviewResponse
} from "./commands.js";
export type {
  OperatorSubscriptionAction,
  OperatorNewShippingAddress,
  OperatorShippingAddressPayload,
  OperatorSubscriptionPayload,
  OperatorSubscriptionRefusal,
  RecoveryRefusal,
  EmailCorrectionRefusal,
  PhoneCorrectionRefusal,
  LeadRefusal,
  OperatorContactCommand,
  OperatorLeadCommand,
  OperatorRecoveryCommand,
  OperatorRecoveryCommandEnvelope,
  OperatorSubscriptionResult
} from "./operator.js";
export type {
  InvoiceDocumentIdentity,
  InvoiceUnsupported,
  InvoiceClearanceState,
  InvoiceAccessPort,
  CustomerDocumentDeliveryStatus,
  CustomerInvoiceDocumentRole,
  CustomerInvoiceDownloadArtifact,
  CustomerInvoiceDownloadRequest,
  AccountInvoiceHistoryResult,
  AccountInvoiceHistoryDocument
} from "./invoice.js";
export type { AccountSupportCapability, AccountSupportCapabilities } from "./capabilities.js";
export type {
  LegacySubscriptionRequest,
  RawSubscriptionCommands,
  NativeSubscriptionPreview,
  NativePreviewProjection,
  SubscriptionDriver,
  MethodSetupInput,
  MethodSetupResult,
  MethodSetupPort,
  NativeLegacySubscriptionParts,
  LegacySubscriptionPort,
  SelfServiceCommandFacadeInput
} from "./commands.js";
export type { AccountSupportLaneUnavailable } from "./capabilities.js";
// R4's additive native result and graph-specific authority ports.
export type {
  OperatorOwnerReceipt,
  NativeOperatorSubscriptionResult,
  OperatorAuthorityUnavailable,
  OperatorEmailCorrectionResult,
  OperatorPhoneCorrectionResult,
  CustomerRecoveryAuthorityResult,
  LeadAbsorptionCarried,
  OperatorLeadAbsorptionResult,
  OperatorEmailCorrectionClaim,
  OperatorIdentityMovePort,
  OperatorEmailCorrectionAdmission,
  OperatorEmailCorrectionPhase,
  OperatorEmailCorrectionSettlement,
  OperatorEmailCorrectionExecution,
  OperatorAccountLinkRefusal,
  OperatorAccountLinkResult,
  OperatorAccountLinkRequest,
  OperatorAccountLinkIdentityPort,
  OperatorSubscriptionInput,
  OperatorEmailInput,
  OperatorPhoneInput,
  OperatorLinkInput,
  OperatorRecoveryInput,
  OperatorAbsorptionInput,
  ManagedOperatorAuthorityPort,
  NativeOperatorAuthorityPort,
  LinkThenSubscriptionResult
} from "./operator.js";
export type {
  OperatorAuthorityCapabilities
} from "./capabilities.js";
export type { NativeCustomerSubscriptionSnapshot, NativeCustomerNewsletterPreferences } from "./account.js";
export type {
  CustomerProfileUpdateRequest, CustomerProfileUpdateResponse, CustomerInvoiceCorrectionRequest, CustomerInvoiceCorrectionResponse,
  CustomerAccountMutationPort, CustomerAccountMutationPolicy, CustomerAccountMutationRefusalCode,
} from "./mutations.js";

export type { CustomerBillingProfileInput, CustomerBillingProfileDelete, CustomerBillingProfilesResponse, CustomerBillingProfilePort } from "./billing.js";
export type {
  HelpdeskTicketStatus,
  HelpdeskTicketPriority,
  HelpdeskTicketChannel,
  HelpdeskRefusalReason,
  HelpdeskPortCapabilities,
  CreateHelpdeskTicketRequest,
  CreateHelpdeskTicketResult,
  GetHelpdeskTicketRequest,
  HelpdeskTicketSnapshot,
  GetHelpdeskTicketResult,
  SyncHelpdeskCustomerContextRequest,
  SyncHelpdeskCustomerContextResult,
  HelpdeskPort,
} from "./helpdesk.js";
