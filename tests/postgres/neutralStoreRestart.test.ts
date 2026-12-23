/** `./lifecycle up` runs the demonstration seed again. It must keep what an operator changed and refuse what somebody altered by hand. */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from '@openlup/platform/pricing';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createPostgresSessionStore } from '../../examples/neutral-store/host/sessions.ts';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { buildDemoSeed } from '../../examples/neutral-store/owned/demo-seed.ts';
import { selectConfiguration } from '../../examples/neutral-store/owned/store.config.ts';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const config = structuredClone(selectConfiguration()), principalId = randomUUID();
const seed = buildDemoSeed(config), seeded = seed.prices.find(row => row.mode === 'one_time')!;
let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string;
const start = () => applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
  stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }),
  close: async () => {} });

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Restart proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-restart-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Restart PostgreSQL unavailable');
  // One connection keeps the seed's transaction on one session.
  owner = new Pool({ connectionString: container.connectionString, max: 1 });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtimeUrl = url.toString(); runtime = new Pool({ connectionString: runtimeUrl });
  await start();
  await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'operator@example.test')", [principalId]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [principalId]);
}, postgresSetupTimeoutMs);
afterAll(async () => { await closePostgres(container, [owner, migration, runtime].filter(Boolean)); }, postgresTeardownTimeoutMs);

const prices = async () => (await owner.query('SELECT to_jsonb(e) AS row FROM public.price_entries e ORDER BY id')).rows.map(entry => entry.row);

async function changePrice(expected: { entryId: string; unitPriceMinor: number }, unitPriceMinor: number) {
  const db = await owner.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE authenticated');
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: principalId, role: 'authenticated' })]);
    const answer = await createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db),
      authorizeOperator: async () => ({ actorId: principalId }) }).apply({ schemaVersion: 1, commandKey: randomUUID(),
      variantId: seeded.variant_id, priceListId: seeded.price_list_id, mode: 'one_time', minQty: 1, amountKind: 'gross',
      unitPriceMinor, expected }, undefined);
    if (answer.outcome !== 'committed') throw new Error(JSON.stringify(answer));
    await db.query('COMMIT');
    return { entryId: answer.receipt.current.entryId, unitPriceMinor };
  } catch (error) { await db.query('ROLLBACK'); throw error; }
  finally { db.release(); }
}

it('a restart keeps every price that an operator changed and never restores the seeded one', async () => {
  const original = { entryId: seeded.id, unitPriceMinor: seeded.unit_price_minor };
  const second = await changePrice(original, seeded.unit_price_minor + 100);
  const changed = await prices();
  await start();
  expect(await prices()).toEqual(changed);
  // Going back to the seeded amount is a third row, not the seeded row again.
  const third = await changePrice(second, seeded.unit_price_minor);
  expect(third.entryId).not.toBe(seeded.id);
  const returned = await prices();
  await start();
  expect(await prices()).toEqual(returned);
  expect(returned.filter(row => row.variant_id === seeded.variant_id && row.active).map(row => row.id)).toEqual([third.entryId]);

  for (const [id, change] of [
    [seeded.id, 'unit_price_minor=unit_price_minor+1'], [seeded.id, "valid_to=valid_to-interval '1 microsecond'"],
    [second.entryId, 'unit_price_minor=unit_price_minor+1'], [third.entryId, 'unit_price_minor=unit_price_minor+1'],
    [seeded.id, 'active=true,valid_to=NULL'], [second.entryId, 'active=true,valid_to=NULL'], [third.entryId, 'active=false'], [third.entryId, 'active=false,valid_to=now(),updated_at=now()'],
  ] as const) {
    const before = (await owner.query('SELECT * FROM public.price_entries WHERE id=$1', [id])).rows[0];
    await owner.query(`UPDATE public.price_entries SET ${change} WHERE id=$1`, [id]);
    await expect(start(), change).rejects.toThrow('starter_price_seed_conflict');
    await owner.query(`UPDATE public.price_entries e SET (unit_price_minor,active)=($2,$3) WHERE id=$1`, [id, before.unit_price_minor, before.active]);
    await owner.query(`UPDATE public.price_entries e SET valid_to=(o.row->>'valid_to')::timestamptz,updated_at=(o.row->>'updated_at')::timestamptz
      FROM (SELECT $2::jsonb AS row) o WHERE id=$1`, [id, JSON.stringify(returned.find(row => row.id === id))]);
  }
  // Moving the end of a row together with the start of the next keeps the chain closed. For the last pair, only the
  // start recorded for the current price shows it: no later receipt names that price as the previous one.
  const moved = async (interval: string) => {
    await owner.query("UPDATE public.price_entries SET valid_to=valid_to+$2::interval,updated_at=updated_at+$2::interval WHERE id=$1", [second.entryId, interval]);
    await owner.query('UPDATE public.price_entries SET valid_from=valid_from+$2::interval WHERE id=$1', [third.entryId, interval]);
  };
  await moved('-1 microsecond');
  await expect(start()).rejects.toThrow('starter_price_seed_conflict');
  await moved('1 microsecond');
  await start();
  expect(await prices()).toEqual(returned);
}, 60_000);

it('a seeded price that was closed without an operator command stops the restart', async () => {
  const other = seed.prices.find(row => row.mode === 'one_time' && row.variant_id !== seeded.variant_id)!;
  const before = (await prices()).find(row => row.id === other.id);
  await owner.query('UPDATE public.price_entries SET active=false,valid_to=now(),updated_at=now() WHERE id=$1', [other.id]);
  await expect(start()).rejects.toThrow('starter_price_seed_conflict');
  await owner.query('UPDATE public.price_entries SET active=true,valid_to=NULL,updated_at=$2 WHERE id=$1', [other.id, before.updated_at]);
  await start();
});

it('a restart keeps the stock that an operator counted', async () => {
  const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(config, 4319), config);
  try {
    const { accessToken } = await createPostgresSessionStore(owner, false).issuer('operator').issue({ principalId, email: 'operator@example.test', role: 'admin' });
    const sku = config.offer.products[0]!.sku;
    expect(await bindings.actions['operator.stockCount']!({ sku, quantity: 3 }, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } })).toMatchObject({ ok: true });
    // The panel lists an installed product for a price change through its variant.
    expect(await bindings.actions['operator.catalogStockList']!({}, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } })).toMatchObject({ ok: true,
      value: { items: expect.arrayContaining([expect.objectContaining({ sku, availableQuantity: 3, variantId: seed.skus.find(row => row.sku === sku)!.id })]) } });
    await owner.query(`INSERT INTO public.catalog_skus(product_id,sku,title,status) SELECT product_id,'RESTART-DRAFT','Draft','draft'
      FROM public.catalog_skus WHERE sku=$1`, [sku]);
    const answer = await bindings.actions['operator.catalogStockList']!({ includeSku: 'RESTART-DRAFT' }, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } }) as { value: { items: { sku: string }[] } };
    const draft = answer.value.items.find(row => row.sku === 'RESTART-DRAFT');
    expect(draft).toBeDefined();
    expect(draft).not.toHaveProperty('variantId');
    await start();
    expect((await owner.query('SELECT for_sale_quantity::int AS quantity FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2',
      [`starter-demo:${config.id}`, sku])).rows).toEqual([{ quantity: 3 }]);
  } finally { await bindings.close(); }
});
