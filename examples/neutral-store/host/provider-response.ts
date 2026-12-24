export type Read<T> = (value: unknown) => T;

export function field<T>(value: unknown, key: string, decode: Read<T>): T {
  const descriptor = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.getOwnPropertyDescriptor(value, key) : undefined;
  return decode(descriptor?.value);
}

export const literal = <const T extends string | number | null>(...choices: readonly T[]): Read<T | undefined> =>
  value => choices.find(choice => choice === value);
export const flag: Read<boolean | undefined> = value => value === true || value === false ? value : undefined;
export const integer: Read<number | undefined> = value =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
export const text: Read<string | undefined> = value =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 ? value : undefined;
export const reference = (prefix: string): Read<string | undefined> => value =>
  typeof value === 'string' && value.startsWith(prefix + '_') && /^[A-Za-z0-9_]{4,128}$/u.test(value) ? value : undefined;
const nullable = <T>(read: Read<T>): Read<T | null> => value => value === null ? null : read(value);
const array = <T>(read: Read<T>): Read<T[] | undefined> => value => Array.isArray(value) ? value.map(read) : undefined;

const status = literal('requires_payment_method', 'requires_confirmation', 'requires_action', 'processing',
  'requires_capture', 'canceled', 'succeeded');
export const declineCode = literal('authentication_required', 'card_declined', 'payment_intent_unexpected_state');
// Only fine codes with a neutral mapping in the payment adapter can cross the execution boundary.
export const issuerDecline = literal(
  'approve_with_id', 'authentication_required', 'card_not_supported', 'card_velocity_exceeded', 'currency_not_supported',
  'debit_not_authorized', 'payment_intent_action_required', 'payment_intent_authentication_failure', 'payment_intent_mandate_invalid',
  'expired_card', 'fraudulent', 'highest_risk_level', 'incorrect_address', 'incorrect_cvc', 'incorrect_number',
  'incorrect_zip', 'insufficient_funds', 'invalid_account', 'invalid_amount', 'invalid_cvc', 'invalid_expiry_month',
  'invalid_expiry_year', 'invalid_number', 'issuer_not_available', 'lost_card', 'merchant_blacklist',
  'new_account_information_available', 'pickup_card', 'pin_try_exceeded', 'processing_error', 'reenter_transaction',
  'restricted_card', 'revocation_of_all_authorizations', 'revocation_of_authorization', 'stolen_card',
  'stop_payment_order', 'transaction_not_allowed', 'try_again_later', 'withdrawal_count_limit_exceeded',
);
const currency = literal('usd');
const qualification = (value: unknown) => field(value, 'qualification', text);

export const readAccount = (value: unknown) => ({
  kind: field(value, 'object', literal('account')), ref: field(value, 'id', reference('acct')),
});
export const readBalance = (value: unknown) => ({
  kind: field(value, 'object', literal('balance')), live: field(value, 'livemode', flag),
});
export const httpStatus: Read<number | undefined> = value => {
  const code = integer(value);
  return code !== undefined && code >= 100 && code <= 599 ? code : undefined;
};
export const readHttpResponse = (value: unknown) => field(value, 'statusCode', httpStatus);

export const readProviderError = (value: unknown) => ({
  httpCode: field(value, 'statusCode', httpStatus),
  code: field(value, 'code', literal('resource_missing', 'tax_calculation_expired', 'reference_already_exists', 'customer_tax_location_invalid',
    'authentication_required', 'card_declined', 'payment_intent_unexpected_state', 'charge_already_refunded', 'charge_disputed', 'refund_disputed_payment', 'amount_too_large')),
  parameter: field(value, 'param', literal('tax_date', 'posted_at')),
  rawKind: field(value, 'rawType', literal('idempotency_error', 'card_error')),
});

export const readCustomer = (value: unknown) => ({
  ref: field(value, 'id', reference('cus')), live: field(value, 'livemode', flag), tag: field(value, 'metadata', qualification),
});

export const readCharge = (value: unknown) => ({
  ref: field(value, 'id', reference('ch')), live: field(value, 'livemode', flag),
  intentRef: field(value, 'payment_intent', reference('pi')), currency: field(value, 'currency', currency),
  didCapture: field(value, 'captured', flag), capturedMinor: field(value, 'amount_captured', integer),
  createdAt: field(value, 'created', integer),
  captureBefore: field(value, 'payment_method_details', details => field(details, 'card', card => field(card, 'capture_before', integer))),
});

export const readIntent = (value: unknown) => ({
  ref: field(value, 'id', reference('pi')), live: field(value, 'livemode', flag), tag: field(value, 'metadata', qualification),
  state: field(value, 'status', status), currency: field(value, 'currency', currency),
  captureMethod: field(value, 'capture_method', literal('manual')),
  authorizedMinor: field(value, 'amount', integer), receivedMinor: field(value, 'amount_received', integer),
  capturableMinor: field(value, 'amount_capturable', integer),
  decline: field(value, 'last_payment_error', error => field(error, 'code', declineCode)),
  charge: field(value, 'latest_charge', nullable(readCharge)),
  unexpandedChargeRef: field(value, 'latest_charge', reference('ch')),
  customerRef: field(value, 'customer', reference('cus')), methodRef: field(value, 'payment_method', reference('pm')),
  futureUsage: field(value, 'setup_future_usage', literal('off_session')),
  challengeUrl: field(value, 'next_action', action => field(action, 'redirect_to_url', redirect => field(redirect, 'url', text))),
});

export const readPage = <T>(value: unknown, read: Read<T>) => ({
  more: field(value, 'has_more', flag), path: field(value, 'url', text), rows: field(value, 'data', array(read)),
});
