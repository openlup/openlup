import { posix } from 'node:path';
import ts from 'typescript';
import { ownedClientImportGuidance, ownedClientImportRefusalCode } from '../shared/refusals.ts';

// Managed modules may load these Platform entries. Owned clients keep the narrower named-export rules below.
export const forbiddenManagedPlatformEntry = /^@openlup\/platform(?!\/(?:(?:[a-z-]+\/)*contracts|(?:account-support|catalog|commerce|marketing|pricing)\/read-contracts|commerce\/checkout-contracts|pricing\/browser|commerce|marketing|operations|storefront)$)/u;

export const ownedClientExcludedDirectories = ['node_modules', 'dist', 'build', 'out', 'coverage'];

const shared = ['routes', 'api', 'transport', 'operation-types', 'storefront-bindings', 'cart-draft', 'checkout-flow', 'checkout-browser', 'account-client'].map(name => `shared/${name}`);
const owned = ['store.config', 'market.config', 'copy', 'editor-copy', 'quote-copy'].map(name => `owned/${name}`);
// Audit each entry before admitting it. Entries that compute amounts use exact value names.
const contractModules = [
  'account-support', 'accounting', 'catalog', 'channels', 'commerce', 'communications', 'company-identity',
  'fulfillment', 'identity', 'inventory', 'invoicing', 'marketing', 'observability', 'operations', 'payments',
  'pricing', 'promotions', 'risk', 'shipping', 'subscriptions',
];
const openPackageEntries = new Set([
  ...contractModules.map(name => `@openlup/platform/${name}/contracts`),
  '@openlup/platform/account-support/read-contracts', '@openlup/platform/operations', '@openlup/platform/storefront',
  '@openlup/ui', '@openlup/ui/tokens', '@openlup/ui/primitives', '@openlup/ui/a11y', '@openlup/core/bundle',
]);
const packageValueNames: Readonly<Record<string, readonly string[] | undefined>> = {
  '@openlup/platform/commerce': [
    'accountingRecoveryGuidance', 'accountingSummary', 'actionEligibility', 'actionEligibilitySchema',
    'ADMIN_COMMERCE_ORDER_PAYMENT_LINK_REFUSALS', 'adminCommerceOrderCancelRequestSchema',
    'adminCommerceOrderDetailRequestSchema', 'adminCommerceOrderDetailResponseSchema',
    'adminCommerceOrderHoldRequestSchema', 'adminCommerceOrderHoldResponseSchema',
    'adminCommerceOrderMarkRefundedRequestSchema', 'adminCommerceOrderMarkRefundedResponseSchema',
    'adminCommerceOrderNoteRequestSchema', 'adminCommerceOrderNoteResponseSchema',
    'adminCommerceOrderPaymentLinkRequestSchema', 'adminCommerceOrderPaymentLinkResponseSchema',
    'adminCommerceOrderReleaseHoldRequestSchema', 'adminCommerceOrderRequestReplacementShipmentRequestSchema',
    'adminCommerceOrderRequestReplacementShipmentResponseSchema',
    'adminCommerceOrderShippingAddressInputSchema', 'adminCommerceOrdersListRequestSchema',
    'adminCommerceOrdersListResponseSchema', 'adminCommerceOrderUpdateShippingAddressRequestSchema',
    'adminCommerceOrderUpdateShippingAddressResponseSchema', 'assertOmsOrderRowCurrency',
    'ASYNC_CHECKOUT_STATUSES', 'asyncCheckoutStatusSchema', 'availabilityBySku',
    'buildCurrentDeliveryContact', 'buildItems', 'buildOmsDeliveryContactProjection',
    'buildOmsFulfillmentDebug', 'buildOmsFulfillmentSummary', 'buildOrderDeliveryContact',
    'canCancelFulfillment', 'CART_STATUSES', 'cartStatusSchema', 'CHECKOUT_COMMAND_V1',
    'CHECKOUT_CONTRACT_VERSION', 'CHECKOUT_PAYMENT_CONTINUATION_TTL_SECONDS',
    'CHECKOUT_RECOVERY_START_CONTRACT_VERSION', 'CHECKOUT_RESUME_CONTRACT_VERSION', 'CHECKOUT_STATUSES',
    'checkoutActivationStatusSchema', 'checkoutContinuationJourneyIdSchema', 'checkoutKindSchema',
    'checkoutRecoveryStartRequestSchema', 'checkoutRecoveryStartResponseSchema', 'checkoutRequestCoreSchema',
    'checkoutResumeCompletionCoreSchema', 'checkoutResumeModeSchema', 'checkoutResumeTokenSchema',
    'checkoutStatusSchema', 'COMMERCE_CHECKOUT_EXPIRED_EVENT_TYPE', 'COMMERCE_CHECKOUT_RECOVERY_EVENT_TYPE',
    'COMMERCE_CONTRACT_VERSION', 'COMMERCE_ORDER_CANCELED_EVENT_TYPE',
    'COMMERCE_ORDER_DRAFT_ABANDONED_1H_EVENT_TYPE', 'COMMERCE_ORDER_DRAFT_ABANDONED_24H_EVENT_TYPE',
    'COMMERCE_ORDER_DRAFT_ABANDONED_72H_EVENT_TYPE', 'COMMERCE_ORDER_DRAFT_CREATED_EVENT_CONTRACT_VERSION',
    'COMMERCE_ORDER_DRAFT_CREATED_EVENT_TYPE', 'COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE',
    'COMMERCE_ORDER_PAID_EVENT_CONTRACT_VERSION', 'COMMERCE_ORDER_PAID_EVENT_TYPE',
    'COMMERCE_ORDER_REFUNDED_EVENT_TYPE', 'COMMERCE_ORDER_REORDER_REMINDER_EVENT_TYPE',
    'COMMERCE_ORDER_REVIEW_EFFECTS_EVENT_TYPE', 'COMMERCE_ORDER_REVIEW_REQUEST_EVENT_TYPE',
    'COMMERCE_PAYMENT_FAILED_EVENT_TYPE', 'COMMERCE_PRODUCT_BACK_IN_STOCK_EVENT_TYPE',
    'COMMERCE_RETURN_APPROVED_EVENT_TYPE', 'COMMERCE_RETURN_REJECTED_EVENT_TYPE',
    'COMMERCE_SHIPMENT_DELIVERED_EVENT_TYPE', 'COMMERCE_SHIPMENT_DISPATCHED_EVENT_TYPE',
    'COMMERCE_SHIPMENT_EXCEPTION_EVENT_TYPE', 'CommerceCheckoutResumePersistenceError',
    'commerceCustomerDefaultsRedactedFieldSchema', 'commerceIdempotencyKeySchema', 'commerceMinimumUnits',
    'commerceMinimumUnitsSchema', 'CommerceNotEnabledError', 'commerceOfferEvidenceSchema',
    'commerceOfferVersionSchema', 'CommerceOmsConflictError', 'CommerceOmsInvalidResponseError',
    'CommerceOmsMixedCurrencyTotalsError', 'CommerceOmsPersistenceError',
    'CommerceOmsUnsupportedCurrencyError', 'CommerceOrderDraftConflictError',
    'CommerceOrderDraftInvalidResponseError', 'CommerceOrderDraftPersistenceError',
    'CommerceOrderDraftPriceChangedError', 'CommerceOrderDraftUnsupportedMoneyError',
    'commerceOrderModeSchema', 'commerceOrderPaidOutboxRecordSchema', 'commerceOrderPaidPayloadSchema',
    'commerceOrderReviewRequestPayloadSchema', 'commerceOutboxEventStatuses',
    'commerceProductBackInStockPayloadSchema', 'CommerceRuntimeConflictError',
    'CommerceRuntimePersistenceError', 'commerceSizeConstraintCoreSchema',
    'CONFIGURATOR_INTENT_PERSISTENCE_CONTRACT_VERSION', 'CONFIGURATOR_INTENT_VERSION',
    'configuratorAddressCoreSchema', 'configuratorContactSchema', 'configuratorIntentClientMatchReasonSchema',
    'configuratorIntentPersistenceResponseCoreSchema', 'configuratorModeSchema',
    'createCheckoutCommandSchemas', 'createCheckoutQuoteSchemas', 'createCheckoutResponseSchemas',
    'createCheckoutResumeSchemas', 'createCommerceOutboxEventSchemas', 'createCommerceReturnsSchemas',
    'createCommerceSchemas', 'createConfiguratorIntentSchemas', 'createCustomerDefaultsSnapshotSchemas',
    'createOfferAvailabilitySchemas', 'CUSTOMER_DEFAULTS_SNAPSHOT_VERSION', 'customerSafeEvidenceToken',
    'customerStepForTerminalOrder', 'customerStepFromTimedSignals', 'datetimeSchema',
    'DEFAULT_LOW_STOCK_THRESHOLD', 'defaultOfferAvailability', 'defaultOmsFulfillmentDebug',
    'defaultOmsReplacementChain', 'deliveryContactAddress', 'deriveOfferAvailability',
    'deriveOmsCustomerFulfillmentStep', 'emitOrderMoneyDiagnostic', 'enrichBillingWithInvoiceBuyer',
    'evaluateCommerceFulfillmentEligibility', 'evaluateOperationalState', 'findCustomer',
    'hasSubscriptionRecoveryContext', 'inventorySummary', 'invoiceBuyerSnapshotAddressCoreSchema',
    'mapAddress', 'mapCommunicationDelivery', 'mapCustomer', 'mapOmsPaymentStatus', 'messageOf',
    'neutralOmsCurrencyPolicy', 'nullableTextSchema', 'offerAvailabilityRequestItems',
    'OMS_ATTENTION_PRIORITY_FALLBACK_RANK', 'OMS_ATTENTION_PRIORITY_LADDER', 'OMS_CONTROL_PLANE_VERSION',
    'OMS_CONTROL_PLANE_VIEW', 'OMS_FULFILLMENT_BLOCK_REASONS', 'OMS_INVENTORY_STATUSES',
    'OMS_OPERATIONAL_LADDER', 'OMS_OPERATIONAL_LADDER_FALLBACK', 'OMS_REPLACEMENT_COMMAND_REFUSALS',
    'OMS_REPLACEMENT_REFUSALS', 'OMS_REPLACEMENT_RESERVATION_REFUSALS', 'omsAccountingStatusSchema',
    'omsAccountingSummarySchema', 'omsAddressSummarySchema', 'omsAttentionReasonSchema',
    'omsCommunicationDeliverySchema', 'omsCommunicationDeliveryStatusSchema', 'omsControlPlaneActions',
    'omsControlPlaneDetailRequestSchema', 'omsControlPlaneDetailResponseSchema', 'omsControlPlaneHoldSchema',
    'omsControlPlaneListRequestSchema', 'omsControlPlaneListResponseSchema', 'omsControlPlaneOperationSchema',
    'omsControlPlaneOrderSchema', 'omsCustomerSummarySchema', 'omsDeliveryContactProjectionSchema',
    'omsDeliveryContactResolutionSchema', 'omsDeliveryContactSchema', 'omsDeliverySelectionSchema',
    'omsFulfillmentBlockReasonSchema', 'omsFulfillmentDebugSchema', 'omsFulfillmentDebugStepSchema',
    'omsFulfillmentEligibilitySchema', 'omsFulfillmentHealthDigestSchema', 'omsFulfillmentHealthSchema',
    'omsFulfillmentStatusSchema', 'omsFulfillmentSummarySchema', 'omsFulfillmentTimelineEventSchema',
    'omsFulfillmentTrackingReferenceSchema', 'omsHoldReasonSchema', 'omsHoldStatusSchema',
    'omsInventoryStatusSchema', 'omsInventorySummarySchema', 'omsNextActionSchema', 'omsOperationTypeSchema',
    'omsOrderActionEligibilitySchema', 'omsOrderDetailSchema', 'omsOrderHoldSchema', 'omsOrderLineSchema',
    'omsOrderListItemSchema', 'omsOrderListSummaryCountsSchema', 'omsOrderListSummaryTotalsSchema',
    'omsOrderOperationSchema', 'omsOrderSearchMatchSchema', 'omsPaymentAttemptSchema',
    'omsPaymentAttemptStatusSchema', 'omsPaymentStatusSchema', 'omsPaymentSummarySchema',
    'omsPaymentTransitionSchema', 'omsPricingSummarySchema', 'omsProviderEvidenceSchema',
    'omsProviderOpsSlaSchema', 'omsProviderOpsSlaStatusSchema', 'omsProviderOpsStatusSchema',
    'omsReplacementChainSchema', 'omsSubscriptionContextSchema', 'omsSubscriptionCycleStatusSchema',
    'omsSupersededParcelSchema', 'ORDER_DRAFT_STATUSES', 'ORDER_FEEDBACK_CHECK_RPC_NAME',
    'ORDER_FEEDBACK_SUBMIT_RPC_NAME', 'ORDER_HEADER_MONEY_COLUMNS', 'ORDER_ITEM_MONEY_COLUMNS',
    'ORDER_REVIEW_CONTRACT_VERSION', 'ORDER_STATUSES', 'orderDraftStatusSchema',
    'orderFeedbackSubmitRequestSchema', 'orderFeedbackSubmitResponseSchema',
    'orderFeedbackSubmitStatusSchema', 'orderFeedbackTokenCheckRequestSchema',
    'orderFeedbackTokenCheckResponseSchema', 'orderFeedbackTokenCheckStatusSchema',
    'orderReviewAdminDetailSchema', 'orderReviewAdminRevokeSchema', 'orderReviewCommandKeySchema',
    'orderReviewContentTypeSchema', 'orderReviewCustomerCommandSchema', 'orderReviewCustomerResultSchema',
    'orderReviewFailure', 'orderReviewGrantReferenceSchema', 'orderReviewMediaConfirmSchema',
    'orderReviewMediaIntentResultSchema', 'orderReviewMediaIntentSchema', 'orderReviewMediaReferenceSchema',
    'orderReviewMediaSchema', 'orderReviewModerationSchema', 'orderReviewReadResultSchema',
    'orderReviewReferenceSchema', 'orderReviewSchema', 'orderReviewSubmitSchema',
    'orderReviewUploadCapabilitySchema', 'orderStatusSchema', 'OUTBOX_CHECKOUT_EXPIRED_TEMPLATE_SLUG',
    'OUTBOX_CHECKOUT_RECOVERY_TEMPLATE_SLUG', 'OUTBOX_ORDER_CANCELED_TEMPLATE_SLUG',
    'OUTBOX_ORDER_CONFIRMATION_TEMPLATE_SLUG', 'OUTBOX_ORDER_PAID_TEMPLATE_SLUG',
    'OUTBOX_ORDER_REFUNDED_TEMPLATE_SLUG', 'OUTBOX_PAYMENT_FAILED_TEMPLATE_SLUG',
    'OUTBOX_RETURN_APPROVED_TEMPLATE_SLUG', 'OUTBOX_RETURN_REJECTED_TEMPLATE_SLUG',
    'OUTBOX_SHIPMENT_DELIVERED_TEMPLATE_SLUG', 'OUTBOX_SHIPMENT_DISPATCHED_TEMPLATE_SLUG',
    'OUTBOX_SHIPMENT_EXCEPTION_TEMPLATE_SLUG', 'parseTimestampOrZero', 'PAYMENT_SESSION_ACTIVE',
    'PAYMENT_STATUSES', 'paymentMethodForOrder', 'paymentStatusForOrder', 'paymentStatusSchema',
    'platformOwnsBuyerEmail', 'projectCommerceSalesChannelEnvelope', 'readOmsReplacementRefusal',
    'reasonCodeFor', 'REFERENCE_CHECKOUT_V1', 'resolveOmsOperationalState',
    'resolveProviderExceptionRecovery', 'resolveRecoveryDestination', 'returnApproveSchema',
    'returnRejectSchema', 'returnRequestCreateSchema', 'returnRequestLineSchema',
    'sanitizeAccountingLastError', 'shouldSkipCheckoutExpired', 'shouldSkipCheckoutRecovery',
    'shouldSkipOperatorCheckoutRecovery', 'shouldSkipOrderDraftConfirmation', 'shouldSkipPaymentFailedNotice',
    'statusForSellableNow', 'stepForToken', 'subscriptionActivationStatusSchema', 'summarizeOmsListOrders',
    'UNSPECIFIED_REPLACEMENT_REFUSAL', 'uuidFromOrderRef', 'uuidSchema', 'validateConfiguratorIntentCore',
  ],
  '@openlup/platform/marketing': [
    'absoluteSiteUrl', 'ACQUISITION_CASE_CONTRACT_VERSION', 'ACQUISITION_CASE_SOURCE',
    'ACQUISITION_CASE_VIEW', 'ACQUISITION_NEWSLETTER_VERSION', 'ACQUISITION_SURVEY_VERSION',
    'acquisitionAddressReferenceSchema', 'acquisitionCaseActiveCountResponseSchema',
    'acquisitionCaseListRequestSchema', 'acquisitionCaseListResponseSchema',
    'acquisitionCaseProjectionSchema', 'acquisitionCaseStateSchema', 'acquisitionIdempotencyKeySchema',
    'acquisitionNewsletterConsentEventSchema', 'acquisitionNewsletterConsentResponseSchema',
    'acquisitionOpaqueReferenceSchema', 'acquisitionSurveyEvidenceSchema', 'acquisitionSurveyListQuerySchema',
    'acquisitionSurveyListResponseSchema', 'acquisitionSurveySubmitResponseSchema',
    'acquisitionSurveySubmitSchema', 'adminSurveyResponseRowSchema', 'adminSurveyResponsesRequestSchema',
    'adminSurveyResponsesResponseSchema', 'brandLd', 'breadcrumbLd', 'buildHeadDescriptor',
    'canonicalUrlForRoute', 'contactContent', 'contactPageLd', 'createAnalyticsDataLayer',
    'createAnalyticsRoutePolicy', 'createNoopAnalytics', 'entityIds', 'faqPageLd', 'hreflangLinksForRoute',
    'initializeDeploymentAnalytics', 'jsonLdGraph', 'legalDocumentContent', 'marketingResearchJsonSchema',
    'normalizeAnalyticsPathname', 'normalizeSitePath', 'organizationLd',
    'PARTNER_ACQUISITION_CONTRACT_VERSION', 'PARTNER_ACQUISITION_VIEW', 'partnerAcquisitionCaseSchema',
    'partnerAcquisitionIdempotencyKeySchema', 'partnerAcquisitionListRequestSchema',
    'partnerAcquisitionListResponseSchema', 'partnerAcquisitionTransitionRequestSchema',
    'partnerAcquisitionTransitionResponseSchema', 'partnersB2BInquirySubmitRequestSchema',
    'partnersB2BInquirySubmitResponseSchema', 'PRELAUNCH_ACQUISITION_CONTRACT_VERSION',
    'PRELAUNCH_ACQUISITION_VIEW', 'prelaunchAcquisitionDetailRequestSchema',
    'prelaunchAcquisitionDetailResponseSchema', 'prelaunchAcquisitionLeadSchema',
    'prelaunchAcquisitionListRequestSchema', 'prelaunchAcquisitionListResponseSchema', 'productLd',
    'productWithOffersLd', 'researchSurveySubmitRequestSchema', 'researchSurveySubmitResponseSchema',
    'researchSurveyTypeSchema', 'schemaWeight', 'selectMarketingHistoricalConsentTime', 'serializeJsonLd',
    'syncAdvertisingConsent', 'trackAdvertisingPurchase', 'trackDeploymentEvent', 'websiteLd',
  ],
  '@openlup/platform/pricing/browser': [
    'acquisitionCapabilitySchema', 'acquisitionTermsExpectationSchema', 'acquisitionTermsSchema',
    'createCommerceQuotePrimitives', 'resolvedAcquisitionTermsSchema', 'shippingTermsSchema',
  ],
  '@openlup/platform/tax/contracts': [
    'TAX_CALCULATION_CONTRACT_VERSION', 'taxCalculationEvidenceV1Schema', 'taxCloseInputV1Schema',
    'taxCommitRequestV1Schema', 'taxCoverageV1Schema',
  ],
};
const sharedValueNames = new Map([
  ['shared/offer', ['parseCart', 'validateCart', 'validateCheckoutCart']],
  ['shared/catalogue-products', ['selectCatalogueProduct']],
  ['shared/selection-entry', [
    'createStarterQuoteSession', 'decideSelectionEntry', 'defaultSellableCart', 'deriveQuotePresentation',
    'emptySelection', 'parseSelectionEntry', 'resolveFixtureQuoteAction', 'selectionEntryCopy',
    'selectionEntryParameter', 'withoutSelectionEntry',
  ]],
  ['shared/rosca-disclosure', ['buildRoscaDisclosure']],
]);
const sharedTypeNames = new Map([
  ['shared/config', ['StoreConfig']],
  ['shared/locales', ['Locale', 'LocaleMarket']],
]);
export const browserModuleExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
export const browserModuleExtensions = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.cjs', '.cts'] as const;
export const browserAssetExtension = /\.(?:css|json|avif|gif|ico|jpe?g|png|svg|webp|woff2?|ttf|otf|mp3|mp4|ogg|wav|webm)$/iu;
const toolingModule = /\.(?:test|spec|config)$/u;
const allowed = `${shared.join(', ')}, ${owned.join(', ')}, `
  + [...sharedValueNames].map(([module, names]) => `${module} (${names.join(', ')} and named types)`).join(', ') + ', '
  + 'shared/config (type StoreConfig), shared/locales (types Locale and LocaleMarket), '
  + 'browser-safe @openlup entries, browser framework dependencies and files inside owned/client/';

export function isInspectableImportMeta(node: ts.MetaProperty): boolean {
  return ts.isPropertyAccessExpression(node.parent) && ['url', 'env', 'hot'].includes(node.parent.name.text);
}

export function ownedClientImportViolations(file: string, text: string, hasFile?: (path: string) => boolean): { start: number; end: number; message: string }[] {
  if (toolingModule.test(file.replace(browserModuleExtension, ''))) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: { start: number; end: number; message: string }[] = [];

  function check(node: ts.Node, specifier: ts.Node | undefined, names?: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[], typeOnly = false) {
    let reason: string;
    let alternatives = allowed;
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      reason = ts.isMetaProperty(node) ? 'Use explicit imports so the starter can inspect each browser module.'
        : 'The starter needs a literal module specifier to check the import.';
    } else if (/^@openlup\//iu.test(specifier.text)) {
      if (openPackageEntries.has(specifier.text)) return;
      const valueNames = packageValueNames[specifier.text];
      if (valueNames) {
        if (typeOnly) return;
        const forbidden = names?.find(name => !name.isTypeOnly && !valueNames.includes((name.propertyName ?? name.name).text));
        if (names?.length && !forbidden) return;
        reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} is outside this entry's value allow-list. Amounts come from the host.`
          : 'This entry requires named value imports or named re-exports.';
        alternatives += `. From ${specifier.text}, use allow-listed value names or type-only imports`;
      } else {
        reason = 'This package entry is outside the browser-safe list (audited Platform contracts, '
          + 'account-support/read-contracts, pricing/browser, commerce, marketing, operations and storefront, UI entries, and Core bundle).';
      }
    } else if (/^(?:\.{1,2}\/|@starter\/)/u.test(specifier.text)) {
      const target = specifier.text.startsWith('@starter/')
        ? specifier.text.slice('@starter/'.length) : posix.join(posix.dirname(file), specifier.text);
      const module = target.replace(browserModuleExtension, '');
      const types = sharedTypeNames.get(module);
      const values = sharedValueNames.get(module);
      if (shared.includes(module) || owned.includes(module)) return;
      if (!specifier.text.startsWith('@starter/') && target.startsWith('owned/client/')) {
        const path = target.split(/[?#]/u, 1)[0]!;
        const directories = path.slice('owned/client/'.length).split('/').slice(0, -1);
        if (toolingModule.test(path.replace(browserModuleExtension, ''))) reason = 'Keep test, spec and config modules out of browser imports.';
        else if (directories.some(directory => directory.startsWith('.') || ownedClientExcludedDirectories.includes(directory))) {
          reason = 'Keep excluded build, dependency and hidden directories out of browser imports.';
        } else if (/\.[^/.]+$/u.test(path) && !browserModuleExtension.test(path) && !browserAssetExtension.test(path)
          && (hasFile?.(path) || !browserModuleExtensions.some(extension => hasFile?.(path + extension) || hasFile?.(`${path}/index${extension}`)))) {
          reason = 'Use a JavaScript or TypeScript browser module, or a supported static asset.';
        } else return;
      } else if (types) {
        if (typeOnly && names?.length && names.every(name => types.includes((name.propertyName ?? name.name).text))) return;
        reason = `Use a named import type or export type for ${types.join(', ')}.`;
      } else if (values) {
        const forbidden = names?.find(name => !typeOnly && !name.isTypeOnly && !values.includes((name.propertyName ?? name.name).text));
        if (names?.length && !forbidden) return;
        const name = posix.basename(module);
        reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} is outside the ${name} allow-list. Amounts come from the host.`
          : `Use named imports or named re-exports for the allowed ${name} exports.`;
      } else reason = 'This application file is outside the owned client import surface.';
    } else {
      // The client chooses its own framework and browser dependencies. Use relative paths for application modules.
      if (/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/u.test(specifier.text)
        && !specifier.text.split('/').some(part => part === '.' || part === '..')) return;
      reason = 'Use a relative application path or a browser package entry.';
    }
    const literal = specifier && ts.isStringLiteralLike(specifier) ? specifier.text : 'computed module';
    const { fix, recheck } = ownedClientImportGuidance;
    const message = `${ownedClientImportRefusalCode}\nObserved: Import ${literal}.\nCause: ${reason}\nFix: ${fix} Allowed: ${alternatives}.\nRecheck: ${recheck}`;
    violations.push({ start: node.getStart(source), end: node.getEnd(), message });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      check(node, node.moduleSpecifier, !clause?.name && bindings && ts.isNamedImports(bindings) ? bindings.elements : undefined, clause?.isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      check(node, node.moduleSpecifier, node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined, node.isTypeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      check(node, node.moduleReference.expression, undefined, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      check(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, undefined, true);
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword
      && !isInspectableImportMeta(node)) {
      check(node, undefined);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')
        || (ts.isPropertyAccessExpression(callee) && callee.expression.getText(source) === 'module' && callee.name.text === 'require')) {
        check(node, node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}
