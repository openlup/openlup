/** Installed engine and seed witness for native quotes and subscription checkout. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { env as processEnv } from 'node:process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool, type PoolConfig } from 'pg';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs,
  runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';
import { packWorkspaceTarballs } from '../helpers/packWorkspaceTarball.js';

let scratch: string;
let consumer: string;
let migrations: typeof import('@openlup/platform/migrations');
const scenarioHelper = pathToFileURL(resolve('tests/helpers/neutralStoreScenario.mjs')).href;
async function prepareQuoteConsumer() {
  if (!await dockerAvailable()) throw new Error('Starter quote proof requires real PostgreSQL');
  mkdirSync(resolve('.context/scratch'), { recursive: true });
  scratch = mkdtempSync(resolve('.context/scratch/starter-quote-'));
  const closure = new Set<string>();
  function visit(directory: string) {
    if (closure.has(directory)) return;
    closure.add(directory);
    const manifest = JSON.parse(readFileSync(join(directory,'package.json'),'utf8'));
    const local = createRequire(join(directory,'package.json'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@openlup/')) continue;
      const path = local.resolve.paths(dependency)?.map(base => join(base,dependency,'package.json')).find(existsSync);
      if (!path) throw new Error(`Missing locked dependency ${dependency}`);
      visit(dirname(path));
    }
  }
  for (const path of ['packages/core','packages/outbox','packages/platform','node_modules/pg','node_modules/zod']) visit(resolve(path));
  const tarballs = await packWorkspaceTarballs([...closure], scratch, { timeoutMs: 30_000 });
  consumer = join(scratch,'consumer'); mkdirSync(consumer);
  writeFileSync(join(consumer,'package.json'),'{"private":true,"type":"module"}');
  cpSync('.npmrc',join(consumer,'.npmrc'));
  execFileSync('npm',['install','--ignore-scripts','--offline','--no-audit','--no-fund','--legacy-peer-deps',...tarballs], { cwd: consumer,stdio: 'pipe',timeout: 120_000 });
  const own = JSON.parse(readFileSync('examples/neutral-store/ownership.json','utf8'));
  for (const file of [...own.owned,...own.managed]) {
    const from = own.sourceMappings?.[file] ?? file;
    const target = join(consumer,'application',file); mkdirSync(dirname(target),{ recursive: true });
    cpSync(join('examples/neutral-store',from),target);
  }
  const installed = createRequire(join(consumer,'package.json'));
  expect(installed.resolve('@openlup/platform/migrations').startsWith(join(consumer,'node_modules'))).toBe(true);
  migrations = await import(pathToFileURL(installed.resolve('@openlup/platform/migrations')).href);
}

function removeQuoteConsumer() {
  if (scratch) rmSync(scratch,{ recursive: true,force: true });
}

// Moves only the application clock. PostgreSQL keeps its own time.
const applicationClock = String.raw`
        const HostDate = Date;
        let clockShiftSeconds = 0;
        globalThis.Date = class extends HostDate {
          constructor(...args) { if (args.length) super(...args); else super(HostDate.now() + clockShiftSeconds * 1000); }
          static now() { return HostDate.now() + clockShiftSeconds * 1000; }
          static [Symbol.hasInstance](value) { return HostDate[Symbol.hasInstance].call(HostDate, value); }
        };
`;

const shippingScript = String.raw`
  import assert from 'node:assert/strict';
  import pg from 'pg';
  import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
  import {configurations} from './application/owned/store.config.ts';
  import {composeNativeBindings} from './application/host/native-composition.ts';
  import {createOriginPolicy} from './application/host/origin-policy.ts';
  import {composeRenewalSandbox} from './application/host/renewal-sandbox.ts';
  import * as api from '@openlup/platform/subscriptions';
  import {createPostgresRenewalReservationPort} from '@openlup/platform/inventory';
  const config = structuredClone(configurations[fixture.configuration]);
  config.offer.products[0].unitPrice.amountMinor = 1499;
  config.offer.shippingMinor = 640;
  configurations[fixture.configuration] = config;
  const {server,port,base} = await bindScenarioServer();
  const {createApplication} = await import('./application/host/server.ts');
  const owner = new pg.Pool({connectionString:fixture.ownerUrl});
  const runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
  const bindings = await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config,{current:'fixture-only-acceptance-key-00000000000000'});
  server.on('request',createApplication(bindings).listeners('request')[0]);
  try {
    const exchange = async (operation,payload,key=crypto.randomUUID()) => {
      const response = await fetch(base+'/api/actions/'+operation,{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},body:JSON.stringify(payload)});
      return {status:response.status,body:await response.json()};
    };
    const call = async (...args) => {
      const {body}=await exchange(...args);assert.equal(body.ok,true,body.code);return body;
    };
    const requireTotal = async input => {
      assert.deepEqual(await exchange('checkout.create',input),{status:409,body:{ok:false,code:'starter_expected_total_required'}});
    };
    const cart = {schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,lines:[{sku:config.offer.products[0].sku,quantity:3}]};
    const input = {locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
      email:'shipping-'+crypto.randomUUID()+'@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',cart,acquisitionCapability:'subscription-acquisition.v1'};
    const money = async id => (await owner.query(\`SELECT o.total_amount_minor::integer AS total,
      (SELECT sum(line_amount_minor)::integer FROM public.commerce_order_items WHERE order_id=o.id) AS products,
      (SELECT coalesce(sum(amount_minor),0)::integer FROM public.commerce_order_adjustments WHERE order_id=o.id AND kind='shipping_charge') AS shipping,
      (SELECT count(*)::integer FROM public.commerce_order_adjustments WHERE order_id=o.id AND kind='shipping_charge') AS charges
      FROM public.commerce_orders o WHERE o.id=$1\`,[id])).rows[0];
    // Equality and above run first so the removed comparison fails this boundary.
    for (const [threshold,shipping] of [[4497,0],[4496,0],[4498,640]]) {
      config.offer.freeShippingFromMinor=threshold;
      const view=(await call('offer.validate',input)).value;
      assert.equal(view.shippingMinor,shipping,'shipping_boundary');assert.equal(view.totalMinor,4497+shipping);
      const made=(await call('checkout.create',{...input,...view.renewalNotice,quoteAcceptance:view.quoteAcceptance,expectedTotal:view.expectedTotal})).value;
      assert.equal(made.total.amountMinor,view.totalMinor);
      assert.deepEqual(await money(made.orderRef),{total:view.totalMinor,products:4497,shipping,charges:shipping?1:0});
    }
    config.offer.freeShippingFromMinor=4000;
    const promotionId='shipping-product-'+crypto.randomUUID();
    const definition={id:promotionId,name:'Product savings',status:'active',code:null,trigger_type:'automatic',discount_type:'percentage',discount_value:20,
      applies_to_kind:'order_total',applies_to_payload:{cart_mode:'one_time'},stacking_rule:'exclusive',eligibility:{},region_availability:[config.market.country],
      valid_from:'2000-01-01T00:00:00.000Z',valid_to:null,redemption_limit_global:null,redemption_limit_per_customer:null,
      promotion_engine_version:'promotion-engine.v2',benefit_lane:'product',benefit_kind:'target_percentage',benefit_value_bps:2000,benefit_value_minor:null,v2_mirror_of:null};
    await owner.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)',[promotionId,definition]);
    try {
      const discounted=(await call('offer.validate',input)).value;
      assert.equal(discounted.subtotalMinor,4497);assert.ok(discounted.discountMinor>0);
      const products=discounted.subtotalMinor-discounted.discountMinor;
      assert.ok(products<4000);assert.equal(discounted.shippingMinor,640);
      await requireTotal(input);
      const discountedOrder=(await call('checkout.create',{...input,expectedTotal:discounted.expectedTotal})).value;
      assert.equal(discountedOrder.total.amountMinor,discounted.totalMinor);
      assert.deepEqual(await money(discountedOrder.orderRef),{total:products+640,products,shipping:640,charges:1});
    } finally {await owner.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1',[promotionId]);}
    const subscription={...input,cart:{...cart,mode:'subscription',cadenceDays:config.offer.defaultCadenceDays}};
    const view=(await call('offer.validate',subscription)).value;
    assert.equal(view.subtotalMinor,4260);assert.ok(view.subtotalMinor>=4000);
    assert.ok(view.subtotalMinor-view.discountMinor<4000);assert.equal(view.shippingMinor,640);
    assert.equal(view.secondTotalMinor,3958+640);
    const made=(await call('checkout.create',{...subscription,...view.renewalNotice,quoteAcceptance:view.quoteAcceptance,expectedTotal:view.expectedTotal})).value;
    assert.equal(made.total.amountMinor,view.totalMinor);
    assert.deepEqual(await money(made.orderRef),{total:view.totalMinor,products:view.subtotalMinor-view.discountMinor,shipping:640,charges:1});
    const agreement=view.quote.quote.context.shippingTerms;
    config.offer.shippingMinor=17;config.offer.freeShippingFromMinor=0;
    const paid=(await call('payment.simulate',{orderRef:made.orderRef,token:made.token,outcome:'captured'})).value;
    assert.equal(paid.renewalAttachment,'complete');
    const attachment=(await owner.query('SELECT subscription_id,purchase_facts FROM public.subscription_renewal_attachments WHERE order_id=$1',[made.orderRef])).rows[0];
    assert.deepEqual(attachment.purchase_facts.renewalTerms.shippingTerms,agreement,'retained_shipping_agreement');
    assert.equal(attachment.purchase_facts.shippingAmountMinor,640);
    const withTransaction=async work=>{const db=await runtime.connect();try{await db.query('BEGIN');const result=await work(db);await db.query('COMMIT');return result;}catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}};
    const codec=api.createNativeRenewalCodec(),store=api.createPostgresRenewalStore(runtime,codec,withTransaction);
    const at='2030-01-01T00:00:00.000Z';
    const sandbox=composeRenewalSandbox({executor:runtime,withTransaction,codec,config:{...config.renewal,sandbox:{initial:'succeeded',retry:'succeeded'}},now:()=>at,failureTemplate:'failed',recoveredTemplate:'recovered',recoveryPath:'/recover'});
    await sandbox.refresh();
    const deps={store,settlement:api.createPostgresRenewalSettlementPort(runtime,codec,withTransaction),inventory:createPostgresRenewalReservationPort(runtime),paymentRails:sandbox.paymentRails,policy:sandbox.policy,workerId:'shipping-proof'};
    const due=(await store.listDue(100,at)).find(row=>row.subscriptionId===attachment.subscription_id);assert.ok(due);
    const result=await api.runOneAutomaticSubscriptionRenewal(deps,due,at);assert.equal(result.status,'succeeded');
    const operation=await store.readRenewal(result.identityKey);
    assert.equal(operation.cycleSnapshot.pricingSnapshot.shippingAmountMinor,640,'frozen_shipping_amount');
    assert.equal(operation.cycleSnapshot.pricingSnapshot.totalAmountMinor,view.secondTotalMinor);
    assert.deepEqual(operation.cycleSnapshot.pricingSnapshot.shippingTerms,agreement);
    const before=await money(operation.orderId);
    assert.deepEqual(before,{total:view.secondTotalMinor,products:3958,shipping:640,charges:1});
    assert.equal((await api.runOneAutomaticSubscriptionRenewal(deps,due,at)).status,'terminal_replay');
    assert.deepEqual(await money(operation.orderId),before);
    // An enrolled customer has no acquisition offer; the ordinary activation
    // branch must retain the same shipping agreement as well.
    config.offer.shippingMinor=640;config.offer.freeShippingFromMinor=4000;
    const ordinary={...subscription,cart:{...subscription.cart,lines:[{sku:cart.lines[0].sku,quantity:1}]}};
    const ordinaryView=(await call('offer.validate',ordinary)).value;assert.equal(ordinaryView.acquisitionTerms,undefined);
    await requireTotal(ordinary);
    const ordinaryOrder=(await call('checkout.create',{...ordinary,...ordinaryView.renewalNotice,expectedTotal:ordinaryView.expectedTotal})).value;
    config.offer.shippingMinor=19;config.offer.freeShippingFromMinor=0;
    assert.equal((await call('payment.simulate',{orderRef:ordinaryOrder.orderRef,token:ordinaryOrder.token,outcome:'captured'})).value.renewalAttachment,'complete');
    const ordinaryTerms=(await owner.query('SELECT subscription_id,purchase_facts FROM public.subscription_renewal_attachments WHERE order_id=$1',[ordinaryOrder.orderRef])).rows[0];
    assert.deepEqual(ordinaryTerms.purchase_facts.renewalTerms.shippingTerms,ordinaryView.quote.quote.context.shippingTerms);
    assert.equal(ordinaryTerms.purchase_facts.shippingAmountMinor,640);
    await sandbox.refresh();
    const ordinaryDue=(await store.listDue(100,at)).find(row=>row.subscriptionId===ordinaryTerms.subscription_id);assert.ok(ordinaryDue);
    const ordinaryResult=await api.runOneAutomaticSubscriptionRenewal(deps,ordinaryDue,at);assert.equal(ordinaryResult.status,'succeeded');
    const ordinaryOperation=await store.readRenewal(ordinaryResult.identityKey);
    assert.deepEqual(await money(ordinaryOperation.orderId),{total:2060,products:1420,shipping:640,charges:1});
    console.log(JSON.stringify({shippingBoundary:true,discountCrossing:true,quoteOrderAgreement:true,retainedRenewal:true,replay:true}));
  } finally {await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});await bindings.close();await runtime.end();await owner.end();}
`;

const quoteDatabase = {
  start: runPostgresContainer,
  ready: waitForPostgresTcpReady,
  pool: (options: PoolConfig) => new Pool(options),
  async createRole(owner: Pool, role: string) {
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  },
};

const bundleProof = String.raw`
  import assert from 'node:assert/strict';
  import pg from 'pg';
  import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
  import {selectConfiguration} from './application/owned/store.config.ts';
  import {applyDemoSeed} from './application/installation/install.ts';
  import {buildDemoSeed} from './application/owned/demo-seed.ts';
  import {readStarterCatalogueRules} from './application/host/editor-catalogue.ts';
  import {createCommercePriceAuthorityPort} from '@openlup/platform/pricing';
  import {createPostgresCommercePriceAuthorityReadPort} from '@openlup/platform/commerce/server/postgres';
  import {composeNativeBindings} from './application/host/native-composition.ts';
  import {createOriginPolicy} from './application/host/origin-policy.ts';
  const config = selectConfiguration(fixture.configuration), coffee = config.id === 'coffee';
  const owner = new pg.Pool({connectionString:fixture.ownerUrl}), runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
  const {server,base,port}=await bindScenarioServer();
  const {createApplication}=await import('./application/host/server.ts');
  let bindings;
  try {
    const db = await owner.connect();
    const demo = buildDemoSeed(config);
    const seed = async owned => applyDemoSeed(owned,{connection:db,installRole:'postgres',runtimeRole:'starter_runtime',catalogueRules:readStarterCatalogueRules(),close:async()=>{}});
    const id = 'demo-bundle:'+config.id;
    const promotion = async () => (await owner.query('SELECT definition,definition_fingerprint,active FROM public.commerce_promotion_definitions WHERE promotion_id=$1',[id])).rows;
    try {
      await seed(config);
      const predecessor = demo.prices.filter(entry=>entry.mode==='subscription');
      assert.equal(predecessor.length,7);
      const rows = async () => (await owner.query('SELECT to_jsonb(e) AS row FROM public.price_entries e ORDER BY e.id')).rows.map(entry=>entry.row);
      const before = await rows();
      const stale = predecessor[0];
      const put = entry => owner.query(
        'INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,valid_from) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [entry.id,entry.price_list_id,entry.variant_id,entry.mode,entry.min_qty,entry.unit_price_minor,entry.amount_kind,entry.active,entry.valid_from]);
      for (const entry of predecessor) await put(entry);
      const census = async () => (await owner.query('SELECT public.commerce_offer_policy_v2_readiness() AS result')).rows[0].result.evidence.priceMismatchCount;
      assert.equal(await census(),6);
      for (const [change,restore] of [
        ['unit_price_minor=unit_price_minor+1','unit_price_minor=unit_price_minor-1'],
        ["valid_from='2001-01-01'","valid_from='2000-01-01'"],
      ]) {
        await owner.query('UPDATE public.price_entries SET '+change+' WHERE id=$1',[stale.id]);
        await assert.rejects(seed(config),/starter_price_seed_conflict/);
        await owner.query('UPDATE public.price_entries SET '+restore+' WHERE id=$1',[stale.id]);
      }
      const unrelated = {...stale,id:crypto.randomUUID(),valid_from:'2999-01-01T00:00:00Z'};
      await put(unrelated);
      await assert.rejects(seed(config),/starter_price_seed_conflict/);
      await owner.query("UPDATE public.price_entries SET active=false,valid_from='1999-01-01',valid_to='2000-01-01' WHERE id=$1",[unrelated.id]);
      const seeded = await rows();
      await seed(config);
      assert.equal(await census(),0);
      const after = await rows();
      const closed = after.filter(row=>predecessor.some(entry=>entry.id===row.id));
      assert.equal(closed.length,7);
      assert.equal(new Set(closed.map(row=>row.valid_to)).size,1);
      for (const stored of after) {
        const original = seeded.find(row=>row.id===stored.id);
        if (closed.includes(stored)) {
          assert.ok(Date.parse(stored.valid_to)>Date.parse(stored.valid_from));
          assert.deepEqual(stored,{...original,active:false,valid_to:stored.updated_at,updated_at:stored.updated_at});
        } else assert.deepEqual(stored,original);
      }
      assert.deepEqual(after.filter(row=>row.mode==='one_time'),before);
      assert.equal(after.some(row=>row.mode==='subscription' && row.active),false);
      const prices = createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(runtime));
      const amounts = [];
      for (const entry of predecessor) {
        const base = before.find(row=>row.variant_id===entry.variant_id);
        const unchanged = after.find(row=>row.id===base?.id);
        assert.ok(base && unchanged);
        const derived = await prices.resolvePrice({variantId:entry.variant_id,mode:'subscription',channel:'D2C',quantity:1,
          regionCode:config.market.country,currency:config.market.currency});
        assert.equal(derived.kind,'subscription_policy');
        assert.equal(derived.unitPriceMinor,entry.unit_price_minor);
        const sku = demo.skus.find(sku=>sku.id===entry.variant_id).sku;
        amounts.push({sku,base:[base.unit_price_minor,unchanged.unit_price_minor],subscription:[entry.unit_price_minor,derived.unitPriceMinor]});
      }
      console.log(JSON.stringify({configuration:config.id,census:[6,0],closures:closed.length,amounts}));
      await seed(config);
      assert.deepEqual(await rows(),after);
      const installed = await promotion();
      await seed(config);
      assert.deepEqual(await promotion(),installed);
      const original = installed[0].definition;
      assert.deepEqual(original,{id,name:'Demo one-time bundle',status:'active',trigger_type:'automatic',code:null,
        discount_type:'percentage',discount_value:5,applies_to_kind:'order_total',applies_to_payload:{cart_mode:'one_time'},
        stacking_rule:'stackable_with_any',eligibility:{min_cart_minor:12000},region_availability:[config.market.country],
        valid_from:'2000-01-01T00:00:00.000Z',valid_to:null,promotion_engine_version:'promotion-engine.v1',
        benefit_lane:'product',benefit_kind:'percentage',benefit_value_bps:500,benefit_value_minor:null,
        v2_mirror_of:null,redemption_limit_global:null,redemption_limit_per_customer:null});
      for (const path of [['other'],['applies_to_payload','other'],['eligibility','other'],['region_availability','0']]) {
        await assert.rejects(runtime.query('UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,$2,$3) WHERE promotion_id=$1',
          [id,path,{other:true}]),error=>error.code==='42501');
      }
      await owner.query("UPDATE public.commerce_promotion_definitions SET definition=definition||'{\"other\":true}'::jsonb WHERE promotion_id=$1",[id]);
      const changed = structuredClone(config);
      changed.brand.name += ' altered';
      await assert.rejects(seed(changed),/starter_promotion_seed_conflict/);
      assert.deepEqual((await owner.query('SELECT name FROM public.price_lists')).rows,[{name:config.brand.name+' demonstration'}]);
      await owner.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',[id,original]);
    } finally {db.release();}
    bindings=await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config,
      {current:'fixture-only-acceptance-key-00000000000000'});
    server.on('request',createApplication(bindings).listeners('request')[0]);
    const exchange = async (operation,payload) => {
      const response=await fetch(base+'/api/actions/'+operation,{method:'POST',
        headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':crypto.randomUUID()},
        body:JSON.stringify(payload)});
      return {status:response.status,body:await response.json()};
    };
    const call = async (...args) => {
      const {body}=await exchange(...args);assert.equal(body.ok,true,body.code);return body.value;
    };
    const [first,second] = config.offer.products;
    const cart = lines => ({schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,lines});
    const line = (product,quantity) => ({sku:product.sku,quantity});
    const quote = cart => call('offer.validate',{cart});
    const subscription = {...cart([line(first,3)]),mode:'subscription',cadenceDays:config.offer.defaultCadenceDays};
    const buyer = {locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
      email:'derived-bundle@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
      cart:subscription,acquisitionCapability:'subscription-acquisition.v1'};
    const quoted = await call('offer.validate',buyer);
    const made = await call('checkout.create',{...buyer,...quoted.renewalNotice,quoteAcceptance:quoted.quoteAcceptance,expectedTotal:quoted.expectedTotal});
    const {total,metadata} = (await owner.query('SELECT total_amount_minor::int AS total,metadata FROM public.commerce_orders WHERE id=$1',
      [made.orderRef])).rows[0];
    const [saved] = metadata.orderDraftSnapshot.lines;
    const expectedUnit = coffee ? 3990 : 3700;
    assert.equal(quoted.lines[0].unitMinor,expectedUnit);
    assert.equal(saved.catalogFacts.version,'catalog_facts_v2');
    assert.equal(saved.unitPriceGross.amountMinor,expectedUnit);
    assert.equal(saved.lineSubtotalGross.amountMinor,3*expectedUnit);
    assert.deepEqual([made.total.amountMinor,total],[quoted.totalMinor,quoted.totalMinor]);
    console.log(JSON.stringify({configuration:config.id,committedSubscription:{sku:first.sku,quantity:3,unitMinor:expectedUnit,
      subtotalMinor:saved.lineSubtotalGross.amountMinor,totalMinor:total}}));
    const compare = async (lines,before,discount,restore=false) => {
      const request=cart(lines);
      await owner.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1',[id]);
      const previous=await quote(request);
      await owner.query('UPDATE public.commerce_promotion_definitions SET active=true WHERE promotion_id=$1',[id]);
      const current=await quote(request);
      assert.deepEqual([previous.totalMinor,current.discountMinor,current.totalMinor],[before,discount,before-discount]);
      if (restore) {
        const data={locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
          email:'bundle@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
          cart:request,expectedTotal:previous.expectedTotal};
        const effects=async()=>(await owner.query('SELECT '+
          '(SELECT count(*) FROM public.clients) AS clients, '+
          '(SELECT count(*) FROM public.commerce_checkout_attempt_ledger) AS attempts, '+
          '(SELECT count(*) FROM public.commerce_orders) AS orders, '+
          '(SELECT count(*) FROM public.commerce_order_items) AS items, '+
          '(SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts, '+
          '(SELECT count(*) FROM public.commerce_settlement_intents) AS intents, '+
          '(SELECT count(*) FROM public.outbox_events) AS events')).rows;
        const beforeCreate=await effects();
        assert.deepEqual(await exchange('checkout.create',data),{status:409,body:{ok:false,code:'starter_quote_price_changed'}});
        assert.deepEqual(await effects(),beforeCreate);
        const made=await call('checkout.create',{...data,expectedTotal:current.expectedTotal});
        assert.equal(made.total.amountMinor,current.totalMinor);
        const saved=(await owner.query('SELECT total_amount_minor::int AS total FROM public.commerce_orders WHERE id=$1',[made.orderRef])).rows[0];
        assert.equal(saved.total,current.totalMinor);
      }
      return [previous.totalMinor,current.discountMinor,current.totalMinor];
    };
    const observed = [await compare([line(first,coffee?1:3)],coffee?4200:11700,0)];
    const basePrice = 'UPDATE public.price_entries e SET unit_price_minor=$2 FROM public.catalog_skus s WHERE e.variant_id=s.id AND s.sku=$1 AND e.mode=\'one_time\'';
    try {
      for (const amount of [11999,12000,12001]) {
        await owner.query(basePrice,[first.sku,amount]);
        observed.push(await compare([line(first,1)],amount,amount===11999?0:600));
      }
    } finally { await owner.query(basePrice,[first.sku,first.unitPrice.amountMinor]); }
    observed.push(coffee ? await compare([line(first,3)],12600,630,true)
      : await compare([line(first,1),line(second,2)],12900,645,true));
    console.log(JSON.stringify({configuration:config.id,beforeDiscountAfter:observed}));
  } finally {
    server.close();
    await Promise.all([bindings?.close(),owner.end(),runtime.end()]);
  }
`;

async function provisionQuoteCase(configuration: string, multiSize: boolean, containers: PostgresContainer[], pools: Pool[], database: typeof quoteDatabase, signal: AbortSignal) {
  const setupStarted = performance.now();
  // Opt-in reproduction of provisioning overrunning the existing 95 s case budget.
  if (configuration === 'supplements' && existsSync(resolve('.context/scratch/slow-quote-setup'))) {
    await delay(96_000, undefined, { signal });
  }
  signal.throwIfAborted();
  const bootStarted = performance.now();
  const container = await database.start({ name: `starter-quote-${configuration}-${multiSize ? "multi" : "single"}-${process.pid}`,database: 'neutral_store',password: 'synthetic-conformance' });
  if (signal.aborted) {
    // A start already in flight can return after the teardown snapshot.
    await container.remove();
    signal.throwIfAborted();
  }
  containers.push(container);
  const readyStarted = performance.now();
  const ready = await database.ready(container.connectionString);
  signal.throwIfAborted();
  if (!ready) throw new Error('Starter quote PostgreSQL unavailable');
  const migrationStarted = performance.now();
  const owner = database.pool({ connectionString: container.connectionString }); pools.push(owner);
  for (const role of ['starter_runtime','starter_restore']) {
    await database.createRole(owner, role);
    signal.throwIfAborted();
  }
  const selection = { generation: 'qualified-v2',roleMode: 'installer-managed',migrationLogin: 'postgres',bootstrapLogin: 'postgres',runtimeLogin: 'starter_runtime',restoreLogin: 'starter_restore' } as const;
  const migration = database.pool({ connectionString: container.connectionString,options: migrations.qualifiedPostgresStartupOptions(selection) });pools.push(migration);
  const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, {
    installation: selection,
    poolFactory: () => { signal.throwIfAborted(); return migration; },
  });
  await runner.apply();
  signal.throwIfAborted();
  const status = await runner.status();
  signal.throwIfAborted();
  expect(status.pending).toEqual([]);
  await owner.query("COMMENT ON DATABASE neutral_store IS 'openlup-neutral-store-demo-v1'");
  signal.throwIfAborted();
  const runtime = new URL(container.connectionString);runtime.username = 'starter_runtime';runtime.password = 'synthetic-conformance';
  const migrationFinished = performance.now();
  console.info(JSON.stringify({ configuration, multiSize, setupMs: migrationFinished - setupStarted,
    bootMs: readyStarted - bootStarted, readyMs: migrationStarted - readyStarted, migrationMs: migrationFinished - migrationStarted }));
  return { configuration, multiSize, ownerUrl: container.connectionString, runtimeUrl: runtime.toString() };
}

// Product documents and labels captured before replacing the owned physical input.
const retainedDocuments = { supplements: [
  [
    '4bb524d2-0029-5bb0-ad59-2683ffd47809', 'f4030056-e764-555d-a6d0-73447dd6b125', 'demo-supplements-dawn',
    '5f88dbaf973ba18dc89d7a9b3fc3d9e3e29189c80ebfd4414dda2c1c733ec858', [
      ['abc28ceb-4456-5701-a746-d504acee557a', 'ASTER-DAWN-60', { netWeightG: 250, unitGtin: '0000000000017', issuer: 'demo' }, 40, []],
      ['02a436dc-112f-598e-a88b-d917f215229e', 'ASTER-DAWN-60-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '3511105362001' }, 80, []],
    ],
  ],
  [
    'c3e02131-3aff-5faf-a283-bedd90ff3c1e', '259a54d5-1152-5f5a-a418-57f4e39d6bf4', 'demo-supplements-noon',
    'a9e29cac35022c09c5fd1a629da4d4900ed6e13d5c9b4e1139b46e67b7b55221', [
      ['92a4a977-0457-5d65-aeea-a75ef3256a48', 'ASTER-NOON-60', { netWeightG: 250, unitGtin: '0000000000024', issuer: 'demo' }, 40, []],
      ['6c7a3072-af43-590b-a8b7-d7193536d09b', 'ASTER-NOON-60-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '1441910664033' }, 80, []],
    ],
  ],
  [
    'f21b01d8-4384-5362-a4ca-404dbf687c8e', 'd5d1c8d6-84e0-529d-ae72-8925b2fddabc', 'demo-supplements-dusk',
    '0940621d19799179e92bc43da770cb6c7203b17c1b6eb69256a877cdf6a89522', [
      ['fb38d08c-07fb-5ff7-a133-e359daf206ec', 'ASTER-DUSK-30', { netWeightG: 250, unitGtin: '0000000000031', issuer: 'demo' }, 40, ['demo-restricted']],
      ['fde3789e-fbba-53da-a25e-8a77646a1a08', 'ASTER-DUSK-30-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '3374757808057' }, 80, ['demo-restricted']],
    ],
  ],
  [
    '0fdd9fef-88f0-5dee-ad31-2c600debc7dd', '94a58685-d89d-561f-a8f7-beea1054cf3d', 'demo-supplements-dawn-extra',
    '47917635fe1b088a243de89e0bf66bc597055a92fec9b3f6a03028a5df46c59e', [
      ['65dd6a34-9d9e-5bc3-aad5-80b2f5735575', 'ASTER-DAWN-60-EXTRA', { netWeightG: 100, issuer: 'starter:demo', unitGtin: '1354016792848' }, 10, []],
    ],
  ],
], coffee: [
  [
    '4659d826-df86-58b0-ae0d-eeeab9225950', '4645faf2-aa6b-536a-aeb9-4ad9e69c2e75', 'demo-coffee-light-roast',
    '840ff13d545f84c6932c43ba5eb2cc57f5a173588811c280d2b840d52bbb2dd1', [
      ['aa97fa15-f04f-5b88-ab0b-26b2633e7e0a', 'PEBBLE-LIGHT-250', { netWeightG: 250, unitGtin: '0000000000048', issuer: 'demo' }, 40, []],
      ['33469b16-5554-5ff4-adf8-4015e7db1d85', 'PEBBLE-LIGHT-250-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '6815723410807' }, 80, []],
    ],
  ],
  [
    'b16da7cd-cc4d-59bd-ae28-acdec0e1137c', '0f09fde0-8e5e-5bbc-a3b1-12fd17ecd9c8', 'demo-coffee-medium-roast',
    '0eececab9bb3f78f429a7468d7f756a3833f56eaa5f59c7912d68e33447c184a', [
      ['8e48f4ff-8ac6-5dab-aef7-30c88e488352', 'PEBBLE-MEDIUM-250', { netWeightG: 250, unitGtin: '0000000000055', issuer: 'demo' }, 40, []],
      ['fc1eb207-f61b-5a9b-ad58-9cf46890d066', 'PEBBLE-MEDIUM-250-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '3351248347431' }, 80, []],
    ],
  ],
  [
    '5cb40e17-d1af-5df1-a0db-a7334a96effc', '3d136f31-302a-5899-a58d-fb9c66e0236d', 'demo-coffee-dark-roast',
    '77d1ef008c77a7356e82561246ed63435e3d8d73fd3591bebadf9c01eff65238', [
      ['eb191375-ad2f-5833-a34c-9d6dab1acc0c', 'PEBBLE-DARK-250', { netWeightG: 250, unitGtin: '0000000000062', issuer: 'demo' }, 40, ['demo-restricted']],
      ['760bcff5-bfa2-5065-a853-cc69a2f5ca3a', 'PEBBLE-DARK-250-L', { netWeightG: 500, issuer: 'starter:demo', unitGtin: '1569102366975' }, 80, ['demo-restricted']],
    ],
  ],
  [
    'ad3461b4-211f-51d1-a209-374a11835880', 'cf7d9945-d0b4-5c2f-a128-a3006aff107b', 'demo-coffee-light-roast-extra',
    'e90df1599814272e89a419412372397a80e67237cb8f042d6691a2944fae3ff8', [
      ['90ddb9b6-7913-5b54-a0d1-04e0da2e2061', 'PEBBLE-LIGHT-250-EXTRA', { netWeightG: 100, issuer: 'starter:demo', unitGtin: '1925600957013' }, 10, []],
    ],
  ],
] };

const retainedLabels = {
  supplements: [
    ['Dawn', 'A fictional supplement in a simple amber container.'],
    ['Noon', 'A fictional supplement with a pale green label.'],
    ['Dusk', 'A fictional supplement with a muted blue label.'],
    ['Extra container', 'A fictional optional extra.'],
  ],
  coffee: [
    ['Light roast', 'A fictional light roast in a paper bag.'],
    ['Medium roast', 'A fictional medium roast for your demonstration box.'],
    ['Dark roast', 'A fictional dark roast with an illustrated label.'],
    ['Extra container', 'A fictional optional extra.'],
  ],
};

function runQuoteProof({ configuration, multiSize, ownerUrl, runtimeUrl }: Awaited<ReturnType<typeof provisionQuoteCase>>) {
  const proofStarted = performance.now();
  const script = applicationClock + String.raw`
    import assert from 'node:assert/strict';
    import pg from 'pg';
    import {createHash} from 'node:crypto';
    import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
    import * as awaitedPricing from '@openlup/platform/pricing';
    import {configurations} from './application/owned/store.config.ts';
    import {applyDemoSeed} from './application/installation/install.ts';
    import {createNativeQuoteService} from './application/host/quote-composition.ts';
    import {installedAcquisitionPredecessors} from './application/host/acquisition-predecessors.ts';
    const config = structuredClone(configurations[fixture.configuration]);
    const acquisition = 'demo-acquisition:'+config.id;
    config.offer.products[0].unitPrice.amountMinor = 1499;
    if (fixture.multiSize) {
      const large = structuredClone(config.subscriptionEditing.catalogue.find(row => row.sku === config.offer.products[0].sku + '-L'));
      large.unitPrice.amountMinor = 2998;
      large.physical = {netContent:{dimension:'mass',unit:'openlup:g',unscaled:'500',scale:0},
        primaryUnitIdentifier:{scheme:'gs1:gtin',issuer:'fixture-large',value:'0000000000109'}};
      config.offer.products.push(large);
      config.purchase.stock.quantities[large.sku]=1000;
    }
    const owner = new pg.Pool({connectionString:fixture.ownerUrl});
    const runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
    try {
      const install = {connection:owner,installRole:'postgres',runtimeRole:'starter_runtime',stock:(await import('@openlup/platform/fulfillment')).createPostgresFulfillmentStockSyncPort(runtime,{sourceKey:'starter-demo:'+config.id,readLocalInventoryStock:async()=>[]}),close:async()=>{}};
      async function retainedRows() {
        return (await owner.query(\`SELECT p.id AS product_id,p.slug,p.name,p.description,p.primary_sku_id,p.current_document_revision_id,
          r.schema_id,r.revision_no,r.document_ref,r.source_ref,r.document_payload::text AS payload,r.digest,
          s.id AS sku_id,s.sku,s.title,s.net_weight_g,i.id AS identifier_id,i.issuer,i.normalized_value,i.identifier_kind,
          i.pack_kind,i.quantity,i.is_primary FROM public.catalog_products p
          JOIN public.catalog_product_document_revisions r ON r.id=p.current_document_revision_id
          JOIN public.catalog_skus s ON s.product_id=p.id JOIN public.catalog_sku_identifiers i ON i.catalog_sku_id=s.id
          ORDER BY s.id,i.id\`)).rows;
      }
      if (fixture.retained) {
        for (const [index,[revisionId,productId,productSlug,digest,rows]] of fixture.retained.entries()) {
          const [name,description] = fixture.labels[index];
          const variants = rows.map(([skuId,sku,physical,demandPerUnit,exclusions]) =>
            ({skuId,sku,physical,demandPerUnit,exclusions}));
          const document = {schemaVersion:'neutral-store-product.v1',productId,productSlug,revisionNo:1,
            sourceRef:'demonstration-catalogue-v1',variants};
          await owner.query('INSERT INTO public.catalog_products(id,slug,name,description) VALUES($1,$2,$3,$4)',
            [productId,productSlug,name,description]);
          for (const variant of variants) {
            const {skuId,sku,physical:{netWeightG,issuer,unitGtin}} = variant;
            await owner.query('INSERT INTO public.catalog_skus(id,product_id,sku,title,net_weight_g) VALUES($1,$2,$3,$4,$5)',
              [skuId,productId,sku,name,netWeightG]);
            await owner.query(\`INSERT INTO public.catalog_sku_identifiers
              (catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,is_primary)
              VALUES($1,$2,'gtin',$3,'unit',1,true)\`,[skuId,issuer,unitGtin]);
          }
          await owner.query(\`INSERT INTO public.catalog_product_document_revisions
            (id,product_id,revision_no,schema_id,document_ref,document_payload,provenance,source_ref,digest)
            VALUES($1,$2,1,$3,$4,$5,'{}',$6,$7)\`,[revisionId,productId,document.schemaVersion,
            'demo-document:'+config.id+':'+revisionId,document,document.sourceRef,digest]);
          await owner.query('UPDATE public.catalog_products SET primary_sku_id=$2,current_document_revision_id=$3 WHERE id=$1',
            [productId,variants[0].skuId,revisionId]);
        }
      }
      const predecessor = fixture.retained ? await retainedRows() : undefined;
      if (predecessor) assert.equal(predecessor.length,7);
      await applyDemoSeed(config,install);
      if (predecessor) assert.deepEqual(await retainedRows(),predecessor);
      await applyDemoSeed(config,install);
      if (predecessor) assert.deepEqual(await retainedRows(),predecessor);
      assert.equal(Number((await owner.query('SELECT count(*) AS n FROM public.subscription_price_policy_revisions')).rows[0].n),1);
      assert.equal(Number((await owner.query('SELECT count(*) AS n FROM public.commerce_promotion_definitions')).rows[0].n),2);
      const identity = (await runtime.query('SELECT session_user,current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
      assert.equal(identity.session_user,'starter_runtime');assert.equal(identity.current_user,'starter_runtime');assert.equal(identity.rolsuper,false);assert.equal(identity.rolbypassrls,false);
      await assert.rejects(runtime.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE false'),e=>e.code==='42501');
      const context = {config,actor:{customerRef:null,operatorRef:null},commandKey:'quote-fixture-command-0001'};
      const cart = {schemaVersion:1,configuration:config.id,mode:'subscription',cadenceDays:config.offer.defaultCadenceDays,lines:[{sku:config.offer.products[0].sku,quantity:3}]};
      const input = {cart,acquisitionCapability:'subscription-acquisition.v1'};
      const quotes = createNativeQuoteService(runtime,installedAcquisitionPredecessors(),{current:'fixture-only-acceptance-key-00000000000000'});
      const before = (await owner.query('SELECT (SELECT count(*) FROM public.clients) AS clients,(SELECT count(*) FROM public.commerce_orders) AS orders,(SELECT count(*) FROM public.commerce_promotion_claims) AS claims,(SELECT count(*) FROM public.outbox_events) AS events')).rows;
      await assert.rejects(quotes.quote({cart},context),e=>e.reason==='acquisition_terms_capability_required');
      const current = await quotes.quote(input,context);
      const projection = quotes.public(current);
      assert.ok(Date.parse(projection.validUntil)>Date.now());
      // The buyer's browser checks this deadline. A different database time must not end or extend it.
      const left=[];
      for (const seconds of [-120,120]) {
        clockShiftSeconds=seconds;
        left.push(Date.parse(quotes.public(await quotes.quote(input,context)).validUntil)-Date.now());
        clockShiftSeconds=0;
      }
      assert.ok(left.every(ms=>ms>0&&ms<=60_000),'introductory offer, ms left with the application clock behind, ahead: '+left);
      // An offer that ends in 30 s keeps its own end, also when the quote takes 5 s.
      await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{valid_to}',to_jsonb(clock_timestamp()+interval '30 seconds')) WHERE promotion_id=$1",[acquisition]);
      const ending=[];
      for (const seconds of [-120,0,120]) {
        clockShiftSeconds=seconds;
        const slow=await quotes.quote(input,context);
        clockShiftSeconds=seconds+5;
        ending.push(Date.parse(quotes.public(slow).validUntil)-Date.now());
        clockShiftSeconds=0;
      }
      assert.ok(ending.every(ms=>ms>0&&ms<=25_000),'offer that ends in 30 s, ms left after 5 s: '+ending);
      await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{valid_to}','null') WHERE promotion_id=$1",[acquisition]);
      assert.equal(Object.hasOwn(projection.acquisitionTerms,'sourcePromotionId'),false);
      assert.equal(current.snapshot.quote.lines[0].unitPriceGross.amountMinor,1420);
      assert.equal(current.snapshot.quote.subtotalGross.amountMinor,4260);
      assert.ok(current.snapshot.quote.discountTotalGross.amountMinor>0);
      assert.equal(current.terms.initialDiscountBps,2400);assert.equal(current.terms.delivery2DiscountBps,1200);
      assert.equal(current.projection.secondTotalMinor,3958);
      quotes.verify(current,{quoteAcceptance:current.token,expectedTotal:current.snapshot.quote.totalGross});
      await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1300') WHERE promotion_id=$1",[acquisition]);
      const changed = await quotes.quote(input,context);
      assert.deepEqual(changed.snapshot.quote.totalGross,current.snapshot.quote.totalGross);
      assert.throws(()=>quotes.verify(changed,{quoteAcceptance:current.token,expectedTotal:current.snapshot.quote.totalGross}),/starter_quote_refresh_required/);
      const after = (await owner.query('SELECT (SELECT count(*) FROM public.clients) AS clients,(SELECT count(*) FROM public.commerce_orders) AS orders,(SELECT count(*) FROM public.commerce_promotion_claims) AS claims,(SELECT count(*) FROM public.outbox_events) AS events')).rows;
      assert.deepEqual(after,before);
      const one = await quotes.quote({cart:{...cart,mode:'one_time',cadenceDays:null}},context);
      assert.equal(one.snapshot.quote.totalGross.amountMinor,4497);assert.equal(one.snapshot.quote.discounts.length,0);
      const altered = structuredClone(config);altered.offer.subscriptionDiscountBps=700;altered.offer.subscriptionRoundingQuantumMinor=25;
      await assert.rejects(applyDemoSeed(altered,install),/starter_policy_seed_conflict/);
      assert.equal(Number((await owner.query('SELECT count(*) AS n FROM public.subscription_price_policy_revisions')).rows[0].n),1);
      const rotated = structuredClone(config);rotated.quote.policy.revisionNo=2;
      await assert.rejects(applyDemoSeed(rotated,install),/starter_policy_seed_conflict/);
      const physical = structuredClone(config);
      const content = physical.offer.products[0].physical.netContent;
      content.unscaled=String(Number(content.unscaled)+1);
      physical.offer.products[0].title='Rolled back title';
      const beforeWeightChange = await retainedRows();
      await assert.rejects(applyDemoSeed(physical,install),/starter_document_seed_conflict/);
      assert.deepEqual(await retainedRows(),beforeWeightChange);
      await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}',$1::jsonb) WHERE promotion_id=$2",[JSON.stringify(config.quote.acquisition.delivery2DiscountBps),acquisition]);
      configurations[fixture.configuration] = config;
      const {server,port,base}=await bindScenarioServer();
      const {createApplication}=await import('./application/host/server.ts');
      const {composeNativeBindings}=await import('./application/host/native-composition.ts');
      const {createOriginPolicy}=await import('./application/host/origin-policy.ts');
      const keyring={current:'fixture-only-acceptance-key-00000000000000'};
      const bindings=await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config,keyring);
      server.on('request',createApplication(bindings).listeners('request')[0]);
      try {
        const call=async(operation,payload,key=crypto.randomUUID())=>{
          const response=await fetch(base+'/api/actions/'+operation,{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},body:JSON.stringify(payload)});
          return {body:await response.json(),cookie:response.headers.get('set-cookie')};
        };
        const names=(await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row=>row.tablename);
        const graphSql=names.map(name=>"SELECT '"+name+"' AS name,coalesce(jsonb_agg(jsonb_build_object('row',to_jsonb(t),'version',t.xmin::text) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM public."+JSON.stringify(name)+' t').join(' UNION ALL ')+' ORDER BY name';
        const graph=async()=>(await owner.query(graphSql)).rows.map(row=>({name:row.name,sha256:createHash('sha256').update(JSON.stringify(row.rows)).digest('hex')}));
        const refused=async(operation,payload,code,key)=>{const before=await graph();const response=(await call(operation,payload,key)).body;assert.deepEqual(response,{ok:false,code});assert.deepEqual(await graph(),before);};
        const input={locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
          email:'capture-'+config.id+'@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
          cart,acquisitionCapability:'subscription-acquisition.v1'};
        const quote=async(payload)=>{const response=(await call('offer.validate',payload)).body;assert.equal(response.ok,true,response.code);assert.equal(JSON.stringify(response).includes('starterRenewalTerms'),false);return response.value;};
        const observed=await quote(input);assert.ok(observed.discountMinor>0);
        const accepted={...input,...observed.renewalNotice,quoteAcceptance:observed.quoteAcceptance,expectedTotal:observed.expectedTotal};
        assert.equal(observed.renewalSchedule.version,1);
        assert.match(observed.renewalNotice.renderedDisclosure,/second charge/i);
        await refused('checkout.create',{...input,expectedTotal:observed.expectedTotal,quoteAcceptance:observed.quoteAcceptance},'subscription_disclosure_required');
        await refused('checkout.create',{...accepted,renderedDisclosure:accepted.renderedDisclosure+'!'},'subscription_disclosure_mismatch');
        const incapable={...input};delete incapable.acquisitionCapability;
        await refused('offer.validate',incapable,'acquisition_terms_capability_required');
        await refused('checkout.create',incapable,'acquisition_terms_capability_required');
        await refused('checkout.create',{...accepted,cart:{...cart,lines:[{...cart.lines[0],quantity:4}]}},'starter_quote_refresh_required');
        await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1300') WHERE promotion_id=$1",[acquisition]);
        await refused('checkout.create',accepted,'starter_quote_refresh_required');
        const revised=await quote(input);
        assert.deepEqual(revised.expectedTotal,observed.expectedTotal);
        assert.notEqual(revised.renewalNotice.renderedDisclosure,observed.renewalNotice.renderedDisclosure);
        await refused('checkout.create',{...input,...revised.renewalNotice,quoteAcceptance:revised.quoteAcceptance,
          expectedTotal:revised.expectedTotal,renderedDisclosure:observed.renewalNotice.renderedDisclosure},'subscription_disclosure_mismatch');
        await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}',$1::jsonb) WHERE promotion_id=$2",[JSON.stringify(config.quote.acquisition.delivery2DiscountBps),acquisition]);
        const minimum=config.quote.acquisition.minimumProductPayableMinor;
        config.quote.acquisition.minimumProductPayableMinor=minimum+1;
        try {await refused('checkout.create',accepted,'starter_quote_refresh_required');} finally {config.quote.acquisition.minimumProductPayableMinor=minimum;}
        const graduation=config.quote.acquisition.graduationCadenceDays;
        const {choices}=await import('./application/shared/subscription-offer.ts');
        config.quote.acquisition.graduationCadenceDays=choices(config.subscriptionOffers.classic.days).find(value=>value!==graduation);
        try {await refused('checkout.create',accepted,'starter_quote_refresh_required');} finally {config.quote.acquisition.graduationCadenceDays=graduation;}
        const key=crypto.randomUUID();const made=(await call('checkout.create',accepted,key)).body;
        assert.equal(made.ok,true,made.code);assert.equal(made.replayed,false);
        const original=(await owner.query('SELECT metadata FROM public.commerce_orders WHERE id=$1',[made.value.orderRef])).rows[0].metadata;
        const saved=original.quoteSnapshot;
        assert.equal(saved.quote.lines[0].unitPriceGross.amountMinor,1420);
        assert.equal(saved.quote.context.starterRenewalTerms.linePricing[0].quoteLine.catalogFacts.version,'catalog_facts_v2');
        // A repeat is metered and issues a further link; nothing else changes.
        const settled=row=>!['clients','commerce_checkout_attempt_ledger','commerce_checkout_recovery_tokens'].includes(row.name);
        const beforeReplay=await graph();const replay=(await call('checkout.create',accepted,key)).body;
        assert.equal(replay.ok,true,replay.code);assert.equal(replay.replayed,true);assert.equal(replay.value.orderRef,made.value.orderRef);assert.equal(typeof replay.value.token,'string');assert.deepEqual((await graph()).filter(settled),beforeReplay.filter(settled));
        // A refreshed acceptance for the same stored terms is the same intent.
        const refreshed=await quote(input);assert.notEqual(refreshed.quoteAcceptance,observed.quoteAcceptance);
        const again=(await call('checkout.create',{...accepted,quoteAcceptance:refreshed.quoteAcceptance},key)).body;
        assert.equal(again.ok,true,again.code);assert.equal(again.replayed,true);assert.equal(again.value.orderRef,made.value.orderRef);assert.deepEqual((await graph()).filter(settled),beforeReplay.filter(settled));
        const beforeChanged=await graph();
        assert.deepEqual((await call('checkout.create',{...accepted,cart:{...cart,lines:[{...cart.lines[0],quantity:4}]}},key)).body,{ok:false,code:'starter_checkout_changed'});
        const unmetered=row=>row.name!=='commerce_checkout_attempt_ledger';
        assert.deepEqual((await graph()).filter(unmetered),beforeChanged.filter(unmetered));
        await refused('payment.simulate',{orderRef:crypto.randomUUID(),token:made.value.token,outcome:'captured'},'starter_order_not_found');
        const corrupt=structuredClone(original);delete corrupt.quoteSnapshot.quote.context.starterRenewalTerms.linePricing[0].quoteLine;
        await owner.query('UPDATE public.commerce_orders SET metadata=$2::jsonb WHERE id=$1',[made.value.orderRef,JSON.stringify(corrupt)]);
        await refused('payment.simulate',{orderRef:made.value.orderRef,token:made.value.token,outcome:'captured'},'starter_quote_refresh_required');
        await owner.query('UPDATE public.commerce_orders SET metadata=$2::jsonb WHERE id=$1',[made.value.orderRef,JSON.stringify(original)]);
        const paid=(await call('payment.simulate',{orderRef:made.value.orderRef.toUpperCase(),token:made.value.token,outcome:'captured'})).body;
        assert.equal(paid.ok,true,paid.code);assert.equal(paid.value.status,'paid');assert.equal(paid.value.renewalAttachment,'complete');
        const attachment=(await owner.query('SELECT subscription_id,purchase_facts,completed_at FROM public.subscription_renewal_attachments WHERE order_id=$1',[made.value.orderRef])).rows[0];
        assert.ok(attachment.completed_at);assert.equal(attachment.purchase_facts.lines[0].unitAmountMinor,1420);
        assert.deepEqual(attachment.purchase_facts.renewalTerms,saved.quote.context.starterRenewalTerms);
        const native=(await runtime.query('SELECT public.subscription_renewal_purchase_terms($1::uuid) AS facts',[attachment.subscription_id.toUpperCase()])).rows[0].facts;
        assert.deepEqual(native.renewalTerms,saved.quote.context.starterRenewalTerms);assert.equal(native.shippingAmountMinor,0);
        assert.equal(native.renewalTerms.minimumPayableMinor,minimum);assert.deepEqual(native.renewalTerms.normalCadenceDays,[graduation]);
        assert.equal(native.renewalTerms.starterPack.graduation.cadenceDays,graduation);
        assert.deepEqual(native.renewalTerms.starterPack.delivery2,{discountBps:config.quote.acquisition.delivery2DiscountBps,basisSubtotalMinor:4260,discountMinor:4260-observed.secondTotalMinor});
        const allocated=(await owner.query('SELECT unit_amount_minor::integer AS unit FROM public.commerce_order_items WHERE order_id=$1',[made.value.orderRef])).rows;
        assert.ok(allocated.some(line=>line.unit!==1420));
        await refused('payment.simulate',{orderRef:made.value.orderRef,token:made.value.token,outcome:'captured'},'starter_order_not_found');
        const linkedEmail='linked-capture-'+config.id+'@example.test';
        const linkedInput={...input,email:linkedEmail,cart:{...cart,mode:'one_time',cadenceDays:null}};
        const firstQuote=await quote(linkedInput);
        const first=(await call('checkout.create',{...linkedInput,expectedTotal:firstQuote.expectedTotal})).body;assert.equal(first.ok,true,first.code);
        assert.equal((await call('payment.simulate',{orderRef:first.value.orderRef,token:first.value.token,outcome:'captured'})).body.ok,true);
        assert.equal((await call('auth.request',{email:linkedEmail})).body.ok,true);
        const messages=(await (await import('node:fs/promises')).readFile('.context/captured-messages/identity.jsonl','utf8')).trim().split(String.fromCharCode(10)).map(JSON.parse);
        const challenge=messages.filter(message=>message.email===linkedEmail).at(-1);assert.ok(challenge);
        assert.equal((await call('auth.verify',{token:challenge.token})).body.ok,true);
        const linked={...input,email:linkedEmail};const linkedQuote=await quote(linked);assert.ok(linkedQuote.discountMinor>0);
        const second=(await call('checkout.create',{...linked,...linkedQuote.renewalNotice,quoteAcceptance:linkedQuote.quoteAcceptance,expectedTotal:linkedQuote.expectedTotal})).body;
        assert.equal(second.ok,true,second.code);assert.equal(/"(?:linked|created|clientId|principalId|email|account)"/.test(JSON.stringify(second)),false);
        const secondPaid=(await call('payment.simulate',{orderRef:second.value.orderRef,token:second.value.token,outcome:'captured'})).body;
        assert.equal(secondPaid.ok,true,secondPaid.code);assert.equal(secondPaid.value.renewalAttachment,'complete');
        if (fixture.multiSize) {
          const large = config.offer.products.at(-1);
          const largeInput = {...input,email:'multi-size@example.test',cart:{...cart,mode:'one_time',cadenceDays:null,lines:[{sku:large.sku,quantity:2}]}};
          const largeQuote = await quote(largeInput);
          assert.equal(largeQuote.totalMinor,5996);
          const largeOrder = (await call('checkout.create',{...largeInput,expectedTotal:largeQuote.expectedTotal})).body;
          assert.equal(largeOrder.ok,true,largeOrder.code);
          assert.equal(largeOrder.value.total.amountMinor,5996);
          const line = (await owner.query('SELECT i.sku_id,s.product_id,p.current_document_revision_id FROM public.commerce_order_items i JOIN public.catalog_skus s ON s.id=i.sku_id JOIN public.catalog_products p ON p.id=s.product_id WHERE i.order_id=$1',[largeOrder.value.orderRef])).rows[0];
          const original = (await owner.query('SELECT document_payload,digest FROM public.catalog_product_document_revisions WHERE id=$1',[line.current_document_revision_id])).rows[0];
          assert.equal(original.document_payload.variants.length,2);
          assert.equal(original.document_payload.variants.find(row=>row.sku===large.sku).skuId,line.sku_id);
          const primaryProduct = (await owner.query('SELECT product_id FROM public.catalog_skus WHERE sku=$1',[config.offer.products[0].sku])).rows[0];
          assert.equal(line.product_id,primaryProduct.product_id);
          const damaged = structuredClone(original.document_payload);
          damaged.variants = damaged.variants.filter(row=>row.sku!==large.sku);
          damaged.revisionNo++;
          const digest = (await import('./application/host/editor-catalogue.ts')).documentDigest(damaged);
          const next = (await owner.query("INSERT INTO public.catalog_product_document_revisions(product_id,revision_no,schema_id,document_ref,document_payload,provenance,source_ref,digest) VALUES($1,$2,$3,'fixture:missing-variant',$4,'{}',$5,$6) RETURNING id",[line.product_id,damaged.revisionNo,damaged.schemaVersion,damaged,damaged.sourceRef,digest])).rows[0].id;
          try {
            await owner.query('UPDATE public.catalog_products SET current_document_revision_id=$2 WHERE id=$1',[line.product_id,next]);
            await assert.rejects(quotes.quote(largeInput,context),e=>e instanceof (awaitedPricing.CommerceQuoteCatalogReadError) && e.code==='catalog_document_schema_invalid');
          } finally {await owner.query('UPDATE public.catalog_products SET current_document_revision_id=$2 WHERE id=$1',[line.product_id,line.current_document_revision_id]);}
        }
      } finally {await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});await bindings.close();}
      console.log(JSON.stringify({configuration:config.id,unit:1420,subtotal:4260,second:3958,capabilityRefused:true,secondPromiseRefresh:true,retainedCapture:true}));
    } finally {await runtime.end();await owner.end();}
  `;
  const demo = configuration as keyof typeof retainedDocuments;
  const retained = !multiSize ? retainedDocuments[demo] : undefined;
  writeFileSync(join(consumer,'scenario.mjs'),`const fixture = ${JSON.stringify({ configuration,multiSize,ownerUrl,runtimeUrl,
    retained, labels: retainedLabels[demo] })};\n${script.replaceAll('\\`','`')}`);
  const childStarted = performance.now();
  let output: string;
  try { output = execFileSync(process.execPath,['--experimental-strip-types','scenario.mjs','--configuration',configuration], { cwd: consumer,encoding: 'utf8',timeout: 20_000 }); }
  catch (error) { throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Starter quote child failed',{ cause: error }); }
  expect(JSON.parse(output.trim())).toMatchObject({ configuration,unit: 1420,subtotal: 4260,second: 3958,capabilityRefused: true,secondPromiseRefresh: true,retainedCapture: true });
  writeFileSync(join(consumer,'shipping-scenario.mjs'),`const fixture = ${JSON.stringify({ configuration,ownerUrl,runtimeUrl })};\n${shippingScript.replaceAll('\\`','`')}`);
  const shippingRun = () => execFileSync(process.execPath,['--experimental-strip-types','shipping-scenario.mjs','--configuration',configuration], { cwd: consumer,encoding: 'utf8',timeout: 20_000,stdio: 'pipe' });
  let shippingOutput: string;
  try { shippingOutput = shippingRun(); }
  catch (error) { throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Shipping child failed',{ cause: error }); }
  expect(JSON.parse(shippingOutput.trim())).toMatchObject({ shippingBoundary: true, discountCrossing: true, quoteOrderAgreement: true, retainedRenewal: true, replay: true });
  for (const mutation of [
    { path: join(consumer,'node_modules/@openlup/platform/dist/shipping/thresholdPolicy.js'),
      from: 'grossMinor: remainingMinor > 0 ? terms.flatMinor : 0',to: 'grossMinor: terms.flatMinor',failure: 'shipping_boundary' },
    { path: join(consumer,'application/host/acquisition-predecessors.ts'),
      from: 'renewalTerms };',to: 'renewalTerms: { ...renewalTerms, shippingTerms: undefined } };',failure: 'retained_shipping_agreement' },
  ]) {
    const original = readFileSync(mutation.path,'utf8');expect(original).toContain(mutation.from);
    try {
      writeFileSync(mutation.path,original.replace(mutation.from,mutation.to));
      let failure = '';
      try { shippingRun(); } catch (error) { failure = (error as { stderr?: Buffer }).stderr?.toString() ?? ''; }
      expect(failure).toContain(mutation.failure);
    } finally { writeFileSync(mutation.path,original); }
  }
  console.info(JSON.stringify({ configuration, multiSize, proofMs: performance.now() - proofStarted, childMs: performance.now() - childStarted }));
}

// Leave room in the 75 s teardown for 5 s of pool close and 60 s of Docker removal.
const quoteProvisioningJoinMs = 5_000;

function quoteCaseFixture(configuration: string, multiSize: boolean, database = quoteDatabase) {
  const containers: PostgresContainer[] = [];
  const pools: Pool[] = [];
  const controller = new AbortController();
  let provisioning: ReturnType<typeof provisionQuoteCase> | undefined;
  return {
    setup: () => provisioning = provisionQuoteCase(configuration, multiSize, containers, pools, database, controller.signal),
    async teardown() {
      // The signal's aborted flag also marks that cleanup owns the acquired resources.
      controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (provisioning) {
          const deadline = new Promise<void>(resolve => {
            timer = setTimeout(resolve, quoteProvisioningJoinMs);
          });
          await Promise.race([provisioning.catch(() => undefined), deadline]);
        }
      } finally {
        clearTimeout(timer);
        await closePostgres(containers, pools);
      }
    },
  };
}

function controlledContainer(remove: PostgresContainer['remove']): PostgresContainer {
  const connectionString = 'postgres://127.0.0.1/neutral_store';
  return { port: 5432, connectionString, connectionStringFor: () => connectionString, remove };
}

it('closes quote pools and removes the container while provisioning is still stalled', async () => {
  vi.useFakeTimers();
  let queryHeld!: () => void;
  let releaseQuery!: () => void;
  const held = new Promise<void>(resolve => { queryHeld = resolve; });
  const release = new Promise<void>(resolve => { releaseQuery = resolve; });
  const owner = new Pool();
  const close = vi.spyOn(owner, 'end');
  let setupSettled = false;
  let openAtRemoval: boolean | undefined;
  let settledAtRemoval: boolean | undefined;
  const remove = vi.fn(async () => {
    openAtRemoval = !owner.ended;
    settledAtRemoval = setupSettled;
  });
  const fixture = quoteCaseFixture('interrupted', false, {
    start: async () => controlledContainer(remove),
    ready: async () => true,
    pool: () => owner,
    async createRole(_owner, role) {
      if (role === 'starter_restore') {
        queryHeld();
        await release;
      }
    },
  });
  const setup = fixture.setup();
  const settled = setup.catch(() => undefined).then(() => { setupSettled = true; });
  let teardown: Promise<void> | undefined;
  try {
    await Promise.race([held, setup]);
    teardown = fixture.teardown();
    await vi.advanceTimersByTimeAsync(quoteProvisioningJoinMs);
    expect(close).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(openAtRemoval).toBe(false);
    expect(settledAtRemoval).toBe(false);
    await teardown;
    releaseQuery();
    await expect(setup).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    releaseQuery();
    try {
      await settled;
      await (teardown ?? fixture.teardown());
    } finally {
      vi.useRealTimers();
    }
  }
});

it('removes a quote container acquired after teardown completed', async () => {
  vi.useFakeTimers();
  let finishStart!: (container: PostgresContainer) => void;
  const pendingStart = new Promise<PostgresContainer>(resolve => { finishStart = resolve; });
  const remove = vi.fn(async () => undefined);
  const container = controlledContainer(remove);
  const ready = vi.fn(async () => true);
  const fixture = quoteCaseFixture('late-start', false, {
    ...quoteDatabase,
    start: () => pendingStart,
    ready,
  });
  const setup = fixture.setup();
  const settled = setup.catch(() => undefined);
  let teardownFinished = false;
  const teardown = fixture.teardown().then(() => { teardownFinished = true; });
  try {
    await vi.advanceTimersByTimeAsync(quoteProvisioningJoinMs);
    expect(teardownFinished).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    finishStart(container);
    await expect(setup).rejects.toMatchObject({ name: 'AbortError' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
  } finally {
    finishStart(container);
    try {
      await settled;
      await teardown;
    } finally {
      vi.useRealTimers();
    }
  }
});

const QUOTE_ROLE_SNAPSHOT_SQL = `SELECT json_build_object(
  'roles', (SELECT coalesce(json_agg(r ORDER BY r.rolname), '[]'::json) FROM (
    SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconfig
    FROM pg_catalog.pg_roles
  ) r),
  'members', (SELECT coalesce(json_agg(m ORDER BY m.role_name, m.member_name, m.grantor_name), '[]'::json) FROM (
    SELECT r.rolname AS role_name, u.rolname AS member_name, g.rolname AS grantor_name,
      a.admin_option, a.inherit_option, a.set_option
    FROM pg_catalog.pg_auth_members a
    JOIN pg_catalog.pg_roles r ON r.oid = a.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = a.member
    JOIN pg_catalog.pg_roles g ON g.oid = a.grantor
  ) m)
)::text AS snapshot`;

async function readQuoteClusterRoleDigest(bootstrap: Pool): Promise<string> {
  const { rows } = await bootstrap.query<{ snapshot: string }>(QUOTE_ROLE_SNAPSHOT_SQL);
  return createHash('sha256').update(rows[0]!.snapshot).digest('hex');
}

describe.sequential('installed quote proofs', () => {
  type QuoteTemplateCluster = {
    container: PostgresContainer;
    bootstrap: Pool;
    baselineRoleDigest: string;
  };
  let templateCluster: QuoteTemplateCluster | undefined;

  const selection = {
    generation: 'qualified-v2',
    roleMode: 'installer-managed',
    migrationLogin: 'postgres',
    bootstrapLogin: 'postgres',
    runtimeLogin: 'starter_runtime',
    restoreLogin: 'starter_restore',
  } as const;

  async function setupQuoteTemplateCluster(name = `starter-quote-template-${process.pid}`) {
    const bootStarted = performance.now();
    const container = await runPostgresContainer({
      name,
      password: 'synthetic-conformance',
      tmpfsSizeMb: 768,
    });
    const pools: Pool[] = [];
    try {
      const readyStarted = performance.now();
      if (!await waitForPostgresTcpReady(container.connectionString)) {
        throw new Error('Starter quote PostgreSQL unavailable');
      }
      const migrationStarted = performance.now();
      const bootstrap = new Pool({ connectionString: container.connectionString });
      bootstrap.on('error', () => {});
      pools.push(bootstrap);
      for (const role of ['starter_runtime', 'starter_restore']) {
        await quoteDatabase.createRole(bootstrap, role);
      }
      await bootstrap.query('CREATE DATABASE template_migrated');
      const templateUrl = container.connectionStringFor('template_migrated');
      const migration = new Pool({
        connectionString: templateUrl,
        options: migrations.qualifiedPostgresStartupOptions(selection),
      });
      migration.on('error', () => {});
      pools.push(migration);
      try {
        const runner = migrations.createPlatformPostgresMigrationRunner(
          { connectionString: templateUrl },
          { installation: selection, poolFactory: () => migration },
        );
        await runner.apply();
        const status = await runner.status();
        expect(status.pending).toEqual([]);
      } finally {
        if (!migration.ended) await migration.end();
      }
      await bootstrap.query('ALTER DATABASE template_migrated WITH IS_TEMPLATE = true ALLOW_CONNECTIONS = false');
      await bootstrap.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'template_migrated' AND pid <> pg_backend_pid()");
      const baselineRoleDigest = await readQuoteClusterRoleDigest(bootstrap);
      const migrationFinished = performance.now();
      console.info(JSON.stringify({
        templateSetupMs: migrationFinished - bootStarted,
        bootMs: readyStarted - bootStarted,
        readyMs: migrationStarted - readyStarted,
        migrationMs: migrationFinished - migrationStarted,
      }));
      return { container, bootstrap, baselineRoleDigest };
    } catch (error) {
      await closePostgres(container, pools);
      throw error;
    }
  }

  async function checkpoint(connectionString: string) {
    const pool = new Pool({ connectionString });
    try {
      const orders = await pool.query('SELECT id, client_id, status, total_amount_minor FROM public.commerce_orders ORDER BY id');
      const accounts = await pool.query('SELECT id, principal_id FROM public.clients ORDER BY id');
      expect(orders.rows.filter(row => row.status === 'paid')).toHaveLength(1);
      const login = await pool.query('SELECT id, client_id, principal_id, expires_at FROM public.customer_identity_challenges ORDER BY id');
      expect(login.rows).toHaveLength(1);
      expect(login.rows[0].client_id).toBe(orders.rows.find(row => row.status === 'paid').client_id);
      expect(accounts.rows.map(row => row.id)).toContain(login.rows[0].client_id);
      return { accounts: accounts.rows, orders: orders.rows, challenges: login.rows };
    } finally { await pool.end(); }
  }

  // Schema replay through pg_restore normalizes ACLs and column positions.
  // Restore data into the exact installed schema on a disposable target only.
  async function restorePaidStore(source: string, resume: (ownerUrl: string, runtimeUrl: string, started: number) => void) {
    const before = await checkpoint(source);
    const started = Date.now();
    const name = `starter-quote-recovery-${process.pid}`;
    const archive = execFileSync('docker', ['exec', `starter-quote-template-${process.pid}`,
      'pg_dump', '-U', 'postgres', '-Fc', '--no-subscriptions', '--no-publications', 'neutral_store'],
      { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    const target = await setupQuoteTemplateCluster(name);
    try {
      await target.bootstrap.query('CREATE DATABASE neutral_store TEMPLATE template_migrated');
      await target.bootstrap.query("COMMENT ON DATABASE neutral_store IS 'openlup-neutral-store-demo-v1'");
      const ownerUrl = target.container.connectionStringFor('neutral_store');
      const empty = new Pool({ connectionString: ownerUrl });
      try {
        const { rows } = await empty.query<{ relation: string }>(`SELECT format('%I.%I', schemaname, tablename) AS relation
          FROM pg_tables WHERE schemaname NOT IN ('information_schema','pg_catalog') ORDER BY 1`);
        await empty.query(`BEGIN; SET LOCAL session_replication_role=replica;
          TRUNCATE ${rows.map(row => row.relation).join(',')}; COMMIT`);
      } finally { await empty.end(); }
      execFileSync('docker', ['exec', '-i', '--env', 'PGOPTIONS=-c session_replication_role=replica', name,
        'pg_restore', '-U', 'postgres', '--data-only', '--single-transaction', '--exit-on-error', '-d', 'neutral_store'],
        { input: archive, timeout: 30_000 });
      expect(await checkpoint(ownerUrl)).toEqual(before);
      const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: ownerUrl }, { installation: selection });
      await runner.apply();
      expect((await runner.status()).pending).toEqual([]);
      const runtime = new URL(ownerUrl);
      runtime.username = 'starter_runtime';
      runtime.password = 'synthetic-conformance';
      resume(ownerUrl, runtime.toString(), started);
    } finally {
      await closePostgres(target.container, target.bootstrap);
    }
  }

  async function teardownQuoteTemplateCluster() {
    const cluster = templateCluster;
    templateCluster = undefined;
    if (!cluster) return;
    let roleError: unknown;
    try {
      await cluster.bootstrap.query('DROP DATABASE IF EXISTS "neutral_store" WITH (FORCE)');
      const finalRoleDigest = await readQuoteClusterRoleDigest(cluster.bootstrap);
      expect(finalRoleDigest).toBe(cluster.baselineRoleDigest);
    } catch (error) {
      roleError = error;
    } finally {
      await closePostgres(cluster.container, cluster.bootstrap);
    }
    if (roleError) throw roleError;
  }

  function clonedQuoteCaseFixture(configuration: string, multiSize: boolean) {
    const dbName = 'neutral_store';
    return {
      async setup() {
        if (!templateCluster) throw new Error('Starter quote template cluster is not initialized');
        const cloneStarted = performance.now();
        const { container, bootstrap } = templateCluster;
        await bootstrap.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await bootstrap.query(`CREATE DATABASE "${dbName}" TEMPLATE template_migrated`);
        await bootstrap.query(`COMMENT ON DATABASE "${dbName}" IS 'openlup-neutral-store-demo-v1'`);
        const ownerUrl = container.connectionStringFor(dbName);
        const cloneOwner = new Pool({ connectionString: ownerUrl });
        cloneOwner.on('error', () => {});
        try {
          const hasKey = (await cloneOwner.query<{ exists: boolean }>(
            "SELECT to_regclass('acquisition_private.installation_key') IS NOT NULL AS exists",
          )).rows[0]?.exists;
          if (hasKey) {
            await cloneOwner.query(`UPDATE acquisition_private.installation_key
              SET key_bytes = pg_catalog.decode(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '') || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 'hex'),
                  created_at = pg_catalog.clock_timestamp()
              WHERE singleton`);
          }
        } finally {
          if (!cloneOwner.ended) await cloneOwner.end();
        }
        const runtime = new URL(ownerUrl);
        runtime.username = 'starter_runtime';
        runtime.password = 'synthetic-conformance';
        console.info(JSON.stringify({ configuration, multiSize, cloneMs: performance.now() - cloneStarted }));
        return { configuration, multiSize, ownerUrl, runtimeUrl: runtime.toString() };
      },
      async teardown() {
        if (!templateCluster) return;
        const { bootstrap, baselineRoleDigest } = templateCluster;
        await bootstrap.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        const currentRoleDigest = await readQuoteClusterRoleDigest(bootstrap);
        expect(currentRoleDigest).toBe(baselineRoleDigest);
      },
    };
  }

  beforeAll(async () => {
    await prepareQuoteConsumer();
    templateCluster = await setupQuoteTemplateCluster();
  }, postgresSetupTimeoutMs);
  afterAll(async () => {
    try {
      await teardownQuoteTemplateCluster();
    } finally {
      removeQuoteConsumer();
    }
  }, postgresTeardownTimeoutMs);

  it('records one writer-side price refusal and allows reconfirmation within quota', async () => {
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const fixture = await database.setup();
      const script = String.raw`
        import assert from 'node:assert/strict';
        import {createHash} from 'node:crypto';
        import pg from 'pg';
        import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
        import {selectConfiguration} from './application/owned/store.config.ts';
        import {applyDemoSeed} from './application/installation/install.ts';
        import {buildDemoSeed} from './application/owned/demo-seed.ts';
        import {readStarterCatalogueRules} from './application/host/editor-catalogue.ts';
        import {composeNativeBindings} from './application/host/native-composition.ts';
        import {createOriginPolicy} from './application/host/origin-policy.ts';
        const config = selectConfiguration(fixture.configuration);
        config.purchase.attemptLimits = { ...config.purchase.attemptLimits, maxPerEmail: 2, maxPerRequester: 2, maxEntries: 2 };
        const {server,base,port} = await bindScenarioServer();
        const {createApplication} = await import('./application/host/server.ts');
        const owner = new pg.Pool({connectionString:fixture.ownerUrl});
        let bindings;
        const query = pg.Client.prototype.query;
        try {
          const db = await owner.connect();
          try {
            await applyDemoSeed(config,{connection:db,installRole:'postgres',runtimeRole:'starter_runtime',
              catalogueRules:readStarterCatalogueRules(),close:async()=>{}});
          } finally {db.release();}
          bindings = await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config);
          server.on('request',createApplication(bindings).listeners('request')[0]);
          const seed = buildDemoSeed(config);
          const sku = seed.skus.find(row=>row.sku===config.offer.products[0].sku);
          const price = seed.prices.find(row=>row.variant_id===sku.id && row.mode==='one_time');
          const input = {locale:'en',configuration:config.id,country:config.market.country,
            termsAccepted:true,termsRevision:config.legal.revision,email:'writer-race@example.test',
            firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
            cart:{schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,
              lines:[{sku:sku.sku,quantity:config.offer.minUnits}]}};
          const action = async (operation,body,key=crypto.randomUUID()) => {
            const response=await fetch(base+'/api/actions/'+operation,{method:'POST',
              headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},
              body:JSON.stringify(body)});
            return {status:response.status,body:await response.json()};
          };
          const review = async () => {
            const {body} = await action('offer.validate',input);
            assert.equal(body.ok,true,body.code);
            return body.value.expectedTotal;
          };
          const census = async () => Object.fromEntries(await Promise.all([
            'clients','commerce_checkout_attempt_ledger','commerce_orders','commerce_order_items',
            'commerce_order_draft_receipts','commerce_settlement_intents','commerce_destination_bindings',
            'fulfillment_inventory_reservations','fulfillment_stock_current','commerce_promotion_claims',
            'payment_simulator_attempts','payment_truth_events','outbox_events',
          ].map(async table=>[table,(await owner.query('SELECT count(*)::int AS rows FROM public.'+table)).rows[0].rows])));
          const attemptRows = async () => (await owner.query('SELECT attempt_digest FROM public.commerce_checkout_attempt_ledger ORDER BY attempt_digest')).rows;
          // The limiter receives the derived guest key, never the header value.
          const digest = key => createHash('sha256').update('checkout:'+createHash('sha256').update(JSON.stringify([null,key])).digest('hex')+'\0'+0).digest('hex');
          const stock = async () => (await owner.query('SELECT to_jsonb(s) AS row FROM public.fulfillment_stock_current s ORDER BY to_jsonb(s)::text')).rows;
          const before = await census();
          const beforeStock = await stock();
          const expectedTotal = await review();
          let writerCalls = 0;
          pg.Client.prototype.query = function (sql,...args) {
            if (typeof sql === 'string' && sql.includes('SELECT public.commerce_create_promoted_order_draft_with_outbox(')) {
              ++writerCalls;
              if (writerCalls === 1) {
                assert.deepEqual(JSON.parse(args[0][1]).quote.totalGross, expectedTotal);
                return owner.query('UPDATE public.price_entries SET unit_price_minor=unit_price_minor+137 WHERE id=$1',[price.id])
                  .then(result=>{assert.equal(result.rowCount,1);return query.call(this,sql,...args);});
              }
            }
            return query.call(this,sql,...args);
          };
          const refusedKey = crypto.randomUUID();
          assert.deepEqual(await action('checkout.create',{...input,expectedTotal},refusedKey),
            {status:409,body:{ok:false,code:'starter_quote_price_changed'}});
          assert.equal(writerCalls,1);
          assert.deepEqual(await census(), { ...before, commerce_checkout_attempt_ledger: before.commerce_checkout_attempt_ledger+1 },
            'writer refusal must leave exactly one attempt and no purchase effects');
          assert.deepEqual(await stock(), beforeStock);
          assert.deepEqual(await attemptRows(), [{attempt_digest:digest(refusedKey)}]);
          const refreshed = await review();
          assert.notDeepEqual(refreshed,expectedTotal);
          const reconfirmedKey = crypto.randomUUID();
          const {body:created} = await action('checkout.create',{...input,expectedTotal:refreshed},reconfirmedKey);
          assert.equal(created.ok,true,created.code);
          assert.deepEqual(created.value.total,refreshed);
          assert.equal(writerCalls,2);
          const after = await census();
          assert.equal(after.commerce_orders,before.commerce_orders+1);
          assert.equal(after.commerce_order_draft_receipts,before.commerce_order_draft_receipts+1);
          assert.equal(after.commerce_checkout_attempt_ledger,before.commerce_checkout_attempt_ledger+2);
          assert.deepEqual(await attemptRows(), [refusedKey,reconfirmedKey].map(digest).sort().map(attempt_digest=>({attempt_digest})));
          assert.deepEqual(await action('checkout.create',{...input,expectedTotal:refreshed}),
            {status:409,body:{ok:false,code:'starter_attempt_limited'}});
          assert.equal(writerCalls,2);
          assert.deepEqual(await census(),after);
        } finally {
          pg.Client.prototype.query = query;
          server.close();
          await Promise.all([bindings?.close(),owner.end()]);
        }
      `;
      writeFileSync(join(consumer,'writer-race.mjs'), `const fixture = ${JSON.stringify(fixture)};\n${script}`);
      try {
        execFileSync(process.execPath, ['writer-race.mjs'], { cwd: consumer, timeout: 20_000, stdio: 'pipe' });
      } catch (error) {
        throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Writer race child failed', { cause: error });
      }
    } finally { await database.teardown(); }
  }, postgresSetupTimeoutMs);

  it('judges discounts and subscription changes at the database time when the application clock differs', async () => {
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const fixture = await database.setup();
      const script = applicationClock + String.raw`
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
        import {selectConfiguration} from './application/owned/store.config.ts';
        import {applyDemoSeed} from './application/installation/install.ts';
        import {buildDemoSeed} from './application/owned/demo-seed.ts';
        import {readStarterCatalogueRules} from './application/host/editor-catalogue.ts';
        import {composeNativeBindings} from './application/host/native-composition.ts';
        import {createOriginPolicy} from './application/host/origin-policy.ts';
        import {composeSubscriptionEditors,readEditorSubscriptions} from './application/host/subscription-editors.ts';
        const config = selectConfiguration(fixture.configuration);
        config.features.acquisition = config.quote.acquisition.enabled = false;
        config.renewal.enabled = true;
        const keyring = {current:'fixture-only-acceptance-key-00000000000000'};
        const {server,base,port} = await bindScenarioServer();
        const {createApplication} = await import('./application/host/server.ts');
        const owner = new pg.Pool({connectionString:fixture.ownerUrl});
        const runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
        let bindings;
        try {
          const db = await owner.connect();
          try {
            await applyDemoSeed(config,{connection:db,installRole:'postgres',runtimeRole:'starter_runtime',
              catalogueRules:readStarterCatalogueRules(),close:async()=>{}});
          } finally {db.release();}
          bindings = await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config,keyring);
          server.on('request',createApplication(bindings).listeners('request')[0]);
          const seed = buildDemoSeed(config);
          const sku = seed.skus.find(row=>row.sku===config.offer.products[0].sku);
          const quantity = config.offer.minUnits, currency = config.market.currency;
          const action = async (operation,body) => (await fetch(base+'/api/actions/'+operation,{method:'POST',
            headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':crypto.randomUUID()},
            body:JSON.stringify(body)})).json();
          const buyer = mode => ({locale:'en',configuration:config.id,country:config.market.country,
            termsAccepted:true,termsRevision:config.legal.revision,email:crypto.randomUUID()+'@example.test',
            firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
            acquisitionCapability:'subscription-acquisition.v1',cart:{schemaVersion:1,configuration:config.id,mode,
              cadenceDays:mode==='subscription' ? config.offer.defaultCadenceDays : null,lines:[{sku:sku.sku,quantity}]}});
          const skewed = async (seconds,work) => {
            clockShiftSeconds = seconds;
            try { return await work(); } finally { clockShiftSeconds = 0; }
          };
          // A discount that ended one minute ago, and one that starts in a minute.
          const discounts = [];
          for (const [clock,seconds,from,to] of [['behind',-120,-600,-60],['ahead',120,60,600]]) {
            const id = 'clock-'+clock;
            const {rows:[window]} = await owner.query("SELECT to_jsonb(clock_timestamp()+$1*interval '1 second') AS valid_from," +
              "to_jsonb(clock_timestamp()+$2*interval '1 second') AS valid_to",[from,to]);
            await owner.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)',[id,
              {id,name:'Timed savings',status:'active',code:null,trigger_type:'automatic',discount_type:'percentage',discount_value:20,
                applies_to_kind:'order_total',applies_to_payload:{cart_mode:'one_time'},stacking_rule:'exclusive',eligibility:{},
                region_availability:[config.market.country],...window,redemption_limit_global:null,redemption_limit_per_customer:null,
                promotion_engine_version:'promotion-engine.v2',benefit_lane:'product',benefit_kind:'target_percentage',
                benefit_value_bps:2000,benefit_value_minor:null,v2_mirror_of:null}]);
            const input = buyer('one_time');
            discounts.push(await skewed(seconds,async () => {
              const {value} = await action('offer.validate',input);
              const made = await action('checkout.create',{...input,expectedTotal:value.expectedTotal,quoteAcceptance:value.quoteAcceptance});
              return [clock,value.discountMinor,made.ok ? made.value.total.amountMinor-value.totalMinor : made.code];
            }));
            await owner.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1',[id]);
          }

          // Each subscription is bought at the present price before the planned change.
          const subscribe = async () => {
            const input = buyer('subscription'), {value:quote,code} = await action('offer.validate',input);
            assert.ok(quote,code);
            const made = await action('checkout.create',{...input,...quote.renewalNotice,quoteAcceptance:quote.quoteAcceptance,expectedTotal:quote.expectedTotal});
            assert.equal(made.ok,true,made.code);
            const paid = await action('payment.simulate',{orderRef:made.value.orderRef,token:made.value.token,outcome:'captured'});
            assert.equal(paid.value.renewalAttachment,'complete',JSON.stringify(paid));
            const {rows:[{subscription_id:id}]} = await owner.query('SELECT subscription_id FROM public.subscription_renewal_attachments WHERE order_id=$1',[made.value.orderRef]);
            const principalRef = crypto.randomUUID();
            const {rows:[{id:customerRef}]} = await owner.query('UPDATE public.clients SET principal_id=$2 WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id',[id,principalRef]);
            return {id,actor:{principalRef,customerRef,operatorRef:null}};
          };
          const plan = async (minor,startsIn) => {
            const {rows:[row]} = await owner.query("UPDATE public.price_entries SET valid_to=clock_timestamp()+$2*interval '1 second' " +
              "WHERE variant_id=$1 AND mode='one_time' AND active AND valid_to IS NULL RETURNING id,valid_to::text AS at",[sku.id,startsIn]);
            await owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,valid_from) " +
              "SELECT price_list_id,variant_id,mode,min_qty,$2,amount_kind,true,$3 FROM public.price_entries WHERE id=$1",[row.id,minor,row.at]);
          };
          const editors = composeSubscriptionEditors(runtime,keyring);
          const [before,after] = await Promise.all([subscribe(),subscribe()]);
          const change = async subject => {
            const context = {config,actor:subject.actor,commandKey:crypto.randomUUID()};
            const [current] = await readEditorSubscriptions(runtime,subject.actor);
            const request = {subscriptionId:subject.id,planDays:config.offer.defaultCadenceDays,
              base:[{variantId:sku.id,qty:Math.max(quantity+1,config.subscriptionOffers.classic.minimumBaseUnits)}],expectedTemplateVersion:current.templateVersion};
            const preview = await editors['subscription.preview']({request,locale:'en'},context);
            assert.equal(preview.ok,true,preview.code);
            assert.ok(preview.value.quoteHash,JSON.stringify(preview));
            const saved = await editors['subscription.command']({request:{...request,acceptedQuoteHash:preview.value.quoteHash},locale:'en'},context);
            assert.equal(saved.ok,true,saved.code);
            const {rows:[line]} = await owner.query('SELECT unit_price_minor::int AS minor FROM public.subscription_lines WHERE subscription_id=$1',[subject.id]);
            return line.minor;
          };
          const present = (await owner.query("SELECT unit_price_minor::int AS minor FROM public.price_entries WHERE variant_id=$1 AND mode='one_time' AND active",[sku.id])).rows[0].minor;
          const recurring = (await owner.query('SELECT unit_price_minor::int AS minor FROM public.subscription_lines WHERE subscription_id=$1',[before.id])).rows[0].minor;
          await plan(present*2,60);
          const early = await skewed(120,() => change(before));
          await owner.query("UPDATE public.price_entries SET active=false WHERE variant_id=$1 AND mode='one_time' AND valid_to IS NULL",[sku.id]);
          await owner.query("UPDATE public.price_entries SET valid_to=NULL WHERE variant_id=$1 AND mode='one_time' AND active",[sku.id]);
          await plan(present*2,0);
          const late = await skewed(-120,() => change(after));
          assert.deepEqual({discounts,edits:{ahead:early,behind:late}},{
            discounts:[['behind',0,0],['ahead',0,0]],
            // The planned price doubles. It applies only once the database reaches its start.
            edits:{ahead:3700,behind:7410},
          },JSON.stringify({discounts,edits:{ahead:early,behind:late},recurring}));
        } finally {
          server.close();
          await Promise.all([bindings?.close(),owner.end(),runtime.end()]);
        }
      `;
      writeFileSync(join(consumer,'clock-difference.mjs'), `const fixture = ${JSON.stringify(fixture)};\n${script}`);
      try {
        execFileSync(process.execPath, ['clock-difference.mjs'], { cwd: consumer, timeout: 30_000, stdio: 'pipe' });
      } catch (error) {
        throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Clock difference child failed', { cause: error });
      }
    } finally { await database.teardown(); }
  }, postgresSetupTimeoutMs);

  it('keeps one checkout key across a refused total and a lost create without a second order', async () => {
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const fixture = await database.setup();
      const script = String.raw`
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
        import {selectConfiguration} from './application/owned/store.config.ts';
        import {applyDemoSeed} from './application/installation/install.ts';
        import {buildDemoSeed} from './application/owned/demo-seed.ts';
        import {readStarterCatalogueRules} from './application/host/editor-catalogue.ts';
        import {composeNativeBindings} from './application/host/native-composition.ts';
        import {createOriginPolicy} from './application/host/origin-policy.ts';
        const config = selectConfiguration(fixture.configuration);
        const {server,base,port} = await bindScenarioServer();
        const {createApplication} = await import('./application/host/server.ts');
        const owner = new pg.Pool({connectionString:fixture.ownerUrl});
        let bindings;
        const query = pg.Client.prototype.query;
        try {
          const db = await owner.connect();
          try {
            await applyDemoSeed(config,{connection:db,installRole:'postgres',runtimeRole:'starter_runtime',
              catalogueRules:readStarterCatalogueRules(),close:async()=>{}});
          } finally {db.release();}
          bindings = await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config);
          server.on('request',createApplication(bindings).listeners('request')[0]);
          const seed = buildDemoSeed(config);
          const sku = seed.skus.find(row=>row.sku===config.offer.products[0].sku);
          const price = seed.prices.find(row=>row.variant_id===sku.id && row.mode==='one_time');
          const input = email => ({locale:'en',configuration:config.id,country:config.market.country,
            termsAccepted:true,termsRevision:config.legal.revision,email,
            firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
            cart:{schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,
              lines:[{sku:sku.sku,quantity:config.offer.minUnits}]}});
          const action = async (operation,body,key=crypto.randomUUID()) => {
            const response=await fetch(base+'/api/actions/'+operation,{method:'POST',
              headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},
              body:JSON.stringify(body)});
            return {status:response.status,body:await response.json()};
          };
          const review = async email => {
            const {body} = await action('offer.validate',input(email));
            assert.equal(body.ok,true,body.code);
            return body.value.expectedTotal;
          };
          const reprice = async delta => {
            const result = await owner.query('UPDATE public.price_entries SET unit_price_minor=unit_price_minor+$2 WHERE id=$1',[price.id,delta]);
            assert.equal(result.rowCount,1);
          };
          const orders = async email => (await owner.query('SELECT o.id FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE lower(c.email)=lower($1)',[email])).rows.map(row=>row.id);
          // The managed checkout page keeps one key per purchase: each reconfirmation below reuses the refused or lost key.
          const reconfirm = key => key;

          // (a) The exact-total check refuses before anything is written; the same key then creates the only order.
          const exact = 'kept-key-exact@example.test', exactKey = crypto.randomUUID();
          const stale = await review(exact);
          const effects = async () => (await owner.query(
            'SELECT (SELECT count(*)::int FROM public.commerce_orders) AS orders,'+
            '(SELECT count(*)::int FROM public.commerce_order_draft_receipts) AS receipts,'+
            '(SELECT count(*)::int FROM public.fulfillment_inventory_reservations) AS holds,'+
            '(SELECT count(*)::int FROM public.commerce_settlement_intents) AS intents')).rows[0];
          const initial = await effects();
          const otherCurrency = {...stale,currency:stale.currency==='EUR'?'USD':'EUR'};
          assert.deepEqual(await action('checkout.create',{...input(exact),expectedTotal:otherCurrency},exactKey),
            {status:409,body:{ok:false,code:'starter_quote_price_changed'}});
          assert.deepEqual(await effects(),initial);
          await reprice(137);
          assert.deepEqual(await action('checkout.create',{...input(exact),expectedTotal:stale},exactKey),
            {status:409,body:{ok:false,code:'starter_quote_price_changed'}});
          assert.deepEqual(await orders(exact),[]);
          assert.deepEqual(await effects(),initial);
          const current = await review(exact);
          assert.notDeepEqual(current,stale);
          const {body:exactCreated} = await action('checkout.create',{...input(exact),expectedTotal:current},reconfirm(exactKey));
          assert.equal(exactCreated.ok,true,exactCreated.code);
          assert.deepEqual(await orders(exact),[exactCreated.value.orderRef]);
          assert.deepEqual(exactCreated.value.total,current);
          assert.deepEqual(await effects(),{orders:initial.orders+1,receipts:initial.receipts+1,holds:initial.holds+1,intents:initial.intents+1});
          await reprice(-137);

          // (b) The draft writer's price race refuses after admission and creates no order; the same key then creates the only order.
          const raced = 'kept-key-race@example.test', raceKey = crypto.randomUUID();
          const before = await review(raced);
          let writerCalls = 0;
          pg.Client.prototype.query = function (sql,...args) {
            if (typeof sql === 'string' && sql.includes('SELECT public.commerce_create_promoted_order_draft_with_outbox(') && ++writerCalls === 1) {
              return owner.query('UPDATE public.price_entries SET unit_price_minor=unit_price_minor+211 WHERE id=$1',[price.id])
                .then(result=>{assert.equal(result.rowCount,1);return query.call(this,sql,...args);});
            }
            return query.call(this,sql,...args);
          };
          assert.deepEqual(await action('checkout.create',{...input(raced),expectedTotal:before},raceKey),
            {status:409,body:{ok:false,code:'starter_quote_price_changed'}});
          assert.equal(writerCalls,1);
          assert.deepEqual(await orders(raced),[]);
          const after = await review(raced);
          assert.notDeepEqual(after,before);
          const {body:raceCreated} = await action('checkout.create',{...input(raced),expectedTotal:after},reconfirm(raceKey));
          assert.equal(raceCreated.ok,true,raceCreated.code);
          assert.equal(writerCalls,2);
          assert.deepEqual(await orders(raced),[raceCreated.value.orderRef]);
          pg.Client.prototype.query = query;
          await reprice(-211);

          // (c) A create whose answer was lost, then a reconfirmation under the same key, finds that order.
          // This is the discriminating case: (a) and (b) leave no order behind, so a new key would also make one order there.
          const lost = 'kept-key-lost@example.test', lostKey = crypto.randomUUID();
          const total = await review(lost);
          const {body:first} = await action('checkout.create',{...input(lost),expectedTotal:total},lostKey);
          assert.equal(first.ok,true,first.code);
          const committed = async () => (await owner.query(
            'SELECT d.idempotency_key,r.id AS hold,i.id AS intent,i.amount_minor::int AS amount,i.currency_code AS currency,i.channel_key '+
            'FROM public.commerce_order_draft_receipts d JOIN public.fulfillment_inventory_reservations r ON r.purchase_order_id=d.order_id '+
            'JOIN public.commerce_settlement_intents i ON i.order_id=d.order_id WHERE d.order_id=$1',[first.value.orderRef])).rows;
          const original = await committed();
          assert.equal(original.length,1);
          assert.deepEqual({amountMinor:original[0].amount,currency:original[0].currency},total);
          const counts = await effects();
          // The price then changes and the page reviews again: the reconfirmation carries the refreshed total under the same key.
          await reprice(97);
          const refreshed = await review(lost);
          assert.notDeepEqual(refreshed,total);
          const {body:reconfirmed} = await action('checkout.create',{...input(lost),expectedTotal:refreshed},reconfirm(lostKey));
          assert.deepEqual(reconfirmed,{ok:false,code:'starter_checkout_changed'});
          assert.deepEqual(await orders(lost),[first.value.orderRef]);
          // Keep the new public price live while the unchanged command recovers its original agreement.
          const {body:repeat} = await action('checkout.create',{...input(lost),expectedTotal:total},reconfirm(lostKey));
          assert.equal(repeat.ok,true,repeat.code);
          assert.equal(repeat.replayed,true);
          assert.equal(repeat.value.orderRef,first.value.orderRef);
          assert.deepEqual(repeat.value.total,total);
          const {body:changed} = await action('checkout.create',{...input(lost),city:'Changed',expectedTotal:total},reconfirm(lostKey));
          assert.deepEqual(changed,{ok:false,code:'starter_checkout_changed'});
          assert.deepEqual(await orders(lost),[first.value.orderRef],'a reconfirmation must not create a second order');
          const other = 'kept-key-new@example.test';
          const {body:foreign} = await action('checkout.create',{...input(other),expectedTotal:total},lostKey);
          assert.deepEqual(foreign,{ok:false,code:'starter_checkout_changed'});
          assert.deepEqual(await orders(other),[]);
          assert.deepEqual(await committed(),original);
          assert.deepEqual(await effects(),counts);
          const {body:fresh} = await action('checkout.create',{...input(other),expectedTotal:refreshed});
          assert.equal(fresh.ok,true,fresh.code);
          assert.notEqual(fresh.value.orderRef,first.value.orderRef);
          assert.deepEqual(fresh.value.total,refreshed);
          assert.deepEqual(await orders(other),[fresh.value.orderRef]);
          await reprice(-97);
        } finally {
          pg.Client.prototype.query = query;
          server.close();
          await Promise.all([bindings?.close(),owner.end()]);
        }
      `;
      writeFileSync(join(consumer,'kept-key.mjs'), `const fixture = ${JSON.stringify(fixture)};\n${script}`);
      try {
        execFileSync(process.execPath, ['kept-key.mjs'], { cwd: consumer, timeout: 30_000, stdio: 'pipe' });
      } catch (error) {
        throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Kept key child failed', { cause: error });
      }
    } finally { await database.teardown(); }
  }, postgresSetupTimeoutMs);

  for (const configuration of ['coffee', 'supplements']) describe(`${configuration} shipped bundle`, () => {
    const database = clonedQuoteCaseFixture(configuration, false);
    let fixture: Awaited<ReturnType<typeof provisionQuoteCase>>;
    beforeAll(async () => { fixture = await database.setup(); }, postgresSetupTimeoutMs);
    afterAll(database.teardown, postgresTeardownTimeoutMs);
    it('replays the bundle, quotes its inclusive threshold and persists the server total', () => {
      writeFileSync(join(consumer,'bundle.mjs'),`const fixture = ${JSON.stringify(fixture)};\n${bundleProof}`);
      const output = execFileSync(process.execPath, ['bundle.mjs', '--configuration', configuration],
        { cwd: consumer, encoding: 'utf8', timeout: 20_000 });
      console.log(output.trim());
    });
  });

  it('buys installed virtual bundles through review, replay, payment and recurring activation', async () => {
    const { runBundlePurchaseProof } = await import('./neutralStorePurchaseProof.js');
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const { ownerUrl, runtimeUrl } = await database.setup();
      const app = join(consumer, 'application');
      cpSync(join(app, 'templates/configure-box.ts'), join(app, 'owned/configure-box.ts'), { force: false, errorOnExist: true });
      runBundlePurchaseProof({ consumer, ownerUrl, runtimeUrl, scenarioHelper });
    } finally { await database.teardown(); }
  }, postgresSetupTimeoutMs);

  describe('installed catalogue job lifecycle', () => {
    const database = clonedQuoteCaseFixture('coffee', false);
    let fixture: Awaited<ReturnType<typeof provisionQuoteCase>>;
    beforeAll(async () => { fixture = await database.setup(); }, postgresSetupTimeoutMs);
    afterAll(database.teardown, postgresTeardownTimeoutMs);
    it('serves without a principal, drains a held claim and records a failed heartbeat', () => {
      const extracted = join(consumer, 'extracted');
      execFileSync(process.execPath, ['examples/neutral-store/extract.mjs', extracted], { stdio: 'pipe' });
      let output: string;
      try {
        output = execFileSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=installed catalogue jobs isolate',
          'test/lifecycle.test.ts'], { cwd: extracted, encoding: 'utf8', timeout: 45_000,
          env: { ...processEnv, OPENLUP_STARTER_CATALOGUE_RECIPE_APP: extracted,
            OPENLUP_STARTER_CATALOGUE_TEST_OWNER_URL: fixture.ownerUrl } });
      } catch (error) {
        const report = (error as { stdout?: string }).stdout ?? 'Installed lifecycle process failed';
        throw new Error(report.replaceAll(fixture.ownerUrl, '[fixture owner]').replaceAll(fixture.runtimeUrl, '[fixture runtime]'));
      }
      expect(output).toMatch(/installed catalogue job lifecycle/u);
      console.log(output.split('\n').find(line => line.includes('firstPairMs')));
    });
  });

  it('initializes demo delivery alignment only for the creator and respects concurrent operators', async () => {
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const { ownerUrl } = await database.setup();
      const script = String.raw`
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import { configurations } from './application/owned/store.config.ts';
        import * as installer from './application/installation/install.ts';
        const config = structuredClone(configurations.supplements);
        const owner = new pg.Pool({ connectionString });
        const operator = await owner.connect();
        const set = mode => operator.query('SELECT public.subscription_delivery_alignment_set_mode($1)', [mode]);
        const read = async () => (await owner.query('SELECT mode, updated_at::text FROM public.subscription_delivery_alignment_control')).rows[0];
        const blocked = async (waiter, holder) => {
          const until = Date.now() + 2000;
          do {
            if ((await owner.query('SELECT $1::int = ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter()])).rows[0].blocked) return;
            await new Promise(resolve => setTimeout(resolve, 10));
          } while (Date.now() < until);
          assert.fail('expected a row lock between installer and operator');
        };
        let open = 0, beforeCommit, installerPid;
        const output = [];
        const install = created => installer.installDemonstrationAlignment(config, created, () => {
          open++;
          const client = new pg.Client({ connectionString });
          const query = client.query.bind(client);
          client.query = async sql => {
            installerPid = client.processID;
            if (sql === 'COMMIT' && beforeCommit) return beforeCommit(client.processID, () => query(sql));
            return query(sql);
          };
          return client;
        }, { write: text => output.push(JSON.parse(text)) });
        try {
          const initial = await read();
          assert.equal(initial.mode, 'off');
          await install(true);
          await install(false);
          assert.equal(open, 0);
          assert.deepEqual(output, []);
          config.purchase.deliveryAlignment = 'auto_align';
          // A restart after migration, before the first policy write, has lost creation authority.
          await install(false);
          assert.deepEqual(await read(), initial);
          assert.equal(output.at(-1).deliveryAlignment, 'off');
          assert.match(output.at(-1).fix, /subscription_delivery_alignment_get_mode/);
          beforeCommit = () => { throw new Error('interrupted'); };
          await assert.rejects(install(true), /interrupted/);
          assert.equal(output.length, 1);
          await install(false);
          assert.deepEqual(await read(), initial);
          beforeCommit = undefined;
          await install(true);
          assert.equal(output.at(-1).deliveryAlignment, 'auto_align');
          const fresh = await read();
          assert.equal(fresh.mode, 'auto_align');
          await install(false);
          assert.deepEqual(await read(), fresh);

          await set('off');
          await operator.query('BEGIN');
          await set('protect');
          installerPid = undefined;
          const pending = install(true);
          try {
            await blocked(() => installerPid, operator.processID);
          } finally {
            await operator.query('COMMIT');
            await pending;
          }
          assert.equal(output.at(-1).deliveryAlignment, 'protect');
          assert.equal((await read()).mode, 'protect');

          await set('off');
          beforeCommit = async (pid, commit) => {
            const change = set('shadow');
            try { await blocked(() => operator.processID, pid); }
            finally { await commit(); await change; }
          };
          await install(true);
          assert.equal((await read()).mode, 'shadow');
          assert.equal(output.at(-1).deliveryAlignment, 'shadow');
          for (const mode of ['shadow', 'protect', 'off', 'auto_align']) {
            await set(mode);
            const saved = await read();
            await install(false);
            assert.deepEqual(await read(), saved);
            assert.equal(output.at(-1).deliveryAlignment, mode);
          }
          await operator.query('DELETE FROM public.subscription_delivery_alignment_control WHERE singleton');
          await install(false);
          assert.equal(output.at(-1).deliveryAlignment, null);
          assert.match(output.at(-1).fix, /operator/);
          await operator.query('COMMENT ON DATABASE neutral_store IS NULL');
          await assert.rejects(install(true), error => error.code === 'starter_seed_demonstration_database_required');
        } finally {
          operator.release(true);
          await owner.end();
        }
      `;
      execFileSync(process.execPath, ['--input-type=module', '-'], {
        cwd: consumer, input: 'const connectionString = ' + JSON.stringify(ownerUrl) + ';\n' + script,
        stdio: ['pipe', 'inherit', 'inherit'], timeout: 45_000,
      });
    } finally { await database.teardown(); }
  });

  it('serializes delivery alignment at draft commit through the installed host', async () => {
    const { runPurchaseProof } = await import('./neutralStorePurchaseProof.js');
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const { ownerUrl, runtimeUrl } = await database.setup();
      runPurchaseProof({ consumer, ownerUrl, runtimeUrl, scenarioHelper, alignment: true });
    } finally { await database.teardown(); }
  });

  it.each([
    { scenario: 'mixed recovery around settlement and activation', promotion: undefined },
    { scenario: 'Dawn + Noon, 56 then 28 days', promotion: { units: 1, days: 56, today: 6384, second: 7392, regular: 7970 } },
    { scenario: 'three of each, 56 then 28 days', promotion: { units: 3, days: 56, today: 19152, second: 22176, regular: 23910 } },
    { scenario: 'Dawn + Noon, 28 days', promotion: { units: 1, days: 28, today: 6384, second: 7392, regular: 7970 } },
  ])('handles $scenario through the installed host', async ({ promotion }) => {
    const { runPurchaseProof } = await import('./neutralStorePurchaseProof.js');
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const { ownerUrl, runtimeUrl } = await database.setup();
      const cutover = promotion?.days === 56 && promotion.units === 1;
      const input = { consumer, ownerUrl, runtimeUrl, scenarioHelper, ...(promotion ? { promotion } : {}) };
      if (!cutover) return runPurchaseProof(input);
      // Exercise the file transition separately from SQL version admission.
      const root = join(consumer, 'application');
      const entry = 'host/scheduled-renewal.ts';
      const current = readFileSync(join(root, entry), 'utf8');
      const schema = { min: 0, max: 0 };
      const from = { version: '1.15.0', schema, files: { [entry]: current + '\n// prior build\n' } };
      const to = { version: '1.15.1', schema, files: { [entry]: current } };
      writeFileSync(join(root, entry), from.files[entry]);
      runPurchaseProof({ ...input, checkpoint: true });
      const { applyAppUpgrade } = await import('@openlup/platform/lifecycle');
      expect((await applyAppUpgrade({ root, from, to, schemaVersion: 0 })).applied).toContain(entry);
      await restorePaidStore(ownerUrl, (ownerUrl, runtimeUrl, started) => {
        runPurchaseProof({ ...input, ownerUrl, runtimeUrl, restoredAt: started });
      });
    } finally { await database.teardown(); }
  }, 120_000);

  it('recovers the original gross v1 acquisition acceptance once before the next renewal', async () => {
    const database = clonedQuoteCaseFixture('supplements', false);
    try {
      const { ownerUrl, runtimeUrl } = await database.setup();
      const script = String.raw`
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import { bindScenarioServer } from ${JSON.stringify(scenarioHelper)};
        import { applyDemoSeed } from './application/installation/install.ts';
        import { composeNativeBindings } from './application/host/native-composition.ts';
        import { createOriginPolicy } from './application/host/origin-policy.ts';
        import { configurations } from './application/owned/store.config.ts';
        import { ensureStarterRenewalEvidence } from './application/host/acquisition-predecessors.ts';
        import { runScheduledRenewal } from './application/host/scheduled-renewal.ts';
        const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
        const runtime = new pg.Pool({ connectionString: fixture.runtimeUrl });
        const { server, base, port } = await bindScenarioServer();
        const { createApplication } = await import('./application/host/server.ts');
        const query = pg.Client.prototype.query;
        let bindings;
        try {
          const config = configurations.supplements;
          config.renewal.enabled = true;
          config.renewal.sandbox.initial = 'succeeded';
          await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
          bindings = await composeNativeBindings(fixture.runtimeUrl, createOriginPolicy(config, port), config, { current: 'fixture-only-acceptance-key-00000000000000' });
          server.on('request', createApplication(bindings).listeners('request')[0]);
          const call = async (operation, body) => {
            const response = await fetch(base + '/api/actions/' + operation, { method: 'POST', headers: {
              Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': crypto.randomUUID(),
            }, body: JSON.stringify(body) });
            const result = await response.json();
            assert.equal(result.ok, true, result.code);
            return result.value;
          };
          const buyer = { locale: 'en', configuration: config.id, email: 'legacy@example.test', country: config.market.country,
            termsAccepted: true, termsRevision: config.legal.revision, acquisitionCapability: 'subscription-acquisition.v1',
            firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
            cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: 56,
              lines: ['ASTER-DAWN-60', 'ASTER-NOON-60'].map(sku => ({ sku, quantity: 1 })) } };
          const purchaseFor = async input => {
            const view = await call('offer.validate', input);
            const { orderRef, token } = await call('checkout.create', { ...input, ...view.renewalNotice,
              quoteAcceptance: view.quoteAcceptance, expectedTotal: view.expectedTotal });
            assert.equal((await call('payment.simulate', { orderRef, token, outcome: 'captured' })).renewalAttachment, 'complete');
            const { rows: [purchase] } = await owner.query("SELECT o.id, o.metadata, s.id AS subscription, s.next_cycle_at AS due " +
              "FROM public.commerce_orders o JOIN public.subscription_activations a ON a.order_id=o.id " +
              "JOIN public.subscriptions s ON s.id=a.subscription_id WHERE o.id=$1", [orderRef]);
            // Reproduce an active paid subscription with no secondary acceptance.
            assert.equal((await owner.query("DELETE FROM public.subscription_terms_acceptances WHERE order_id=$1", [orderRef])).rowCount, 1);
            return purchase;
          };
          // Use the previous starter's input to the native writer so the real draft
          // receipt and both immutable snapshots carry the same original notice.
          pg.Client.prototype.query = function (sql, ...args) {
            if (typeof sql === 'string' && sql.includes('SELECT public.commerce_create_promoted_order_draft_with_outbox(')) {
              const values = args[0], snapshot = JSON.parse(values[1]), draft = JSON.parse(values[2]);
              const context = snapshot.quote.context;
              delete context.renewalScheduleRevision;
              delete context.renewalLegalRevision;
              context.termsDisclosure.disclosureVersion = 'rosca-arl-v1:legacy';
              context.termsDisclosure.renderedDisclosure = 'Automatic renewal terms: your subscription renews automatically every 56 days until canceled. Recurring total: XTS 63.84 (taxes included). You authorize recurring charges until you cancel online anytime before your next charge at /account#subscriptions.';
              values[1] = JSON.stringify(snapshot);
              values[2] = JSON.stringify({ ...draft, context });
            }
            return query.call(this, sql, ...args);
          };
          const { id, metadata, subscription, due } = await purchaseFor(buyer);
          pg.Client.prototype.query = query;
          const check = () => ensureStarterRenewalEvidence(runtime, subscription);
          const receipts = async () => (await owner.query("SELECT subscription_id, disclosure_version, rendered_disclosure, pricing_mode, accepted_at FROM public.subscription_terms_acceptances WHERE order_id=$1", [id])).rows;
          const context = metadata.quoteSnapshot.quote.context;
          assert.ok(context.acquisitionTerms.sourcePromotionId);
          const original = context.termsDisclosure;
          assert.equal(original.disclosureVersion, 'rosca-arl-v1:legacy');
          await owner.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{quoteSnapshot,quote,context,termsDisclosure,renderedDisclosure}',to_jsonb('changed'::text)) WHERE id=$1", [id]);
          assert.equal(await check(), 'subscription_disclosure_required', 'a conflicting draft receipt must defer the charge');
          assert.deepEqual(await receipts(), []);
          await owner.query("UPDATE public.commerce_orders SET metadata=metadata #- '{quoteSnapshot,quote,context,termsDisclosure}' WHERE id=$1", [id]);
          assert.equal(await check(), 'subscription_disclosure_required');
          assert.deepEqual(await receipts(), []);
          await owner.query("UPDATE public.commerce_orders SET metadata=$2 WHERE id=$1", [id, metadata]);
          assert.deepEqual(await Promise.all([check(), check()]), [null, null]);
          assert.deepEqual(await receipts(), [{ subscription_id: subscription, disclosure_version: original.disclosureVersion,
            rendered_disclosure: original.renderedDisclosure, pricing_mode: original.pricingMode, accepted_at: new Date(original.acceptedAt) }]);
          const run = async () => (await runScheduledRenewal(fixture.runtimeUrl, config, {
            now: () => new Date(+due + 1000).toISOString(), diagnostics: true,
          })).diagnostics;
          assert.equal((await run()).updated, 1);
          assert.equal((await run()).state, 'idle');
          assert.equal((await receipts()).length, 1);
          const renewal = await owner.query("SELECT i.amount_minor::int AS amount FROM public.subscription_cycles c " +
            "JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id JOIN public.commerce_settlement_intents i ON i.order_id=o.id " +
            "WHERE c.subscription_id=$1 AND c.scheduled_at=$2 AND i.status='settled'", [subscription, due]);
          assert.deepEqual(renewal.rows, [{ amount: 7392 }]);
          await owner.query("UPDATE public.subscription_terms_acceptances SET accepted_at=accepted_at+interval '1 second' WHERE order_id=$1", [id]);
          const conflict = await receipts();
          assert.equal(await check(), 'subscription_disclosure_mismatch');
          assert.deepEqual(await receipts(), conflict);

          const current = await purchaseFor({ ...buyer, email: 'current@example.test' });
          assert.ok(current.metadata.quoteSnapshot.quote.context.renewalScheduleRevision);
          assert.equal(await ensureStarterRenewalEvidence(runtime, current.subscription), 'subscription_disclosure_required');
          assert.equal((await owner.query("SELECT id FROM public.subscription_terms_acceptances WHERE order_id=$1", [current.id])).rowCount, 0);
        } finally {
          pg.Client.prototype.query = query;
          server.close();
          await Promise.all([bindings?.close(), owner.end(), runtime.end()]);
        }
      `;
      execFileSync(process.execPath, ['--input-type=module', '-', '--configuration', 'supplements'], {
        cwd: consumer, input: 'const fixture = ' + JSON.stringify({ ownerUrl, runtimeUrl }) + ';\n' + script,
        stdio: ['pipe', 'pipe', 'inherit'], timeout: 20_000,
      });
    } finally { await database.teardown(); }
  }, 60_000);

  it.each([1, 2])('checks out and replays the installed derived quote without a stored subscription price (cart v%i)', async version => {
    const database = clonedQuoteCaseFixture('coffee', false);
    try {
      const { ownerUrl, runtimeUrl } = await database.setup();
      const script = String.raw`
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import {bindScenarioServer} from ${JSON.stringify(scenarioHelper)};
        import {configurations} from './application/owned/store.config.ts';
        import {applyDemoSeed} from './application/installation/install.ts';
        import {createNativeQuoteService} from './application/host/quote-composition.ts';
        import {installedAcquisitionPredecessors} from './application/host/acquisition-predecessors.ts';
        import {composeNativeBindings} from './application/host/native-composition.ts';
        import {createOriginPolicy} from './application/host/origin-policy.ts';
        const config = configurations.coffee;
        config.offer.products[0].unitPrice.amountMinor = 1499;
        if (fixture.version === 2) {
          config.offer.products[1].unitPrice.amountMinor = 1499;
          config.offer.purchaseSelectionVersion = 2;
          config.quote.acquisition.enabled = false;
          config.offer.freeShippingFromMinor = 3000;
          config.renewal.enabled = true;
          config.renewal.sandbox.initial = 'succeeded';
        }
        const owner = new pg.Pool({connectionString:fixture.ownerUrl});
        const runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
        try {
          await applyDemoSeed(config,{connection:owner,installRole:'postgres',runtimeRole:'starter_runtime',close:async()=>{}});
          assert.equal((await owner.query("SELECT id FROM public.price_entries WHERE mode IN ('subscription','any')")).rowCount,0);
          const sku=config.offer.products[0].sku;
          const cart=fixture.version === 1
            ? {schemaVersion:1,configuration:config.id,mode:'subscription',cadenceDays:config.offer.defaultCadenceDays,lines:[{sku,quantity:3}]}
            : {schemaVersion:2,configuration:config.id,subscription:{offerVersion:'classic',cadenceDays:config.offer.defaultCadenceDays},
              lines:[{sku,lineKey:'a',mode:'subscription',quantity:1},{sku,lineKey:'b',mode:'one_time',quantity:1},
                {sku:config.offer.products[1].sku,lineKey:'c',mode:'one_time',quantity:1}]};
          const input={locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
            email:'derived-quote@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
            cart,acquisitionCapability:'subscription-acquisition.v1'};
          const keyring={current:'fixture-only-acceptance-key-00000000000000'};
          const quotes=createNativeQuoteService(runtime,installedAcquisitionPredecessors(),keyring);
          const observed=await quotes.quote(input,{config,actor:{customerRef:null,operatorRef:null},commandKey:crypto.randomUUID()});
          if (fixture.version === 2) {
            for (const mode of ['one_time','subscription']) {
              const subscribe=mode==='subscription';
              const original={schemaVersion:1,configuration:config.id,mode,
                cadenceDays:subscribe?cart.subscription.cadenceDays:null,lines:[{sku,quantity:1}]};
              const keyed={schemaVersion:2,configuration:config.id,lines:[{lineKey:'a',sku,quantity:1,mode}],
                ...(subscribe?{subscription:cart.subscription}:{})};
              const view=async selection=>{
                const result=await quotes.quote({...input,cart:selection},{config,actor:{customerRef:null,operatorRef:null},commandKey:crypto.randomUUID()});
                const value=result.projection;
                return [value.mode,value.cadenceDays,value.currency,value.totalMinor,value.shippingMinor,
                  value.renewalSchedule?.nextTotalMinor,value.renewalSchedule?.regularTotalMinor];
              };
              assert.deepEqual(await view(keyed),await view(original));
            }
          }
          const quoted=observed.snapshot.quote.lines[0];
          const price=(await owner.query("SELECT e.id AS base,p.id AS revision,p.digest FROM public.price_entries e JOIN public.catalog_skus s ON s.id=e.variant_id JOIN public.subscription_price_policy_revisions p ON p.price_list_id=e.price_list_id WHERE s.sku=$1 AND e.mode='one_time' AND e.min_qty=1",[sku])).rows;
          const evidence=line=>[line.catalogFacts.basePriceEntryId,line.catalogFacts.policyRevisionId,line.catalogFacts.policyDigest,line.unitPriceGross.amountMinor];
          assert.equal(price.length,1);
          assert.equal(quoted.catalogFacts.version,'catalog_facts_v2');
          assert.deepEqual(evidence(quoted),[price[0].base,price[0].revision,price[0].digest,1420]);
          const {server,port,base}=await bindScenarioServer();
          const {createApplication}=await import('./application/host/server.ts');
          const bindings=await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(config,port),config,keyring);
          server.on('request',createApplication(bindings).listeners('request')[0]);
          try {
            const call=async(operation,payload,key=crypto.randomUUID())=>(await fetch(base+'/api/actions/'+operation,{
              method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},body:JSON.stringify(payload)
            })).json();
            const checked=await call('offer.validate',input);
            assert.equal(checked.ok,true,checked.code);
            const accepted={...input,...checked.value.renewalNotice,quoteAcceptance:checked.value.quoteAcceptance,expectedTotal:checked.value.expectedTotal};
            if (fixture.version === 2) {
              assert.equal(checked.value.totalMinor,4418);
              assert.equal(checked.value.shippingMinor,0);
              assert.equal(checked.value.renewalSchedule.nextTotalMinor,2060);
              assert.equal(checked.value.renewalSchedule.regularTotalMinor,2060);
              assert.deepEqual(checked.value.lines.map(line=>[line.lineKey,line.mode,line.unitMinor]),
                [['a','subscription',1420],['b','one_time',1499],['c','one_time',1499]]);
              const pair={...cart,lines:[cart.lines[0],cart.lines[2]]};
              const first=await call('offer.validate',{...input,cart:pair});
              assert.equal(first.ok,true,first.code);
              for(const [prior,changed] of [
                [checked.value,{...cart,lines:cart.lines.map((line,i)=>i===0?{...line,lineKey:'z'}:line)}],
                [first.value,{...pair,lines:pair.lines.map((line,i)=>({...line,mode:i===0?'one_time':'subscription'}))}],
              ]) {
                const revised=await call('offer.validate',{...input,cart:changed});
                assert.equal(revised.ok,true,revised.code);
                assert.deepEqual(revised.value.expectedTotal,prior.expectedTotal);
                const stale=await call('checkout.create',{...input,cart:changed,...revised.value.renewalNotice,
                  quoteAcceptance:prior.quoteAcceptance,expectedTotal:prior.expectedTotal});
                assert.equal(stale.code,'starter_quote_refresh_required');
              }
              assert.equal((await owner.query("SELECT id FROM public.commerce_orders")).rowCount,0);
            }
            const key=crypto.randomUUID();
            const made=await call('checkout.create',accepted,key);
            assert.equal(made.ok,true,made.code);
            assert.equal(made.replayed,false);
            const saved=(await owner.query("SELECT metadata FROM public.commerce_orders WHERE id=$1",[made.value.orderRef])).rows[0].metadata;
            const retained=saved.quoteSnapshot.quote.lines[0];
            assert.deepEqual(evidence(retained),evidence(quoted));
            assert.deepEqual(saved.orderDraftSnapshot.lines[0].catalogFacts,retained.catalogFacts);
            assert.equal(saved.orderDraftSnapshot.lines[0].lineSubtotalGross.amountMinor,fixture.version === 1 ? 4260 : 1420);
            const receipts=async()=>(await owner.query("SELECT response_payload::text FROM public.commerce_order_draft_receipts WHERE order_id=$1",[made.value.orderRef])).rows;
            const beforeReplay=await receipts();
            assert.equal(beforeReplay.length,1);
            const replay=await call('checkout.create',accepted,key);
            assert.equal(replay.ok,true,replay.code);
            assert.equal(replay.replayed,true);
            assert.equal(replay.value.orderRef,made.value.orderRef);
            assert.deepEqual(await receipts(),beforeReplay);
            if(fixture.version === 2) {
              assert.deepEqual(saved.orderDraftSnapshot.context.purchaseSelection,cart);
              assert.deepEqual(saved.quoteSnapshot.quote.context.purchaseSelection,cart);
              // Closing new v2 purchases must not strand an already accepted, unpaid order.
              delete config.offer.purchaseSelectionVersion;
              const paid=await call('payment.simulate',{orderRef:made.value.orderRef,token:made.value.token,outcome:'captured'});
              assert.equal(paid.ok,true,paid.code);
              assert.equal(paid.value.status,'paid');
              const attachment=(await owner.query('SELECT subscription_id,purchase_facts,completed_at FROM public.subscription_renewal_attachments WHERE order_id=$1',[made.value.orderRef])).rows[0];
              assert.ok(attachment.completed_at);
              assert.deepEqual(attachment.purchase_facts.lines,[{lineOrdinal:1,sku,quantity:1,unitAmountMinor:1420}]);
              const {runScheduledRenewal}=await import('./application/host/scheduled-renewal.ts');
              const sub=attachment.subscription_id;
              const next=async()=>(await owner.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1',[sub])).rows[0].next_cycle_at;
              for(const cycle of [2,3]){
                const now=new Date((await next()).getTime()+1000).toISOString();
                const run=async()=>(await runScheduledRenewal(fixture.runtimeUrl, config, {now:()=>now,diagnostics:true})).diagnostics;
                const processed=await run();
                assert.equal(processed.updated,1,JSON.stringify(processed));
                assert.equal((await run()).state,'idle');
                const rows=(await owner.query("SELECT k.sku,l.quantity,i.amount_minor::integer AS total FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id JOIN public.commerce_settlement_intents i ON i.order_id=o.id JOIN public.commerce_order_items l ON l.order_id=o.id JOIN public.catalog_skus k ON k.id=l.sku_id WHERE c.subscription_id=$1 AND o.id<>$2 AND i.status='settled'",[sub,made.value.orderRef])).rows;
                assert.deepEqual(rows,Array.from({length:cycle-1},()=>({sku,quantity:1,total:2060})));
              }
              const old=await call('checkout.create',accepted,key);
              assert.equal(old.replayed,true);
              assert.equal(old.value.orderRef,made.value.orderRef);
              assert.equal((await call('offer.validate',input)).code,'purchase_mode_unavailable');
            }
          } finally {await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});await bindings.close();}
        } finally {await runtime.end();await owner.end();}
      `;
      try {
        execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-', '--configuration', 'coffee'], {
          cwd: consumer, input: `const fixture = ${JSON.stringify({ ownerUrl, runtimeUrl, version })};\n${script}`, stdio: 'pipe', timeout: 30_000,
        });
      } catch (error) {
        throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Installed derived price proof failed', { cause: error });
      }
    } finally { await database.teardown(); }
  }, postgresSetupTimeoutMs);

  describe('active published catalogue', () => {
    const database = clonedQuoteCaseFixture('coffee', false);
    let fixture: Awaited<ReturnType<typeof provisionQuoteCase>>;
    beforeAll(async () => { fixture = await database.setup(); }, postgresSetupTimeoutMs);
    afterAll(database.teardown, postgresTeardownTimeoutMs);

    it('quotes a released and activated SKU in both modes through the installed host', () => {
      const script = applicationClock + String.raw`
        import assert from 'node:assert/strict';
        import { createHash, randomUUID } from 'node:crypto';
        import { readFileSync } from 'node:fs';
        import pg from 'pg';
        import { buildCatalogReleaseDraftV3, canonicalCatalogDraftJson, catalogInternalGtin, createPostgresCatalogDraftStoreV4,
          createPostgresCatalogPublicationCommands } from '@openlup/platform/catalog';
        import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
        import { createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from '@openlup/platform/pricing';
        import { configurations } from './application/owned/store.config.ts';
        import { applyDemoSeed } from './application/installation/install.ts';
        import { catalogueWatchdogPrincipalId, startCatalogueReadinessJobs } from './application/host/catalogue-readiness-jobs.ts';
        import { setTimeout as delay } from 'node:timers/promises';
        import { demoIdentifier, readStarterCatalogueRules, starterCatalogue } from './application/host/editor-catalogue.ts';
        import { createNativeQuoteService, quoteProduct } from './application/host/quote-composition.ts';
        import { installedAcquisitionPredecessors } from './application/host/acquisition-predecessors.ts';
        import { composeCatalogueStorefront } from './application/host/catalogue-storefront.ts';
        import { dispatchAction, pendingBindings } from './application/host/bindings.ts';
        import { editorOffer, editorQuotePorts, sizedHostPorts } from './application/host/editor-ports.ts';
        import { createPostgresRoleFreeTransactionLane } from '@openlup/platform/data';
        import { bindScenarioServer } from ${JSON.stringify(scenarioHelper)};
        import { composeNativeBindings } from './application/host/native-composition.ts';
        import { createOriginPolicy } from './application/host/origin-policy.ts';
        import { createApplication } from './application/host/server.ts';
        import { set } from './application/shared/policy.ts';
        const config = configurations.coffee;
        const owner = new pg.Pool({connectionString:fixture.ownerUrl});
        const runtime = new pg.Pool({connectionString:fixture.runtimeUrl});
        const transaction = async work => {
          const db = await owner.connect();
          try {
            await db.query('BEGIN');
            const result = await work(db);
            await db.query('COMMIT');
            return result;
          } catch (error) { await db.query('ROLLBACK'); throw error; }
          finally { db.release(); }
        };
        try {
          const db = await owner.connect();
          try {
            await applyDemoSeed(config, { connection: db, installRole:'postgres', runtimeRole:'starter_runtime',
              catalogueRules:readStarterCatalogueRules(), stock:createPostgresFulfillmentStockSyncPort(runtime,
                {sourceKey:'starter-demo:coffee',readLocalInventoryStock:async()=>[]}),close:async()=>{} });
          } finally { db.release(); }
          const closeJobs = startCatalogueReadinessJobs(fixture.runtimeUrl,catalogueWatchdogPrincipalId(config));
          try {
            let ready = false;
            for (let attempt=0; attempt<100; attempt++) {
              const { rows } = await owner.query("SELECT public.commerce_offer_policy_v2_readiness() AS verdict");
              if (!rows[0].verdict.reasons.some(reason => ['promotion_watchdog_not_ready','promotion_claim_sweep_not_ready'].includes(reason))) {
                assert.deepEqual(rows[0].verdict.reasons,[]);
                assert.equal(rows[0].verdict.evidence.priceMismatchCount,0);
                ready = true;
                break;
              }
              await delay(40);
            }
            assert.equal(ready,true,'The native readiness jobs must produce current evidence');
          } finally { await closeJobs(); }
          const actorId = randomUUID();
          await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,'quote-operator@example.invalid')",[actorId]);
          await owner.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',clock_timestamp())",[actorId]);
          const installed = starterCatalogue(), type = { key:installed.current.key, version:installed.current.version };
          const mediaRef = '/media/collection.svg';
          const mediaDigest = () => createHash('sha256').update(readFileSync('./application/public'+mediaRef)).digest('hex');
          const commands = createPostgresCatalogPublicationCommands({
            authorizeHuman:async id => id === actorId ? {ok:true,userId:id,role:'admin',isMachineActor:false} : {ok:false},
            catalogPublicationOwner:{run:transaction},registry:installed.registry,
            verifyMedia:async (_db, claim)=>claim.mediaRef===mediaRef && claim.revisionDigest===mediaDigest(),
          });
          const operator = await commands.authorize(actorId);
          assert.ok(operator);
          const netContent = { dimension:'mass',unit:'openlup:g',scale:0,unscaled:'100' };
          const build = (slug,sku,sequence,presentation={title:'Published article',routePath:{en:'/products/'+slug}}, subscription=false) =>
            buildCatalogReleaseDraftV3({ namespace:'fixture', type, slug, name:'Published article', presentation,
            document:{details:{z:'Zażółć',a:['曲', '🌿']}}, skus:[{
              code:sku,title:'Published article',options:{},netContent,grossMass:{...netContent,unscaled:'120'},
              identifiers:[{scheme:'gs1:gtin',issuer:'fixture',value:catalogInternalGtin(sequence),packagingLevel:'unit'}],
              sell:{oneTime:true,subscription},logisticsRef:'fixture:logistics/article',
            }] });
          async function publish(draftId,revision,payload,expectedHead,changes=[]) {
            const canonicalCommand = canonicalCatalogDraftJson({schemaVersion:payload.schemaVersion,action:revision === 1 ? 'create' : 'revise',
              draftId,commandKey:randomUUID(),expectedRevision:revision-1,payload});
            const fingerprint = createHash('sha256').update(canonicalCommand).digest('hex');
            const saved = await createPostgresCatalogDraftStoreV4(owner).apply({canonicalCommand,fingerprint,actorId});
            assert.equal(saved.outcome,'committed',JSON.stringify(saved));
            const prepared = await commands.prepareCandidate({draftId,draftRevision:revision,expectedHead},operator);
            assert.ok(prepared.preparation?.postStateDigest,JSON.stringify(prepared));
            const candidate = {productId:payload.product.id,candidateRef:prepared.candidateRef,candidateDigest:prepared.candidateDigest};
            const approved = await commands.execute({...candidate,action:'approve',commandKey:randomUUID(),
              postStateDigest:prepared.preparation.postStateDigest},operator);
            assert.equal(approved.outcome,'committed',JSON.stringify(approved));
            const published = await commands.execute({...candidate,action:'publish',commandKey:randomUUID(),expectedHead,changes},operator);
            if (published.outcome !== 'committed') {
              const { rows } = await owner.query("SELECT public.commerce_offer_policy_v2_readiness() AS readiness");
              assert.fail(JSON.stringify({ published, readiness:rows[0].readiness }));
            }
            return published.receipt.head;
          }
          const quotes = createNativeQuoteService(runtime,installedAcquisitionPredecessors(),{current:'fixture-only-acceptance-key-00000000000000'});
          const context = {config,actor:{customerRef:null,operatorRef:null},commandKey:'published-quote-fixture'};
          const storefront = composeCatalogueStorefront(createPostgresRoleFreeTransactionLane({connectionString:fixture.runtimeUrl},{pool:runtime}));
          const bindings = { ...pendingBindings(), resolveCatalogue:storefront.resolveCatalogue,
            actions:{'storefront.catalogue':storefront.action,'offer.validate':async (payload,ctx)=>({ok:true,value:quotes.public(await quotes.quote(payload,ctx))})} };
          const seedRequest = {cart:{schemaVersion:1,configuration:config.id,mode:'one_time',cadenceDays:null,
            lines:[{sku:config.offer.products[0].sku,quantity:1}]}};
          const at = (await runtime.query('SELECT clock_timestamp() AS at')).rows[0].at.toISOString();
          const seedQuote = async () => (await quotes.quote(seedRequest,context,undefined,at)).snapshot.quote.totalGross;
          const original = await seedQuote();
          const draftId = randomUUID(), slug = 'published-article', sku = 'PUBLISHED-ARTICLE';
          const {release,activation} = build(slug,sku,1020,undefined,true);
          const released = await publish(draftId,1,release.payload,null);
          assert.deepEqual(await dispatchAction(bindings,'storefront.catalogue',{},context), {ok:true,value:{products:config.offer.products}});
          assert.deepEqual(await seedQuote(),original);
          const price = (variantId,unitPriceMinor,expected={entryId:null,unitPriceMinor:null}) => transaction(async db => {
            await db.query('SET LOCAL ROLE authenticated');
            await db.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:actorId,role:'authenticated'})]);
            const priceListId = demoIdentifier(config,'price-list',config.market.currency);
            const price = await createCatalogPriceSetupHandler({store:createPostgresCatalogPriceSetupStore(db),
              authorizeOperator:async()=>({actorId})}).apply({schemaVersion:1,commandKey:randomUUID(),variantId,priceListId,
                mode:'one_time',minQty:1,amountKind:'gross',unitPriceMinor,expected},undefined);
            assert.equal(price.outcome,'committed',JSON.stringify(price));
          });
          await price(release.payload.skus[0].id,2700);
          await publish(draftId,2,activation.payload,released);
          const listed = await dispatchAction(bindings,'storefront.catalogue',{},context);
          assert.equal(listed.ok,true);
          const published = listed.value.products.find(item=>item.sku===sku);
          assert.equal(published.name.en,'Published article');
          assert.equal(published.media,'');
          assert.deepEqual(await seedQuote(),original);
          const publishedRequest = {cart:{...seedRequest.cart,lines:[{sku,quantity:1}]}};
          const answer = await dispatchAction(bindings,'offer.validate',publishedRequest,context);
          assert.equal(answer.ok,true,JSON.stringify(answer));
          assert.deepEqual(answer.value.lines,[{sku,quantity:1,baseUnitMinor:2700,unitMinor:2700,lineMinor:2700}]);
          assert.equal(answer.value.currency,config.market.currency);
          // The page of a product that only the database publishes takes its offer from the same quote.
          const offered = await storefront.resolvePublishedOffers(config,products=>products.find(item=>item.sku===sku),
            (db,...offer)=>quoteProduct(createNativeQuoteService(db,installedAcquisitionPredecessors()),...offer));
          assert.deepEqual(Object.values(offered.offers.get(sku).published).map(({cart,unitMinor})=>[cart.mode,cart.lines,unitMinor]),
            [['one_time',[{sku,quantity:1}],2700]]);
          async function withMountedQuote(quoteConfig, check) {
            const {server,port,base} = await bindScenarioServer();
            let mounted;
            try {
              mounted = await composeNativeBindings(fixture.runtimeUrl,createOriginPolicy(quoteConfig,port),quoteConfig,
                {current:'fixture-only-acceptance-key-00000000000000'});
              server.on('request',createApplication(mounted,quoteConfig,port).listeners('request')[0]);
              const action = async (operation,payload) => (await fetch(base+'/api/actions/'+operation,{
                method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1',
                  'Idempotency-Key':randomUUID()},body:JSON.stringify(payload),
              })).json();
              await check(payload => action('offer.validate',payload),action);
            } finally {
              await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});
              await mounted?.close();
            }
          }
          const quoteConfig = structuredClone(config);
          // The owned declarations admit the selection. The published DB price still owns the quote.
          const editor = quoteConfig.subscriptionEditing.catalogue[0];
          const mapped = { ...editor, sku, slug, groupKey:sku,
            permittedPurchaseModes:['one_time','subscription'],unitPrice:{...editor.unitPrice,amountMinor:2500},
            physical:{...editor.physical,primaryUnitIdentifier:{...editor.physical.primaryUnitIdentifier,
              value:catalogInternalGtin(1020)}} };
          quoteConfig.offer.products = [...quoteConfig.offer.products,mapped];
          quoteConfig.subscriptionEditing.catalogue = [...quoteConfig.subscriptionEditing.catalogue,mapped];
          quoteConfig.purchase.stock.quantities = {...quoteConfig.purchase.stock.quantities,[sku]:0};
          const classic = quoteConfig.subscriptionOffers.classic;
          const subscriptionRequest = { acquisitionCapability:'subscription-acquisition.v1', cart:{
            ...publishedRequest.cart,mode:'subscription',cadenceDays:classic.defaultDays,
          } };
          await withMountedQuote(quoteConfig,async validate => {
            assert.deepEqual(await validate(subscriptionRequest),{ok:false,code:'quantity_invalid'});
            const buy = await validate(publishedRequest);
            assert.equal(buy.ok,true,JSON.stringify(buy));
            assert.equal(buy.value.currency,config.market.currency);
            assert.deepEqual(buy.value.lines,[{sku,quantity:1,baseUnitMinor:2700,unitMinor:2700,lineMinor:2700}]);
          });
          classic.bySku = { ...classic.bySku,[sku]:[{ days:set(classic.defaultDays),quantities:set(1) }] };
          // The classic editor finds a listed product by the ID of its publication, and the seeded ones by theirs.
          const seeded = config.offer.products.find(item=>item.permittedPurchaseModes.includes('subscription')).sku;
          const { products:editable } = await editorOffer(runtime,quoteConfig,'classic',[sku,seeded]);
          assert.equal(editable.get(sku).variantId,release.payload.skus[0].id);
          assert.notEqual(editable.get(sku).variantId,demoIdentifier(quoteConfig,'sku',sku));
          assert.equal(editable.get(seeded).variantId,demoIdentifier(quoteConfig,'sku',seeded));
          // The sized editor reads only seeded products with portion facts, so a classic-only publication is skipped safely.
          const sizedFacts = await sizedHostPorts(quoteConfig,()=>at,runtime).readCatalog(runtime,{subscriptionId:randomUUID(),clientId:randomUUID()});
          assert.ok(sizedFacts.some(fact=>fact.sku===seeded && fact.variantId===demoIdentifier(quoteConfig,'sku',seeded).toLowerCase()));
          assert.ok(!sizedFacts.some(fact=>fact.sku===sku));
          await withMountedQuote(quoteConfig,async validate => {
            const subscribe = await validate(subscriptionRequest);
            assert.equal(subscribe.ok,true,JSON.stringify(subscribe));
            assert.equal(subscribe.value.mode,'subscription');
            assert.equal(subscribe.value.currency,config.market.currency);
            assert.deepEqual(subscribe.value.lines,[{sku,quantity:1,baseUnitMinor:2700,unitMinor:2560,lineMinor:2560}]);
          });
          // The page, the quote and the purchase judge a price at one database time, whatever the application clock says.
          quoteConfig.purchase.stock.quantities[sku] = 100;
          await withMountedQuote(quoteConfig,async (validate,action) => {
            const variantId = release.payload.skus[0].id, listId = demoIdentifier(config,'price-list',config.market.currency);
            const retire = () => owner.query("UPDATE public.price_entries SET active=false WHERE variant_id=$1",[variantId]);
            // A long-standing price, so an application clock that is behind still sees it.
            const standing = async () => {
              await retire();
              await price(variantId,2700);
              return (await owner.query("UPDATE public.price_entries SET valid_from=valid_from-interval '10 minutes' WHERE variant_id=$1 AND active RETURNING id",[variantId])).rows[0].id;
            };
            const changes = {
              async first() { await retire(); await price(variantId,3100); },
              async changed() { await price(variantId,3100,{entryId:await standing(),unitPriceMinor:2700}); },
              // Both windows stay active, as for a price planned in advance.
              async planned(startsIn) {
                const { rows:[row] } = await owner.query("UPDATE public.price_entries SET valid_to=clock_timestamp()+$2*interval '1 second' WHERE id=$1 RETURNING valid_to::text AS at",[await standing(),startsIn]);
                await owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,valid_from) VALUES($1,$2,'one_time',1,3100,'gross',true,$3)",[listId,variantId,row.at]);
              },
            };
            const buy = async minor => {
              const answer = await action('checkout.create',{...publishedRequest,locale:'en',configuration:config.id,country:config.market.country,
                termsAccepted:true,termsRevision:config.legal.revision,email:randomUUID()+'@example.test',firstName:'Example',lastName:'Buyer',
                phone:'00000',line1:'1 Example Lane',city:'Example',postalCode:'00000',
                expectedTotal:{amountMinor:minor,currency:config.market.currency}});
              return answer.ok ? answer.value.total.amountMinor : answer.code;
            };
            const observed = [];
            for (const [clock,seconds] of [['behind',-120],['ahead',120]]) for (const change of ['first','changed','planned']) {
              await changes[change](clock === 'ahead' ? 60 : 0);
              clockShiftSeconds = seconds;
              try {
                const page = await dispatchAction(bindings,'storefront.catalogue',{},context);
                const quoted = await validate(publishedRequest);
                observed.push([clock,change,page.value.products.find(item=>item.sku===sku)?.unitPrice.amountMinor ?? null,
                  quoted.ok ? quoted.value.totalMinor : quoted.code,await buy(2700),await buy(3100)]);
              } finally { clockShiftSeconds = 0; }
            }
            const refused = 'starter_quote_price_changed';
            // Clock, change, page, quote, purchase reviewed at 2700, purchase reviewed at 3100.
            assert.deepEqual(observed,[
              ['behind','first',3100,3100,refused,3100],
              ['behind','changed',3100,3100,refused,3100],
              ['behind','planned',3100,3100,refused,3100],
              ['ahead','first',3100,3100,refused,3100],
              ['ahead','changed',3100,3100,refused,3100],
              ['ahead','planned',2700,2700,2700,refused],
            ],JSON.stringify(observed));
            // Admission compares prices with now(), the start of the draft transaction, which is also created_at here.
            // The quote is read before that transaction, so its price has already started when admission checks it.
            const { rows:order } = await owner.query("SELECT count(*)::int AS orders," +
              " bool_and((metadata#>>'{quoteSnapshot,quote,lines,0,catalogFacts,atTime}')::timestamptz < created_at) AS quoted_first" +
              " FROM public.commerce_orders WHERE metadata#>>'{quoteSnapshot,quote,lines,0,sku}'=$1",[sku]);
            assert.deepEqual(order,[{orders:6,quoted_first:true}]);
          });
          const cart = seedRequest.cart;
          const servicing = await editorQuotePorts(runtime,config).quotePort.createServerAuthoritativeQuote({
            mode:'one_time',cadenceDays:null,promoCodes:[],lines:cart.lines,
          });
          assert.equal(servicing.quote.lines[0].sku,cart.lines[0].sku);
          assert.deepEqual(servicing.quote.lines[0].unitPriceGross,config.offer.products[0].unitPrice);

          const collision = build('schema-collision','SCHEMA-COLLISION',1021,
            {title:'Schema collision',shortName:{en:'Collision example'},mediaRef}), collisionId = randomUUID();
          const initial = {...collision.release.payload,schemaVersion:4}, active = {...collision.activation.payload,schemaVersion:4};
          for (const {product} of [initial,active]) {
            const document = product.sharedContent.document;
            document.schemaId = config.quote.document.schemaId;
            product.documentRevision.schemaId = document.schemaId;
            const bytes = canonicalCatalogDraftJson(document);
            product.documentRevision.digest = createHash('sha256').update(bytes).digest('hex');
            Object.assign(initial.publication.operations.find(operation=>operation.op==='register_document_revision'),
              {canonicalText:bytes,digest:product.documentRevision.digest});
          }
          active.publication.operations = active.publication.operations.map(operation =>
            operation.op === 'set_product_status' ? {op:'set_product_lifecycle',productSlug:operation.productSlug,expectedState:'draft',state:'active',children:[]}
              : operation.op === 'set_sku_status' ? {op:'set_sku_lifecycle',skuCode:operation.skuCode,expectedState:'draft',state:'active'} : operation);
          const collisionRelease = await publish(collisionId,1,initial,null);
          const collisionSku = active.skus[0];
          active.publication.evidence.media = [{skuCode:collisionSku.code,mediaRef,assetRefs:[],revisionDigest:mediaDigest()}];
          await price(collisionSku.id,2800);
          const collisionActive = await publish(collisionId,2,active,collisionRelease,[{variantId:collisionSku.id,expectedRevision:1,state:'active'}]);
          const items = (await dispatchAction(bindings,'storefront.catalogue',{},context)).value.products;
          const illustrated = items.find(item=>item.sku===collisionSku.code);
          assert.equal(illustrated.name.en,'Collision example');
          assert.equal(illustrated.media,mediaRef);
          await assert.rejects(seedQuote,{message:'catalog_document_schema_invalid'});
          active.publication.operations = [{op:'set_product_lifecycle',productSlug:active.product.slug,
            expectedState:'active',state:'withdrawn',children:[{skuCode:collisionSku.code,expectedState:'active'}]}];
          delete active.publication.evidence.media;
          await publish(collisionId,3,active,collisionActive,[{variantId:collisionSku.id,expectedRevision:2,state:'withdrawn'}]);
          assert.deepEqual(await seedQuote(),original);
          const offline = composeCatalogueStorefront({run:async()=>{throw new Error('Disconnected reader');}});
          const refused = await offline.action({},context);
          assert.equal(refused.ok,false);
          assert.equal(refused.code,'publication_authority_unavailable');
        } finally { await runtime.end(); await owner.end(); }
      `;
      writeFileSync(join(consumer,'published-quote.mjs'),`const fixture = ${JSON.stringify(fixture)};\n${script.replaceAll('\\`','`')}`);
      try {
        execFileSync(process.execPath,['--experimental-strip-types','published-quote.mjs','--configuration','coffee'],
          { cwd:consumer,encoding:'utf8',timeout:30_000,stdio:'pipe' });
      } catch (error) {
        throw new Error((error as { stderr?: Buffer }).stderr?.toString() ?? 'Published quote child failed',{ cause: error });
      }
    }, 95_000);
  });

  for (const { configuration, multiSize } of [{ configuration: 'supplements', multiSize: false }, { configuration: 'coffee', multiSize: false }, { configuration: 'coffee', multiSize: true }]) {
    describe.sequential(multiSize ? 'multi-size quote' : `${configuration} quote`, () => {
      const database = clonedQuoteCaseFixture(configuration, multiSize);
      let fixture: Awaited<ReturnType<typeof provisionQuoteCase>>;
      beforeAll(async () => {
        fixture = await database.setup();
      }, postgresSetupTimeoutMs);
      afterAll(database.teardown, postgresTeardownTimeoutMs);

      // About 4x the slowest hosted run (23,351 ms), rounded up to 5 s.
      // The child measured at most 2.703 s; retain its separate 20 s deadline.
      it(multiSize ? 'multi-size checkout selects its SKU and refuses a SKU absent from the shared product document' : `${configuration}: installed seed, strict quotes, capability refusal and retained-promise acceptance`, () => runQuoteProof(fixture), 95_000);

      if (configuration === 'supplements' && !multiSize) {
        it('rotates the installed subscription price policy cleanly when both revisionNo and effectiveFrom advance', () => {
          const rotationScript = String.raw`
            import assert from 'node:assert/strict';
            import pg from 'pg';
            import { configurations } from './application/owned/store.config.ts';
            import { applyDemoSeed } from './application/installation/install.ts';
            const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
            const runtime = new pg.Pool({ connectionString: fixture.runtimeUrl });
            try {
              const rotated = structuredClone(configurations[fixture.configuration]);
              rotated.offer.products[0].unitPrice.amountMinor = 1499;
              rotated.quote.policy.revisionNo = 2;
              rotated.quote.policy.effectiveFrom = '2020-01-01T00:00:00.000Z';
              rotated.offer.subscriptionDiscountBps = 1500;
              const install = {
                connection: owner,
                installRole: 'postgres',
                runtimeRole: 'starter_runtime',
                stock: (await import('@openlup/platform/fulfillment')).createPostgresFulfillmentStockSyncPort(runtime, {
                  sourceKey: 'starter-demo:' + rotated.id,
                  readLocalInventoryStock: async () => [],
                }),
                close: async () => {},
              };
              await applyDemoSeed(rotated, install);
              await applyDemoSeed(rotated, install);
              const rows = (await owner.query(
                'SELECT revision_no, discount_bps, effective_from, effective_to FROM public.subscription_price_policy_revisions ORDER BY revision_no ASC',
              )).rows;
              assert.equal(rows.length, 2);
              assert.equal(Number(rows[0].revision_no), 1);
              assert.equal(new Date(rows[0].effective_to).toISOString(), '2020-01-01T00:00:00.000Z');
              assert.equal(Number(rows[1].revision_no), 2);
              assert.equal(Number(rows[1].discount_bps), 1500);
              assert.equal(new Date(rows[1].effective_from).toISOString(), '2020-01-01T00:00:00.000Z');
              assert.equal(rows[1].effective_to, null);
              const nonAdvancingDate = structuredClone(rotated);
              nonAdvancingDate.quote.policy.revisionNo = 3;
              await assert.rejects(applyDemoSeed(nonAdvancingDate, install), /starter_policy_seed_conflict/);
              const rolledBack = structuredClone(rotated);
              rolledBack.quote.policy.revisionNo = 1;
              await assert.rejects(applyDemoSeed(rolledBack, install), /starter_policy_seed_conflict/);
            } finally { await runtime.end(); await owner.end(); }
          `;
          const file = join(consumer, 'policy-rotation-proof.mjs');
          writeFileSync(file, `const fixture = ${JSON.stringify(fixture)};\n${rotationScript}`);
          execFileSync(process.execPath, ['--experimental-strip-types', file], {
            cwd: consumer, encoding: 'utf8', timeout: 30_000, stdio: 'pipe',
          });
        }, 60_000);
      }
    });
  }
});
