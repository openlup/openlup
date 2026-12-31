import type { OperationValue } from './operation-types.ts';
import { starterDiagnostic } from './refusals.ts';
import type { SubscriptionCommandAdmission, SubscriptionLifecycleMessagePolicy, SubscriptionLifecycleTerms } from '@openlup/platform/subscriptions/read-contracts';
import { assertChoice, type Choice } from './policy.ts';
import { assertLocaleCopy, supportedLocales, configuredLocales, isPolish, type Locale, type LocaleCopy } from './locales.ts';

export interface RenewalNoticeText {
  upcoming?: { shipping: string; cutoff: string; prior: string; cadence: string; estimated: string; changed: string; expired: string };
  paid: { subject: string; order: string; item: string; quantity: string; subtotal: string; discount: string; total: string };
  payment_failed: string; payment_expired: string; payment_recovery: string; payment_recovered: string;
  changes?: { address: string; parcel: string; pack: string; skip: string; slide: string; reactivated: string; pauseEnd: string;
    paused: string; payment: string; waiting: string; resumed: string; cycle: string; effective: string; changed: string };
  lifecycle: string; active: string; amount: string; retry: string; charge: string;
  repair: string; expires: string; unknown: string; address: string; addressApplied: string; addressNextParcel: string; status: string; minorUnits: string; cause: string;
  needsConfirmation: string; cannotRecur: string; methodDead: string; methodDataInvalid: string; methodMissing: string;
}

/** Non-secret application values; the installer and host consume this same input. */
export interface RenewalConfig {
  subscriptionCare: SubscriptionCareConfig;
  enabled: boolean;
  retryBackoffHours: number[];
  /** Hours after its planned date in which a retry may still be charged by a payment provider. The default is 72. */
  retryMaxAgeHours?: number;
  /** True only with an independently authorized, exclusive test payment and tax owner. */
  usSaleRetry?: boolean;
  population: string;
  cadenceSeconds: number;
  batchLimit: number;
  leaseSeconds: number;
  sandbox: { initial: 'succeeded' | 'declined' | 'ambiguous'; retry: 'succeeded' | 'declined' | 'ambiguous' };
  recovery: { activeGraceSeconds: number; exhaustedTtlSeconds: number };
  notices: { locale: Locale; countryLocales?: Record<string, Locale>; copy: LocaleCopy<RenewalNoticeText> };
}

export const retryMaxAgeHours = (config: Pick<RenewalConfig, 'retryMaxAgeHours'>) => config.retryMaxAgeHours ?? 72;

export function assertRenewalConfig(config: RenewalConfig, locales: readonly Locale[] = configuredLocales): void {
  if (!config || !Array.isArray(config.retryBackoffHours) || config.retryBackoffHours.some(value => !Number.isInteger(value) || value < 1 || value > 2147483647) || typeof config.enabled !== 'boolean' || typeof config.population !== 'string'
    || !/^[a-zA-Z0-9:-]{1,100}$/.test(config.population)
    || [config.cadenceSeconds, config.leaseSeconds, config.recovery?.activeGraceSeconds,
      config.recovery?.exhaustedTtlSeconds].some(value => !Number.isSafeInteger(value) || value < 1 || value > 2147483647)
    || config.leaseSeconds < 60 || config.leaseSeconds > 3600
    || !Number.isInteger(retryMaxAgeHours(config)) || retryMaxAgeHours(config) < 1 || retryMaxAgeHours(config) > 8760
    || !Number.isSafeInteger(config.batchLimit) || config.batchLimit < 1 || config.batchLimit > 100
    || !['succeeded', 'declined', 'ambiguous'].includes(config.sandbox?.initial)
    || !['succeeded', 'declined', 'ambiguous'].includes(config.sandbox?.retry)
    || !supportedLocales.includes(config.notices?.locale)
    || Object.entries(config.notices.countryLocales ?? {}).some(([country, locale]) => !/^[A-Z]{2}$/.test(country) || !supportedLocales.includes(locale))) {
    throw starterDiagnostic('starter_renewal_configuration_invalid');
  }
  const copyKeys: (keyof RenewalNoticeText)[] = ['payment_failed', 'payment_expired', 'payment_recovery', 'payment_recovered',
    'lifecycle', 'active', 'amount', 'retry', 'charge', 'repair', 'expires', 'unknown', 'address', 'addressApplied', 'addressNextParcel',
    'status', 'minorUnits', 'cause', 'needsConfirmation', 'cannotRecur', 'methodDead', 'methodDataInvalid', 'methodMissing'];
  const paidKeys: (keyof RenewalNoticeText['paid'])[] = ['subject', 'order', 'item', 'quantity', 'subtotal', 'discount', 'total'];
  assertLocaleCopy(config.notices.copy, locales, 'renewal.notices.copy', [...copyKeys, ...paidKeys.map(key => `paid.${key}`)]);
  const changeKeys: (keyof NonNullable<RenewalNoticeText['changes']>)[] = ['address', 'parcel', 'pack', 'skip', 'slide',
    'reactivated', 'pauseEnd', 'paused', 'payment', 'waiting', 'resumed', 'cycle', 'effective', 'changed'];
  assertLocaleCopy(config.notices.copy, locales.filter(locale => config.notices.copy[locale].changes !== undefined),
    'renewal.notices.copy', changeKeys.map(key => `changes.${key}`));
  if (config.retryBackoffHours.length !== 3) throw starterDiagnostic('starter_database_retry_budget');
  assertSubscriptionCare(config.subscriptionCare);
}

export interface SubscriptionCareConfig {
  enabled: boolean;
  batchLimit: number;
  leaseSeconds: number;
  recovered: Required<NonNullable<SubscriptionLifecycleMessagePolicy['recovered']>>;
  terms: SubscriptionLifecycleTerms;
  retentionReasons: readonly string[];
  retention: { offerByReason: Readonly<Record<string, SaveOfferKind>>; defaultOffer: SaveOfferKind;
    offerPresentation?: 'ask_permission_first' | 'off';
    /** Pause choice preselected in the cancellation save offer; defaults to pausePresets.default. */
    pausePreset?: PausePreset };
  actions: Record<'active' | 'paused' | 'cancelled' | 'whilePaymentBlocked' | 'whilePaymentExpired', readonly CareAction[]>;
  pausePresets: Choice<PausePreset>;
  rescheduleOfferDays: number;
  dispatch: Required<NonNullable<SubscriptionLifecycleMessagePolicy['dispatch']>>;
  notices: Required<NonNullable<SubscriptionLifecycleMessagePolicy['notices']>>;
}
export function assertSubscriptionCare(config: SubscriptionCareConfig): void {
  const positive = (value: number) => Number.isInteger(value) && value > 0 && value <= 2147483647;
  if (!config || typeof config.enabled !== 'boolean' || !positive(config.batchLimit) || config.batchLimit > 100
    || !positive(config.leaseSeconds) || config.leaseSeconds < 60 || config.leaseSeconds > 3600
    || !positive(config.rescheduleOfferDays) || !config.recovered || !positive(config.recovered.windowSeconds) || !config.terms || !config.dispatch || !config.notices
    || [...Object.values(config.terms), ...Object.values(config.dispatch), ...Object.values(config.notices)].some(value => !positive(value))
    || config.terms.slideMinDays > config.terms.slideMaxDays
    || config.notices.renewalMinSeconds > config.notices.renewalMaxSeconds
    || config.notices.atRiskMinDays > config.notices.atRiskMaxDays
    || !config.retentionReasons?.length || config.retentionReasons.some(value => !/^[a-z][a-z0-9_]{0,119}$/.test(value))) {
    throw starterDiagnostic('starter_subscription_care_configuration_invalid');
  }
  const keys = ['active', 'paused', 'cancelled', 'whilePaymentBlocked', 'whilePaymentExpired'] as const;
  if (!config.actions || Object.keys(config.actions).some(key => !keys.some(known => known === key))
    || keys.some(key => !Array.isArray(config.actions[key]) || new Set(config.actions[key]).size !== config.actions[key].length
      || config.actions[key].some(action => !careActions.includes(action)))) {
    throw starterDiagnostic('starter_subscription_actions_invalid');
  }
  assertChoice(config.pausePresets, pausePresetVocabulary, 'starter_pause_presets_invalid');
}

export interface PortalSubscription {
  subscriptionId: string; status: string; nextCycleAt: string | null; editCutoffAt: string | null;
  careRevision?: string | undefined; cadenceDays?: number | undefined;
  review?: NonNullable<OperationValue<'account.read'>['renewal']>['subscriptions'][number]['review'];
  cardBinding?: NonNullable<OperationValue<'account.read'>['renewal']>['subscriptions'][number]['cardBinding'];
  nextCharge?: NonNullable<OperationValue<'account.read'>['renewal']>['subscriptions'][number]['nextCharge'];
  saveOfferGeneration?: string | null;
  blocker: string | null; action: { blockedReason?: string; nextRetryAt?: string | null } | null;
  payment: { healthState?: string; unattendedChargeAuthorizedAt?: string | null } | null;
  pause: { pausePreset?: string; pauseEndsAt?: string | null } | null;
  winback: { status?: string; refusal?: string | null; delivery_reference?: string | null } | null;
}
export const careActions = ['skip', 'slide', 'pause', 'resume', 'cancel', 'order_now', 'reactivate'] as const;
export type CareAction = typeof careActions[number];
const pausePresetVocabulary = ['2_weeks', '1_month', '2_months', 'indefinite'] as const;
export type PausePreset = typeof pausePresetVocabulary[number];
type NativePausePreset = Exclude<PausePreset, '2_months'>;
/** @experimental Filter options for the native save-offer acceptor. */
export function nativePauseChoices(config: SubscriptionCareConfig) {
  const allowed = config.pausePresets.allowed.filter((preset): preset is NativePausePreset => preset !== '2_months');
  const preferred = config.pausePresets.default;
  return { allowed, default: preferred === '2_months' ? allowed[0] : preferred };
}
function carePolicyRefusal(config: SubscriptionCareConfig, status: string, paymentBlocker: string | null, action: string): string | null {
  const actions = Object.hasOwn(config.actions, status) ? config.actions[status as keyof typeof config.actions] : [];
  if (!actions.some(allowed => allowed === action)) return 'action_disabled';
  if (paymentBlocker === 'payment_blocked' && !config.actions.whilePaymentBlocked.some(allowed => allowed === action)) return 'payment_blocked';
  if (paymentBlocker === 'payment_expired' && !config.actions.whilePaymentExpired.some(allowed => allowed === action)) return 'payment_expired';
  return null;
}
export const pauseOffered = (config: SubscriptionCareConfig) => config.actions.active.includes('pause') && config.actions.paused.includes('resume');
/** What the customer can do about a declined delivery with tax on top. The mail and the account say the same.
 * Only a refusal that passes with time leaves the card usable. Nobody but the customer can settle or end it. */
export function declinedRenewalAdvice(locale: Locale, sameCard: boolean): string[] {
  return isPolish(locale) ? [
    'Ta dostawa nie zostanie wysłana i nie pobrano za nią pieniędzy. Płatność nie zostanie ponowiona automatycznie, a kolejne dostawy czekają na Twoją decyzję.',
    sameCard ? 'Wstrzymaj subskrypcję na swoim koncie. Za pierwszą dostawę po przerwie zapłacisz tą samą kartą. Możesz też anulować subskrypcję.'
      : 'Ta karta może zostać ponownie odrzucona. ' + newOrderAdvice(locale),
  ] : [
    'This delivery is not sent, and you were not charged for it. No automatic retry follows, and later deliveries wait for your decision.',
    sameCard ? 'Pause the subscription in your account. The next delivery after the pause is charged to the same card. You can also cancel the subscription.'
      : 'This card may be declined again. ' + newOrderAdvice(locale),
  ];
}
/** Shared owned-data admission. The port calls this only after completed replay. */
export function admitCareCommand(config: SubscriptionCareConfig, facts: Parameters<SubscriptionCommandAdmission>[0]): void {
  const action = facts.action === 'set_pause_resume_date' ? 'resume' : facts.action;
  if (carePolicyRefusal(config, facts.subscriptionStatus, facts.paymentBlocker, action)) throw new Error('starter_subscription_action_not_admitted');
  if (facts.action === 'pause' && !config.pausePresets.allowed.some(preset => preset === facts.pausePreset)) throw new Error('starter_pause_preset_not_admitted');
}
/** UI availability mirrors the lifecycle rail; the server still authorizes every command. */
export function careAvailability(row: PortalSubscription, action: CareAction, config: SubscriptionCareConfig, now = Date.now()): string | null {
  if (action === 'reactivate') {
    if (row.status !== 'cancelled') return 'not_active';
    return carePolicyRefusal(config, row.status, row.action?.blockedReason ?? null, action)
      ?? (row.payment?.healthState !== 'healthy' ? 'missing_payment_method' : null);
  }
  if (action === 'resume' && row.status !== 'paused') return 'not_active';
  if (action !== 'resume' && row.status !== 'active' && !(action === 'cancel' && row.status === 'paused')) return 'not_active';
  const blocked = row.action?.blockedReason;
  const policyRefusal = carePolicyRefusal(config, row.status, blocked ?? null, action);
  if (policyRefusal) return policyRefusal;
  if (action === 'resume' && row.payment?.healthState !== 'healthy') return 'missing_payment_method';
  if (!['skip', 'slide', 'order_now'].includes(action)) return null;
  if (row.blocker) return row.blocker;
  if (row.payment?.healthState !== 'healthy') return 'missing_payment_method';
  if (!row.nextCycleAt || row.editCutoffAt && Date.parse(row.editCutoffAt) <= now) return 'edit_window_closed';
  return null;
}
/** What works in every store when a card is refused for good. Replacing the card needs an adapter that the store writes itself. */
export const newOrderAdvice = (locale: Locale) => isPolish(locale)
  ? 'Anuluj subskrypcję na swoim koncie i złóż nowe zamówienie z inną kartą. Obowiązuje w nim cena z dnia zakupu.'
  : 'Cancel the subscription in your account and place a new order with another card. The new order has the price of that day.';
export type SaveOfferKind = 'skip' | 'reschedule' | 'pause';
export function assertRetention(config: SubscriptionCareConfig): void {
  const policy = config.retention;
  if (policy?.offerPresentation !== undefined && !['ask_permission_first', 'off'].includes(policy.offerPresentation)) {
    const code = 'starter_retention_configuration_invalid';
    const path = 'renewal.subscriptionCare.retention.offerPresentation';
    const fix = `Set ${path} to ask_permission_first or off, or omit it for ask_permission_first.`;
    throw starterDiagnostic(code, new Error(`${code}: ${fix}`), { path, fix });
  }
  const kinds: readonly SaveOfferKind[] = ['skip', 'reschedule', 'pause'];
  if (!policy || !policy.offerByReason || typeof policy.offerByReason !== 'object' || Array.isArray(policy.offerByReason)
    || !kinds.includes(policy.defaultOffer) || Object.entries(policy.offerByReason).some(([reason, kind]) =>
      !config.retentionReasons.includes(reason) || !kinds.includes(kind))
    || policy.pausePreset !== undefined && !config.pausePresets?.allowed.includes(policy.pausePreset)) {
    throw starterDiagnostic('starter_retention_configuration_invalid');
  }
}
export function saveOfferKind(reason: string, config: SubscriptionCareConfig): SaveOfferKind {
  return Object.hasOwn(config.retention.offerByReason, reason) ? config.retention.offerByReason[reason]! : config.retention.defaultOffer;
}
/** Freeze this once when opening the offer: visible date and submitted target stay identical. */
export function saveRescheduleTarget(nextCycleAt: string | null, config: SubscriptionCareConfig, now = new Date()): string {
  const day = 86400000, lower = now.getTime() + config.terms.slideMinDays * day;
  const upper = now.getTime() + config.terms.slideMaxDays * day;
  const current = nextCycleAt ? Date.parse(nextCycleAt) : NaN;
  const target = (Number.isFinite(current) ? current : lower) + config.rescheduleOfferDays * day;
  const date = new Date(Math.min(Math.max(target, lower), upper));
  date.setHours(12, 0, 0, 0);
  return date.toISOString();
}
