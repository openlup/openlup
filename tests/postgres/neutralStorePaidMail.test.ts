import { mailHistory, sendCopy } from '../../examples/neutral-store/host/mail-history.ts';
import { reconcileStoreEmail, type ReadEmailStatus } from '../../examples/neutral-store/host/email-status.ts';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresDeliveryReconciliationPort, createGuardedEmailTransport, createInMemoryEmailTransport, createPostgresTransactionalDeliveryStore } from '@openlup/platform/communications';
import { createStoreEmailDelivery, emailBinding } from '../../examples/neutral-store/host/email-delivery.ts';
import { runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createOwnedTestEmailTransport } from '../../examples/neutral-store/owned/email-transport.ts';
import { createPaidMailHost } from '../../examples/neutral-store/host/paid-mail.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { createPaidMailArtifacts, paidMailKey } from '../../examples/neutral-store/host/paid-mail-artifact.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { assertRenewalConfig } from '../../examples/neutral-store/shared/renewal-config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { routes } from '../../examples/neutral-store/shared/routes.ts';
import type { PaidMailArtifactV1 } from '../../examples/neutral-store/host/paid-mail-artifact.ts';
import { createPostgresOutboxStore } from '@openlup/outbox/postgres';
import type { OwnedTestEmail } from '../../examples/neutral-store/host/email-delivery.ts';
import { closePostgres, dockerAvailable, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

// Only the owned value changes. The scheduled pass still loads the owned file itself.
const owned = vi.hoisted(() => ({ testEmailProvider: null as unknown }));
vi.mock('../../examples/neutral-store/owned/email-transport.ts', async original => ({ ...await original<object>(),
  get testEmailProvider() { return owned.testEmailProvider; } }));

let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool;
let runtimeUrl: string;
beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Paid message proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-paid-mail-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Paid message PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  const runner = createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration });
  await runner.apply();
  expect((await runner.status()).pending).toEqual([]);
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtimeUrl = url.toString(); runtime = new Pool({ connectionString: runtimeUrl });
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  await applyDemoSeed(config(), { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${config().id}`, readLocalInventoryStock: async () => [] }),
    close: async () => {} });
}, 60_000);
beforeEach(async () => {
  await owner.query('DELETE FROM public.outbox_events');
  await owner.query("DELETE FROM public.transactional_delivery_receipts WHERE idempotency_key LIKE 'store-email:%'");
});
afterAll(async () => { await closePostgres(container, [owner, migration, runtime].filter(Boolean)); }, postgresTeardownTimeoutMs);

it('claims through the installed restricted runtime without supplementary grants', async () => {
  expect((await runtime.query("SELECT current_user,(SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated")).rows[0])
    .toEqual({ current_user: 'starter_runtime', elevated: false });
  expect(await createPostgresOutboxStore(runtime).claimBatch({ eventTypes: ['commerce.order.paid.email'],
    knownEventTypes: [], batchSize: 1, visibilitySeconds: 300, maxAttempts: 8 })).toEqual([]);
});

const now = '2026-10-20T12:00:00.000Z';
async function fixture(status: 'paid' | 'pending_payment' | 'cancelled', currency = config().market.currency) {
  const clientId = randomUUID(), orderId = randomUUID(), email = `${clientId}@example.test`, market = config().market;
  await owner.query(`INSERT INTO public.clients(id,email,first_name,country,created_at,updated_at)
    VALUES($1,$2,'Example',$4,$3,$3)`, [clientId, email, now, market.country]);
  const metadata = { orderDraftSnapshot: { context: { mode: 'one_time' },
    totals: { subtotalGross: { amountMinor: 2400 }, discountTotalGross: { amountMinor: 400 } },
    lines: [{ title: 'Frozen item' }] } };
  const db = await owner.connect();
  try {
  await db.query('BEGIN');
  await db.query(`INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,metadata,created_at,updated_at)
    VALUES($1,$2,$5,2000,$3,$4,$4)`, [orderId, clientId, metadata, now, currency]);
  await db.query(`INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor,created_at,
    source_line_ordinal,catalog_unit_amount_minor,catalog_line_amount_minor,promotion_discount_allocated_minor,promotion_allocation_fingerprint)
    VALUES($1,1,2,1000,2000,$2,1,1200,2400,400,repeat('a',64))`, [orderId, now]);
  if (status !== 'pending_payment') await db.query(`UPDATE public.commerce_orders SET status=$2,
    paid_at=CASE WHEN $2='paid' THEN $3::timestamptz ELSE NULL END,updated_at=$3 WHERE id=$1`, [orderId, status, now]);
  await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  return { clientId, orderId, email };
}
/** What a purchase stores with its order. A fixture order without it may not receive a payment link. */
const originalContact = (f: { orderId: string; email: string }, locale = 'en', origin = 'http://127.0.0.1:4319') => ({ version: 1,
  emailDigest: createHash('sha256').update(f.orderId.toLowerCase() + ':' + f.email.trim().toLowerCase()).digest('hex'), locale, origin });
const keepContact = (f: { orderId: string; email: string }) => owner.query(
  "UPDATE public.commerce_orders SET metadata=metadata||jsonb_build_object('starterContact',$2::jsonb) WHERE id=$1", [f.orderId, originalContact(f)]);
async function local<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'starter-paid-mail-'));
  try { return await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const config = () => structuredClone(Object.values(configurations)[0]!);
async function lifecycle(directory: string, owned: StoreConfig) {
  const script = `import {runScheduledRenewal} from ${JSON.stringify(new URL('../../examples/neutral-store/host/scheduled-renewal.ts', import.meta.url).href)};
    import {readFileSync} from 'node:fs';
    const input=JSON.parse(readFileSync(0,'utf8'));
    process.stdout.write(JSON.stringify(await runScheduledRenewal(input.url,input.config)));`;
  return new Promise<{ output: string; result: { paidMail: { claimed: number; processed: number; released: number } } }>((done, fail) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new Error('paid_mail_lifecycle_timeout')); }, 15_000);
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', code => { clearTimeout(timer);
      if (code !== 0) fail(new Error(errors.includes('ERR_MODULE_NOT_FOUND')
        ? 'paid_mail_lifecycle_module_unavailable' : 'paid_mail_lifecycle_failed'));
      else done({ output: output + errors, result: JSON.parse(output) });
    });
    child.stdin.end(JSON.stringify({ url: runtimeUrl, config: owned }));
  });
}

// Local action cases completed within the file's 4.38 s total, including installation.
// Retain 10 s per action; the installation has its separate 60 s hook allowance.
it.each([
  ['XTS', '24,00\u00a0XTS', '4,00\u00a0XTS', '20,00\u00a0XTS'],
  ['JPY', '2400\u00a0JPY', '400\u00a0JPY', '2000\u00a0JPY'],
  ['KWD', '2,400\u00a0KWD', '0,400\u00a0KWD', '2,000\u00a0KWD'],
])('the lifecycle entry captures one %s paid receipt with owned locale, recipient and totals; replay is inert', async (currency, subtotal, discount, total) => {
  const f = await fixture('paid', currency), owned = config();
  owned.renewal.notices.countryLocales = { [owned.market.country]: 'pl' };
  await local(async directory => {
    const first = await lifecycle(directory, owned);
    expect(first.result.paidMail).toMatchObject({ claimed: 1, processed: 1 });
    const mailbox = join(directory, '.context/captured-messages'), files = await readdir(mailbox);
    expect(files).toHaveLength(1);
    const path = join(mailbox, files[0]!), bytes = await readFile(path, 'utf8');
    const artifact = JSON.parse(bytes).record as PaidMailArtifactV1;
    expect(artifact).toMatchObject({ kind: 'order_paid', recipient: f.email, recipientReference: `client:${f.clientId}`,
      orderId: `order_${f.orderId}`, locale: 'pl', subject: owned.renewal.notices.copy.pl.paid.subject });
    expect(artifact.body).toContain('Frozen item');
    // The account page carries no token, and the order number stays out of the link.
    const account = artifact.body.split('\n').find(line => line.startsWith('Twoje konto:'))!;
    expect(account.slice(account.indexOf('http'))).toBe('http://127.0.0.1:4319' + routes.account.pl);
    const copy = owned.renewal.notices.copy.pl.paid;
    expect(artifact.body.split('\n')).toEqual(expect.arrayContaining([
      `${copy.subtotal}: ${subtotal}`, `${copy.discount}: −${discount}`, `${copy.total}: ${total}`,
    ]));
    expect((await stat(mailbox)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const replay = await lifecycle(directory, owned);
    expect(replay.result.paidMail).toMatchObject({ claimed: 0, processed: 0 });
    expect(await readdir(mailbox)).toEqual(files);
    expect(await readFile(path, 'utf8')).toBe(bytes);
    for (const output of [first.output, replay.output]) for (const value of [f.email, artifact.body]) expect(output.includes(value)).toBe(false);
    const rows = (await owner.query('SELECT event_type,status FROM public.outbox_events WHERE aggregate_id=$1 ORDER BY event_type', [f.orderId])).rows;
    expect(rows).toEqual([{ event_type: 'commerce.order.paid', status: 'pending' }, { event_type: 'commerce.order.paid.email', status: 'processed' }]);
  });
}, 10_000);

// Exercise the store's strict Node profile and real native purchase/editor ports.
// Only catalogue/configuration is seeded; orders, templates and cycles use native writers.
it('paid sized renewal receipts include the frozen parcel note while classic receipts omit it', async () => {
  expect((await runtime.query(`SELECT current_user::text AS executor, current_user=session_user AS direct_login,
    has_function_privilege(current_user,'public.catalog_derive_subscription_unit_price(integer,integer,integer)','EXECUTE') AS arithmetic,
    has_function_privilege(current_user,'public.catalog_admission_derived_subscription_prices(text,jsonb,jsonb,timestamptz)','EXECUTE') AS verifier,
    has_table_privilege(current_user,'public.subscription_price_policy_revisions','SELECT') AS policy_read`)).rows)
    .toEqual([{ executor: 'starter_runtime', direct_login: true, arithmetic: false, verifier: true, policy_read: true }]);
  await local(async directory => {
    const host = new URL('../../examples/neutral-store/host/', import.meta.url);
    const script = `import assert from 'node:assert/strict';
      import {randomUUID} from 'node:crypto';
      import {readFileSync} from 'node:fs';
      import pg from 'pg';
      import {createPostgresAccountLinkStore} from '@openlup/platform/identity';
      import {createPostgresRenewalReservationPort} from '@openlup/platform/inventory';
      import {createNativeRenewalCodec,createPostgresRenewalStore,createPostgresRenewalSettlementPort,
        runOneAutomaticSubscriptionRenewal} from '@openlup/platform/subscriptions';
      import {composeNativeBindings} from ${JSON.stringify(new URL('native-composition.ts', host).href)};
      import {createOriginPolicy} from ${JSON.stringify(new URL('origin-policy.ts', host).href)};
      import {readAccountRenewal} from ${JSON.stringify(new URL('account-renewal.ts', host).href)};
      import {readStarterRenewalEstimate} from '@openlup/platform/subscriptions';
      import {readEditorSubscriptions} from ${JSON.stringify(new URL('subscription-editors.ts', host).href)};
      import {composeRenewalSandbox} from ${JSON.stringify(new URL('renewal-sandbox.ts', host).href)};
      const input=JSON.parse(readFileSync(0,'utf8')),config=input.config;
      process.chdir(input.directory);
      const pool=new pg.Pool({connectionString:input.url}),accounts=createPostgresAccountLinkStore({connectionString:input.url});
      const bindings=await composeNativeBindings(input.url,createOriginPolicy(config,3210),config,{current:'paid-mail-fixture-acceptance-key-00000000000000'});
      const results=[];
      try {
        for (const sized of [true,false]) {
          const principalRef=randomUUID(),email=randomUUID()+'@example.test';
          const client=await accounts.createAccount({email,principalId:principalRef,acquisitionSource:'fixture',lifecycleStage:'customer'});
          const actor={customerRef:client.id,principalRef,operatorRef:null,requesterKey:'a'.repeat(64),requestOrigin:'http://127.0.0.1:3210'};
          const call=async (name,payload) => {
            const result=await bindings.actions[name](payload,{config,actor,commandKey:randomUUID()});
            assert.equal(result.ok,true,name+': '+JSON.stringify(result)); return result.value;
          };
          const purchase={acquisitionCapability:'subscription-acquisition.v1',locale:'en',configuration:config.id,country:config.market.country,
            termsRevision:config.legal.revision,termsAccepted:true,firstName:'Example',lastName:'Customer',phone:'000000000',
            line1:'1 Example Street',city:'Example City',postalCode:'00000',
            cart:{schemaVersion:1,configuration:config.id,mode:'subscription',cadenceDays:28,
              lines:[{sku:config.offer.products[0].sku,quantity:6},{sku:config.offer.products[1].sku,quantity:2}]}};
          const quote=await call('offer.validate',purchase);
          const bought=await call('checkout.create',{...purchase,...quote.renewalNotice,quoteAcceptance:quote.quoteAcceptance,expectedTotal:quote.expectedTotal});
          await call('payment.simulate',{orderRef:bought.orderRef,outcome:'captured'});
          const [initial]=await readEditorSubscriptions(pool,actor);
          const context=async()=>(await pool.query(
            'SELECT price_list_id,currency_code FROM public.subscriptions WHERE id=$1',[initial.subscriptionId])).rows[0];
          const expectedContext=(await pool.query(\`SELECT base.price_list_id,o.currency_code FROM public.commerce_orders o
            JOIN public.price_entries base ON base.id=(o.metadata#>>'{orderDraftSnapshot,lines,0,catalogFacts,basePriceEntryId}')::uuid
            WHERE o.id=$1\`,[bought.orderRef])).rows[0];
          assert.ok(expectedContext?.price_list_id);
          assert.deepEqual(await context(),expectedContext);
          assert.equal((await pool.query("SELECT id FROM public.price_entries WHERE active AND mode IN ('subscription','any')")).rowCount,0);
          const renew=async()=>{
            const current=(await readEditorSubscriptions(pool,actor))[0];
            const at=new Date(Date.parse(current.nextCycleAt)+60000).toISOString();
            const withTransaction=async work=>{const db=await pool.connect();try {await db.query('BEGIN');
              const value=await work(db);await db.query('COMMIT');return value;
            }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}};
            const codec=createNativeRenewalCodec(),store=createPostgresRenewalStore(pool,codec,withTransaction);
            const sandbox=composeRenewalSandbox({executor:pool,withTransaction,codec,config:{...config.renewal,
              sandbox:{initial:'succeeded',retry:'succeeded'}},now:()=>at,
              failureTemplate:config.purchase.sandbox.dunningTemplateSlug,recoveredTemplate:config.purchase.sandbox.recoveryTemplateSlug,
              recoveryPath:config.purchase.sandbox.recoveryUrlPath});
            await sandbox.refresh();
            const due=(await store.listDue(100,at)).find(row=>row.subscriptionId===current.subscriptionId);assert.ok(due);
            const renewed=await runOneAutomaticSubscriptionRenewal({store,
              settlement:createPostgresRenewalSettlementPort(pool,codec,withTransaction),
              inventory:createPostgresRenewalReservationPort(pool),paymentRails:sandbox.paymentRails,policy:sandbox.policy,
              failureHandoff:{async handoffFailure(){throw Error('unexpected_renewal_failure');}},workerId:'paid-mail-witness'},due,at);
            assert.equal(renewed.status,'succeeded',JSON.stringify(renewed));
            return (await pool.query('SELECT id AS order_id FROM public.commerce_orders WHERE renewal_operation_id=$1',[renewed.operationId])).rows[0];
          };
          const ownerScope={principalId:principalRef,clientId:client.id};
          const charges=async()=>(await readAccountRenewal(pool,ownerScope)).subscriptions[0].nextCharge;
          const schedule=await charges();
          assert.equal(schedule.amountMinor,quote.renewalSchedule.nextTotalMinor);
          assert.equal(schedule.regularAmountMinor,quote.renewalSchedule.regularTotalMinor);
          assert.equal(await readStarterRenewalEstimate(pool,{...ownerScope,principalId:randomUUID(),
            subscriptionId:initial.subscriptionId,renewalAt:initial.nextCycleAt}),null);
          const first=(await renew()).order_id;
          // Exercise the graduation retry for a subscription whose attachment predates the fix.
          if (!sized) await pool.query('UPDATE public.subscriptions SET price_list_id=NULL,currency_code=NULL WHERE id=$1',[initial.subscriptionId]);
          const regular=await charges();
          assert.equal(regular.amountMinor,schedule.regularAmountMinor);
          assert.equal(regular.regularAmountMinor,undefined);
          const introductoryOrders=[first,(await renew()).order_id];
          for (const [index,id] of introductoryOrders.entries()) {
            const paid=(await pool.query('SELECT total_amount_minor FROM public.commerce_orders WHERE id=$1',[id])).rows[0];
            assert.equal(Number(paid.total_amount_minor),index===0?schedule.amountMinor:regular.amountMinor);
          }
          assert.deepEqual(await context(),expectedContext);
          assert.equal((await pool.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.starter_graduated'",
            [initial.subscriptionId])).rowCount,1);
          const [subscription]=await readEditorSubscriptions(pool,actor);
          assert.ok(subscription.lines.length>0);
          if(sized) {
            const catalog=await call('subscription.catalog',{subscriptionRef:subscription.subscriptionId,mode:'sized',optIn:true});
            const coreLines=subscription.lines.filter(line=>!line.isAddon).map(line=>({variantId:line.variantId,qty:line.qty}));
            const request={subscriptionId:subscription.subscriptionId,action:'resize_bundle',cadenceDays:28,
              expectedTemplateVersion:subscription.templateVersion,
              compositionConstraint:{...catalog.context.compositionConstraint,value:8},
              resizeLever:{kind:'subscription.sized.parcel',value:{coreLines,optInToSized:true}}};
            const preview=await call('subscription.preview',{request}); assert.equal(preview.preview.canApply,true);
            const applied=await call('subscription.command',{request:{...request,acceptedQuoteHash:preview.quoteHash}});
            assert.equal(applied.status,'applied');
          }
          const order=await renew();
          results.push({sized,orderId:order.order_id,acquisitionOrderId:bought.orderRef,introductoryOrders,email});
        }
        process.stdout.write(JSON.stringify(results));
      }finally {await bindings.close();await accounts.close();await pool.end();}`;
    const purchases = await new Promise<{ sized: boolean; orderId: string; acquisitionOrderId: string; introductoryOrders: string[]; email: string }[]>((done, fail) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', errors = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new Error('paid_mail_purchase_timeout')); }, 20_000);
      child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('exit', code => { clearTimeout(timer); if (code !== 0) fail(new Error(errors)); else done(JSON.parse(output)); });
      child.stdin.end(JSON.stringify({ url: runtimeUrl, config: config(), directory }));
    });
    const events = (await runtime.query(`SELECT aggregate_id,status,available_at,now() AS observed_at FROM public.outbox_events
      WHERE event_type='commerce.order.paid.email' ORDER BY created_at,id`)).rows;
    expect(events).toHaveLength(8);
    // On a slow machine a run starts only the messages that fit its time and returns the rest. Later runs send those, once each.
    const runs: { claimed: number; processed: number; released: number }[] = [];
    do runs.push((await lifecycle(directory, config())).result.paidMail); while (runs.at(-1)!.released > 0 && runs.length < 8);
    const seen = JSON.stringify({ runs, events });
    for (const run of runs) expect(run, seen).toMatchObject({ claimed: run.processed + run.released, retried: 0, discarded: 0, leaseLost: 0 });
    expect(runs.reduce((sum, run) => sum + run.processed, 0), seen).toBe(8);
    expect((await runtime.query(`SELECT count(*)::int AS sent FROM public.outbox_events
      WHERE event_type='commerce.order.paid.email' AND status='processed'`)).rows).toEqual([{ sent: 8 }]);
    const artifacts = createPaidMailArtifacts(createPrivateCapture(join(directory, '.context/captured-messages')));
    for (const purchase of purchases) {
      for (const orderId of [purchase.orderId, purchase.acquisitionOrderId]) {
        const event = (await runtime.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'", [orderId])).rows[0];
        const artifact = await artifacts.read(paidMailKey(event.id));
        expect(artifact).toMatchObject({ orderId: `order_${orderId}`, recipient: purchase.email });
        const note = 'Items: 8 · 8 × 250 g · Every 28 days';
        if (purchase.sized && orderId === purchase.orderId) expect(artifact!.body).toContain(note);
        else expect(artifact!.body).not.toContain('Items:');
      }
      for (const orderId of purchase.introductoryOrders) {
        const event = (await runtime.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'", [orderId])).rows[0];
        expect(await artifacts.read(paidMailKey(event.id))).toMatchObject({ orderId: `order_${orderId}`, recipient: purchase.email });
      }
    }
  });
}, 30_000);

const testProfile = { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
  OPENLUP_EMAIL_TEST_RECIPIENT: 'buyer@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic-only' };

it.each([
  ['disabled', { OPENLUP_EMAIL_MODE: 'disabled' }, null],
  ['invalid_mode', { OPENLUP_EMAIL_MODE: 'typo' }, 'OPENLUP_EMAIL_MODE'],
  ['invalid_sender', { OPENLUP_EMAIL_FROM: '' }, 'OPENLUP_EMAIL_FROM'],
  ['invalid_recipient', { OPENLUP_EMAIL_TEST_RECIPIENT: '*' }, 'OPENLUP_EMAIL_TEST_RECIPIENT'],
  ['missing_credential', { OPENLUP_EMAIL_API_KEY: ' ' }, 'OPENLUP_EMAIL_API_KEY'],
  ['adapter_unconfigured', {}, 'createOwnedTestEmailTransport'],
] as const)('renewal --diagnostics identifies %s and leaves the paid event pending', async (code, override, binding) => {
  const { orderId } = await fixture('paid');
  const target = new URL(runtimeUrl);
  target.protocol = 'postgresql:';
  target.password = '';
  await local(async directory => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)),
      'renewal', '--diagnostics', '--configuration', config().id, '--database-url', target.href,
    ], { cwd: directory, env: { PGPASSWORD: 'synthetic-conformance', ...testProfile, ...override } });
    const mode = binding ? 'unavailable' : 'disabled';
    const { paidMail } = JSON.parse(stdout);
    expect(paidMail).toMatchObject({ emailMode: mode, skipped: true, reason: 'starter_paid_mail_' + mode, claimed: 0 });
    if (binding) expect(paidMail.emailIssue).toEqual({ code, fix: expect.stringContaining(binding) });
    else expect(paidMail.emailIssue).toBeUndefined();
    for (const value of ['typo', testProfile.OPENLUP_EMAIL_FROM, testProfile.OPENLUP_EMAIL_TEST_RECIPIENT,
      testProfile.OPENLUP_EMAIL_API_KEY, 'Frozen item']) expect(stdout + stderr).not.toContain(value);
    expect(await readdir(directory)).toEqual([]);
    expect((await owner.query(`SELECT attempts,status FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [orderId])).rows)
      .toEqual([{ attempts: 0, status: 'pending' }]);
  });
});

it('renewal --port names the account page of that port in the first receipt', async () => {
  await fixture('paid');
  const target = new URL(runtimeUrl);
  target.protocol = 'postgresql:';
  target.password = '';
  await local(async directory => {
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)),
      'renewal', '--configuration', config().id, '--port', '4987', '--database-url', target.href,
    ], { cwd: directory, env: { PGPASSWORD: 'synthetic-conformance' } });
    const mailbox = join(directory, '.context/captured-messages'), [file] = await readdir(mailbox);
    const { record } = JSON.parse(await readFile(join(mailbox, file!), 'utf8')) as { record: PaidMailArtifactV1 };
    expect(record.body).toContain(`: http://127.0.0.1:4987${routes.account[record.locale as keyof typeof routes.account]}\n`);
  });
});

it('the scheduled pass delivers to the approved address through the owned test sender', async () => {
  const { email } = await fixture('paid');
  const transport = createInMemoryEmailTransport();
  await local(async directory => {
    const result = await runScheduledRenewal(runtimeUrl, config(), { diagnostics: true, capture: createPrivateCapture(directory),
      email: { env: { ...testProfile, OPENLUP_EMAIL_TEST_RECIPIENT: email },
        createTransport: policy => createOwnedTestEmailTransport(policy, {
          providerKind: 'synthetic', sendTest: message => transport.send(message),
        }) } });
    expect(result.paidMail).toMatchObject({ emailMode: 'test', claimed: 1, processed: 1 });
    expect(transport.sent).toMatchObject([{ to: email, from: testProfile.OPENLUP_EMAIL_FROM,
      text: expect.stringContaining('Frozen item') }]);
    expect(await readdir(directory)).toEqual([]);
  });
});

it('the scheduled pass sends one message through the sender that the owned file chooses, and none while a setting is missing', async () => {
  const { email, orderId } = await fixture('paid');
  const inbox = createInMemoryEmailTransport();
  const chosen: OwnedTestEmail['testEmailProvider'] = async () => ({
    createTestEmailSender: () => ({ providerKind: 'synthetic', sendTest: message => inbox.send(message) }) });
  owned.testEmailProvider = chosen;
  try {
    await local(async directory => {
      const run = async (override: Record<string, string> = {}) => (await runScheduledRenewal(runtimeUrl, config(), { diagnostics: true,
        capture: createPrivateCapture(directory),
        email: { env: { ...testProfile, OPENLUP_EMAIL_TEST_RECIPIENT: email, ...override } } }))!.paidMail;
      for (const [setting, code] of [['OPENLUP_EMAIL_API_KEY', 'missing_credential'], ['OPENLUP_EMAIL_FROM', 'invalid_sender']] as const) {
        expect(await run({ [setting]: '' })).toMatchObject({ emailMode: 'unavailable', claimed: 0,
          emailIssue: { code, fix: expect.stringContaining(setting) } });
      }
      expect((await owner.query(`SELECT attempts,status FROM public.outbox_events
        WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [orderId])).rows).toEqual([{ attempts: 0, status: 'pending' }]);
      // The web host and the checkout recovery command compose their mail here.
      const { composeStoreEmail } = await import('../../examples/neutral-store/host/native-composition.ts');
      expect(await composeStoreEmail(runtimeUrl, runtime, config(), { env: testProfile })).toMatchObject({ mode: 'test' });
      const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
      const delivery = await composeStoreEmail(runtimeUrl, runtime, config(), { env: { ...testProfile, OPENLUP_EMAIL_API_KEY: '' } });
      expect(await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319',
        capture: createPrivateCapture(directory), delivery })).toMatchObject({ emailMode: 'unavailable', emailIssue: { code: 'missing_credential' } });
      expect(await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', enabled: false,
        capture: createPrivateCapture(directory), delivery })).toMatchObject({ enqueued: { skipped: true }, emailIssue: { code: 'missing_credential' } });
      expect(await run()).toMatchObject({ emailMode: 'test', claimed: 1, processed: 1 });
      expect(await run()).toMatchObject({ claimed: 0 });
      expect(inbox.sent).toMatchObject([{ to: email, text: expect.stringContaining('Frozen item') }]);
      expect(await readdir(directory)).toEqual([]);
    });
  } finally { owned.testEmailProvider = null; }
});

it('can inspect the paid queue from the CLI without any email configuration', async () => {
  await fixture('paid');
  const target = new URL(runtimeUrl);
  target.protocol = 'postgresql:';
  target.password = '';
  const { stdout } = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)),
    'mail-status', '--configuration', config().id, '--database-url', target.href,
  ], { env: { PGPASSWORD: 'synthetic-conformance' } });
  expect(JSON.parse(stdout)).toMatchObject({ kind: 'diagnostics', bindingSelected: false,
    paidQueue: [{ state: 'queued', count: 1, oldestDueAt: expect.any(String) }] });
  expect(stdout).not.toContain('example.test');
  expect((await owner.query("SELECT attempts FROM public.outbox_events WHERE event_type='commerce.order.paid.email'")).rows)
    .toEqual([{ attempts: 0 }]);
});

it('explains an elevated runtime refusal without disclosing database details', async () => {
  const target = new URL(runtimeUrl);
  target.protocol = 'postgresql:';
  target.password = '';
  await owner.query('ALTER ROLE starter_runtime BYPASSRLS');
  try {
    await expect(promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)),
      'mail-status', '--configuration', config().id, '--database-url', target.href,
    ], { env: { PGPASSWORD: 'synthetic-conformance' } })).rejects.toMatchObject({
      code: 1, stdout: expect.stringMatching(/starter_runtime_connection_required.*NOBYPASSRLS.*mail-status/), stderr: '',
    });
  } finally { await owner.query('ALTER ROLE starter_runtime NOBYPASSRLS'); }
});

it('distinguishes worker acknowledgements and uncertain attempts from explicit refusals', async () => {
  await fixture('paid');
  const malformed = await fixture('paid');
  await owner.query(`UPDATE public.outbox_events SET payload=jsonb_set(payload,'{orderUuid}',to_jsonb(gen_random_uuid()))
    WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [malformed.orderId]);
  // Use a coherent event for an unreadable order. A mismatched identifier is discarded before recipient lookup.
  const missing = await fixture('paid'), unreadable = randomUUID();
  await owner.query(`UPDATE public.outbox_events SET aggregate_id=$2::uuid, idempotency_key='order_paid_email:'||$2::uuid::text,
    payload=payload||jsonb_build_object('orderUuid',$2::uuid,'orderId','order_'||$2::uuid::text)
    WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [missing.orderId, unreadable]);
  await local(async directory => {
    const host = createPaidMailHost({ executor: runtime, config: config(), capture: createPrivateCapture(directory) });
    expect(await host.run()).toMatchObject({ processed: 2, discarded: 1 });
  });
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    for (const errorCode of ['email_delivery_unknown', 'email_delivery_refused', 'email_delivery_unknown']) {
      const digest = createHash('sha256').update(randomUUID()).digest('hex');
      await receipts.recordFailed({ idempotencyKey: 'store-email:' + digest, commandFingerprint: digest, errorCode });
    }
    expect(await reconcileStoreEmail(runtimeUrl, {}, { inspect: true })).toMatchObject({
      paidQueue: [{ state: 'captured', count: 1 }, { state: 'discarded', count: 1 }, { state: 'suppressed', count: 1 }],
      storeWideUnknownAttempts: 2, storeWideRefusals: 1,
    });
  } finally { await receipts.close(); }
});

it('isolates repeated provider IDs and failed reads without starving other accepted messages', async () => {
  const email = randomUUID() + '@example.test';
  const env = { ...testProfile, OPENLUP_EMAIL_TEST_RECIPIENT: email };
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const calls: string[] = [];
  let sends = 0;
  try {
    const send = async (idPrefix: string) => {
      const transport = createInMemoryEmailTransport({ idPrefix });
      const delivery = createStoreEmailDelivery({ receipts, env,
        createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
          send: message => { sends++; return transport.send(message); } }) });
      const message = { messageKey: randomUUID(), recipient: email, subject: 'Test', body: 'Test', templateReference: 'test' };
      const dispatch = () => delivery.send(message, async () => {});
      expect(await dispatch()).toMatchObject({ state: 'accepted' });
      return dispatch;
    };
    const run = () => reconcileStoreEmail(runtimeUrl, env, { async read(messageId) {
      calls.push(messageId);
      if (messageId === 'error-1') throw new Error('lookup unavailable');
      if (messageId === 'racing-1') await send('racing');
      return { ok: true, httpStatus: 200, messageId, state: 'delivered',
        recipientEmail: messageId === 'wrong-1' ? 'wrong@example.test' : email };
    } });
    const first = await send('repeated');
    await send('wrong');
    await send('error');
    await send('good');
    expect(await run()).toMatchObject({ result: { failures: 2, reconciled: 2 } });
    expect((await runtime.query(`SELECT count(*)::int AS attempted FROM public.communication_native_sends
      WHERE binding=$1 AND last_poll_at IS NOT NULL`, [emailBinding(env.OPENLUP_EMAIL_FROM, email)])).rows[0].attempted).toBe(4);
    // A later collision invalidates even a previously delivered projection.
    await send('repeated');
    await send('collision');
    await send('collision');
    await send('racing');
    await send('another');
    calls.length = 0;
    expect(await run()).toMatchObject({ result: { ambiguousReceipts: 6, reconciled: 1 } });
    expect(calls.sort()).toEqual(['another-1', 'error-1', 'racing-1', 'wrong-1']);
    calls.length = 0;
    expect(await run()).toMatchObject({ result: { ambiguousReceipts: 6, reconciled: 0 } });
    expect(calls.sort()).toEqual(['error-1', 'wrong-1']);
    expect(await reconcileStoreEmail(runtimeUrl, env, { inspect: true })).toMatchObject({
      observations: [{ state: 'accepted', count: 2 }, { state: 'ambiguous', count: 6 }, { state: 'delivered', count: 2 }],
    });
    expect(await first()).toMatchObject({ state: 'accepted' });
    expect(sends).toBe(10);
  } finally { await receipts.close(); }
}, 15_000);

it.each(['behind', 'ahead'])('polls only due receipts when the host clock runs %s', async skew => {
  const env = { ...testProfile, OPENLUP_EMAIL_TEST_RECIPIENT: randomUUID() + '@example.test' };
  const binding = emailBinding(env.OPENLUP_EMAIL_FROM, env.OPENLUP_EMAIL_TEST_RECIPIENT);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    for (const id of ['due', 'future']) await receipts.recordAccepted({
      idempotencyKey: 'store-email:' + id, commandFingerprint: 'a'.repeat(64), deliveryReference: binding + ':' + id,
    });
    const { rows } = await owner.query(`UPDATE public.transactional_delivery_receipts
      SET accepted_at=now()+interval '1 hour' WHERE idempotency_key='store-email:future'
      RETURNING now()-interval '1 hour' AS behind, now()+interval '2 hours' AS ahead`);
    vi.setSystemTime(rows[0][skew]);
    const calls: string[] = [];
    expect(await reconcileStoreEmail(runtimeUrl, env, { async read(id) {
      calls.push(id);
      return { ok: false, httpStatus: 503 };
    } })).toMatchObject({ result: { checked: 1, failures: 1, failureBreakdown: { providerError: 1 } } });
    expect(calls).toEqual(['due']);
  } finally { vi.useRealTimers(); await receipts.close(); }
});

it('leases a status pass across restarts without dispatching accepted mail again', async () => {
  const { email } = await fixture('paid');
  const env = { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: email,
    OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' };
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const transport = createInMemoryEmailTransport({ idPrefix: 'observed' });
  try {
    const delivery = createStoreEmailDelivery({ receipts, env,
      createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
        send: message => transport.send(message) }) });
    const send = () => delivery.send({ messageKey: email, templateReference: 'test-receipt',
      recipient: email, subject: 'Test', body: 'Test' }, async () => { throw new Error('unexpected capture'); });
    expect(await send()).toMatchObject({ state: 'accepted' });
    expect(await reconcileStoreEmail(runtimeUrl, {}, { inspect: true })).toMatchObject({
      bindingSelected: false, paidQueue: [{ state: 'queued', count: 1 }],
      unmatchedOutstanding: 1, oldestUnmatchedAt: expect.any(String) });
    const inspect = () => reconcileStoreEmail(runtimeUrl, env, { inspect: true });
    const run = (read?: ReadEmailStatus) => reconcileStoreEmail(runtimeUrl, env, read ? { read } : {});
    expect(await inspect()).toMatchObject({ lastSuccessAt: null, oldestOutstandingAt: expect.any(String),
      observations: [{ state: 'accepted', count: 1 }] });
    expect(await run()).toMatchObject({ code: 'email_observation_binding_required' });
    const response = { messageId: 'observed-1', recipientEmail: email, ok: true, httpStatus: 200, state: 'delayed' } as const;
    expect(await run(async () => ({ ...response, ok: false, httpStatus: 503 })))
      .toMatchObject({ result: { failures: 1 } });
    expect(await run(async () => ({ ...response, recipientEmail: 'other@example.test' })))
      .toMatchObject({ result: { failures: 1, reconciled: 0, mismatches: 1 } });
    let second;
    expect(await run(async id => {
      second = await run(async () => response);
      return { ...response, messageId: id };
    })).toMatchObject({ result: { reconciled: 1 } });
    expect(second).toMatchObject({ code: 'busy_or_disabled' });
    expect(await inspect()).toMatchObject({ observations: [{ state: 'delayed', count: 1 }] });
    expect(await run(async () => ({ ...response, state: 'delivered' }))).toMatchObject({ result: { terminalPolled: 1 } });
    expect(await run(async () => response)).toMatchObject({ result: { checked: 0 } });
    const status = await inspect();
    expect(status).toMatchObject({ lastSuccessAt: expect.any(Date), oldestOutstandingAt: null,
      observations: [{ state: 'delivered', count: 1 }] });
    expect(JSON.stringify(status)).not.toContain(email);
    const port = createPostgresDeliveryReconciliationPort({ connectionString: runtimeUrl }, {
      binding: emailBinding(env.OPENLUP_EMAIL_FROM, email) });
    try {
      const row = await port.findByMessageId(response.messageId);
      const event = { sendId: row!.id, messageId: response.messageId, observationKey: 'feedback',
        kind: 'complained', occurredAt: new Date().toISOString(), recipientEmail: email, source: 'callback' } as const;
      await port.applyObservation(event);
      await port.applyObservation(event);
      await port.applyObservation({ ...event, observationKey: 'earlier', kind: 'sent', occurredAt: now });
      expect(await inspect()).toMatchObject({ observations: [{ state: 'complained', count: 1 }] });
    } finally { await port.close(); }
    expect(await send()).toMatchObject({ state: 'accepted' });
    expect(transport.sent).toHaveLength(1);
    await delivery.send({ messageKey: email + '-missing', templateReference: 'test-receipt',
      recipient: email, subject: 'Test', body: 'Test' }, async () => {});
    const missing: ReadEmailStatus = async () => ({ ok: false, httpStatus: 404 });
    for (const abandoned of [0, 0, 1]) expect(await run(missing)).toMatchObject({ result: { abandoned } });
    expect(await inspect()).toMatchObject({ observations: [{ state: 'complained' }, { state: 'unknown' }] });
    expect(await run(missing)).toMatchObject({ result: { checked: 0 } });
    for (const other of [{}, testProfile]) {
      expect(await reconcileStoreEmail(runtimeUrl, other, { inspect: true })).toMatchObject({
        observations: [], unmatchedOutstanding: 1, oldestUnmatchedAt: expect.any(String),
      });
    }
    expect(await inspect()).toMatchObject({ unmatchedOutstanding: 0, oldestUnmatchedAt: null });
  } finally { await receipts.close(); }
}, 15_000);

it('sends one scoped paid receipt through a guarded test adapter despite a lost acknowledgement and a second paid event', async () => {
  const { email } = await fixture('paid');
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const transport = createInMemoryEmailTransport({ idPrefix: 'synthetic' });
      const create = () => createStoreEmailDelivery({ receipts, env: {
        OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: email,
        OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic',
      }, createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
        send: message => transport.send(message) }) });
      const host = () => createPaidMailHost({ executor: runtime, config: config(),
        capture: createPrivateCapture(directory), delivery: create() });
      const [row] = await createPostgresOutboxStore(runtime).claimBatch({ eventTypes: [...host().registry.keys()],
        knownEventTypes: ['commerce.order.paid'], batchSize: 10, visibilitySeconds: 300, maxAttempts: 8 });
      const dispatch = () => host().registry.get(row!.event_type)!.handle(row!, new AbortController().signal);
      expect(await dispatch()).toEqual({ kind: 'processed', detail: { email: 'accepted' } });
      expect(await dispatch()).toMatchObject({ kind: 'processed', detail: { dedupe: 'email_already_sent' } });
      expect(await createPostgresOutboxStore(runtime).markProcessed({
        eventId: row!.id, claimToken: String(row!.metadata.claimToken),
      })).toEqual({ applied: true });
      const duplicate = (await owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
        SELECT aggregate_type,aggregate_id,event_type,idempotency_key||':reissued',payload,metadata
        FROM public.outbox_events WHERE id=$1 RETURNING id`, [row!.id])).rows[0];
      expect(await host().run()).toMatchObject({ discarded: 1, discardedEventIds: [duplicate.id] });
      expect((await owner.query('SELECT error FROM public.outbox_events WHERE id=$1', [duplicate.id])).rows[0].error)
        .toContain('invalid_paid_order_event');
      expect(transport.sent).toMatchObject([{ to: email, text: expect.stringContaining('Frozen item'),
        idempotencyKey: expect.stringMatching(/^store-email:[a-f0-9]{64}$/) }]);
      const receipt = await receipts.readReceipt(transport.sent[0]!.idempotencyKey!);
      expect(receipt).toMatchObject({ state: 'accepted', deliveryReference: emailBinding('store@example.test', email) + ':synthetic-1' });
      expect(JSON.stringify(receipt)).not.toContain(email);
      expect(await readdir(directory)).toEqual([]);
    });
  } finally { await receipts.close(); }
});

it('reserves before transport, keeps ambiguous attempts unknown across workers and refuses changed content', async () => {
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const message = { messageKey: randomUUID(), recipient: 'buyer@example.test', subject: 'Subject',
    body: 'Private message', templateReference: 'template:notice' };
  const noCapture = async () => { throw new Error('unexpected capture'); };
  let calls = 0;
  try {
    const create = () => createStoreEmailDelivery({ receipts, env: {
      OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: message.recipient,
      OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic',
    }, createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
      async send() { calls++; throw new Error('response lost'); } }) });
    const send = () => create().send(message, noCapture);
    const results = await Promise.all([send(), send(), send()]);
    expect(results.map(r => r.state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(await create().read(message.messageKey)).toEqual({ state: 'unknown' });
    expect(await send()).toEqual({ state: 'unknown' });
    expect(await create().send({ ...message, body: 'Changed' }, noCapture)).toEqual({ state: 'conflict' });
    expect(await createStoreEmailDelivery({ receipts, env: {} }).send(message, noCapture)).toEqual({ state: 'unknown' });
    expect(calls).toBe(1);
  } finally { await receipts.close(); }
});

async function expectCaptured(capture: ReturnType<typeof createPrivateCapture>, orderId: string, messageId: string) {
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    const delivery = createStoreEmailDelivery({ receipts, env: {} });
    const history = await mailHistory(runtime, { capture, delivery }, config(), { scope: 'order', reference: orderId });
    expect(history.items.find(item => item.messageId === messageId)).toMatchObject({
      eligibility: 'closed', evidence: { state: 'captured', attemptedAt: null, observedAt: null },
    });
    expect(JSON.stringify(history)).not.toMatch(/@|https?:|recoveryUrl|recipient/u);
  } finally { await receipts.close(); }
}

it('a second claimant is fenced, and a reclaimed send dedupes before reading the changed recipient', async () => {
  const f = await fixture('paid'), owned = config();
  await local(async directory => {
    const capture = createPrivateCapture(directory), host = createPaidMailHost({ executor: runtime, config: owned, capture });
    expect([...host.registry.keys()]).toEqual(['commerce.order.paid.email']);
    const store = createPostgresOutboxStore(runtime), claim = { eventTypes: [...host.registry.keys()],
      knownEventTypes: ['commerce.order.paid'], batchSize: 10, visibilitySeconds: 300, maxAttempts: 8 };
    const rows = await store.claimBatch(claim); expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(await store.claimBatch(claim)).toEqual([]);
    expect(await host.registry.get(row.event_type)!.handle(row, new AbortController().signal)).toEqual({ kind: 'processed', detail: { email: 'captured' } });
    const original = await capture.read(paidMailKey(row.id));
    await owner.query('UPDATE public.clients SET email=$2 WHERE id=$1', [f.clientId, `${randomUUID()}@example.test`]);
    // Lost acknowledgement: the original lease expires before a replacement pass.
    await owner.query("UPDATE public.outbox_events SET available_at='2020-01-01T00:00:00Z' WHERE id=$1", [row.id]);
    expect(await createPaidMailHost({ executor: runtime, config: owned, capture }).run()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await capture.read(paidMailKey(row.id))).toEqual(original);
    expect(await readdir(directory)).toHaveLength(1);
    expect(await host.run()).toMatchObject({ claimed: 0 });
    expect((await owner.query('SELECT status,attempts,metadata FROM public.outbox_events WHERE id=$1', [row.id])).rows[0])
      .toMatchObject({ status: 'processed', attempts: 2, metadata: { dedupe: 'email_already_sent' } });
    await expectCaptured(capture, f.orderId, row.id);
  });
}, 10_000);

it('unpaid and cancelled orders produce no paid message, while every other send method refuses', async () => {
  const unpaid = await fixture('pending_payment'), cancelled = await fixture('cancelled');
  await local(async directory => {
    const host = createPaidMailHost({ executor: runtime, config: config(), capture: createPrivateCapture(directory) });
    expect(await host.run()).toMatchObject({ claimed: 0 });
    expect(await readdir(directory)).toEqual([]);
    expect((await owner.query("SELECT id FROM public.outbox_events WHERE event_type='commerce.order.paid.email' AND aggregate_id=ANY($1::uuid[])", [[unpaid.orderId, cancelled.orderId]])).rows).toEqual([]);
    for (const [name, method] of Object.entries(host.emailPort)) if (name.startsWith('send') && name !== 'sendOrderPaidConfirmation') {
      await expect((method as () => Promise<unknown>)()).rejects.toThrow('starter_paid_mail_method_not_selected');
    }
  });
}, 10_000);

it('copy validation refuses a missing locale and an empty subject', () => {
  const missing = config(); Reflect.deleteProperty(missing.renewal.notices.copy, 'pl');
  expect(() => assertRenewalConfig(missing.renewal)).toThrow('starter_locale_copy_missing: renewal.notices.copy');
  const empty = config(); empty.renewal.notices.copy.en.paid.subject = '  ';
  expect(() => assertRenewalConfig(empty.renewal)).toThrow('starter_locale_copy_missing: renewal.notices.copy.paid.subject (en)');
});

it('the paid artifact preserves atomic bytes and refuses corrupt identities without exposing private content', async () => {
  await local(async directory => {
    const capture = createPrivateCapture(directory), artifacts = createPaidMailArtifacts(capture), eventId = randomUUID();
    const key = paidMailKey(eventId), record: PaidMailArtifactV1 = { schemaVersion: 1, kind: 'order_paid',
      messageKey: key, outboxEventId: eventId, orderId: `order_${randomUUID()}`, recipient: 'private@example.test',
      recipientReference: `client:${randomUUID()}`, templateReference: 'template:commerce-order-paid:en',
      locale: 'en', subject: 'Private subject', body: 'Private message' };
    await artifacts.writeOnce(key, record); await artifacts.writeOnce(key, record);
    await expect(artifacts.writeOnce(key, { ...record, body: 'Changed' })).rejects.toThrow('starter_private_capture_unavailable');
    expect(await artifacts.read(key)).toEqual(record);
    const path = join(directory, createHash('sha256').update(key).digest('hex') + '.json');
    await writeFile(path, '{}\n', { mode: 0o600 });
    await expect(artifacts.read(key)).rejects.toThrow('starter_private_capture_unavailable');
    await expect(artifacts.writeOnce(key, { ...record, outboxEventId: randomUUID() })).rejects.toThrow('starter_paid_mail_identity_unavailable');
  });
});


async function realPurchase(directory: string, owned: StoreConfig, captureDirectory?: string): Promise<string> {
  const script = `
    import {readFileSync} from 'node:fs';
    import {randomUUID,createHash} from 'node:crypto';
    import {composeNativeBindings} from ${JSON.stringify(new URL('../../examples/neutral-store/host/native-composition.ts', import.meta.url).href)};
    import {createOriginPolicy} from ${JSON.stringify(new URL('../../examples/neutral-store/host/origin-policy.ts', import.meta.url).href)};
    import {dispatchAction} from ${JSON.stringify(new URL('../../examples/neutral-store/host/bindings.ts', import.meta.url).href)};
    const {url,config,captureDirectory}=JSON.parse(readFileSync(0,'utf8'));
    const bindings=await composeNativeBindings(url,createOriginPolicy(config,4319),config,undefined,undefined,{captureDirectory});
    const context=()=>({config,commandKey:randomUUID(),actor:{customerRef:null,operatorRef:null,
      requesterKey:createHash('sha256').update(randomUUID()).digest('hex'),requestOrigin:'http://localhost:4319'}});
    try {
      const input={
        locale:'en',email:randomUUID()+'@example.test',configuration:config.id,country:config.market.country,
        termsAccepted:true,termsRevision:config.legal.revision,firstName:'Example',lastName:'Buyer',
        phone:'000000000',line1:'1 Example Lane',city:'Example City',postalCode:'00000',
        cart:{schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,
          lines:[{sku:config.offer.products[0].sku,quantity:1}]}};
      const reviewed=await dispatchAction(bindings,'offer.validate',input,context());
      if(!reviewed.ok) throw new Error('paid_mail_purchase_quote_'+reviewed.code);
      const session=context();
      const create=()=>dispatchAction(bindings,'checkout.create',{...input,expectedTotal:reviewed.value.expectedTotal},session);
      const created=await create();
      if(!created.ok) throw new Error('paid_mail_purchase_create_'+created.code);
      if(captureDirectory){
        const replay=await create();
        if(!replay.ok || replay.value.orderRef!==created.value.orderRef || !replay.replayed)
          throw new Error('paid_mail_purchase_replay_failed');
      }
      const paid=await dispatchAction(bindings,'payment.simulate',{
        orderRef:created.value.orderRef,token:created.value.token,outcome:'captured'},context());
      if(!paid.ok || paid.value.status!=='paid') throw new Error('paid_mail_purchase_settlement_required');
      process.stdout.write(JSON.stringify({orderId:created.value.orderRef}));
    } finally {await bindings.close();}
  `;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script],
      { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new Error('paid_mail_purchase_timeout')); }, 15_000);
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const named = errors.match(/Error: (paid_mail_purchase_[A-Za-z0-9_]+)/);
        fail(new Error(named?.[1] ?? 'paid_mail_purchase_failed'));
      } else done(JSON.parse(output).orderId);
    });
    child.stdin.end(JSON.stringify({ url: runtimeUrl, config: owned, captureDirectory }));
  });
}

// Measured 428–435 ms per real-purchase case; 4x fits within the existing 10 s bound.
it.each(['settlement first', 'paid first'] as const)('a real purchase captures one paid receipt with %s and leaves settlement pending without delivery', async order => {
  await local(async directory => {
    const owned = config(), orderId = await realPurchase(directory, owned);
    expect((await runtime.query('SELECT status FROM public.commerce_settlement_intents WHERE order_id=$1', [orderId])).rows)
      .toEqual([{ status: 'settled' }]);
    const events = (await owner.query(`SELECT id,event_type,aggregate_type,aggregate_id FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type=ANY($2::text[])`, [orderId, ['commerce.settlement.settled', 'commerce.order.paid.email']])).rows;
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ aggregate_type: 'commerce_order', aggregate_id: orderId });
    const settlement = events.find(event => event.event_type === 'commerce.settlement.settled')!;
    const mail = events.find(event => event.event_type === 'commerce.order.paid.email')!;
    // The owner can alter these generated rows. Explicit instants remove the random UUID tie-break.
    await owner.query(`UPDATE public.outbox_events SET created_at=CASE WHEN id=$1::uuid THEN $3::timestamptz ELSE $4::timestamptz END
      WHERE id=ANY($2::uuid[])`, [settlement.id, [settlement.id, mail.id],
    order === 'settlement first' ? '2026-10-20T12:00:01Z' : '2026-10-20T12:00:02Z',
    order === 'settlement first' ? '2026-10-20T12:00:02Z' : '2026-10-20T12:00:01Z']);
    expect((await owner.query('SELECT id FROM public.outbox_events WHERE id=ANY($1::uuid[]) ORDER BY created_at,id', [[settlement.id, mail.id]])).rows.map(row => row.id))
      .toEqual(order === 'settlement first' ? [settlement.id, mail.id] : [mail.id, settlement.id]);
    const before = (await owner.query('SELECT to_jsonb(e)::text AS row,xmin::text AS version FROM public.outbox_events e WHERE id=$1', [settlement.id])).rows;
    const mailbox = join(directory, 'paid-mail'), capture = createPrivateCapture(mailbox);
    const host = createPaidMailHost({ executor: runtime, config: owned, capture });
    expect([...host.registry.keys()]).toEqual(['commerce.order.paid.email']);
    expect(await host.run()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await createPaidMailArtifacts(capture).read(paidMailKey(mail.id)))
      .toMatchObject({ kind: 'order_paid', orderId: `order_${orderId}` });
    expect(await capture.read(paidMailKey(settlement.id))).toBeNull();
    expect(await readdir(mailbox)).toHaveLength(1);
    expect((await owner.query('SELECT to_jsonb(e)::text AS row,xmin::text AS version FROM public.outbox_events e WHERE id=$1', [settlement.id])).rows).toEqual(before);
    expect((await runtime.query('SELECT status,attempts,processed_at FROM public.outbox_events WHERE id=$1', [settlement.id])).rows[0])
      .toEqual({ status: 'pending', attempts: 0, processed_at: null });
    expect(await host.run()).toMatchObject({ claimed: 0, processed: 0 });
    expect(await readdir(mailbox)).toHaveLength(1);
  });
}, 10_000);

it('explains in the host log why a captured mailbox received no second sign-in code', async () => {
  const { composeNativeBindings } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { createOriginPolicy } = await import('../../examples/neutral-store/host/origin-policy.ts');
  const f = await fixture('paid'), store = config();
  const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    await local(async directory => {
      const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, 4319), store,
        undefined, undefined, { email: { env: { OPENLUP_EMAIL_MODE: 'capture' } }, captureDirectory: directory });
      try {
        const customer = bindings.authHandlers!.customerOtp!;
        const hints = () => log.mock.calls.filter(([line]) => String(line).startsWith('Sign-in code not captured:')).length;
        expect((await customer.requestCode(f.email)).delivered).toBe(true);
        expect(hints()).toBe(0);
        expect(await customer.requestCode(f.email)).toEqual({ delivered: false });
        expect(hints()).toBe(1);
        // The operator sign-in has its own refusal path.
        expect(await bindings.authHandlers!.operatorOtp!.requestCode('unknown-operator@example.test')).toEqual({ delivered: false });
        expect(hints()).toBe(2);
        expect(log.mock.calls.flat().join('')).not.toContain('unknown-operator@example.test');
        expect(log.mock.calls.flat().join('')).toMatch(/not eligible, or its limit of 1 code per minute and 5 per hour is reached\. Check the address\. Wait a minute/u);
        expect(log.mock.calls.flat().join('')).not.toContain(f.email);
      } finally { await bindings.close(); }
    });
  } finally { log.mockRestore(); }
}, 10_000);

it('routes actual customer and operator codes to the guarded inbox, expires codes, then runs the scheduled receipt once', async () => {
  const { composeNativeBindings } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { createOriginPolicy } = await import('../../examples/neutral-store/host/origin-policy.ts');
  const { runScheduledRenewal } = await import('../../examples/neutral-store/host/scheduled-renewal.ts');
  const { createPostgresOperatorIdentityStore } = await import('@openlup/platform/identity');
  const f = await fixture('paid'), store = config();
  store.supportEmail = 'help@example.test';
  const operators = createPostgresOperatorIdentityStore({ connectionString: runtimeUrl });
  try { await operators.bootstrapFirstAdministrator({ email: f.email }); } finally { await operators.close(); }
  const inbox = createInMemoryEmailTransport();
  const email = {
    env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
      OPENLUP_EMAIL_TEST_RECIPIENT: f.email, OPENLUP_EMAIL_API_KEY: 'synthetic' },
    createTransport: (policy: import('@openlup/platform/communications').EmailEgressPolicy) =>
      createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }),
  };
  await local(async directory => {
    const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, 4319), store,
      undefined, undefined, { email, captureDirectory: directory });
    try {
      const customer = bindings.authHandlers!.customerOtp!, operator = bindings.authHandlers!.operatorOtp!;
      expect((await customer.requestCode(f.email, 'pl')).delivered).toBe(true);
      const readCode = (index: number) => inbox.sent[index]?.text?.match(/\b\d{6}\b/u)?.[0] ?? '';
      expect(readCode(0).length).toBe(6);
      expect(inbox.sent[0]?.subject).toContain('logowania');
      await owner.query(`UPDATE public.customer_identity_challenges SET created_at=now()-interval '11 minutes',
        expires_at=now()-interval '1 minute' WHERE client_id=$1`, [f.clientId]);
      expect((await customer.verifyCode({ email: f.email, code: readCode(0) })).ok).toBe(false);
      expect((await operator.requestCode(f.email)).delivered).toBe(true);
      expect(readCode(1).length).toBe(6);
      const proof = { email: f.email, code: readCode(1) };
      expect((await operator.verifyCode(proof)).ok).toBe(true);
      expect((await operator.verifyCode(proof)).ok).toBe(false);
      const run = () => runScheduledRenewal(runtimeUrl, store, { email, diagnostics: true, capture: createPrivateCapture(directory) });
      expect((await run())?.paidMail).toMatchObject({ emailMode: 'test', processed: 1 });
      expect((await run())?.paidMail).toMatchObject({ claimed: 0 });
      expect(inbox.sent.length).toBe(3);
      expect(inbox.sent.every(message => message.to === f.email && message.text?.includes(store.supportEmail!))).toBe(true);
      expect(inbox.sent[2]?.text).toContain(f.orderId);
      expect(await readdir(directory)).toEqual([]);
    } finally { await bindings.close(); }
  });
}, 10_000);

it.each(['expired', 'paid'])('uses the Polish guest contact for a real %s replacement and keeps its own order binding', async outcome => {
  const { composeNativeBindings } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { createOriginPolicy } = await import('../../examples/neutral-store/host/origin-policy.ts');
  const { dispatchAction } = await import('../../examples/neutral-store/host/bindings.ts');
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const { hashCheckoutRecoveryToken } = await import('@openlup/platform/commerce/server');
  const { copy } = await import('../../examples/neutral-store/owned/copy.ts');
  const store = config(), publicOrigin = 'http://localhost:4319', address = randomUUID() + '@example.test';
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const inbox = createInMemoryEmailTransport();
  const email = {
    env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
      OPENLUP_EMAIL_TEST_RECIPIENT: address, OPENLUP_EMAIL_API_KEY: 'synthetic' },
    createTransport: (policy: import('@openlup/platform/communications').EmailEgressPolicy) =>
      createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }),
  };
  await local(async directory => {
    const capture = createPrivateCapture(directory), delivery = createStoreEmailDelivery({ ...email, receipts });
    const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, 4319), store,
      { current: 'fixture-only-acceptance-key-00000000000000' }, undefined, { email, captureDirectory: directory });
    const call = async (operation: Parameters<typeof dispatchAction>[1], payload: Record<string, unknown>) => {
      const result = await dispatchAction(bindings, operation, payload, { config: store, commandKey: randomUUID(),
        actor: { customerRef: null, operatorRef: null, requestOrigin: publicOrigin,
          requesterKey: createHash('sha256').update(randomUUID()).digest('hex') } });
      if (!result.ok) throw new Error(operation + '_' + result.code);
      return result.value as Record<string, string>;
    };
    const expire = async (id: string) => {
      await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '30 minutes' WHERE id=$1", [id]);
      await owner.query(`UPDATE public.fulfillment_inventory_reservations SET created_at=now()-interval '30 minutes',
        expires_at=now()-interval '5 minutes' WHERE purchase_order_id=$1`, [id]);
    };
    const run = (mailbox = capture) => runCheckoutRecovery({ executor: runtime, config: store, publicOrigin, capture: mailbox, delivery });
    const changeAddress = (order: string, email: string) => owner.query(`UPDATE public.clients SET email=$2
      WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1)`, [order, email]);
    try {
      const input = {
        locale: 'pl', email: address, configuration: store.id, country: store.market.country,
        termsAccepted: true, termsRevision: store.legal.revision, firstName: 'Example', lastName: 'Buyer',
        phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
        cart: { schemaVersion: 1, configuration: store.id, mode: 'one_time', cadenceDays: null,
          lines: [{ sku: store.offer.products[0]!.sku, quantity: 1 }] },
      };
      const quote = await call('offer.validate', input);
      const { orderRef, token } = await call('checkout.create', { ...input, expectedTotal: quote.expectedTotal });
      const prefix = store.renewal.notices.copy.pl.amount + ': ';
      const amount = inbox.sent[0]?.text?.split('\n').find(line => line.startsWith(prefix))?.slice(prefix.length);
      expect(amount).toBeTruthy();
      await call('payment.simulate', { orderRef, token, outcome: 'refused' });
      await expire(orderRef!);
      if (outcome === 'expired') {
        const original = { kind: 'checkout-recovery', orderRef: orderRef!, email: address, locale: 'pl' };
        // An order from an earlier release has only its private record.
        await owner.query("UPDATE public.commerce_orders SET metadata=metadata-'starterContact' WHERE id=$1", [orderRef]);
        await capture.writeOnce('checkout-recovery:' + orderRef, { ...original, origin: publicOrigin, channelKey: 'sandbox' });
        // Re-claim the same expiry under legacy, incomplete and mismatched private records.
        const contacts: Record<string, string>[] = [
          { completionUrl: 'http://127.0.0.1:4319/' }, { origin: publicOrigin }, { channelKey: 'sandbox' },
          { origin: publicOrigin, channelKey: 'other' }, { origin: 'http://127.0.0.1:4319', channelKey: 'sandbox' },
        ];
        for (const [index, fields] of contacts.entries()) {
          const incompatible = createPrivateCapture(join(directory, 'contact-' + index));
          await incompatible.writeOnce('checkout-recovery:' + orderRef, { ...original, ...fields });
          await run(incompatible);
          expect(inbox.sent.length).toBe(1);
          const held = await owner.query(`UPDATE public.outbox_events SET available_at=now()
            WHERE aggregate_id=$1 AND event_type='commerce.checkout.expired' AND status='failed' RETURNING attempts,error`, [orderRef]);
          const error = !fields.origin || fields.origin !== publicOrigin ? 'starter_checkout_mail_origin_unavailable'
            : fields.channelKey ? 'starter_checkout_mail_identity_changed' : 'starter_checkout_mail_channel_unavailable';
          expect(held.rows).toEqual([{ attempts: index + 1, error }]);
        }
        // The expiry notice carries the recovery link, so it never follows a corrected address.
        await changeAddress(orderRef!, randomUUID() + '@example.test');
        await run();
        expect(inbox.sent.length).toBe(1);
        const held = await owner.query(`UPDATE public.outbox_events SET available_at=now()
          WHERE aggregate_id=$1 AND event_type='commerce.checkout.expired' AND status='failed' RETURNING attempts,error`, [orderRef]);
        expect(held.rows).toEqual([{ attempts: contacts.length + 1, error: 'starter_checkout_mail_identity_changed' }]);
        await changeAddress(orderRef!, address);
      }
      await run();
      expect(inbox.sent.at(-1)?.subject).toBe(copy.pl.checkoutExpiredSubject);
      expect((await owner.query(`SELECT count(*)::int AS count FROM public.outbox_events
        WHERE aggregate_id=$1 AND event_type='commerce.checkout_recovery'`, [orderRef])).rows[0].count).toBe(0);
      const { latestOrderRef, attemptRef } = await call('checkout.recovery', { action: 'pay', token });
      expect(latestOrderRef).not.toBe(orderRef);
      expect(await capture.read('checkout-recovery:' + latestOrderRef)).toBeNull();
      const count = inbox.sent.length;
      if (outcome === 'paid') {
        await call('checkout.recoverySimulate', { token, orderRef: latestOrderRef, attemptRef, outcome: 'captured' });
        await createPaidMailHost({ executor: runtime, config: store, capture, delivery }).run();
        expect(inbox.sent[count]?.subject).toBe(store.renewal.notices.copy.pl.paid.subject);
        expect(inbox.sent[count]?.text).toContain('Razem: ' + amount);
      } else {
        await expire(latestOrderRef!);
        await run();
        expect(inbox.sent[count]?.subject).toBe(copy.pl.checkoutExpiredSubject);
        const link = new URL(inbox.sent[count]!.text!.split('\n').find(line => line.startsWith(publicOrigin + '/'))!);
        const hash = hashCheckoutRecoveryToken(link.searchParams.get('token')!);
        expect((await runtime.query('SELECT order_id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1', [hash])).rows)
          .toEqual([{ order_id: latestOrderRef }]);
      }
      expect(inbox.sent.length).toBe(count + 1);
      expect(inbox.sent[count]?.text).toContain(latestOrderRef!);
      if (outcome === 'paid') {
        const shipment = await dispatchShipment(latestOrderRef!);
        // A linkless notice follows the corrected address in the original checkout language.
        // Test mode admits one mailbox, so this delivery admits only the corrected address.
        const corrected = randomUUID() + '@example.test';
        const correctedDelivery = createStoreEmailDelivery({ ...email,
          env: { ...email.env, OPENLUP_EMAIL_TEST_RECIPIENT: corrected }, receipts });
        await changeAddress(latestOrderRef!, corrected);
        await createPaidMailHost({ executor: runtime, config: store, capture, delivery: correctedDelivery }).run();
        expect(inbox.sent).toHaveLength(count + 2);
        expect(inbox.sent.at(-1)).toMatchObject({ to: corrected, subject: 'Przesyłka nadana' });
        expect(inbox.sent.at(-1)?.text).toContain(latestOrderRef!);
        expect(inbox.sent.at(-1)?.text).toContain(shipment);
      }
    } finally { await bindings.close(); }
  }).finally(() => receipts.close());
}, 10_000);

/** One open order through the real purchase, with the owned ports of a store that sends test mail. */
async function openOrder(work: (order: Awaited<ReturnType<typeof placeOpenOrder>>) => Promise<void>, email?: string) {
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try { await local(async directory => {
    const order = await placeOpenOrder(directory, receipts, email);
    try { await work(order); } finally { for (const close of order.closing) await close(); }
  }); } finally { await receipts.close(); }
}
async function administrator() {
  const id = randomUUID();
  await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [id, `${id}@example.invalid`]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES($1,'admin','active','legacy',now())`, [id]);
  await owner.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT (principal_id) DO UPDATE SET active=true', [id]);
  return id;
}
const recoveryKeyring = { current: 'fixture-only-acceptance-key-00000000000000' };
async function placeOpenOrder(directory: string, receipts: ReturnType<typeof createPostgresTransactionalDeliveryStore>, profileEmail?: string) {
  const { composeNativeBindings } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { composePortalCapabilities } = await import('../../examples/neutral-store/host/e4-composition.ts');
  const { createOriginPolicy } = await import('../../examples/neutral-store/host/origin-policy.ts');
  const { dispatchAction } = await import('../../examples/neutral-store/host/bindings.ts');
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const { createPostgresAccountLinkStore } = await import('@openlup/platform/identity');
  const store = config(), publicOrigin = 'http://localhost:4319', closing: (() => Promise<unknown>)[] = [];
  const operatorRef = await administrator();
  let address = randomUUID() + '@example.test', customer: { principalRef: string; customerRef: string } | undefined;
  if (profileEmail) {
    const accounts = createPostgresAccountLinkStore({ connectionString: runtimeUrl }), principalRef = randomUUID();
    try {
      const { id } = await accounts.createAccount({ email: address, principalId: principalRef, acquisitionSource: 'fixture', lifecycleStage: 'customer' });
      await owner.query('UPDATE public.clients SET email=$2 WHERE id=$1', [id, profileEmail]);
      customer = { principalRef, customerRef: id }; address = profileEmail.toLowerCase();
    } finally { await accounts.close(); }
  }
  const inbox = createInMemoryEmailTransport();
  const email = { env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
    OPENLUP_EMAIL_TEST_RECIPIENT: address, OPENLUP_EMAIL_API_KEY: 'synthetic' },
  createTransport: (policy: import('@openlup/platform/communications').EmailEgressPolicy) =>
    createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }) };
  const delivery = createStoreEmailDelivery({ ...email, receipts });
  let captureDirectory = join(directory, 'first'), cookie = '';
  const compose = async () => {
    const composed = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, 4319), store,
      recoveryKeyring, undefined, { email, captureDirectory });
    closing.push(() => composed.close());
    return composed;
  };
  let bindings = await compose();
  const actor = { customerRef: null, operatorRef: null, ...customer, requestOrigin: publicOrigin,
    requesterKey: createHash('sha256').update(randomUUID()).digest('hex') };
  const call = async (operation: Parameters<typeof dispatchAction>[1], payload: Record<string, unknown>,
    commandKey: string = randomUUID(), as: Parameters<typeof dispatchAction>[3]['actor'] = actor) => {
    const result = await dispatchAction(bindings, operation, payload, { config: store, commandKey, actor: as,
      requestCookie: cookie, setCookie: value => { cookie = value.split(';')[0]!; } });
    return result as { ok: boolean; code?: string; replayed?: boolean; value: Record<string, string> };
  };
  const input = { locale: 'pl', ...(profileEmail ? {} : { email: address }), configuration: store.id, country: store.market.country,
    termsAccepted: true, termsRevision: store.legal.revision, firstName: 'Example', lastName: 'Buyer',
    phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
    cart: { schemaVersion: 1, configuration: store.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: store.offer.products[0]!.sku, quantity: 1 }] } };
  const quote = await call('offer.validate', input);
  const purchase = { ...input, expectedTotal: quote.value.expectedTotal }, commandKey = randomUUID();
  const created = await call('checkout.create', purchase, commandKey);
  if (!created.ok) throw new Error('open_order_' + created.code);
  const orderId = created.value.orderRef!, token = created.value.token!;
  const checkoutMail = (mode: 'test' | 'capture' = 'test') => runCheckoutRecovery({ executor: runtime, config: store, publicOrigin,
    capture: createPrivateCapture(captureDirectory), ...(mode === 'test' ? { delivery } : {}) });
  return { orderId, token, address, publicOrigin, store, inbox, call, purchase, commandKey, actor, closing, delivery,
    capture: () => createPrivateCapture(captureDirectory),
    /** A new container starts with an empty private folder. */
    async loseFolder() { captureDirectory = join(directory, randomUUID()); bindings = await compose(); },
    async operatorLink(channel: 'copy' | 'email') {
      const actions = composePortalCapabilities(runtime, async () => true, recoveryKeyring, createPrivateCapture(captureDirectory));
      return actions['operator.paymentLink']!({ orderRef: orderId, delivery: channel }, { config: store, commandKey: randomUUID(),
        actor: { ...actor, operatorRef } });
    },
    metadata: async (id = orderId) => (await owner.query("SELECT metadata->'starterContact' AS contact FROM public.commerce_orders WHERE id=$1", [id])).rows[0].contact,
    dropContact: () => owner.query("UPDATE public.commerce_orders SET metadata=metadata-'starterContact' WHERE id=$1", [orderId]),
    moveAddress: (to: string) => owner.query(`UPDATE public.clients SET email=$2
      WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1)`, [orderId, to]),
    async waitForReminder() {
      await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [orderId]);
      await owner.query("UPDATE public.commerce_settlement_intents SET updated_at=now()-interval '2 hours' WHERE order_id=$1", [orderId]);
      await owner.query(`UPDATE public.fulfillment_inventory_reservations SET expires_at=now()+interval '1 day' WHERE purchase_order_id=$1`, [orderId]);
    },
    async expire() {
      // A new price needs a declined payment and a closed order.
      expect(await call('payment.simulate', { orderRef: orderId, token, outcome: 'refused' })).toMatchObject({ ok: true });
      await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '30 minutes' WHERE id=$1", [orderId]);
      await owner.query(`UPDATE public.fulfillment_inventory_reservations SET created_at=now()-interval '30 minutes',
        expires_at=now()-interval '5 minutes' WHERE purchase_order_id=$1`, [orderId]);
      await checkoutMail();
    },
    checkoutMail,
    events: async (kind = 'commerce.checkout_recovery') => (await owner.query(`SELECT id,status,attempts,error,metadata->>'skipped' AS skipped
      FROM public.outbox_events WHERE aggregate_id=$1 AND event_type=$2 ORDER BY created_at,id`, [orderId, kind])).rows,
  };
}

it('reminds the buyer and offers a new price after the private folder is gone', async () => {
  await openOrder(async order => {
    // A repeat from another shop address keeps the first contact.
    const repeat = await order.call('checkout.create', order.purchase, order.commandKey, { ...order.actor, requestOrigin: 'http://127.0.0.1:4319' });
    expect(repeat).toMatchObject({ ok: true, replayed: true, value: { orderRef: order.orderId } });
    await order.loseFolder();
    await order.waitForReminder();
    const before = order.inbox.sent.length;
    await order.checkoutMail();
    expect(await order.events()).toMatchObject([{ status: 'processed', skipped: null }]);
    expect(order.inbox.sent).toHaveLength(before + 1);
    expect(order.inbox.sent.at(-1)).toMatchObject({ to: order.address, text: expect.stringContaining('Kwota: ') });
    expect(order.inbox.sent.at(-1)?.text).toContain(order.publicOrigin + routes.completion.pl + '?token=');
    await order.expire();
    const priced = await order.call('checkout.recovery', { action: 'pay', token: order.token });
    expect(priced).toMatchObject({ ok: true, value: { originalOrderRef: order.orderId } });
    expect(await order.metadata()).toEqual(originalContact({ orderId: order.orderId, email: order.address }, 'pl', order.publicOrigin));
    // The replacement follows the contact of its first order and needs no copy.
    expect(await order.metadata(priced.value.latestOrderRef)).toBeNull();
    // A purchase without an admitted shop address still works. Its order has no contact.
    const unaddressed = await order.call('checkout.create', order.purchase, randomUUID(), { ...order.actor, requestOrigin: undefined });
    expect(unaddressed).toMatchObject({ ok: true });
    expect(await order.metadata(unaddressed.value.orderRef)).toBeNull();
  });
}, 20_000);

it.each(['test', 'capture'] as const)('refuses a %s payment link once by name when the original address is unknown or changed', async mode => {
  for (const [change, code] of [['lost', 'starter_checkout_mail_contact_missing'], ['changed', 'starter_checkout_mail_contact_changed']] as const) {
    await openOrder(async order => {
      if (change === 'lost') { await order.dropContact(); await order.loseFolder(); }
      await order.moveAddress(randomUUID() + '@example.test');
      await order.waitForReminder();
      const before = order.inbox.sent.length;
      for (let pass = 0; pass < 2; pass++) await order.checkoutMail(mode);
      const [event, ...others] = await order.events();
      expect(others).toEqual([]);
      expect(event).toMatchObject({ status: 'processed', attempts: 1, skipped: code });
      expect(order.inbox.sent).toHaveLength(before);
      expect(await order.capture().read('checkout-mail:' + event.id)).toBeNull();
      expect((await mailHistory(runtime, { capture: order.capture(), delivery: order.delivery }, order.store,
        { scope: 'order', reference: order.orderId })).items.find(item => item.messageId === event.id)).toMatchObject({ suppression: code });
      await order.expire();
      expect(await order.events('commerce.checkout.expired')).toMatchObject([{ status: 'processed', attempts: 1, skipped: code }]);
      expect(order.inbox.sent).toHaveLength(before);
      expect(await order.call('checkout.recovery', { action: 'pay', token: order.token })).toMatchObject({ ok: false, code: 'starter_recovery_order_changed' });
    });
  }
}, 40_000);

it('refuses a requested mail link before it revokes the earlier links and still lets the operator copy one', async () => {
  for (const [change, code] of [['lost', 'starter_checkout_mail_contact_missing'], ['changed', 'starter_checkout_mail_contact_changed']] as const) {
    await openOrder(async order => {
      const live = async () => (await owner.query(`SELECT count(*)::int AS count FROM public.commerce_checkout_recovery_tokens
        WHERE order_id=$1 AND revoked_at IS NULL`, [order.orderId])).rows[0].count;
      expect(await order.call('checkout.tokenPay', { token: order.token, methodKey: 'primary' })).toMatchObject({ ok: true });
      if (change === 'lost') { await order.dropContact(); await order.loseFolder(); }
      else await order.moveAddress(randomUUID() + '@example.test');
      const links = await live();
      expect(links).toBeGreaterThan(0);
      expect(await order.operatorLink('email')).toEqual({ ok: false, code });
      expect(await order.call('checkout.paymentLink', {})).toMatchObject({ ok: false, code });
      expect(await live()).toBe(links);
      expect(await order.events()).toEqual([]);
      // The link that the buyer already has still opens the order.
      expect(await order.call('checkout.recovery', { action: 'inspect', token: order.token })).toMatchObject({ ok: true });
      const copied = await order.operatorLink('copy');
      expect(copied).toMatchObject({ ok: true, value: { emailQueued: false } });
    });
  }
  // The same requests work for an unchanged contact without its private folder.
  await openOrder(async order => {
    expect(await order.call('checkout.tokenPay', { token: order.token, methodKey: 'primary' })).toMatchObject({ ok: true });
    await order.loseFolder();
    expect(await order.call('checkout.paymentLink', {})).toMatchObject({ ok: true, value: { sent: true } });
    expect(await order.operatorLink('email')).toMatchObject({ ok: true, value: { emailQueued: true } });
  });
}, 40_000);

it('refuses every requested link of an expired order that can get no new price, and copies one that can', async () => {
  for (const [change, code] of [['lost', 'starter_checkout_mail_contact_missing'], ['changed', 'starter_checkout_mail_contact_changed']] as const) {
    await openOrder(async order => {
      const live = async () => (await owner.query(`SELECT count(*)::int AS count FROM public.commerce_checkout_recovery_tokens
        WHERE order_id=$1 AND revoked_at IS NULL`, [order.orderId])).rows[0].count;
      await order.expire();
      if (change === 'lost') { await order.dropContact(); await order.loseFolder(); }
      else await order.moveAddress(randomUUID() + '@example.test');
      const links = await live();
      expect(links).toBeGreaterThan(0);
      expect(await order.operatorLink('copy')).toEqual({ ok: false, code });
      expect(await order.operatorLink('email')).toEqual({ ok: false, code });
      expect(await live()).toBe(links);
    });
  }
  // An order from before the stored contact keeps the address of its private record, also after a profile change.
  for (const legacy of [false, true]) await openOrder(async order => {
    await order.expire();
    if (legacy) {
      await order.dropContact(); await order.loseFolder();
      await order.capture().writeOnce('checkout-recovery:' + order.orderId, { kind: 'checkout-recovery', orderRef: order.orderId, email: order.address, locale: 'pl' });
      await order.moveAddress(randomUUID() + '@example.test');
    }
    const copied = await order.operatorLink('copy') as { ok: boolean; value: { token: string } };
    expect(copied).toMatchObject({ ok: true, value: { emailQueued: false } });
    expect(await order.call('checkout.recovery', { action: 'pay', token: copied.value.token }))
      .toMatchObject({ ok: true, value: { originalOrderRef: order.orderId } });
  });
}, 60_000);

it('offers a new price to a signed-in customer whose profile address has capital letters, and shows no contact data', async () => {
  await openOrder(async order => {
    await order.expire();
    expect(await order.call('checkout.recovery', { action: 'pay', token: order.token })).toMatchObject({ ok: true, value: { originalOrderRef: order.orderId } });
    const { emailDigest } = await order.metadata();
    expect(emailDigest).toBe(originalContact({ orderId: order.orderId, email: order.address }).emailDigest);
    for (const read of [await order.call('account.orders', {}), await order.call('account.orderDetail', { orderRef: order.orderId }),
      await order.call('checkout.recovery', { action: 'inspect', token: order.token })]) {
      expect(read).toMatchObject({ ok: true });
      expect(JSON.stringify(read)).not.toMatch(new RegExp('starterContact|' + emailDigest, 'u'));
    }
  }, `Mixed.Case-${randomUUID()}@Example.test`);
}, 20_000);

it('removes the contact with a customer erasure and never falls back to the private record', async () => {
  const { createStarterPersonalDataRegistry } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { createAccountEventPrivacyContributor } = await import('@openlup/platform/account-support');
  const { createPersonalDataContributorRegistry, createPostgresPrivacyStore, createPostgresPrivacyUnitOfWork, createPrivacyOperations } = await import('@openlup/platform/identity');
  const unitOfWork = createPostgresPrivacyUnitOfWork({ connectionString: runtimeUrl });
  try { await openOrder(async order => {
    const clientId = (await owner.query('SELECT client_id FROM public.commerce_orders WHERE id=$1', [order.orderId])).rows[0].client_id;
    const actor = { principalId: await administrator() };
    // The starter leaves the policy for account events to the store, which refuses an erasure until it is decided.
    const decided = createAccountEventPrivacyContributor({ read: async () => ({ available: true, data: [] }), assess: async () => 'retain' as const });
    const registry = createPersonalDataContributorRegistry(createStarterPersonalDataRegistry().contributors.map(contributor =>
      contributor.id === decided.id ? decided : contributor), { requiredContributorIds: [] });
    const privacy = createPrivacyOperations({ store: createPostgresPrivacyStore(), registry, unitOfWork,
      now: () => new Date(), randomId: randomUUID });
    const subject = { kind: 'contact' as const, contactId: clientId };
    expect((await privacy.export(actor, subject)).documents.find(document => document.contributorId === 'starter-checkout-contacts'))
      .toMatchObject({ data: [{ orderRef: order.orderId, locale: 'pl', origin: order.publicOrigin }] });
    const { emailDigest } = await order.metadata();
    await order.capture().writeOnce('checkout-recovery:' + order.orderId, { kind: 'checkout-recovery', orderRef: order.orderId,
      email: order.address, locale: 'pl', origin: order.publicOrigin, channelKey: 'sandbox' });
    await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [order.orderId]);
    expect(await privacy.erase(actor, { subject, idempotencyKey: randomUUID() })).toMatchObject({ outcome: 'ERASED' });
    const row = (await owner.query('SELECT to_jsonb(o)::text AS row FROM public.commerce_orders o WHERE id=$1', [order.orderId])).rows[0].row;
    for (const value of ['starterContact', emailDigest, order.address]) expect(row).not.toContain(value);
    // Even the original address, set again by hand, does not bring the private record back.
    await order.moveAddress(order.address);
    const { mailedLinkRefusal } = await import('../../examples/neutral-store/host/order-mail.ts');
    const { originalCheckoutEmail, readFrozenCheckoutEmail } = await import('../../examples/neutral-store/host/checkout-recovery.ts');
    expect(await mailedLinkRefusal(runtime, order.capture(), order.orderId)).toBe('starter_checkout_mail_contact_changed');
    expect(await readFrozenCheckoutEmail(order.orderId, order.capture())).toBe(order.address);
    expect(await originalCheckoutEmail(runtime, order.orderId, order.capture())).toBeNull();
  }); } finally { await unitOfWork.close(); }
}, 20_000);

it('dispatches the installed paid-to-cancelled trigger while leaving unpaid cancellations silent', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const f = await fixture('paid');
  await fixture('cancelled');
  await owner.query("UPDATE public.commerce_orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [f.orderId]);
  const events = (await owner.query("SELECT id FROM public.outbox_events WHERE event_type='commerce.order.cancelled'")).rows;
  expect(events).toHaveLength(1);
  await local(async directory => {
    const capture = createPrivateCapture(directory);
    const run = () => runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', capture });
    await createPaidMailHost({ executor: runtime, config: config(), capture }).run();
    await run();
    expect(await capture.read('checkout-mail:' + events[0].id)).toMatchObject({
      kind: 'order_cancelled', recipient: f.email, body: expect.stringContaining(f.orderId), recoveryUrl: null,
    });
    expect((await owner.query('SELECT status FROM public.outbox_events WHERE id=$1', [events[0].id])).rows[0].status).toBe('processed');
    await expectCaptured(capture, f.orderId, events[0].id);
  });
}, 10_000);

it('sends a cancellation to a corrected address without a link and holds it for an erased customer', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const cancel = async (erased: boolean) => {
    const f = await fixture('paid'), corrected = randomUUID() + '@example.test';
    await local(async directory => {
      const capture = createPrivateCapture(directory);
      await capture.writeOnce('checkout-recovery:' + f.orderId,
        { kind: 'checkout-recovery', orderRef: f.orderId, email: f.email, locale: 'pl' });
      await createPaidMailHost({ executor: runtime, config: config(), capture }).run();
      await owner.query('UPDATE public.clients SET email=$2 WHERE id=$1', [f.clientId, corrected]);
      if (erased) {
        const actor = randomUUID();
        await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [actor, `${actor}@example.invalid`]);
        await owner.query(`INSERT INTO public.identity_privacy_erasures
          (erasure_id,idempotency_key,client_id,actor_principal_id,contract_version,contributor_versions,dispositions,retained_obligations,completed_at)
          VALUES (gen_random_uuid(),gen_random_uuid(),$1,$2,'identity.erasure.v1',
            '{"tax-calculations":"commerce.tax-calculations.v1"}','{}','[]',clock_timestamp())`, [f.clientId, actor]);
      }
      await owner.query("UPDATE public.commerce_orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [f.orderId]);
      const [event] = (await owner.query(`SELECT id FROM public.outbox_events
        WHERE event_type='commerce.order.cancelled' AND aggregate_id=$1`, [f.orderId])).rows;
      await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', capture });
      const status = (await owner.query('SELECT status,error FROM public.outbox_events WHERE id=$1', [event.id])).rows[0];
      if (erased) {
        expect(await capture.read('checkout-mail:' + event.id)).toBeNull();
        expect(status).toEqual({ status: 'failed', error: 'starter_checkout_mail_identity_changed' });
      } else {
        expect(await capture.read('checkout-mail:' + event.id)).toMatchObject({
          kind: 'order_cancelled', recipient: corrected, locale: 'pl', body: expect.stringContaining(f.orderId), recoveryUrl: null,
        });
        expect(status).toEqual({ status: 'processed', error: null });
      }
    });
  };
  await cancel(false);
  await cancel(true);
}, 10_000);

it('rechecks the initial decline link and paid state, and dispatches native checkout expiry', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const { generateCheckoutRecoveryToken, hashCheckoutRecoveryToken } = await import('@openlup/platform/commerce/server');
  const expired = await fixture('pending_payment');
  await keepContact(expired);
  await owner.query("UPDATE public.commerce_orders SET status='expired',created_at=now()-interval '2 days' WHERE id=$1", [expired.orderId]);
  const events: string[] = [], orders: string[] = [];
  for (const status of ['live', 'stale', 'paid']) {
    const f = await fixture(status === 'paid' ? 'paid' : 'pending_payment');
    await keepContact(f);
    const token = generateCheckoutRecoveryToken();
    await owner.query(`INSERT INTO public.commerce_checkout_recovery_tokens(order_id,client_id,token_hash,created_at,expires_at)
      VALUES($1,$2,$3,now()-interval '2 hours',now() + $4::interval)`,
    [f.orderId, f.clientId, hashCheckoutRecoveryToken(token), status === 'stale' ? '-1 hour' : '1 hour']);
    const event = (await owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
      VALUES('commerce_order',$1::uuid,'commerce.payment.failed','payment_failed:'||$1::text,$2,$3) RETURNING id`,
    [f.orderId, { orderUuid: f.orderId, orderId: 'order_' + f.orderId, recoveryToken: token },
      { source: 'payment_provider_result_apply_recoverable_decline' }])).rows[0];
    events.push(event.id);
    orders.push(f.orderId);
  }
  await local(async directory => {
    const capture = createPrivateCapture(directory);
    await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', capture });
    expect((await capture.read('checkout-mail:' + events[0]) as { kind: string })?.kind).toBe('payment_failed');
    for (const id of events.slice(1)) expect(await capture.read('checkout-mail:' + id)).toBeNull();
    const expiry = (await owner.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.checkout.expired'", [expired.orderId])).rows[0];
    expect((await capture.read('checkout-mail:' + expiry.id) as { kind: string })?.kind).toBe('checkout_expired');
    await expectCaptured(capture, expired.orderId, expiry.id);
    await expectCaptured(capture, orders[0]!, events[0]!);
  });
}, 10_000);

it('keeps the original order and settled payment through checkout and receipt mailbox failure', async () => {
  await local(async directory => {
    const blocked = join(directory, 'file');
    await writeFile(blocked, 'not a directory');
    const orderId = await realPurchase(directory, config(), blocked);
    const host = createPaidMailHost({ executor: runtime, config: config(), capture: createPrivateCapture(blocked) });
    expect(await host.run()).toMatchObject({ claimed: 1, processed: 0 });
    expect((await runtime.query(`SELECT o.status,i.status AS payment FROM public.commerce_orders o
      JOIN public.commerce_settlement_intents i ON i.order_id=o.id
      WHERE o.client_id=(SELECT client_id FROM public.commerce_orders WHERE id=$1)`, [orderId])).rows)
      .toEqual([{ status: 'paid', payment: 'settled' }]);
  });
}, 10_000);

it('routes post-purchase mail by parcel and paid component and requires independent refund evidence', async () => {
  const { bundleFixture } = await import('./checkoutBundleFixture.js');
  const { providerPayment, harness } = await import('./checkoutOrderRefunds.js');
  const bundle = await bundleFixture({ owner, runtime }, 'XTS');
  // One unit is linked, two support the mismatched amount, and one backs the equal approval.
  const first = await bundle.component(900), second = await bundle.component(4200);
  const code = await bundle.offer({ [first]: 4, [second]: 1 }, 7799);
  const pair = await bundle.purchase([{ lineKey: 'pair', mode: 'one_time', quantity: 1, bundle: { code } }]);
  const { orderId, clientId } = await pair.submit();
  const payment = await providerPayment({ runtime }, orderId, new Date().toISOString(), 7799, 'XTS');
  const email = clientId + '@example.invalid';
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const transport = createInMemoryEmailTransport({ idPrefix: 'post-purchase' });
      const delivery = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
        OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: email, OPENLUP_EMAIL_API_KEY: 'synthetic' },
        createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
          send: message => transport.send(message) }) });
      const store = config();
      const principal = randomUUID();
      await owner.query('UPDATE public.clients SET principal_id=$2 WHERE id=$1', [clientId, principal]);
      const host = () => createPaidMailHost({ executor: runtime, config: store,
        capture: createPrivateCapture(directory), delivery });
      function event(type: string, payload: Record<string, unknown> = {}) {
        const returned = type.startsWith('commerce.return.');
        return { id: randomUUID(), aggregate_type: returned ? 'commerce_return' : 'commerce_order',
          aggregate_id: returned ? String(payload.returnRequestId) : orderId, event_type: type,
          idempotency_key: randomUUID(), created_at: now, available_at: now, status: 'processing',
          attempts: 1, processed_at: null, error: null, metadata: {}, payload: { orderUuid: orderId, ...payload } };
      }
      const dispatch = (row: ReturnType<typeof event>) =>
        host().registry.get(row.event_type)!.handle(row, new AbortController().signal);
      async function sendOnce(row: ReturnType<typeof event>, ref: string) {
        const count = transport.sent.length;
        expect(await dispatch(row)).toMatchObject({ kind: 'processed', detail: { email: 'accepted' } });
        expect(await dispatch(row)).toMatchObject({ kind: 'processed', detail: { dedupe: 'email_already_sent' } });
        expect(transport.sent).toHaveLength(count + 1);
        const message = transport.sent[count]!;
        expect(message.to).toBe(email);
        expect(message.text).toContain(ref);
        expect(message.text).toContain(orderId);
        return message.text!;
      }
      const shipmentUuid = randomUUID(), replacement = randomUUID();
      await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('mail-test','3pl',true)");
      // Additional native shipments are replacements. One shipment can carry multiple tracking references.
      const addParcel = async (id: string, previous: string | null, tracking: string[]) => {
        await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,status,handed_over_at,
          create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
          VALUES($1,$2,'mail-test','3pl','handed_over',now(),$3,$4,$5,$6)`,
        [id, orderId, randomUUID(), previous ? 1 : 0, previous, previous ? 'lost' : null]);
        await owner.query(`INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id)
          SELECT $1,'tracking',ref FROM unnest($2::text[]) ref`, [id, tracking]);
      };
      await addParcel(shipmentUuid, null, ['ORIGINAL', 'OTHER']);
      const track = (id: string, providerTrackingId: string, status: string) =>
        runtime.query('SELECT public.fulfillment_operator_record_tracking($1,$2,$3,NULL)',
          [randomUUID(), id, { status, providerTrackingId }]);
      expect(await dispatch(event('commerce.shipment.dispatched', { shipmentUuid, trackingNumber: 'PARCEL-A' })))
        .toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      expect(await dispatch(event('commerce.shipment.delivered', { shipmentUuid })))
        .toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      await track(shipmentUuid, 'ORIGINAL', 'exception');
      expect(await dispatch(event('commerce.shipment.exception', { holdUuid: randomUUID() })))
        .toMatchObject({ kind: 'processed', detail: { skipped: 'internal_fulfillment_hold' } });
      await sendOnce(event('commerce.shipment.exception', { shipmentUuid, trackingNumber: 'ORIGINAL',
        customerNotification: 'shipment_exception' }), 'ORIGINAL');
      expect(await dispatch(event('commerce.shipment.exception', { shipmentUuid, trackingNumber: 'OTHER',
        customerNotification: 'shipment_exception' }))).toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      await addParcel(replacement, shipmentUuid, ['PARCEL-A', 'PARCEL-B']);
      expect(await dispatch(event('commerce.shipment.exception', { shipmentUuid, trackingNumber: 'ORIGINAL',
        customerNotification: 'shipment_exception' }))).toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      for (const trackingNumber of ['PARCEL-A', 'PARCEL-B']) {
        const text = await sendOnce(event('commerce.shipment.dispatched', { shipmentUuid: replacement, trackingNumber }), trackingNumber);
        expect(text).toMatch(/Delivery estimate unavailable|Brak prognozy doręczenia/);
        expect(text).toMatch(/Replacement parcel|Przesyłka zastępcza/);
        expect(text).not.toContain(trackingNumber === 'PARCEL-A' ? 'PARCEL-B' : 'PARCEL-A');
      }
      await track(replacement, 'PARCEL-A', 'delivered');
      expect(await sendOnce(event('commerce.shipment.delivered', { shipmentUuid: replacement, trackingNumber: 'PARCEL-A' }), 'PARCEL-A'))
        .toMatch(/Delivered on|Doręczono/);
      expect(await dispatch(event('commerce.shipment.dispatched', { shipmentUuid: replacement })))
        .toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      expect.soft(await dispatch(event('commerce.shipment.delivered', { shipmentUuid: replacement, trackingNumber: 'PARCEL-B' })))
        .toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      expect(await dispatch(event('commerce.shipment.delivered', { shipmentUuid, trackingNumber: 'ORIGINAL' })))
        .toMatchObject({ detail: { skipped: 'parcel_unconfirmed' } });
      const item = (await owner.query(`SELECT id, quantity, unit_amount_minor::int AS amount FROM public.commerce_order_items
        WHERE order_id=$1 AND coalesce(source_line_ordinal,line_ordinal)=1`, [orderId])).rows[0];
      expect(item).toMatchObject({ quantity: 4, amount: 900 });
      const request = async (status: 'approved' | 'rejected', mode = 'partial', amount = item.amount, quantity = 1) => {
        const id = randomUUID();
        await owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status,refund_mode,refund_amount_minor)
          VALUES ($1,$2,$3,'other','requested',$4,$5)`, [id, orderId, clientId, mode, amount]);
        await owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
          VALUES ($1,$2,$3,'quarantine','untrusted')`, [id, item.id, quantity]);
        await owner.query('UPDATE public.commerce_return_requests SET status=$2 WHERE id=$1', [id, status]);
        const [row] = (await owner.query('SELECT * FROM public.outbox_events WHERE aggregate_id=$1', [id])).rows;
        const body = await sendOnce(row, id);
        expect(body).toContain(first);
        expect(body).not.toContain(second);
        expect(body).not.toMatch(/refund|untrusted/i);
        return id;
      };
      await request('rejected');
      const returnRequestId = await request('approved');
      const { enqueueReturnReceipt, enqueuePartialRefund, enqueueAvailableDocument } =
        await import('../../examples/neutral-store/host/post-purchase-mail.ts');
      const persisted = async (type: string, aggregate: string) => {
        const { rows } = await runtime.query('SELECT * FROM public.outbox_events WHERE event_type=$1 AND aggregate_id=$2', [type, aggregate]);
        expect(rows).toHaveLength(1);
        return rows[0];
      };
      const received = event('commerce.return.received', { returnRequestId });
      expect(await dispatch(received)).toMatchObject({ detail: { skipped: 'return_unconfirmed' } });
      await expect(enqueueReturnReceipt(runtime, returnRequestId)).rejects.toThrow('starter_return_unconfirmed');
      const actor = randomUUID();
      await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'mail')", [actor]);
      await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [actor, actor + '@example.invalid']);
      await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
        VALUES ($1,'admin','active','legacy',now())`, [actor]);
      const { decideStock } = await import('../../examples/neutral-store/host/return-stock.ts');
      const { composeAdminPortalActions } = await import('../../examples/neutral-store/host/admin-composition.ts');
      const { createSessions } = await import('../../examples/neutral-store/host/sessions.ts');
      const admin = composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => true });
      const staff = { config: store, commandKey: randomUUID(), actor: { operatorRef: actor, customerRef: null } };
      const receive = (commandKey = staff.commandKey) => admin['operator.returnRecordReceipt']!({
        returnRef: returnRequestId.toUpperCase(), receivedCondition: 'intact', lines: [{ orderItemId: item.id, quantity: 1 }],
      }, { ...staff, commandKey });
      const invalidReceipt = (id: string, quantity = 1) => runtime.query("SELECT public.commerce_return_receive($1,$2,'intact',$3,$4)",
        [returnRequestId, actor, { [id]: quantity }, staff.commandKey]);
      const other = (await owner.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1 AND id<>$2', [orderId, item.id])).rows[0];
      const stock = await owner.connect();
      try {
        // This external stock owner records the movement itself under a unique item key.
        await stock.query('CREATE TEMP TABLE stock_movements (key text PRIMARY KEY, disposition text, quantity integer)');
        let calls = 0;
        const decide = (orderItemId: string, disposition: 'restock' | 'write_off' = 'restock') => decideStock(runtime, {
          readCondition: async id => (await stock.query('SELECT received_condition FROM public.commerce_return_receipts WHERE return_request_id=$1', [id]))
            .rows[0]?.received_condition ?? null,
          async decide(command) {
            calls++;
            expect(command).toEqual({ returnRequestId, orderId, actorUserId: actor, orderItemId: item.id, quantity: 1,
              receivedCondition: 'intact', disposition, idempotencyKey: 'return-stock:' + returnRequestId + ':' + item.id });
            const inserted = await stock.query('INSERT INTO stock_movements VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
              [command.idempotencyKey, command.disposition, command.quantity]);
            const prior = (await stock.query('SELECT disposition FROM stock_movements WHERE key=$1', [command.idempotencyKey])).rows[0];
            if (prior.disposition !== command.disposition) return { ok: false, code: 'return_stock_conflict' };
            return { ok: true, replayed: inserted.rowCount === 0 };
          },
        }, actor, { returnRef: returnRequestId, orderItemId, disposition });
        await expect(invalidReceipt(item.id, 2)).rejects.toThrow('contents');
        await expect(invalidReceipt(other.id)).rejects.toThrow('contents');
        expect(await decide(item.id)).toMatchObject({ ok: false });
        // A conflicting delivery identity must roll the physical receipt back too.
        const collision = await owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload)
          VALUES ('commerce_return',$1,$2,$3,'{}') RETURNING id`, [returnRequestId, received.event_type, 'return_received:' + returnRequestId]);
        await expect(receive()).rejects.toThrow('starter_post_purchase_event_conflict');
        await expect(enqueueReturnReceipt(runtime, returnRequestId)).rejects.toThrow('starter_return_unconfirmed');
        await owner.query('DELETE FROM public.outbox_events WHERE id=$1', [collision.rows[0].id]);
        const recorded = await receive();
        expect(recorded).toMatchObject({ ok: true, value: { returnRequestId } });
        expect(recorded).not.toHaveProperty('replayed', true);
        expect(await receive()).toMatchObject({ ok: true, replayed: true });
        expect(await receive(randomUUID())).toMatchObject({ ok: true, replayed: true });
        expect(await decide(other.id)).toMatchObject({ ok: false });
        expect(calls).toBe(0);
        expect(await decide(item.id)).toMatchObject({ ok: true, replayed: false });
        expect(await decide(item.id.toUpperCase())).toMatchObject({ ok: true, replayed: true });
        expect(await decide(item.id, 'write_off')).toEqual({ ok: false, code: 'return_stock_conflict' });
        expect((await stock.query('SELECT disposition, quantity FROM stock_movements')).rows).toEqual([{ disposition: 'restock', quantity: 1 }]);
        expect((await stock.query(`SELECT 1 FROM public.tax_transactions WHERE order_id=$1 AND status='reversed'
          UNION ALL SELECT 1 FROM public.payment_refund_evidence e JOIN public.commerce_settlement_intents i
          ON i.id=e.payment_intent_id WHERE i.order_id=$1`, [orderId])).rows).toEqual([]);
      } finally { stock.release(true); }
      const receiptEvent = await persisted(received.event_type, returnRequestId);
      expect(receiptEvent.payload).toEqual(received.payload);
      expect(await sendOnce(receiptEvent, returnRequestId)).not.toMatch(/refund/i);
      // A receipt that predates this producer must stay silent even with a fresh command key.
      await owner.query('DELETE FROM public.outbox_events WHERE id=$1', [receiptEvent.id]);
      expect(await receive(randomUUID())).toMatchObject({ ok: true, replayed: true });
      expect((await runtime.query('SELECT id FROM public.outbox_events WHERE event_type=$1', [received.event_type])).rows).toEqual([]);
      const refund = event('commerce.order.refund_processed', { returnRequestId, refundEvidenceVersion: 'provider-refund.v2',
        refundCents: item.amount, currency: 'XTS' });
      expect(await dispatch(refund)).toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      expect(host().registry.has('commerce.order.refunded')).toBe(false);
      const { external, command } = harness({ runtime }, orderId);
      // A partial return against an issued invoice can open a review, never a full reversal.
      const invoiceId = randomUUID();
      await owner.query(`WITH doc AS (INSERT INTO public.accounting_documents
        (id,order_id,document_ref,status,total_gross_minor,issued_at,provider_reference)
        VALUES($1,$2,'paid-pair','issued',7799,now(),'issued-pair') RETURNING id)
        INSERT INTO public.accounting_document_positions(document_id,position_ordinal,description,quantity,unit_gross_minor,total_gross_minor)
        SELECT id,1,'Pair',1,7799,7799 FROM doc`, [invoiceId, orderId]);
      await payment.refund('partially_refunded', item.amount, 'first');
      expect(await dispatch(refund)).toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      await expect(enqueuePartialRefund(runtime, returnRequestId)).rejects.toThrow('starter_refund_unconfirmed');
      await external.recordExternal({ ...command(1), providerEventId: 'evt:' + orderId + ':first' });
      expect(await dispatch(event('commerce.order.refund_processed', { ...refund.payload, refundCents: item.amount + 1 })))
        .toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      const refuseRefund = async (id: string) => {
        expect.soft(await dispatch(event('commerce.order.refund_processed', { ...refund.payload, returnRequestId: id })))
          .toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      };
      await refuseRefund(await request('approved', 'none'));
      await refuseRefund(await request('approved', 'partial', item.amount + 1, 2));
      // An equal amount does not name the return. The operator confirms which refund paid it.
      await refuseRefund(returnRequestId);
      await expect(enqueuePartialRefund(runtime, returnRequestId)).rejects.toThrow('starter_refund_unconfirmed');
      const { rows: [{ linked }] } = await runtime.query(`SELECT public.payment_return_refund_link($1,
        (public.payment_return_refund($2,$1)#>>'{refunds,0,refundId}')::uuid) AS linked`, [returnRequestId, orderId]);
      expect(linked).toMatchObject({ orderId, amountMinor: item.amount, approvedMinor: item.amount, replayed: false });
      const partialId = await enqueuePartialRefund(runtime, returnRequestId.toUpperCase());
      expect(await enqueuePartialRefund(runtime, returnRequestId)).toBe(partialId);
      const partial = await persisted(refund.event_type, orderId);
      expect(partial.id).toBe(partialId);
      expect(partial.payload).toEqual(refund.payload);
      const refunded = await sendOnce(partial, returnRequestId);
      expect(refunded).toMatch(/refund/i);
      expect(refunded).toContain('XTS');
      // The store's own event for one part carries that amount, and the signed event that confirmed it.
      const own = (providerEventId: string) => event('commerce.order.refund_processed', { refundEvidenceVersion: 'provider-refund.v2',
        refundCents: item.amount, refundedCents: item.amount, providerEventId, currency: 'XTS' });
      expect(await dispatch(own('evt:' + orderId + ':other'))).toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      const part = await sendOnce(own('evt:' + orderId + ':first'), orderId);
      expect(part).toContain((item.amount / 100).toFixed(2));
      expect(part).not.toContain('Total refunded');
      const { composePortalCapabilities } = await import('../../examples/neutral-store/host/e4-composition.ts');
      const { operatorSupport } = await import('../../examples/neutral-store/host/support.ts');
      const ask = composePortalCapabilities(runtime, async () => false)['account.invoiceCorrection']!;
      const correction = await ask({ invoiceId, reason: 'Partial return' }, { config: store, commandKey: randomUUID(),
        actor: { principalRef: principal, customerRef: clientId, operatorRef: null } });
      if (!correction.ok) throw new Error(correction.code);
      const review = operatorSupport(runtime, async () => actor);
      const decision = { action: 'forwarded', requestId: (correction.value as { eventId: string }).eventId };
      expect(await review(decision, staff)).toMatchObject({ ok: true, value: { requests: [
        { entityId: invoiceId, invoiceOrderRef: orderId, status: 'forwarded' }] } });
      expect((await runtime.query('SELECT id,status FROM public.accounting_documents WHERE order_id=$1', [orderId])).rows)
        .toEqual([{ id: invoiceId, status: 'issued' }]);
      // A second equal approval has no refund of its own, and it cannot take the one of the first.
      const equal = await request('approved');
      await refuseRefund(equal);
      await expect(enqueuePartialRefund(runtime, equal)).rejects.toThrow('starter_refund_unconfirmed');
      expect(await enqueuePartialRefund(runtime, returnRequestId)).toBe(partialId);
      await payment.refund('refunded', 7799 - item.amount, 'last');
      const [full] = (await owner.query(`SELECT * FROM public.outbox_events
        WHERE aggregate_id=$1 AND event_type='commerce.order.refund_processed' AND NOT payload ? 'returnRequestId'`, [orderId])).rows;
      expect(await sendOnce(full, orderId)).toMatch(/77[.,]99/);
      await owner.query(`UPDATE public.commerce_orders
        SET metadata=metadata||'{"source":"admin_manual_refund"}'::jsonb WHERE id=$1`, [orderId]);
      expect(await dispatch({ ...full, id: randomUUID() })).toMatchObject({ detail: { skipped: 'refund_unconfirmed' } });
      expect(await dispatch(event('accounting.document.available', { documentRef: randomUUID() })))
        .toMatchObject({ detail: { skipped: 'document_unavailable' } });
      const documentRef = invoiceId;
      await expect(enqueueAvailableDocument(runtime, store, randomUUID(), documentRef)).rejects.toThrow('starter_document_unavailable');
      await expect(enqueueAvailableDocument(runtime, store, orderId, documentRef)).rejects.toThrow('starter_document_access_unknown');
      // Mock only the positive invoice authorization. Order ownership, the document and outbox use PostgreSQL.
      const invoices = await import('@openlup/platform/invoicing/postgres');
      const { vi } = await import('vitest');
      const documents = invoices.createPostgresInvoiceAccountHistory(runtime);
      const access = vi.spyOn(invoices, 'createPostgresInvoiceAccountHistory').mockReturnValue({
        ...documents, async resolveDownload(input) {
          expect(input).toEqual({ accountRef: principal, orderId, documentRef });
          return { kind: 'authorized', artifactRef: 'private-ticket', fileName: 'invoice.pdf', parentDocumentRef: null,
            identity: { providerRef: store.documents.sandbox.providerRef, documentRef, orderRef: orderId,
              providerDocumentRef: 'internal-id', invoiceRef: 'invoice', parentProviderDocumentRef: null } };
        },
      });
      try {
        const docId = await enqueueAvailableDocument(runtime, store, orderId, documentRef.toUpperCase());
        expect(await enqueueAvailableDocument(runtime, store, orderId, documentRef)).toBe(docId);
        const document = await persisted('accounting.document.available', orderId);
        expect(document.id).toBe(docId);
        expect(document.payload).toEqual({ orderUuid: orderId, documentRef });
        expect(await sendOnce(document, documentRef)).not.toMatch(/private-ticket|invoice.pdf|internal-id/);
      } finally { access.mockRestore(); }
      await owner.query(`WITH channel AS (INSERT INTO public.sales_channels(slug,kind,display_name,buyer_comms_owner)
        VALUES('mail-fixture','external','Mail fixture','channel') RETURNING id)
        UPDATE public.commerce_orders SET source_kind='external',source_order_ref=$2,source_channel_id=channel.id
        FROM channel WHERE commerce_orders.id=$1`, [orderId, randomUUID()]);
      expect(await dispatch(event('commerce.shipment.delivered', { shipmentUuid: replacement, trackingNumber: 'PARCEL-A' })))
        .toEqual({ kind: 'processed', detail: { skipped: 'channel_owns_buyer_comms' } });
      expect(transport.sent).toHaveLength(14);
      expect(await readdir(directory)).toEqual([]);
    });
  } finally { await receipts.close(); }
});

async function dispatchShipment(orderId: string) {
  const shipment = randomUUID();
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('mail-capture','3pl',true) ON CONFLICT DO NOTHING");
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,status,handed_over_at,create_idempotency_key)
    VALUES($1,$2,'mail-capture','3pl','handed_over',now(),$3)`, [shipment, orderId, randomUUID()]);
  await owner.query("INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id) VALUES($1,'tracking',$2)",
    [shipment, randomUUID()]);
  return shipment;
}

it('captures the installed dispatch event once and keeps it local after a mode change', async () => {
  const { orderId, email } = await fixture('paid');
  const shipment = await dispatchShipment(orderId);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const capture = createPrivateCapture(directory);
      const localHost = createPaidMailHost({ executor: runtime, config: config(), capture,
        delivery: createStoreEmailDelivery({ receipts, env: {} }) });
      // Preserve aggregate order. The earlier paid receipt may take the first pass.
      await localHost.run();
      await localHost.run();
      const [row] = (await owner.query(`SELECT * FROM public.outbox_events
        WHERE aggregate_id=$1 AND event_type='commerce.shipment.dispatched'`, [orderId])).rows;
      expect(row.status).toBe('processed');
      expect(await capture.read('post-purchase:' + row.id)).toMatchObject({ recipient: email, body: expect.stringContaining(shipment) });
      const transport = createInMemoryEmailTransport();
      const switched = createPaidMailHost({ executor: runtime, config: config(), capture,
        delivery: createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
          OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: email, OPENLUP_EMAIL_API_KEY: 'synthetic' },
          createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic',
            send: message => transport.send(message) }) }) });
      expect(await switched.registry.get(row.event_type)!.handle(row, new AbortController().signal))
        .toMatchObject({ detail: { dedupe: 'email_already_sent' } });
      expect(transport.sent).toHaveLength(0);
    });
  } finally { await receipts.close(); }
});

it('separates draft marketing from pending payment and requires first-wave acceptance on the same profile', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const draft = await fixture('pending_payment'), pending = await fixture('pending_payment');
  await keepContact(pending);
  const start = Date.now() - 2 * 3600000;
  const at = (hours: number, delta = 0) => new Date(start + hours * 3600000 + delta).toISOString();
  await owner.query('UPDATE public.commerce_orders SET created_at=$1 WHERE id=ANY($2::uuid[])', [at(0), [draft.orderId, pending.orderId]]);
  await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key,updated_at)
    VALUES($1,'sandbox',2000,$2,$3,$4)`, [pending.orderId, config().market.currency, randomUUID(), at(0)]);
  await local(async directory => {
    const capture = createPrivateCapture(directory);
    const run = (now: string, delivery?: ReturnType<typeof createStoreEmailDelivery>) =>
      runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', capture, now, ...(delivery ? { delivery } : {}) });
    const waves = async (id: string) => (await owner.query(`SELECT e.payload->>'stage' AS stage,
        e.metadata->>'skipped' AS skipped, r.state FROM public.outbox_events e
      LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key='checkout-reminder:'||e.id
      WHERE e.aggregate_id=$1 AND e.event_type='commerce.checkout_recovery' ORDER BY stage`, [id])).rows;
    for (const delta of [-1, 0]) {
      await run(at(1, delta));
      expect(await waves(pending.orderId)).toEqual([]);
    }
    await run(at(1, 1));
    expect(await waves(draft.orderId)).toEqual([{ stage: 'first', skipped: 'draft_marketing_disabled', state: null }]);
    const first = { stage: 'first', skipped: null, state: 'accepted' };
    expect(await waves(pending.orderId)).toEqual([first]);
    for (const delta of [-1, 0]) {
      await run(at(20, delta));
      expect(await waves(pending.orderId)).toEqual([first]);
    }
    const inbox = createInMemoryEmailTransport();
    const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    try {
      const delivery = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
        OPENLUP_EMAIL_TEST_RECIPIENT: pending.email, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
      createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }) });
      await run(at(20, 1), delivery);
      expect(await waves(pending.orderId)).toEqual([first]);
      expect(inbox.sent).toHaveLength(0);
    } finally { await receipts.close(); }
    await run(at(20, 1));
    await run(at(21));
    expect(await waves(pending.orderId)).toEqual([first, { ...first, stage: 'last' }]);
    const ids = (await owner.query(`SELECT id FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='commerce.checkout_recovery'`, [pending.orderId])).rows;
    for (const { id } of ids) expect(await capture.read('checkout-mail:' + id))
      .toMatchObject({ kind: 'checkout_recovery', orderId: pending.orderId, recipient: pending.email });
    await owner.query("UPDATE public.commerce_orders SET status='paid',paid_at=now() WHERE id=$1", [pending.orderId]);
    // Reclaim after payment without the final wave's outbox acknowledgement.
    await owner.query(`UPDATE public.outbox_events SET status='failed',processed_at=NULL,available_at=now(),
      metadata=metadata-'email' WHERE aggregate_id=$1 AND payload->>'stage'='last'`, [pending.orderId]);
    await run(at(21));
    expect((await waves(pending.orderId))[1].skipped).toBeTruthy();
    expect(await reconcileStoreEmail(runtimeUrl, {}, { inspect: true })).toMatchObject({ checkoutRecovery: [
      { stage: 'first', outcome: 'captured', paidAfterWave: 0 },
      { stage: 'first', outcome: 'suppressed', paidAfterWave: 0 },
      { stage: 'last', outcome: 'captured', paidAfterWave: 1 },
    ] });
  });
  await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [draft.orderId]);
}, 10_000);

it('respects active payment and operator precedence, then rechecks conversion after claiming a test send', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const publicOrigin = 'http://127.0.0.1:4319';
  const active = await fixture('pending_payment'), rotated = await fixture('pending_payment'), paid = await fixture('pending_payment');
  const targets = [active, rotated, paid];
  for (const f of targets) {
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [f.orderId]);
    await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key,updated_at)
      VALUES($1,'sandbox',2000,$2,$3,now()-$4::interval)`, [f.orderId, config().market.currency, randomUUID(), f === active ? '1 minute' : '2 hours']);
  }
  await owner.query(`INSERT INTO public.commerce_checkout_recovery_tokens(order_id,client_id,token_hash,expires_at,revoked_at)
    VALUES($1,$2,$3,now()+interval '1 day',now())`, [rotated.orderId, rotated.clientId, createHash('sha256').update(randomUUID()).digest('hex')]);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const capture = createPrivateCapture(directory);
      await capture.writeOnce('checkout-recovery:' + paid.orderId, { kind: 'checkout-recovery', orderRef: paid.orderId,
        email: paid.email, locale: 'en', origin: publicOrigin, channelKey: 'sandbox' });
      let claims = 0;
      const inbox = createInMemoryEmailTransport();
      const delivery = createStoreEmailDelivery({ receipts: { ...receipts, async recordFailed(input) {
        const claim = await receipts.recordFailed(input);
        if (input.errorCode === 'email_delivery_unknown') {
          claims++;
          await owner.query("UPDATE public.commerce_orders SET status='paid',paid_at=now() WHERE id=$1", [paid.orderId]);
        }
        return claim;
      } }, env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: paid.email,
        OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
      createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }) });
      await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin, capture, delivery });
      expect(claims).toBe(1);
      expect(inbox.sent).toHaveLength(0);
      const events = async (id: string) => (await owner.query(`SELECT e.metadata->>'skipped' AS skipped, r.state
        FROM public.outbox_events e LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key='checkout-reminder:'||e.id
        WHERE e.aggregate_id=$1 AND e.event_type='commerce.checkout_recovery'`, [id])).rows;
      expect(await events(active.orderId)).toEqual([]);
      expect(await events(rotated.orderId)).toEqual([{ skipped: 'requested_link_precedence', state: null }]);
      expect(await events(paid.orderId)).toEqual([{ skipped: 'order_not_recoverable', state: null }]);
    });
  } finally {
    await receipts.close();
    await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=ANY($1::uuid[]) AND status='pending_payment'",
      [targets.map(f => f.orderId)]);
  }
}, 10_000);

it('a failed first capture never unlocks the final wave and owned schedule drift refuses before dispatch', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const f = await fixture('pending_payment');
  await keepContact(f);
  await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '21 hours' WHERE id=$1", [f.orderId]);
  await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key,updated_at)
    VALUES($1,'sandbox',2000,$2,$3,now()-interval '21 hours')`, [f.orderId, config().market.currency, randomUUID()]);
  let attempts = 0;
  const run = (store = config()) => runCheckoutRecovery({ executor: runtime, config: store,
    publicOrigin: 'http://127.0.0.1:4319', capture: { async read() { return null; },
      async writeOnce(_key, value) {
        if (value && typeof value === 'object' && !Array.isArray(value) && value.orderId === f.orderId) attempts++;
        throw new Error('synthetic_capture_failure');
      } } });
  const drift = config();
  drift.checkoutRecoveryReminders = { ...drift.checkoutRecoveryReminders, revision: 'uninstalled' };
  await expect(run(drift)).rejects.toThrow('starter_installed_policy_drift');
  expect(attempts).toBe(0);
  await run();
  await run();
  expect(attempts).toBe(1);
  expect((await owner.query(`SELECT e.payload->>'stage' AS stage, r.state FROM public.outbox_events e
    LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key='checkout-reminder:'||e.id
    WHERE e.aggregate_id=$1 AND e.event_type='commerce.checkout_recovery'`, [f.orderId])).rows)
    .toEqual([{ stage: 'first', state: null }]);
  await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [f.orderId]);
}, 10_000);

it('refuses even a live operator email token for a pending purchase without an intent', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const f = await fixture('pending_payment');
  const raw = randomUUID();
  const result = await owner.query(`WITH token AS (
    INSERT INTO public.commerce_checkout_recovery_tokens(order_id,client_id,token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 day') RETURNING *)
    INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
    SELECT 'commerce_order',order_id,'commerce.checkout_recovery','checkout_recovery:operator:'||id,
      jsonb_build_object('orderId',order_id,'recoveryToken',$4::text,'mode','one_time','operatorIssued',true,
        'expiresAt',expires_at), jsonb_build_object('source','admin_payment_link') FROM token RETURNING id`,
  [f.orderId, f.clientId, createHash('sha256').update(raw).digest('hex'), raw]);
  const id = result.rows[0].id;
  await local(async directory => {
    const capture = createPrivateCapture(directory);
    await runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin: 'http://127.0.0.1:4319', capture });
    expect(await capture.read('checkout-mail:' + id)).toBeNull();
    expect((await owner.query("SELECT metadata->>'skipped' AS reason FROM public.outbox_events WHERE id=$1", [id]))
      .rows[0].reason).toBe('draft_marketing_disabled');
  });
  await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [f.orderId]);
});

it('defers a claimed first wave when activity starts and sends once when it stops', async () => {
  const { runCheckoutRecovery } = await import('../../examples/neutral-store/host/paid-mail.ts');
  const f = await fixture('pending_payment');
  const publicOrigin = 'http://127.0.0.1:4319';
  await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [f.orderId]);
  await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key,updated_at)
    VALUES($1,'sandbox',2000,$2,$3,now()-interval '2 hours')`, [f.orderId, config().market.currency, randomUUID()]);
  const inbox = createInMemoryEmailTransport();
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const capture = createPrivateCapture(directory);
      await capture.writeOnce('checkout-recovery:' + f.orderId, { kind: 'checkout-recovery', orderRef: f.orderId,
        email: f.email, locale: 'en', origin: publicOrigin, channelKey: 'sandbox' });
      const delivery = createStoreEmailDelivery({ receipts: { ...receipts, async recordFailed(input) {
        const claim = await receipts.recordFailed(input);
        if (claim.attemptCount === 1) await owner.query('UPDATE public.commerce_settlement_intents SET updated_at=now() WHERE order_id=$1', [f.orderId]);
        return claim;
      } }, env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: f.email,
        OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
      createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }) });
      const run = () => runCheckoutRecovery({ executor: runtime, config: config(), publicOrigin, capture, delivery });
      const history = async () => (await mailHistory(runtime, { capture, delivery }, config(),
        { scope: 'order', reference: f.orderId })).items.find(item => item.kind === 'commerce.checkout_recovery');
      await run();
      expect(await history()).toMatchObject({ eligibility: 'closed', evidence: { state: 'deferred', attemptedAt: null } });
      const retryStart = (await owner.query('SELECT clock_timestamp() AS stamp')).rows[0].stamp;
      expect(inbox.sent).toHaveLength(0);
      await owner.query("UPDATE public.commerce_settlement_intents SET updated_at=now()-interval '2 hours' WHERE order_id=$1", [f.orderId]);
      expect((await owner.query(`UPDATE public.outbox_events SET available_at=now() WHERE aggregate_id=$1
        AND status='failed' AND event_type='commerce.checkout_recovery' RETURNING error`, [f.orderId])).rows)
        .toEqual([{ error: 'checkout_recovery_no_longer_allowed' }]);
      await run();
      await run();
      expect(inbox.sent).toHaveLength(1);
      const sent = await history();
      expect(sent).toMatchObject({ eligibility: 'readback', evidence: { state: 'accepted' } });
      expect(Date.parse(sent!.evidence.attemptedAt!)).toBeGreaterThanOrEqual(retryStart.getTime());
    });
  } finally { await receipts.close(); }
  await owner.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [f.orderId]);
});

it('inspects by owner and copies one proven parcel email without running commerce again', async () => {
  const { orderId, email, clientId } = await fixture('paid');
  const shipment = await dispatchShipment(orderId);
  await owner.query("UPDATE public.fulfillment_shipments SET status='delivered',delivered_at=now() WHERE id=$1", [shipment]);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    await local(async directory => {
      const capture = createPrivateCapture(directory);
      const transport = createInMemoryEmailTransport({ idPrefix: 'parcel-proof' });
      const env = { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
        OPENLUP_EMAIL_TEST_RECIPIENT: email, OPENLUP_EMAIL_API_KEY: 'synthetic' };
      const delivery = createStoreEmailDelivery({ receipts, env,
        createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => transport.send(message) }) });
      const tools = { capture, delivery }, store = config();
      const host = createPaidMailHost({ executor: runtime, config: store, capture, delivery });
      for (let pass = 0; pass < 4; pass++) await host.run();
      const byDelivery = () => mailHistory(runtime, tools, store, { scope: 'delivery', reference: shipment });
      const agreement = randomUUID(), notice = randomUUID(), expired = randomUUID();
      await owner.query(`INSERT INTO public.outbox_events(id,aggregate_type,aggregate_id,event_type,idempotency_key,payload)
        VALUES ($1::uuid,'subscription_notice',$2::uuid,'subscription.notice.at_risk',$1::text,'{"code":"hidden-code"}'),
        (gen_random_uuid(),'subscription_notice',$2,'subscription.notice.suppressed',$2::text||':notice-suppressed:event:'||$1::text,
          '{"reason":"method_risk_resolved"}'),
        ($3::uuid,'commerce_order',$4,'commerce.checkout.expired',$3::text,'{"token":"hidden-token"}')`,
      [notice, agreement, expired, orderId]);
      const byAgreement = () => mailHistory(runtime, tools, store, { scope: 'agreement', reference: agreement });
      const agreementHistory = await byAgreement();
      expect(agreementHistory.items).toMatchObject([{ messageId: notice, suppression: 'method_risk_resolved', eligibility: 'closed' }]);
      expect(JSON.stringify(agreementHistory)).not.toContain('hidden-code');
      const fingerprint = 'a'.repeat(64);
      const guarded = { idempotencyKey: 'store-email:' + createHash('sha256').update('subscription-notice:event:' + notice).digest('hex'),
        commandFingerprint: fingerprint };
      await receipts.recordFailed({ ...guarded, errorCode: 'email_delivery_unknown' });
      expect((await byAgreement()).items[0]).toMatchObject({ eligibility: 'readback', evidence: { state: 'unknown' } });
      await receipts.recordFailed({ ...guarded, errorCode: 'email_delivery_refused' });
      expect((await byAgreement()).items[0]).toMatchObject({ eligibility: 'closed', evidence: { state: 'refused' } });
      const tracked = randomUUID();
      await owner.query(`INSERT INTO public.outbox_events(id,aggregate_type,aggregate_id,event_type,idempotency_key,payload)
        VALUES ($1::uuid,'commerce_order',$2,'commerce.shipment.delivered',$1::text,$3)`,
      [tracked, orderId, { orderUuid: orderId, shipmentUuid: shipment, trackingNumber: 'private-tracking' }]);
      await receipts.recordFailed({ commandFingerprint: fingerprint, errorCode: 'email_delivery_unknown',
        idempotencyKey: 'store-email:' + createHash('sha256').update('post-purchase:' + tracked).digest('hex') });
      expect((await byDelivery()).items.find(item => item.messageId === tracked))
        .toMatchObject({ eligibility: 'readback', evidence: { state: 'unknown' } });
      const original = (await byDelivery()).items.find(item => item.kind === 'commerce.shipment.delivered' && item.messageId !== tracked)!;
      expect(original).toMatchObject({ eligibility: 'readback', evidence: { state: 'accepted' } });
      const request = { messageId: original.messageId, reason: 'customer_request', confirmed: true } as const;
      const actor = randomUUID();
      for (const id of [expired, notice, tracked]) {
        expect(await sendCopy(runtime, tools, store, { ...request, messageId: id }, actor, async () => true)).toBeNull();
      }
      const send = () => sendCopy(runtime, tools, store, request, actor, async () => true);
      expect(await send()).toBeNull();
      const reconcile = () => reconcileStoreEmail(runtimeUrl, env, { read: async messageId =>
        ({ ok: true, httpStatus: 200, messageId, recipientEmail: email, state: 'delivered' }) });
      expect(await reconcile()).toMatchObject({ result: { failures: 0 } });
      const history = await mailHistory(runtime, tools, store, { scope: 'order', reference: orderId });
      expect(history.items).toContainEqual(expect.objectContaining({ messageId: original.messageId, eligibility: 'eligible' }));
      expect(JSON.stringify(history)).not.toMatch(/@|parcel-proof|synthetic|hidden-token/u);
      await owner.query("UPDATE public.clients SET email='corrected@example.test' WHERE id=$1", [clientId]);
      expect(await send()).toBeNull();
      await owner.query('UPDATE public.clients SET email=$2 WHERE id=$1', [clientId, email]);
      expect(await sendCopy(runtime, tools, store, request, actor, async () => false)).toBeNull();
      await owner.query("UPDATE public.outbox_events SET metadata=metadata||'{\"skipped\":\"parcel_unconfirmed\"}'::jsonb WHERE id=$1", [request.messageId]);
      expect(await send()).toBeNull();
      await owner.query("UPDATE public.outbox_events SET metadata=metadata-'skipped' WHERE id=$1", [request.messageId]);
      const events = async () => (await owner.query('SELECT * FROM public.outbox_events ORDER BY id')).rows;
      const before = await events(), count = transport.sent.length;
      await send(); // Lose the HTTP acknowledgement and try the same action again.
      expect(await send()).toEqual({ messageId: original.messageId, state: 'accepted' });
      expect(transport.sent).toHaveLength(count + 1);
      expect(transport.sent.at(-1)?.text).toContain(shipment);
      expect(await events()).toEqual(before);
      const copy = (await byDelivery()).items.find(item => item.messageId === original.messageId)!.copy!;
      expect(copy).toMatchObject({ parent: original.messageId, reason: request.reason, evidence: { state: 'accepted' } });
      expect(await capture.read(copy.id)).toMatchObject({ actor, parent: original.messageId, reason: request.reason });
    });
  } finally { await receipts.close(); }
});
