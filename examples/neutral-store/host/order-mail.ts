import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { StoreConfig } from '../shared/config.ts';
import { isPolish, resolveLocale } from '../shared/locales.ts';
import type { StoreEmailDelivery } from './email-delivery.ts';
import type { PrivateCapture } from './private-capture.ts';

export function signedBody(config: StoreConfig, body: string) {
  return [body, '', config.brand.name, ...(config.supportEmail ? [config.supportEmail] : [])].join('\n');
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
      const body = signedBody(config, [subject, code, (pl ? 'Ważny do ' : 'Valid until ') + message.expiresAt].join('\n'));
      const result = await delivery.send({ messageKey: 'identity:' + randomUUID(), recipient: message.email,
        templateReference: `template:${actor}-sign-in:${locale}`, subject, body }, async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await appendFile(resolve(directory, 'identity.jsonl'), JSON.stringify(message) + '\n', { mode: 0o600 });
      });
      return result.state === 'accepted' || result.state === 'captured';
    },
  };
}

// Replacement orders keep their own settlement and bearer. Only the contact follows the recovery root.
export const contactOrder = `JOIN public.commerce_orders root ON root.id=COALESCE(o.recovery_root_order_id,o.id)
  AND root.client_id=o.client_id AND root.recovery_root_order_id IS NULL`;

/** A recovery link may never move to a new profile email. Reuse the private checkout record. */
export async function checkoutContact(capture: PrivateCapture, orderId: string, email: string) {
  const original = await capture.read('checkout-recovery:' + orderId);
  if (original === null) return null;
  if (typeof original !== 'object' || Array.isArray(original) || original.kind !== 'checkout-recovery'
    || original.orderRef !== orderId || original.email !== email.trim().toLowerCase()) {
    throw new Error('starter_checkout_mail_identity_changed');
  }
  return original;
}
