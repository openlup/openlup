import type { InstallConnection } from './install.ts';

/** Run on the separate host database as table owner, never on a request. */
export async function installAccountCart(db: InstallConnection): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS public.starter_account_carts (
    configuration text NOT NULL,
    customer_id uuid NOT NULL,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    selection jsonb,
    expires_at timestamptz,
    PRIMARY KEY (configuration, customer_id),
    CHECK ((selection IS NULL) = (expires_at IS NULL))
  )`);
}
