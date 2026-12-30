import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SqlExecutor } from '@openlup/core/readiness';
import type { PgQueryExecutor } from '@openlup/platform/data';
import type { PersonalDataContributor } from '@openlup/platform/identity';
import type { StoreConfig } from '../shared/config.ts';
import { isPolish, resolveLocale } from '../shared/locales.ts';
import { signMail } from '../shared/store-sign.ts';
import type { StoreEmailDelivery } from './email-delivery.ts';
import type { PrivateCapture } from './private-capture.ts';

export function signedBody(config: StoreConfig, body: string, locale: string) {
  return [signMail(config, body, locale), '', config.brand.name, ...(config.supportEmail ? [config.supportEmail] : [])].join('\n');
}

type IdentityMessage = { email: string; expiresAt: string } & (
  { token: string } | { code: string; kind: 'customer_otp' | 'operator_otp' }
);

/** Keep concurrent identity requests in their own language. Preserve the local challenge file format. */
export function identityMail(config: StoreConfig, delivery: StoreEmailDelivery, directory: string) {
  const language = new AsyncLocalStorage<unknown>();
  return {
    request: (locale: unknown, issue: () => Promise<void>) => language.run(locale, issue),
    async send(actor: 'customer' | 'operator', message: IdentityMessage, requested = language.getStore()) {
      const locale = resolveLocale(requested, config.market), pl = isPolish(locale);
      const subject = actor === 'operator'
        ? (pl ? 'Kod logowania operatora' : 'Operator sign-in code')
        : (pl ? 'Kod logowania' : 'Sign-in code');
      const code = 'token' in message ? message.token : message.code;
      const body = signedBody(config, [subject, code, (pl ? 'Ważny do ' : 'Valid until ') + message.expiresAt].join('\n'), locale);
      const result = await delivery.send({ messageKey: 'identity:' + randomUUID(), recipient: message.email,
        templateReference: `template:${actor}-sign-in:${locale}`, subject, body }, async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await appendFile(resolve(directory, 'identity.jsonl'), JSON.stringify(message) + '\n', { mode: 0o600 });
      });
      return result.state === 'accepted' || result.state === 'captured';
    },
    async recordNotIssued(actor: 'customer' | 'operator', email: string) {
      if (delivery.mode !== 'capture') return false;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await appendFile(resolve(directory, 'identity-events.jsonl'),
        JSON.stringify({ event: 'code_not_issued', actor, email, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
      return true;
    },
  };
}

// Replacement orders keep their own settlement and bearer. Only the contact follows the recovery root.
export const contactOrder = `JOIN public.commerce_orders root ON root.id=COALESCE(o.recovery_root_order_id,o.id)
  AND root.client_id=o.client_id AND root.recovery_root_order_id IS NULL`;
export const contactColumns = `root.id AS contact_id,root.metadata->'starterContact' AS contact,
  EXISTS(SELECT FROM public.identity_privacy_erasures e WHERE e.client_id=o.client_id) AS erased`;

const contactDigest = (orderId: string, email: string) =>
  createHash('sha256').update(`${orderId.toLowerCase()}:${email.trim().toLowerCase()}`).digest('hex');

/**
 * Keep the original contact with the order, so that it outlives the container. Call this in the transaction
 * that creates the order. A digest replaces the address, because order metadata is retained after an erasure.
 */
export async function recordOrderContact(db: SqlExecutor, orderKey: string,
  contact: { email: string; locale: string; origin: string }) {
  const order = (await db.query('SELECT order_id FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1', [orderKey])).rows[0];
  if (!order) throw new Error('starter_order_contact_unavailable');
  const orderId = String(order.order_id);
  await db.query(`UPDATE public.commerce_orders SET metadata=metadata||jsonb_build_object('starterContact',$2::jsonb)
    WHERE id=$1::uuid AND NOT metadata ? 'starterContact'`, [orderId, JSON.stringify({ version: 1,
    emailDigest: contactDigest(orderId, contact.email), locale: contact.locale, origin: contact.origin })]);
}

/** An erasure keeps the orders. It removes the contact from each of them. */
export function createOrderContactPrivacyContributor(): PersonalDataContributor<PgQueryExecutor> {
  const id = 'starter-checkout-contacts', version = 'starter.checkout-contacts.v1', resource = 'starter.checkout-contacts';
  const obligations = [{ owner: id, resource, disposition: 'erase' as const, reasonCode: 'PRIVATE_CHECKOUT_CONTACT', remote: false }];
  return { id, version, ownedResources: [resource], async prepareErasure() {},
    async export(db, subject) {
      const rows = subject.contactId ? (await db.query(`SELECT id,metadata#>>'{starterContact,locale}' AS locale,
        metadata#>>'{starterContact,origin}' AS origin FROM public.commerce_orders
        WHERE client_id=$1 AND metadata ? 'starterContact' ORDER BY id`, [subject.contactId])).rows : [];
      return { contributorId: id, version,
        data: rows.map(row => ({ orderRef: String(row.id), locale: String(row.locale), origin: String(row.origin) })),
        coverage: { complete: true, included: [resource], unavailable: [] }, obligations };
    },
    async assessErasure() { return { obligations }; },
    async eraseOrRetain(db, subject, assessment) {
      if (subject.contactId) await db.query(`UPDATE public.commerce_orders SET metadata=metadata-'starterContact'
        WHERE client_id=$1 AND metadata ? 'starterContact'`, [subject.contactId]);
      return { contributorId: id, version, obligations: assessment.obligations };
    },
  };
}

/** Whether a message kind carries an access link or bearer token. Declare each new kind here. */
export const orderMailAccess = {
  order_paid: 'none',
  order_cancelled: 'none',
  'commerce.shipment.dispatched': 'none',
  'commerce.shipment.delivered': 'none',
  'commerce.shipment.exception': 'none',
  'commerce.return.approved': 'none',
  'commerce.return.rejected': 'none',
  'commerce.return.received': 'none',
  'commerce.order.refund_processed': 'none',
  'accounting.document.available': 'none',
  checkout_recovery: 'link',
  checkout_expired: 'link',
  payment_failed: 'link',
  renewal_receipt: 'link',
} as const satisfies Record<string, 'none' | 'link'>;
export type OrderMailKind = keyof typeof orderMailAccess;

/** Outcomes of a mail with a payment link that may not go to the customer's present address. */
export const linkContactRefusals = {
  missing: 'starter_checkout_mail_contact_missing',
  changed: 'starter_checkout_mail_contact_changed',
} as const;
export type LinkContactRefusal = typeof linkContactRefusals[keyof typeof linkContactRefusals];
export interface CheckoutContact {
  locale?: unknown; origin?: unknown; channelKey?: unknown;
  /** Set when this address may not receive a payment link. */
  linkRefusal?: LinkContactRefusal;
}

/**
 * A link may never move to a new profile email. A linkless notice follows a corrected
 * address with the original language, unless the customer was erased. Pass a row with `contactColumns`.
 */
export async function checkoutContact(capture: PrivateCapture, order: Record<string, unknown>, email: string,
  kind: OrderMailKind): Promise<CheckoutContact> {
  if (order.erased !== false) throw new Error('starter_checkout_mail_identity_changed');
  const orderId = String(order.contact_id);
  if (order.contact) {
    const { locale, origin, emailDigest } = order.contact as Record<string, unknown>;
    return { locale, origin, channelKey: order.contact_channel,
      ...(emailDigest === contactDigest(orderId, email) ? {} : { linkRefusal: linkContactRefusals.changed }) };
  }
  // An order from an earlier release has only the private checkout record of its container.
  const original = await capture.read('checkout-recovery:' + orderId);
  if (original === null) return { linkRefusal: linkContactRefusals.missing };
  if (typeof original !== 'object' || Array.isArray(original) || original.kind !== 'checkout-recovery'
    || original.orderRef !== orderId
    || (original.email !== email.trim().toLowerCase() && orderMailAccess[kind] === 'link')) {
    throw new Error('starter_checkout_mail_identity_changed');
  }
  return original;
}

const readContactOrder = async (db: SqlExecutor, orderId: string) => (await db.query(`SELECT c.email,${contactColumns}
  FROM public.commerce_orders o ${contactOrder} JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1::uuid`, [orderId])).rows[0];

/** The address for a new price, or null when it may not be used. `record` answers for an order without a stored contact. */
export async function readContactAddress(db: SqlExecutor, orderId: string,
  record: (rootOrderId: string) => Promise<string | null>): Promise<string | null> {
  const order = await readContactOrder(db, orderId);
  if (!order || order.erased !== false) return null;
  if (!order.contact) return record(String(order.contact_id));
  const email = String(order.email).trim().toLowerCase();
  return (order.contact as Record<string, unknown>).emailDigest === contactDigest(String(order.contact_id), email) ? email : null;
}

/** Ask before a requested link is issued: issuing one can revoke the earlier links of the order. */
export async function mailedLinkRefusal(db: SqlExecutor, capture: PrivateCapture, orderId: string): Promise<LinkContactRefusal | undefined> {
  const order = await readContactOrder(db, orderId);
  // The owner of the link answers for an unknown order.
  if (!order) return undefined;
  try { return (await checkoutContact(capture, order, String(order.email), 'checkout_recovery')).linkRefusal; }
  catch (error) {
    if (error instanceof Error && error.message === 'starter_checkout_mail_identity_changed') return linkContactRefusals.changed;
    throw error;
  }
}
