import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { operationTypes } from '../shared/operation-types.ts';
import type { ActionBinding } from './bindings.ts';
import type { SessionStore } from './sessions.ts';

const signedOut = { ok: false, code: 'customer_session_required' } as const;
const changed = { ok: false, code: 'starter_cart_conflict', status: 409 } as const;

/** A revision belongs to the account, while the review scope belongs to one login. */
export function composeAccountCart(pool: Pool, sessions: Pick<SessionStore, 'read'>): ActionBinding {
  return async (input, { actor, config, requestCookie }) => {
    const days = config.offer.savedCartDays;
    if (!days) return { ok: false, code: 'host_binding_required' };
    const { customerRef, principalRef, sessionToken } = actor;
    if (!customerRef || !principalRef || !sessionToken || !requestCookie) return signedOut;
    const owner = [config.id, customerRef];
    const scope = createHmac('sha256', sessionToken).update(JSON.stringify(['account.cart', ...owner])).digest('hex');
    const request = operationTypes['account.cart'].input.safeParse(input);
    if (!request.success) return { ok: false, code: 'starter_input_invalid', status: 400 };
    const command = request.data;
    if (command.scope !== undefined && command.scope !== scope) return signedOut;
    if (command.action === 'save' && (command.cart.configuration !== config.id
      || (command.cart.schemaVersion === 2 && config.offer.purchaseSelectionVersion !== 2))) {
      return { ok: false, code: 'cart_invalid' };
    }

    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      // Even absence has a revision. Two first readers see the same version,
      // and an old empty-cart write cannot reappear after expiry and recreation.
      if (command.action === 'read') await db.query(`INSERT INTO public.starter_account_carts (configuration, customer_id)
        VALUES ($1, $2) ON CONFLICT DO NOTHING`, owner);
      await db.query(`SELECT revision FROM public.starter_account_carts
        WHERE configuration = $1 AND customer_id = $2 FOR UPDATE`, owner);
      // A tab can sign out while waiting for the row. Check the live session
      // under the lock, and evaluate expiry on the database clock after waiting.
      const current = await Promise.resolve(sessions.read({ headers: { cookie: requestCookie } }));
      if (!current || current.token !== sessionToken || current.session.kind !== 'customer'
        || current.session.principalId !== principalRef) {
        await db.query('ROLLBACK');
        return signedOut;
      }
      if (command.action === 'save') {
        const updated = await db.query(`UPDATE public.starter_account_carts
          SET revision = gen_random_uuid(), selection = $4::jsonb,
              expires_at = clock_timestamp() + $5::integer * interval '24 hours'
          WHERE configuration = $1 AND customer_id = $2 AND revision = $3
            AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
        [...owner, command.revision, command.cart, days]);
        if (!updated.rowCount) {
          await db.query('ROLLBACK');
          return changed;
        }
      } else {
        await db.query(`UPDATE public.starter_account_carts SET revision = gen_random_uuid(), selection = NULL, expires_at = NULL
          WHERE configuration = $1 AND customer_id = $2 AND expires_at <= clock_timestamp()`, owner);
      }
      const { rows: [row] } = await db.query(`SELECT revision, selection, expires_at FROM public.starter_account_carts
        WHERE configuration = $1 AND customer_id = $2`, owner);
      const value = { scope, sessionExpiresAt: current.session.expiresAt, revision: row.revision,
        saved: row.selection === null ? null : { cart: row.selection, expiresAt: row.expires_at.toISOString() } };
      if (value.saved && value.saved.cart.configuration !== config.id) throw new Error('starter_saved_cart_invalid');
      await db.query('COMMIT');
      return { ok: true, value };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  };
}
