import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createExpiredCheckoutRecoveryService, createPostgresCheckoutRecoveryOrderPort, createPostgresExpiredCheckoutRecoveryPort,
 createPostgresExpiredCheckoutDraftPort, createPostgresExpiredCheckoutRuntime, createPostgresExpiredCheckoutCompensation, checkoutRecoveryExecutionFingerprint,
 type NativeCheckoutRecoveryOrder, type CheckoutRecoveryWriteExecutor } from '@openlup/platform/commerce/server';
import { createPostgresNativeCheckoutPersistence } from '@openlup/platform/commerce/server/native-checkout';
import { createPostgresPaymentTruthPort, createPostgresSandboxExpiredCheckoutSafety, createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { createPostgresPurchaseReservationPort } from '@openlup/platform/inventory';
import { createPostgresBillingInvoiceStore } from '@openlup/platform/invoicing';
import { lifecycleInstallation, lifecycleProfiles, call, lifecycleSubject, type LifecycleInstallation } from './subscriptionLifecycleClosureFixture.js';
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from '../helpers/postgresContainer.js';
import { graph, insertGraph, installPublicationActors, projectOfferOnlyMembership, transaction } from './catalogPublicationFixture.js';
import { proveRuntimeCheckout } from './catalogRuntimeCheckout.proof.js';
import { destinationContext, snapshot, testServicePin } from './destinationDocumentFixture.js';
import { awaitReceiptWait, backendPid } from './destinationReceiptFixture.js';

const money=(amountMinor:number)=>({amountMinor,currency:'XXX'});
function quote(sku:string,mode:'subscription'|'one_time'='subscription',unit=100){return{contractVersion:'commerce.v0' as const,quote:{
 currency:'XXX',taxIncluded:true as const,lines:[{sku,productSlug:sku.toLowerCase(),quantity:1,unitPriceGross:money(unit),lineSubtotalGross:money(unit),
 tax:{included:true as const,country:'ZZ',category:'standard',vatRateBps:0,legalBasis:'Synthetic',netAmount:money(unit),vatAmount:money(0),grossAmount:money(unit)}}],
 discounts:[],context:{mode,cadenceDays:mode==='subscription'?28:null,promoCodes:[],pricingPolicy:{offerPolicyVersion:'commerce.offer-policy.v1',promotionEngineVersion:'promotion-engine.v1'},offerVersion:{version:1},offerEvidence:{binding:'frozen'},sizeConstraint:{minimum:1,maximum:10}},
 subtotalGross:money(unit),discountTotalGross:money(0),shippingGross:money(0),shippingDiscountGross:money(0),totalGross:money(unit),netTotal:money(unit),taxTotal:money(0)}};}

function addSelection(snapshot:ReturnType<typeof quote>){
 const {mode}=snapshot.quote.context;
 const {sku,quantity}=snapshot.quote.lines[0]!;
 Object.assign(snapshot.quote.context,{purchaseSelection:{schemaVersion:2,configuration:'demo',
  lines:[{sku,quantity,lineKey:'selected',mode}],...(mode==='subscription'?{subscription:{offerVersion:'classic',cadenceDays:28}}:{})}});
}

describe.each(lifecycleProfiles)('expired checkout recreation on %s',profile=>{
 let env:LifecycleInstallation;
 beforeAll(async()=>{env=await lifecycleInstallation(profile);},postgresSetupTimeoutMs);
 afterAll(async()=>env?.close(),postgresTeardownTimeoutMs);
 const at=()=>new Date().toISOString();
 const persistence=()=>createPostgresNativeCheckoutPersistence(env.runtime);
 const prepare=()=>createPostgresExpiredCheckoutRecoveryPort(env.runtime,{recoveryWindowMs:7*86400000});
 const read=async(id:string)=>(await createPostgresCheckoutRecoveryOrderPort(env.runtime).getRecoveryOrder({orderId:id}))!;
 const paymentOptions={dunningTemplateSlug:"dunning",recoveryUrlPath:"/recover",recoveryTemplateSlug:"recover"};
 const simulator=()=>createPostgresSandboxPaymentSimulator(env.runtime,paymentOptions);
 const lane={run:async<T>(work:(db:unknown)=>Promise<T>)=>{const db=await env.runtime.connect();try{await db.query('BEGIN');const result=await work(db);await db.query('COMMIT');return result;}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}}};
 async function subject(mode:'subscription'|'one_time'='subscription',stock=10,shared?:{sku:string;skuId:ReturnType<typeof randomUUID>;client:string;stockSource:string},cadenceDays=28,
  {promotionTokenDigest,selection}:{promotionTokenDigest?:string|null;selection?:boolean}={}){
  const {sku,skuId,client,stockSource}=shared??{sku:`RECOVERY-${randomUUID()}`,skuId:randomUUID(),client:randomUUID(),stockSource:randomUUID()};
  if(!shared){
  await env.owner.query('INSERT INTO public.clients(id,email)VALUES($1,$2)',[client,`${client}@example.invalid`]);
  await env.owner.query("INSERT INTO public.catalog_products(id,slug,name)VALUES($1,$2,'Synthetic')",[skuId,sku.toLowerCase()]);
  await env.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription)VALUES($1,$1,$2,'Synthetic',true)",[skuId,sku]);
  const list=(await env.owner.query("INSERT INTO public.price_lists(name,region_code,currency)VALUES('Synthetic','ZZ','XXX')RETURNING id")).rows[0].id;
  await env.owner.query('INSERT INTO public.price_entries(price_list_id,variant_id,unit_price_minor)VALUES($1,$2,100)',[list,skuId]);
  await env.owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
   VALUES($1,$2,$3,$3,0,'sellable',clock_timestamp(),clock_timestamp()+interval '30 days','recovery',$1,$4)`,[stockSource,sku,stock,'a'.repeat(64)]);
  }
  const frozen=quote(sku,mode);if(mode==='subscription')frozen.quote.context.cadenceDays=cadenceDays;
  if(selection)addSelection(frozen);
  const request={idempotencyKey:`source:${randomUUID()}`,quoteSnapshot:frozen};
  const draft=promotionTokenDigest!==undefined ? await transaction(env.runtime,async db=>{
   const result=await createPostgresNativeCheckoutPersistence(db).createOrderDraft(request,{clientId:client});
   await db.query('SELECT public.catalog_admission_attach_legacy_submit($1,$2,$3)',[request.idempotencyKey,client,{
    schemaVersion:1,ownerNamespace:'example',lane:'starter-checkout',requestKey:request.idempotencyKey,clientId:client,
    acceptanceTokenDigest:promotionTokenDigest,submitDigest:'b'.repeat(64),
   }]);
   return result;
  }) : await persistence().createOrderDraft(request,{clientId:client});
  const id=draft.orderDraft.orderId.replace(/^order_/,'');
  await call(env.runtime,'commerce_register_order_destination',[`destination:${id}`,id,{recipientName:'Example Buyer',line1:'Example 1',city:'Example',postalCode:'00000',country:'ZZ'},at()]);
  if(mode==='subscription')await call(env.runtime,'subscription_declare_provisional_activation',[`declare:${id}`,id,cadenceDays,at()]);
  const intent=await call(env.runtime,'commerce_open_settlement_intent',[`intent:${id}`,id,'sandbox',100,'XXX',{},at()]);
  const intentId=String((intent.settlement as {id:string}).id);
  const attempt=await simulator().beginAttempt({idempotencyKey:`attempt:${id}`,settlementIntentId:intentId,requestFingerprint:'a'.repeat(64),at:at()});
  await simulator().recordObservation({attemptId:attempt.id,idempotencyKey:`refuse:${id}`,outcome:'refused',occurredAt:at()});
  // Terminal source facts are fixture setup. Native abandonment without a prior
  // provider object intentionally remains unavailable, separately proved below.
  if(mode==='subscription')await env.owner.query("UPDATE public.subscription_activations SET state='compensated',compensated_at=clock_timestamp() WHERE order_id=$1",[id]);
  await env.owner.query(`UPDATE public.commerce_orders SET created_at=clock_timestamp()-interval '2 hours',status=$2,metadata=metadata||$3::jsonb WHERE id=$1`,
   [id,mode==='subscription'?'cancelled':'expired',mode==='subscription'?{paymentStatus:'cancelled',subscriptionActivation:'abandoned',source:'initial_checkout_sweep'}:{paymentStatus:'expired',source:'checkout_reservation_expiry'}]);
  return{id,client,sku,skuId,stockSource,frozen,intentId,attemptId:attempt.id,order:await read(id)};
 }
 type Subject=Awaited<ReturnType<typeof subject>>;
 function service(f:Subject,options:{unit?:number;supports?:boolean;fail?:boolean;afterPrepare?:(id:string)=>Promise<void>;
  beforeReserve?:(db:CheckoutRecoveryWriteExecutor)=>Promise<void>;beforePayment?:()=>void;runtimeLane?:typeof lane}={}){
  const quotePort={createQuote:vi.fn(async()=>{const fresh=quote(f.sku,f.frozen.quote.context.mode,options.unit??100);Object.assign(fresh.quote.context,{cadenceDays:f.frozen.quote.context.cadenceDays,requestTrace:randomUUID()});return fresh;})};
  const runtime=createPostgresExpiredCheckoutRuntime(options.runtimeLane??lane,{stockSourceKey:f.stockSource,reservationLifetimeMs:1800000,channelKey:'sandbox',
   verifyPriorPayment:(input,db)=>createPostgresSandboxExpiredCheckoutSafety(db).verifyPriorPayment(input),
   reserveOrderItems:async(input,db)=>{await options.beforeReserve?.(db);return createPostgresPurchaseReservationPort(db).reserveOrderItems(input);},startPayment:async (input,db)=>{
    options.beforePayment?.();if(options.fail)throw new Error('downstream_failure');
    return createPostgresSandboxPaymentSimulator(db,paymentOptions).beginAttempt({idempotencyKey:input.idempotencyKey,settlementIntentId:input.settlementIntentId,requestFingerprint:checkoutRecoveryExecutionFingerprint(input),at:at()});
   }});
  const deps={supports:()=>options.supports!==false,quoteRequest:()=>({}),quotePort,
   orderDraftPort:createPostgresExpiredCheckoutDraftPort(env.runtime,persistence()),recoveryPort:{async prepareReplacement(input:Parameters<ReturnType<typeof prepare>['prepareReplacement']>[0]){const result=await prepare().prepareReplacement(input);await options.afterPrepare?.(input.replacementOrderId);return result;}},
   paymentSafetyPort:createPostgresSandboxExpiredCheckoutSafety(env.runtime),runtimePort:runtime,compensationPort:createPostgresExpiredCheckoutCompensation(lane)};
  return{...createExpiredCheckoutRecoveryService(deps),quotePort,runtime};
 }
 const recreate=(f:Subject,s=service(f))=>s.recreate({order:f.order,clientId:f.client});
 async function sourceRows(f:Subject){return(await env.owner.query(`SELECT to_jsonb(o) AS row,xmin::text AS version,
  (SELECT jsonb_agg(to_jsonb(a)) FROM public.subscription_activations a WHERE a.order_id=o.id) AS activation FROM public.commerce_orders o WHERE o.id=$1`,[f.id])).rows;}
 async function children(id:string){return(await env.owner.query('SELECT id,status,subscription_cycle_id FROM public.commerce_orders WHERE recreated_from_order_id=$1',[id])).rows;}
 async function replacement(f:Subject,key=`checkout-recovery-recreate:${f.id}`,snapshot=f.frozen){const r=await persistence().createOrderDraft({idempotencyKey:key,quoteSnapshot:snapshot},{clientId:f.client});return r.orderDraft.orderId.replace(/^order_/,'');}
 async function marker(f:Subject){
  const ctx=await destinationContext(env.owner,f.client),issued=await snapshot(env.owner,ctx);
  return (db:CheckoutRecoveryWriteExecutor,id:string)=>db.query(`INSERT INTO public.commerce_destination_v2_order_bindings
   (order_id,snapshot_ref,selection,service) VALUES($1,$2,$3,$4)`,[id,issued.binding.snapshotRef,issued.selection,testServicePin]);
 }
 const admission=(db:PoolClient | LifecycleInstallation['runtime'],f:Subject,id:string,key=`checkout-recovery-recreate:${f.id}`)=>
  call(db,'commerce_prepare_expired_checkout_recovery',[key,f.id,id,7*86400000,at()]);
 const ineligible={code:'22023',message:'commerce_expired_recovery_source_not_eligible',detail:undefined,hint:undefined};
 const unavailable={name:'ExpiredCheckoutRecoveryError',reason:'unavailable'};
 const effects=(id:string)=>env.owner.query(`SELECT
  (SELECT metadata FROM public.commerce_orders WHERE id=$1) AS metadata,
  (SELECT count(*)::int FROM public.commerce_destinations d JOIN public.commerce_destination_bindings b ON b.destination_id=d.id WHERE b.order_id=$1) AS destinations,
  (SELECT count(*)::int FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1) AS reservations,
  (SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=$1) AS intents,
  (SELECT count(*)::int FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1) AS attempts`,[id])
  .then(result=>result.rows[0]);
 const noEffects={destinations:0,reservations:0,intents:0,attempts:0};
 const runtimeInput=(f:Subject,id:string)=>({idempotencyKey:`checkout-recovery-recreate:${f.id}`,orderDraft:{orderId:id},
  source:{...f.order,quoteSnapshot:f.frozen},quoteSnapshot:f.frozen,clientId:f.client});
 function tracedRuntime(){
  const trace: [string, unknown[] | undefined][]=[];
  const runtimeLane:typeof lane={run:work=>transaction(env.runtime,async db=>{
   await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
   const traced:CheckoutRecoveryWriteExecutor={query:async(sql,values)=>{trace.push([sql,values]);return db.query(sql,values);}};
   return work(traced);
  })};
  return {runtimeLane,trace};
 }
 const priorPaymentTrace=(f:Subject,id:string)=>[
  ['SELECT client_id,subscription_cycle_id,total_amount_minor,currency_code FROM public.commerce_orders WHERE id=$1::uuid FOR UPDATE',[f.id]],
  ['SELECT client_id,status,subscription_cycle_id,created_at,total_amount_minor,currency_code,recreated_from_order_id FROM public.commerce_orders WHERE id=$1::uuid FOR UPDATE',[id]],
  ['SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1::uuid ORDER BY id FOR UPDATE',[f.id]],
  ['SELECT id,channel_key,status,amount_minor,currency_code FROM public.commerce_settlement_intents WHERE order_id=$1::uuid',[f.id]],
  ['SELECT public.payment_simulator_read_attempt($1::uuid,NULL::uuid) AS result',[f.intentId]],
 ];

 it.each(['direct capture','concurrent repair'] as const)(
  'keeps one paid recreation protected after %s without a replacement submit',async path=>{
   const original=await subject('one_time',10,undefined,28,{promotionTokenDigest:null});
   const sibling=await subject('one_time',10,original,28,{promotionTokenDigest:null});
   const before=await sourceRows(original),other=await sourceRows(sibling);
   expect(before[0].row.metadata.catalogAdmissionSubmit).toMatchObject({clientId:original.client,acceptanceTokenDigest:null});
   const [attempt,replay]=await Promise.all([recreate(original),recreate(original)]);
   expect(replay.id).toBe(attempt.id);
   const {settlementIntentId,orderId,id:attemptId}=attempt;
   const payment=simulator();
   const observation=await payment.recordObservation({attemptId,idempotencyKey:randomUUID(),
    outcome:path==='direct capture'?'captured':'indeterminate',occurredAt:at()});
   const rawBody=new TextEncoder().encode(JSON.stringify({settlementIntentId,attemptId,observationId:observation.id}));
   expect(await payment.ingress.receive({rawBody,headers:{},receivedAt:at()})).toMatchObject({status:200});
   if(path==='concurrent repair'){
    const event=await env.owner.query("SELECT id,state FROM public.payment_truth_events WHERE source_event_id=$1",[`sandbox:${observation.id}`]);
    expect(event.rows).toEqual([{id:expect.any(String),state:'open'}]);
    const occurredAt=at();
    await payment.recordObservation({attemptId,idempotencyKey:randomUUID(),outcome:'captured',occurredAt});
    const latest=(await payment.readAttempt({settlementIntentId}))!.latestObservation!;
    const repair={eventId:event.rows[0].id,idempotencyKey:randomUUID(),evidenceStatus:'observed' as const,
     outcome:'captured' as const,occurredAt,failure:null,evidence:{sourceKind:'reconciliation_read' as const,
      sourceReference:latest.id,observedStatus:latest.outcome,observedAt:occurredAt,payloadFingerprint:latest.fingerprint,attemptRef:attemptId}};
    const truth=createPostgresPaymentTruthPort(env.runtime,paymentOptions);
    const results=await Promise.all([truth.recordReconciliation(repair),truth.recordReconciliation(repair)]);
    expect(results.filter(result=>!result.event.replayed)).toHaveLength(1);
    for(const result of results)expect(result.financial.orderStatus).toBe('paid');
   }
   expect(await children(original.id)).toEqual([{id:orderId,status:'paid',subscription_cycle_id:null}]);
   expect(await effects(orderId)).toMatchObject({intents:1,attempts:1,metadata:{recoveryRootOrderId:original.id,recreatedFromOrderId:original.id}});
   // composeExpiredRecovery creates a draft without the submit that purchase-composition
   // binds inside the original transaction. The original request key cannot cover a new receipt.
   const proof=await env.owner.query(`SELECT r.idempotency_key,o.metadata ? 'catalogAdmissionSubmit' AS bound,
     public.catalog_price_setup_order_protection_verified(o.id,'[]'::jsonb,jsonb_build_array(to_jsonb(t)),NULL) AS verified
    FROM public.commerce_orders o JOIN public.commerce_order_draft_receipts r ON r.order_id=o.id AND r.invalidated_at IS NULL
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id AND t.state='settled' AND t.outcome='captured'
    WHERE o.id=$1 AND o.recovery_root_order_id=$2`,[orderId,original.id]);
   expect(proof.rows).toEqual([{idempotency_key:`checkout-recovery-recreate:${original.id}`,bound:false,verified:false}]);
   const settlements=await env.owner.query(`SELECT order_id FROM public.commerce_settlement_intents
    WHERE order_id=ANY($1::uuid[]) AND status='settled'`,[[original.id,orderId,sibling.id]]);
   expect(settlements.rows).toEqual([{order_id:orderId}]);
   expect(await sourceRows(original)).toEqual(before);
   expect(await sourceRows(sibling)).toEqual(other);
   expect(await children(sibling.id)).toEqual([]);
  });

 it.each([['one_time','source'],['subscription','source'],['one_time','replacement']] as const)(
  'refuses expired %s recreation with keyed %s even at identical prices',async (mode,side)=>{
   const f=await subject(mode,10,undefined,28,{selection:side==='source'});
   const before=await sourceRows(f);
   expect(before[0].row.catalog_acceptance).toBeNull();
   if(mode==='subscription')expect(f.order.initialActivationState).toBe('compensated');
   const fresh=quote(f.sku,mode);
   if(side==='replacement')addSelection(fresh);
   const s=service(f);
   s.quotePort.createQuote.mockResolvedValue(fresh);
   expect(await s.validate(f.order)).toBe(false);
   await expect(recreate(f,s)).rejects.toMatchObject(unavailable);
   if(side==='source')expect(s.quotePort.createQuote).not.toHaveBeenCalled();
   // Only the direct SQL caller supplies a replacement. The service must not have created a draft.
   const id=await replacement(f,undefined,fresh);
   await expect(admission(env.runtime,f,id)).rejects.toMatchObject(ineligible);
   expect(await effects(id)).toMatchObject(noEffects);
   expect(await children(f.id)).toEqual([]);
   expect(await sourceRows(f)).toEqual(before);
  });

 it.each(['source','replacement'] as const)('refuses a fresh link when the %s is marked before admission',async side=>{
  const f=await subject('one_time'),id=await replacement(f),mark=await marker(f);
  await mark(env.owner,side==='source'?f.id:id);
  const before=await effects(id),source=await sourceRows(f);
  expect(before).toMatchObject(noEffects);
  expect((await read(f.id)).shippingAddressId).toBe(f.order.shippingAddressId);
  await expect(admission(env.runtime,f,id)).rejects.toMatchObject(ineligible);
  expect(await effects(id)).toEqual(before);
  expect(await children(f.id)).toEqual([]);
  expect(await sourceRows(f)).toEqual(source);
  if(side==='source')await transaction(env.owner,async db=>{
   await db.query('SAVEPOINT renewal_precedence');
   await db.query(`WITH subscription AS (
    INSERT INTO public.subscriptions(client_id,cadence_days,next_cycle_at) VALUES($1,28,now()) RETURNING id
   ), cycle AS (
    INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status) SELECT id,now(),'planned' FROM subscription RETURNING id
   ) UPDATE public.commerce_orders SET subscription_cycle_id=cycle.id FROM cycle WHERE commerce_orders.id=$2`,[f.client,f.id]);
   await expect(admission(db,f,id)).rejects.toMatchObject({code:'22023',message:'commerce_expired_recovery_renewal_unsupported'});
   await db.query('ROLLBACK TO SAVEPOINT renewal_precedence');
  });
  const payment=vi.fn();
  await expect(recreate(f,service(f,{beforePayment:payment}))).rejects.toMatchObject(unavailable);
  const draft=(await env.owner.query('SELECT id,status FROM public.commerce_orders WHERE id=$1',[id])).rows;
  expect(draft).toEqual([{id,status:'cancelled'}]);
  expect(await effects(id)).toMatchObject(noEffects);
  expect(payment).not.toHaveBeenCalled();
 });

 it.each([['source',false],['replacement',false],['source',true],['replacement',true]] as const)(
  'fences the %s marker added after admission, with paid replacement=%s',async (side,paid)=>{
   const f=await subject('one_time'),id=await replacement(f),mark=await marker(f);
   const original=await admission(env.runtime,f,id);
   expect(original).toEqual({contractVersion:'commerce.v0',replacementOrderId:id,replayed:false});
   if(paid){
    const attempt=await service(f).runtime.startRuntime(runtimeInput(f,id));
    const observation=await simulator().recordObservation({attemptId:attempt.id,idempotencyKey:`paid:${id}`,outcome:'captured',occurredAt:at()});
    await simulator().ingress.receive({rawBody:new TextEncoder().encode(JSON.stringify({
     settlementIntentId:attempt.settlementIntentId,attemptId:attempt.id,observationId:observation.id})),headers:{},receivedAt:at()});
    expect(await children(f.id)).toEqual([{id,status:'paid',subscription_cycle_id:null}]);
   }
   await mark(env.owner,side==='source'?f.id:id);
   const before=await effects(id),reserve=vi.fn(),payment=vi.fn();
   expect(before).toMatchObject(paid?{destinations:1,reservations:1,intents:1,attempts:1}:noEffects);
   const {runtime}=service(f,{beforeReserve:reserve,beforePayment:payment});
   await expect(runtime.startRuntime(runtimeInput(f,id))).rejects.toMatchObject(unavailable);
   expect(reserve).not.toHaveBeenCalled();expect(payment).not.toHaveBeenCalled();
   expect(await effects(id)).toEqual(before);
   expect(await transaction(env.runtime,async db=>{
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return admission(db,f,id);
   })).toEqual({...original,replayed:true});
   expect(await effects(id)).toEqual(before);
   await expect(admission(env.runtime,f,id,'different-request-key')).rejects.toMatchObject({
    code:'22023',message:'commerce_expired_recovery_replacement_invalid'});
   if(!paid){
    await expect(recreate(f,service(f,{beforeReserve:reserve,beforePayment:payment}))).rejects.toMatchObject(unavailable);
    expect(await children(f.id)).toEqual([{id,status:'cancelled',subscription_cycle_id:null}]);
    expect(await effects(id)).toMatchObject(noEffects);
   }
  });

 it.each([[null,false],['source',true],['source',false],['replacement',false]] as const)(
  'checks the %s marker before reporting late capture (marker first=%s)',async (side,markerFirst)=>{
   const f=await subject('one_time'),id=await replacement(f);
   await admission(env.runtime,f,id);
   const mark=side?await marker(f):undefined,markedId=side==='source'?f.id:id;
   if(markerFirst)await mark?.(env.owner,markedId);
   await simulator().recordObservation({attemptId:f.attemptId,idempotencyKey:`late-capture:${f.id}`,outcome:'captured',occurredAt:at()});
   if(!markerFirst)await mark?.(env.owner,markedId);
   const before=await effects(id),reserve=vi.fn(),payment=vi.fn();
   expect(before).toMatchObject(noEffects);
   const {runtimeLane,trace}=tracedRuntime();
   const {runtime}=service(f,{runtimeLane,beforeReserve:reserve,beforePayment:payment});
   await expect(runtime.startRuntime(runtimeInput(f,id))).rejects.toMatchObject(side?unavailable:{...unavailable,reason:'paid'});
   expect(trace).toEqual([...priorPaymentTrace(f,id),
    ['SELECT public.commerce_expired_recovery_runtime_eligible($1::uuid,$2::uuid) AS eligible',[f.id,id]],
   ]);
   expect(await effects(id)).toEqual(before);
   expect(reserve).not.toHaveBeenCalled();expect(payment).not.toHaveBeenCalled();
  });

 it.each(['admission','runtime'] as const)('creates then compensates the service draft when a marker fences %s',async phase=>{
  const f=await subject('one_time'),mark=await marker(f),payment=vi.fn();
  if(phase==='admission')await mark(env.owner,f.id);
  const drafts=()=>env.owner.query(`SELECT o.id,o.status,o.recreated_from_order_id FROM public.commerce_order_draft_receipts r
   JOIN public.commerce_orders o ON o.id=r.order_id WHERE r.idempotency_key=$1`,[runtimeInput(f,'').idempotencyKey]).then(r=>r.rows);
  expect(await drafts()).toEqual([]);
  const afterPrepare=vi.fn(async (id:string)=>{
   expect(await effects(id)).toMatchObject(noEffects);
   await mark(env.owner,id);
  });
  await expect(recreate(f,service(f,{beforePayment:payment,afterPrepare}))).rejects.toMatchObject(unavailable);
  expect(afterPrepare).toHaveBeenCalledTimes(phase==='runtime'?1:0);
  const rows=await drafts();
  expect(rows).toEqual([{id:expect.any(String),status:'cancelled',recreated_from_order_id:phase==='runtime'?f.id:null}]);
  expect(await effects(rows[0].id)).toMatchObject(noEffects);
  expect(payment).not.toHaveBeenCalled();
 });

 it.each(['admission','runtime'] as const)('sees a marker committed while %s waits for its foreign-key order lock',async phase=>{
  const f=await subject('one_time'),id=await replacement(f),mark=await marker(f);
  if(phase==='runtime')await admission(env.runtime,f,id);
  const before=await effects(id),reserve=vi.fn(),payment=vi.fn();
  const holder=await env.owner.connect(),issuer=await env.runtime.connect();
  let linking:Promise<unknown>|undefined;
  try{
   const pid=await backendPid(issuer);
   await issuer.query('BEGIN');
   await holder.query('BEGIN');
   await mark(holder,id);
   const {runtime}=service(f,{runtimeLane:{run:work=>work(issuer)},beforeReserve:reserve,beforePayment:payment});
   linking=phase==='admission'?admission(issuer,f,id):runtime.startRuntime(runtimeInput(f,id));
   const refusal=expect(linking).rejects.toMatchObject(phase==='admission'?ineligible:unavailable);
   await awaitReceiptWait(env.owner,pid,'transactionid','ShareLock');
   await holder.query('COMMIT');
   await refusal;
   expect(await effects(id)).toEqual(before);
   expect(reserve).not.toHaveBeenCalled();
   expect(payment).not.toHaveBeenCalled();
  }finally{await holder.query('ROLLBACK');await linking?.catch(()=>undefined);await issuer.query('ROLLBACK');holder.release();issuer.release();}
 });

 it.each(['REPEATABLE READ','SERIALIZABLE'] as const)('refuses fresh admission and locked runtime in %s',async isolation=>{
  const f=await subject('one_time'),id=await replacement(f);
  const enter=(db:CheckoutRecoveryWriteExecutor)=>db.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
  await expect(transaction(env.runtime,async db=>{await enter(db);return admission(db,f,id);})).rejects.toMatchObject(ineligible);
  expect(await children(f.id)).toEqual([]);
  await admission(env.runtime,f,id);
  const before=await effects(id),reserve=vi.fn(),payment=vi.fn();
  const runtimeLane:typeof lane={run:work=>transaction(env.runtime,async db=>{await enter(db);return work(db);})};
  await expect(service(f,{runtimeLane,beforeReserve:reserve,beforePayment:payment}).runtime.startRuntime(runtimeInput(f,id))).rejects.toMatchObject(unavailable);
  expect(await effects(id)).toEqual(before);
  expect(reserve).not.toHaveBeenCalled();
  expect(payment).not.toHaveBeenCalled();
 });
 it('allows an active governed replacement while refusing a source with retained catalog acceptance',async()=>{
  const f=await subject('one_time');
  const activeSource=await subject('one_time',10,{sku:f.sku,skuId:f.skuId,client:f.client,stockSource:f.stockSource});
  const key=`preexisting:${f.id}`,id=await replacement(f,key);
  const activeKey=`active:${activeSource.id}`,activeReplacement=await replacement(activeSource,activeKey);
  await installPublicationActors(env.owner);
  const value=await transaction(env.owner,async db=>{
   await db.query("UPDATE public.catalog_products SET slug=$2,name='Article',type_key='example:article',type_version=1 WHERE id=$1",[f.skuId,`article-${f.skuId}`]);
   await db.query("UPDATE public.catalog_skus SET net_weight_g=100 WHERE id=$1",[f.skuId]);
   const published=await graph(db,{productId:f.skuId,skuId:f.skuId,skuCode:f.sku,draftId:randomUUID(),documentId:randomUUID()},null,false,{lifecycle:'active'});
   await insertGraph(db,published);
   return published;
  });
  await expect(admission(env.runtime,activeSource,activeReplacement,activeKey)).resolves.toMatchObject({
   replayed:false,replacementOrderId:activeReplacement,
  });
  const facts=value.facts as typeof value.facts & {optionDigest:string};
  const product=value.product as typeof value.product & {definitionDigest:string};
  const acceptance={schemaVersion:2,lines:[{schemaVersion:2,skuId:f.skuId,skuCode:facts.code,
   skuRevisionId:value.skuRevisionId,publicationHead:value.head,typeRef:product.type,
   definitionDigest:product.definitionDigest,optionDigest:facts.optionDigest,netContent:facts.netContent}]};
  const receiptKey=(await env.owner.query<{idempotency_key:string}>('SELECT idempotency_key FROM public.commerce_order_draft_receipts WHERE order_id=$1',[f.id])).rows[0]!.idempotency_key;
  await call(env.runtime,'catalog_attach_order_acceptance',[f.id,acceptance,receiptKey,{[f.sku]:1}]);
  const effectCounts=async()=>(await env.owner.query(`SELECT
   (SELECT count(*) FROM public.commerce_orders) AS orders,
   (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts,
   (SELECT count(*) FROM public.commerce_settlement_intents) AS intents,
   (SELECT count(*) FROM public.fulfillment_inventory_reservations) AS reservations,
   (SELECT count(*) FROM public.payment_simulator_attempts) AS attempts,
   (SELECT count(*) FROM public.outbox_events) AS outbox`)).rows;
  const before=await effectCounts();
  await expect(admission(env.runtime,f,id,key)).rejects.toMatchObject({
   code:'55000',message:'catalog_admission_quote_authority_required',
   hint:'Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.'});
  expect(await effectCounts()).toEqual(before);
 });
 it('keeps an exact linked replay when a fresh direct link refuses a retained-acceptance source',async()=>{
  const f=await subject('one_time'), other=await subject('one_time',10,{sku:f.sku,skuId:f.skuId,client:f.client,stockSource:f.stockSource});
  const command=(id:string)=>({idempotencyKey:`checkout-recovery-recreate:${id}`,sourceOrderId:id});
  const linked={...command(f.id),replacementOrderId:await replacement(f)};
  const candidate={...command(other.id),replacementOrderId:await replacement(other)};
  const stranger=randomUUID();await env.owner.query('INSERT INTO public.clients(id,email)VALUES($1,$2)',[stranger,`${stranger}@example.invalid`]);
  const foreign=(await persistence().createOrderDraft({idempotencyKey:`foreign:${other.id}`,quoteSnapshot:other.frozen},{clientId:stranger})).orderDraft.orderId.slice(6);
  await expect(prepare().prepareReplacement(linked)).resolves.toMatchObject({replayed:false});
  const value=await transaction(env.owner,async db=>{
   await db.query("UPDATE public.catalog_products SET slug=$2,name='Article',type_key='example:article',type_version=1 WHERE id=$1",[f.skuId,`article-${f.skuId}`]);
   await db.query("UPDATE public.catalog_skus SET net_weight_g=100 WHERE id=$1",[f.skuId]);
   const published=await graph(db,{productId:f.skuId,skuId:f.skuId,skuCode:f.sku,draftId:randomUUID(),documentId:randomUUID()},null,false,{lifecycle:'active'});
   await insertGraph(db,published);
   return published;
  });
  const facts=value.facts as typeof value.facts & {optionDigest:string};
  const product=value.product as typeof value.product & {definitionDigest:string};
  const acceptance={schemaVersion:2,lines:[{schemaVersion:2,skuId:f.skuId,skuCode:facts.code,
   skuRevisionId:value.skuRevisionId,publicationHead:value.head,typeRef:product.type,
   definitionDigest:product.definitionDigest,optionDigest:facts.optionDigest,netContent:facts.netContent}]};
  const otherReceiptKey=(await env.owner.query<{idempotency_key:string}>('SELECT idempotency_key FROM public.commerce_order_draft_receipts WHERE order_id=$1',[other.id])).rows[0]!.idempotency_key;
  await call(env.runtime,'catalog_attach_order_acceptance',[other.id,acceptance,otherReceiptKey,{[f.sku]:1}]);
  const before=await sourceRows(other), draft=await read(candidate.replacementOrderId);
  const payments=async()=>(await env.owner.query(`SELECT (SELECT count(*) FROM public.commerce_settlement_intents) AS intents,
   (SELECT count(*) FROM public.payment_simulator_attempts) AS attempts`)).rows,paid=await payments();
  await expect(prepare().prepareReplacement(linked)).resolves.toMatchObject({replayed:true});
  await expect(prepare().prepareReplacement({...linked,idempotencyKey:'unrelated-key'})).rejects.toMatchObject({reason:'unavailable'});
  await expect(prepare().prepareReplacement({...candidate,idempotencyKey:`foreign:${other.id}`,replacementOrderId:foreign})).rejects.toMatchObject({reason:'unavailable'});
  await expect(prepare().prepareReplacement(candidate)).rejects.toMatchObject({details:{reason:'catalog_admission_quote_authority_required'}});
  expect(await payments()).toEqual(paid);
  expect(await sourceRows(other)).toEqual(before);
  expect(await read(candidate.replacementOrderId)).toEqual(draft);
  expect(await children(other.id)).toEqual([]);
 });
 it('waits at the catalogue fence before refusing promoted recovery draft money',async()=>{
  const f=await subject('one_time'),before=await sourceRows(f);
  const writes=async()=>(await env.owner.query(`SELECT (SELECT count(*) FROM public.commerce_orders) AS orders,
   (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts,(SELECT count(*) FROM public.commerce_settlement_intents) AS intents,
   (SELECT count(*) FROM public.payment_simulator_attempts) AS attempts,(SELECT count(*) FROM public.outbox_events) AS outbox`)).rows,written=await writes();
  const fence=await env.owner.connect(),buyer=await env.runtime.connect();
  try{
   // The same lock a publication's relation fence takes.
   await fence.query('BEGIN');
   await fence.query(`LOCK TABLE public.catalog_products,public.catalog_skus,public.catalog_sku_identifiers,
    public.catalog_product_document_revisions,public.catalog_attribute_projection IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
   const fencePid=(await fence.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   await buyer.query('BEGIN');await buyer.query("SET LOCAL lock_timeout='20s'; SET LOCAL statement_timeout='30s'");
   const pid=(await buyer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   // Zero payable money passes the adapter schema; the promoted owner refuses it before any base re-entry.
   const pending=createPostgresNativeCheckoutPersistence(buyer).createOrderDraft(
    {idempotencyKey:`checkout-recovery-recreate:${f.id}`,quoteSnapshot:quote(f.sku,'one_time',0)},{clientId:f.client});
   pending.catch(()=>undefined);
   let wait;
   for(let attempt=0;attempt<400&&!wait;attempt++){
    wait=(await env.owner.query(`SELECT mode,pg_blocking_pids($1) AS blockers FROM pg_locks
     WHERE pid=$1 AND NOT granted AND relation='public.catalog_products'::regclass`,[pid])).rows[0];
    if(!wait)await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(wait).toEqual({mode:'ShareLock',blockers:[fencePid]});
   await fence.query('ROLLBACK');
   await expect(pending).rejects.toMatchObject({name:'CommerceOrderDraftUnsupportedMoneyError',reason:'zero_payable_unsupported'});
  }finally{
   await Promise.all([fence.query('ROLLBACK'),buyer.query('ROLLBACK')]);fence.release();buyer.release();
  }
  expect(await writes()).toEqual(written);expect(await sourceRows(f)).toEqual(before);expect(await children(f.id)).toEqual([]);
 });
 it.each(['subscription','one_time'] as const)('starts one %s replacement under competition, replays through native owners and preserves the predecessor',async mode=>{
  const f=await subject(mode),before=await sourceRows(f),live=await lifecycleSubject(env.owner);
  const liveBefore=(await env.owner.query('SELECT to_jsonb(s) AS row FROM public.subscriptions s WHERE id=$1',[live.subscription])).rows;
  const outcomes=await Promise.all([recreate(f),recreate(f)]);
  expect(outcomes[0].id).toBe(outcomes[1].id);expect(outcomes.filter(o=>!o.replayed)).toHaveLength(1);
  const child=(await children(f.id))[0];expect(await children(f.id)).toHaveLength(1);expect(child).toMatchObject({status:'pending_payment',subscription_cycle_id:null});
  expect(await recreate(f)).toMatchObject({id:outcomes[0].id,replayed:true});
  expect(await sourceRows(f)).toEqual(before);expect((await env.owner.query('SELECT to_jsonb(s) AS row FROM public.subscriptions s WHERE id=$1',[live.subscription])).rows).toEqual(liveBefore);
  const activation=(await env.owner.query('SELECT state,subscription_id FROM public.subscription_activations WHERE order_id=$1',[child.id])).rows;
  expect(activation).toEqual(mode==='subscription'?[{state:'provisional',subscription_id:null}]:[]);
  expect((await env.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([{status:'held'}]);
 });
 it('persists, reads back and recovers an adopter 180-day checkout through native ports',async()=>{
  const f=await subject('subscription',10,undefined,180),before=await sourceRows(f);
  expect(f.order.cadenceDays).toBe(180);
  expect(f.order.quoteSnapshot).toMatchObject({quote:{context:{cadenceDays:180}}});
  const attempt=await recreate(f),[child]=await children(f.id);
  expect((await read(child.id)).cadenceDays).toBe(180);
  expect((await env.owner.query('SELECT cadence_days FROM public.subscription_activations WHERE order_id=$1',[child.id])).rows).toEqual([{cadence_days:180}]);
  expect(await recreate(f)).toMatchObject({id:attempt.id,replayed:true});expect(await sourceRows(f)).toEqual(before);
 });
 it('recreates legacy first acquisition with recorded promotion acceptance from the snapshot',async()=>{
  const tokenDigest='a'.repeat(64),f=await subject('subscription',10,undefined,28,{promotionTokenDigest:tokenDigest});
  const before=await sourceRows(f);
  expect(before[0].row).toMatchObject({catalog_acceptance:null,metadata:{catalogAdmissionSubmit:{acceptanceTokenDigest:tokenDigest}}});
  const attempt=await recreate(f),[child]=await children(f.id);
  expect(child).toMatchObject({status:'pending_payment',subscription_cycle_id:null});
  expect(attempt).toMatchObject({orderId:child.id,state:'dispatched',replayed:false});
  expect(await recreate(f)).toMatchObject({id:attempt.id,replayed:true});
  expect(await sourceRows(f)).toEqual(before);
 });
 it.each(['profile','fallback'] as const)('keeps absent recreation buyer facts absent and freezes the %s selection',async source=>{
  const f=await subject('one_time'),profileId=randomUUID(),addressId=randomUUID();
  if(source==='profile'){
   await env.owner.query("INSERT INTO public.customer_orderer_profiles(id,client_id,full_name,email,is_default) VALUES($1,$2,'Saved Buyer','billing@example.invalid',true)",[profileId,f.client]);
   await env.owner.query("INSERT INTO public.customer_saved_addresses(id,client_id,kind,line1,line2,city,postal_code,country,is_default) VALUES($1,$2,'billing','Billing 1','Billing unit','Example','00000','ZZ',true)",[addressId,f.client]);
  }
  const predecessor=await sourceRows(f),attempt=await recreate(f),[child]=await children(f.id);
  const childRows=()=>env.owner.query('SELECT to_jsonb(o) AS row,o.xmin::text FROM public.commerce_orders o WHERE id=$1',[child.id]);
  const prepared=(await childRows()).rows;
  expect(prepared[0].row.metadata).not.toHaveProperty('invoiceBuyerSnapshot');
  expect(await recreate(f)).toMatchObject({id:attempt.id,replayed:true});
  expect((await childRows()).rows).toEqual(prepared);
  const intentId=(await env.owner.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1',[child.id])).rows[0].id;
  const observation=await simulator().recordObservation({attemptId:attempt.id,idempotencyKey:`capture:${child.id}`,outcome:'captured',occurredAt:at()});
  await simulator().ingress.receive({rawBody:new TextEncoder().encode(JSON.stringify({settlementIntentId:intentId,attemptId:attempt.id,observationId:observation.id})),headers:{},receivedAt:at()});
  const store=createPostgresBillingInvoiceStore(env.runtime),buyer=await store.readCapturedBuyer(child.id);
  expect(buyer).toMatchObject(source==='profile'
   ?{name:'Saved Buyer',source:'customer_orderer_profile',ordererProfileId:profileId,billingAddressId:addressId,legacyFallback:false,address:{line1:'Billing 1',line2:'Billing unit'}}
   :{name:'Example Buyer',source:'legacy_shipping_address_fallback',ordererProfileId:null,billingAddressId:null,legacyFallback:true,address:{line1:'Example 1'}});
  const capture={requestKey:`capture-replay:${child.id}`,sourceKind:'paid' as const,sourceId:randomUUID(),orderId:child.id,
   evidence:{settlementIntentId:intentId,amountMinor:100,currency:'XXX'},occurredAt:at()};
  const duty=await store.captureDuty(capture);
  if('kind' in duty)throw Error('replacement capture refused');
  const frozenRows=async()=>({
   duty:(await env.owner.query('SELECT to_jsonb(d) AS row,d.xmin::text FROM public.invoicing_duties d WHERE id=$1',[duty.dutyId])).rows,
   buyer:(await env.owner.query('SELECT to_jsonb(b) AS row,b.xmin::text FROM public.invoicing_buyer_snapshots b WHERE duty_id=$1',[duty.dutyId])).rows,
   receipts:(await env.owner.query('SELECT to_jsonb(r) AS row,r.xmin::text FROM public.invoicing_effect_receipts r WHERE duty_id=$1 ORDER BY receipt_key',[duty.dutyId])).rows,
  });
  const frozen=await frozenRows();
  await env.owner.query("UPDATE public.clients SET first_name='Changed',last_name='Buyer' WHERE id=$1",[f.client]);
  if(source==='profile'){
   await env.owner.query("UPDATE public.customer_orderer_profiles SET full_name='Changed Buyer' WHERE id=$1",[profileId]);
   await env.owner.query("UPDATE public.customer_saved_addresses SET line2='Changed unit' WHERE id=$1",[addressId]);
  }
  expect(await store.captureDuty(capture)).toEqual(duty);
  expect(await store.readCapturedBuyer(child.id)).toEqual(buyer);
  expect(await frozenRows()).toEqual(frozen);
  expect((await childRows()).rows[0].row.metadata).not.toHaveProperty('invoiceBuyerSnapshot');
  expect(await sourceRows(f)).toEqual(predecessor);
 });
 it.each(['top-level','runtime','empty','runtime-empty'] as const)('preserves a recorded %s buyer snapshot exactly without rewriting replay',async location=>{
  const f=await subject('one_time'),snapshot=location==='empty'||location==='runtime-empty'?{}:{name:'Recorded Buyer',email:'recorded@example.invalid',source:'recorded_order',
   address:{line1:'Recorded 1',line2:null,country:'ZZ'},opaque:{values:[null,false,7,'value']}};
  const metadata=location==='runtime'?{runtimeFinalize:{invoiceBuyerSnapshot:snapshot,other:'unchanged'},invoiceBuyerSnapshot:{name:'Older Buyer'}}
   :location==='runtime-empty'?{runtimeFinalize:{invoiceBuyerSnapshot:snapshot}}:{invoiceBuyerSnapshot:snapshot};
  await env.owner.query('UPDATE public.commerce_orders SET metadata=metadata||$2::jsonb WHERE id=$1',[f.id,metadata]);
  f.order=await read(f.id);
  const predecessor=await sourceRows(f),attempt=await recreate(f),[child]=await children(f.id);
  const rows=()=>env.owner.query('SELECT to_jsonb(o) AS row,o.xmin::text FROM public.commerce_orders o WHERE id=$1',[child.id]);
  const before=(await rows()).rows;
  expect(before[0].row.metadata.invoiceBuyerSnapshot).toEqual(snapshot);
  expect(before[0].row).toMatchObject({recovery_root_order_id:f.id,recreated_from_order_id:f.id});
  expect(await recreate(f)).toMatchObject({id:attempt.id,replayed:true});
  expect((await rows()).rows).toEqual(before);
  expect(await sourceRows(f)).toEqual(predecessor);
 });
 it('retains linked replay before fresh checks and never admits a sibling after compensation',async()=>{
  const f=await subject(),id=await replacement(f),key=`checkout-recovery-recreate:${f.id}`;
  expect(await prepare().prepareReplacement({idempotencyKey:key,sourceOrderId:f.id,replacementOrderId:id})).toMatchObject({replayed:false});
  await createPostgresExpiredCheckoutCompensation(lane).cancelUnstartedPromotionOrder({idempotencyKey:key,orderId:id,reason:'synthetic'});
  await env.owner.query("UPDATE public.commerce_orders SET created_at=clock_timestamp()-interval '10 days' WHERE id=$1",[f.id]);
  expect(await prepare().prepareReplacement({idempotencyKey:key,sourceOrderId:f.id,replacementOrderId:id})).toMatchObject({replayed:true});
  const sibling=await replacement(f,`sibling:${f.id}`);
  await expect(prepare().prepareReplacement({idempotencyKey:`sibling:${f.id}`,sourceOrderId:f.id,replacementOrderId:sibling})).rejects.toMatchObject({reason:'unavailable'});
  expect(await children(f.id)).toEqual([{id,status:'cancelled',subscription_cycle_id:null}]);
 });
 it('never reparents an unstarted linked replacement to another identical source',async()=>{
  const a=await subject('one_time'),b=await subject('one_time',10,a),id=await replacement(a),key=`checkout-recovery-recreate:${a.id}`;
  await prepare().prepareReplacement({idempotencyKey:key,sourceOrderId:a.id,replacementOrderId:id});
  const rows=()=>env.owner.query('SELECT to_jsonb(o) AS row,xmin::text AS version FROM public.commerce_orders o WHERE id=ANY($1::uuid[]) ORDER BY id',[[a.id,b.id,id]]);
  const before=(await rows()).rows;
  await expect(prepare().prepareReplacement({idempotencyKey:key,sourceOrderId:b.id,replacementOrderId:id})).rejects.toMatchObject({reason:'unavailable'});
  expect((await rows()).rows).toEqual(before);expect(await children(a.id)).toEqual([{id,status:'pending_payment',subscription_cycle_id:null}]);
  expect(await children(b.id)).toEqual([]);
  expect((await env.owner.query('SELECT recovery_root_order_id,recreated_from_order_id FROM public.commerce_orders WHERE id=$1',[id])).rows)
   .toEqual([{recovery_root_order_id:a.id,recreated_from_order_id:a.id}]);
 });
 it('refuses commercial drift before draft writes and rejects mismatched persisted replacement atomically',async()=>{
  const f=await subject(),before=await sourceRows(f),s=service(f,{unit:101});
  await expect(recreate(f,s)).rejects.toMatchObject({reason:'order_changed'});expect(await children(f.id)).toEqual([]);
  // Preserve total/header money but change an existing fingerprint field.
  const changed=structuredClone(f.frozen);changed.quote.lines[0].tax.legalBasis='Other';changed.quote.context.cadenceDays=29;
  const id=await replacement(f,`drift:${f.id}`,changed);
  await expect(prepare().prepareReplacement({idempotencyKey:`drift:${f.id}`,sourceOrderId:f.id,replacementOrderId:id})).rejects.toMatchObject({reason:'order_changed'});
  expect(await children(f.id)).toEqual([]);expect(await sourceRows(f)).toEqual(before);
 });
 it('reads actual sandbox success before recreation and leaves a paid original paid',async()=>{
  const f=await subject('one_time');
  await env.owner.query("UPDATE public.commerce_orders SET status='pending_payment' WHERE id=$1",[f.id]);
  const observation=await simulator().recordObservation({attemptId:f.attemptId,idempotencyKey:`late:${f.id}`,outcome:'captured',occurredAt:at()});
  await simulator().ingress.receive({rawBody:new TextEncoder().encode(JSON.stringify({settlementIntentId:f.intentId,attemptId:f.attemptId,observationId:observation.id})),headers:{},receivedAt:at()});
  const before=await sourceRows(f),s=service(f);await expect(recreate(f,s)).rejects.toMatchObject({reason:'paid'});
  expect(s.quotePort.createQuote).not.toHaveBeenCalled();expect(await children(f.id)).toEqual([]);expect(await sourceRows(f)).toEqual(before);
  expect((await read(f.id)).status).toBe('paid');
 });
 it.each([false,true])('rechecks source success after committed preparation, with open replacement intent: %s',async openIntent=>{
  const f=await subject('one_time');let paidRows:Awaited<ReturnType<typeof sourceRows>>|undefined;
  const s=service(f,{afterPrepare:async()=>{
   const [child]=await children(f.id);expect(child).toBeDefined();
   if(openIntent)await call(env.runtime,'commerce_open_settlement_intent',[`checkout-recovery-recreate:${f.id}:payment-intent`,child.id,'sandbox',100,'XXX',{},at()]);
   // Model the payable source state in which native late settlement can converge.
   await env.owner.query("UPDATE public.commerce_orders SET status='pending_payment' WHERE id=$1",[f.id]);
   const observation=await simulator().recordObservation({attemptId:f.attemptId,idempotencyKey:`between:${f.id}`,outcome:'captured',occurredAt:at()});
   await simulator().ingress.receive({rawBody:new TextEncoder().encode(JSON.stringify({settlementIntentId:f.intentId,attemptId:f.attemptId,observationId:observation.id})),headers:{},receivedAt:at()});
   paidRows=await sourceRows(f);
  }});
  await expect(recreate(f,s)).rejects.toMatchObject({reason:'paid'});
  const [child]=await children(f.id);expect(child.status).toBe('cancelled');expect((await read(f.id)).status).toBe('paid');
  expect(await sourceRows(f)).toEqual(paidRows);
  expect((await env.owner.query('SELECT status FROM public.commerce_settlement_intents WHERE order_id=$1',[child.id])).rows).toEqual(openIntent?[{status:'failed'}]:[]);
  expect((await env.owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1',[child.id])).rows).toEqual([]);
  expect((await env.owner.query('SELECT id FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([]);
  expect((await env.owner.query('SELECT recreated_from_order_id FROM public.commerce_orders WHERE id=$1',[child.id])).rows).toEqual([{recreated_from_order_id:f.id}]);
 });
 it('compensates a prepared declaration on captured source evidence without changing its terminal predecessor',async()=>{
  const f=await subject(),s=service(f,{afterPrepare:async()=>{
   await simulator().recordObservation({attemptId:f.attemptId,idempotencyKey:`between-terminal:${f.id}`,outcome:'captured',occurredAt:at()});
  }}),before=await sourceRows(f);
  await expect(recreate(f,s)).rejects.toMatchObject({reason:'paid'});
  const [child]=await children(f.id);expect(child.status).toBe('cancelled');expect(await sourceRows(f)).toEqual(before);
  expect((await env.owner.query('SELECT state FROM public.subscription_activations WHERE order_id=$1',[child.id])).rows).toEqual([{state:'compensated'}]);
  expect((await env.owner.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1',[child.id])).rows).toEqual([]);
  expect((await env.owner.query('SELECT id FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([]);
 });
 it('serializes source observations behind first replacement payment admission',async()=>{
  const f=await subject('one_time'),observer=await env.runtime.connect();
  let release!:()=>void,entered!:()=>void,runtimePid=0;
  const gate=new Promise<void>(resolve=>{release=resolve;}),reached=new Promise<void>(resolve=>{entered=resolve;});
  const s=service(f,{beforeReserve:async db=>{runtimePid=Number((await db.query('SELECT pg_backend_pid() AS id')).rows[0].id);entered();await gate;}});
  const starting=recreate(f,s);let observation:Promise<unknown>|undefined;
  try{
   await Promise.race([reached,starting]);const observerPid=(await observer.query('SELECT pg_backend_pid() AS id')).rows[0].id;
   observation=createPostgresSandboxPaymentSimulator(observer,paymentOptions)
    .recordObservation({attemptId:f.attemptId,idempotencyKey:`after-runtime:${f.id}`,outcome:'captured',occurredAt:at()});
   let waiting=false;
   for(let n=0;n<100&&!waiting;n++){
    waiting=(await env.owner.query('SELECT $2::integer=ANY(pg_blocking_pids($1)) AS waiting',[observerPid,runtimePid])).rows[0].waiting;
    if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
   }
   expect(waiting).toBe(true);release();const started=await starting;await observation;
   const [child]=await children(f.id);
   expect((await simulator().readAttempt({settlementIntentId:f.intentId}))?.state).toBe('captured');
   expect((await env.owner.query(`SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1`,[child.id])).rows).toEqual([{id:started.id}]);
   expect((await env.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([{status:'held'}]);
  }finally{release();await starting.catch(()=>undefined);await observation?.catch(()=>undefined);observer.release();}
 });
 it('refuses unknown, missing and mismatched provider evidence, retaining named real-provider refusal',async()=>{
  const f=await subject(),safety=createPostgresSandboxExpiredCheckoutSafety(env.runtime);
  expect(await safety.verifyPriorPayment(f.order)).toBe('safe');
  expect(await safety.verifyPriorPayment({...f.order,totalMinor:101})).toBe('unavailable');
  // Prepared/dispatched is not non-settlement. Fixture resets only for this probe.
  await env.owner.query("UPDATE public.payment_simulator_attempts SET state='dispatched',last_observation_id=NULL WHERE id=$1",[f.attemptId]);
  await expect(recreate(f)).rejects.toMatchObject({reason:'unavailable'});
  await env.owner.query('UPDATE public.payment_simulator_attempts SET last_observation_id=NULL WHERE id=$1',[f.attemptId]);
  await expect(recreate(f)).rejects.toMatchObject({reason:'unavailable'});
  const absent={...f.order,orderId:randomUUID()};expect(await safety.verifyPriorPayment(absent)).toBe('unavailable');
  await env.owner.query("UPDATE public.commerce_settlement_intents SET channel_key='other' WHERE id=$1",[f.intentId]);
  await expect(recreate(f)).rejects.toMatchObject({reason:'unavailable',code:'native_prepared_attempt_store_unsupported'});
  expect(await children(f.id)).toEqual([]);
 });
 it('fences unsupported snapshots and renewal cycles before provider/quote/draft work',async()=>{
  const f=await subject(),s=service(f,{supports:false});expect(await s.validate(f.order)).toBe(false);
  await expect(recreate(f,s)).rejects.toMatchObject({reason:'unavailable'});expect(s.quotePort.createQuote).not.toHaveBeenCalled();
  const renewal=await lifecycleSubject(env.owner);const cycle=(await env.owner.query("INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status)VALUES($1,clock_timestamp(),'planned')RETURNING id",[renewal.subscription])).rows[0].id;const order={...f.order,subscriptionCycleId:cycle} as NativeCheckoutRecoveryOrder;
  await expect(s.recreate({order,clientId:f.client})).rejects.toMatchObject({reason:'unavailable'});
  const id=await replacement(f);await env.owner.query('UPDATE public.commerce_orders SET subscription_cycle_id=$2 WHERE id=$1',[f.id,cycle]);
  await expect(prepare().prepareReplacement({idempotencyKey:`checkout-recovery-recreate:${f.id}`,sourceOrderId:f.id,replacementOrderId:id})).rejects.toMatchObject({reason:'unavailable'});
  expect(await children(f.id)).toEqual([]);
 });
 it('maps stock refusal to order_changed and compensates the retained single replacement',async()=>{
  const f=await subject('subscription',0),before=await sourceRows(f);
  await expect(recreate(f)).rejects.toMatchObject({reason:'order_changed'});
  const [child]=await children(f.id);expect(child).toMatchObject({status:'cancelled',subscription_cycle_id:null});
  expect((await env.owner.query('SELECT state FROM public.subscription_activations WHERE order_id=$1',[child.id])).rows).toEqual([{state:'compensated'}]);
  expect(await sourceRows(f)).toEqual(before);
 });
 it('runs downstream compensation in native owners and keeps lineage after runtime failure',async()=>{
  const f=await subject(),s=service(f,{fail:true});await expect(recreate(f,s)).rejects.toMatchObject({reason:'execution_failed'});
  const [child]=await children(f.id);expect(child.status).toBe('cancelled');
  expect((await env.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([]);
  const {runtimeLane,trace}=tracedRuntime();
  const runtime=createPostgresExpiredCheckoutRuntime(runtimeLane,{stockSourceKey:f.stockSource,reservationLifetimeMs:1800000,channelKey:'sandbox',
   verifyPriorPayment:async(input,db)=>{
    const safety=await createPostgresSandboxExpiredCheckoutSafety(db).verifyPriorPayment(input);
    expect(safety).toBe('safe');return safety;
   },reserveOrderItems:vi.fn(),startPayment:vi.fn()});
  await expect(runtime.startRuntime({idempotencyKey:`checkout-recovery-recreate:${f.id}`,orderDraft:{orderId:child.id},
   source:{...f.order,quoteSnapshot:f.frozen},quoteSnapshot:f.frozen,clientId:f.client})).rejects.toMatchObject({name:'ExpiredCheckoutRecoveryError',reason:'unavailable'});
  expect(trace).toEqual(priorPaymentTrace(f,child.id));
  await expect(recreate(f)).rejects.toMatchObject({reason:'unavailable'});expect(await children(f.id)).toHaveLength(1);
 });
 it('refuses money observed after the safety read, under the writer locks',async()=>{
  const f=await subject(),id=await replacement(f);
  await simulator().recordObservation({attemptId:f.attemptId,idempotencyKey:`late-write:${f.id}`,outcome:'captured',occurredAt:at()});
  await expect(prepare().prepareReplacement({idempotencyKey:`checkout-recovery-recreate:${f.id}`,sourceOrderId:f.id,replacementOrderId:id})).rejects.toMatchObject({reason:'unavailable'});
  expect(await children(f.id)).toEqual([]);
 });
 it('admits one of two distinct replacement drafts under competing writer calls',async()=>{
  const f=await subject(),ids=await Promise.all(['first','second'].map(tag=>replacement(f,`${tag}:${f.id}`)));
  const results=await Promise.allSettled(ids.map((id,n)=>prepare().prepareReplacement({idempotencyKey:`${n===0?'first':'second'}:${f.id}`,sourceOrderId:f.id,replacementOrderId:id})));
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
  expect(await children(f.id)).toHaveLength(1);
 });
 it('checks the recovery window against the clock after a blocking order lock',async()=>{
  const f=await subject(),id=await replacement(f),blocker=await env.owner.connect(),issuer=await env.runtime.connect();
  try{
   await env.owner.query("UPDATE public.commerce_orders SET created_at=clock_timestamp()-interval '10 seconds'+interval '400 milliseconds' WHERE id=$1",[f.id]);
   await blocker.query('BEGIN');await blocker.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE',[f.id]);
   const pid=(await issuer.query('SELECT pg_backend_pid() AS id')).rows[0].id;
   const issue=createPostgresExpiredCheckoutRecoveryPort(issuer,{recoveryWindowMs:10000}).prepareReplacement({idempotencyKey:`checkout-recovery-recreate:${f.id}`,sourceOrderId:f.id,replacementOrderId:id});
   const refusal=expect(issue).rejects.toMatchObject({reason:'unavailable'});
   let waiting=false;
   for(let n=0;n<30&&!waiting;n++){
    waiting=(await env.owner.query("SELECT cardinality(pg_blocking_pids($1))>0 AS waiting",[pid])).rows[0].waiting;
    if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
   }
   expect(waiting).toBe(true);await blocker.query('SELECT pg_sleep(0.6)');await blocker.query('COMMIT');await refusal;
   expect(await children(f.id)).toEqual([]);
  }finally{await blocker.query('ROLLBACK');blocker.release();issuer.release();}
 });
 it('never compensates a dispatched or uncertain replacement payment',async()=>{
  const f=await subject(),started=await recreate(f),[child]=await children(f.id);
  const cleanup=createPostgresExpiredCheckoutCompensation(lane),input={idempotencyKey:`cleanup:${f.id}`,orderId:child.id,reason:'synthetic'};
  await expect(cleanup.cancelAbandonedOrder(input)).resolves.toEqual({cancelled:false});
  expect(await cleanup.cancelUnstartedPromotionOrder(input)).toEqual({cancelled:false});
  await simulator().recordObservation({attemptId:started.id,idempotencyKey:`uncertain:${f.id}`,outcome:'indeterminate',occurredAt:at()});
  await expect(cleanup.cancelAbandonedOrder(input)).resolves.toEqual({cancelled:false});
  expect((await children(f.id))[0].status).toBe('pending_payment');
  expect((await env.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1',[child.id])).rows).toEqual([{status:'held'}]);
 });
 it('denies the created fixed-path writer to untrusted roles',async()=>{
  const signature='public.commerce_prepare_expired_checkout_recovery(text,uuid,uuid,bigint,timestamptz)';
  expect((await env.owner.query('SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure',[signature])).rows).toEqual([{prosecdef:true,proconfig:['search_path=pg_catalog, pg_temp']}]);
  for(const role of ['anon','authenticated']){const db=await env.owner.connect();try{await db.query('BEGIN');await db.query(`SET LOCAL ROLE ${role}`);
   await expect(db.query('SELECT public.commerce_prepare_expired_checkout_recovery($1,$2,$3,1000,clock_timestamp())',[randomUUID(),randomUUID(),randomUUID()])).rejects.toMatchObject({code:'42501'});
  }finally{await db.query('ROLLBACK');db.release();}}
 });
 if (profile==='legacy') it('keeps the runtime checkout entry dark on the shared legacy owner',async()=>{
  await proveRuntimeCheckout(env.owner,env.runtime,'postgres',[],false);
 });
});
