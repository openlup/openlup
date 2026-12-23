import { describe,expect,it,vi } from 'vitest';
import { runOneAutomaticSubscriptionRenewal,runAutomaticSubscriptionRenewals,correlatedLogicalCycle } from '../../src/subscriptions/automaticRenewal.js';
import { effectsFixture } from './renewalEffectsFixture.js';
import { runRenewalBatchRows } from '../../src/subscriptions/automaticRenewalExecution.js';
import { createNativeSubscriptionBinding } from '../../src/subscriptions/nativeSubscriptionBinding.js';

// Characterizes the reference semantic busy rule through the public row result.
it.each(['inventory_admission_busy', 'inventory_lock_unavailable'])('omits recognized %s and continues the serial batch', async reason => {
 const f=effectsFixture(), healthy={...f.due,subscriptionId:'healthy'}, calls:string[]=[];
 const result=await runRenewalBatchRows([f.due,healthy],async row=>{
  calls.push(row.subscriptionId);
  if(row===f.due)throw {details:{code:'55P03',reason}};
  return {subscriptionId:row.subscriptionId,identityKey:'healthy-key',operationId:'healthy-op',status:'succeeded',replayed:false,reason:null};
 },f.deps.policy);
 expect(calls).toEqual([f.due.subscriptionId,'healthy']);
 expect(result).toEqual([{subscriptionId:'healthy',identityKey:'healthy-key',operationId:'healthy-op',status:'succeeded',replayed:false,reason:null}]);
});
it.each([
 null,
 undefined,
 {},
 {details:null},
 {details:{}},
 {details:{code:'55P03'}},
 {details:{reason:'inventory_admission_busy'}},
 {code:'55P03',message:'inventory_admission_busy'},
 {details:{code:'55P03',reason:'unrelated_lock'}},
 {details:{code:'XX000',reason:'inventory_admission_busy'}},
 new Error('inventory_lock_unavailable'),
])('keeps unrelated or unrecognized busy-looking errors visible',async error=>{
 const f=effectsFixture();
 expect(await runRenewalBatchRows([f.due],async()=>{throw error;},f.deps.policy)).toEqual([
  {subscriptionId:f.due.subscriptionId,identityKey:f.op.identityKey,operationId:'',status:'error',replayed:false,reason:'renewal_processing_failed'},
 ]);
});
describe('native renewal effect ordering through the P1 port',()=>{
 it('orders admission, stock, atomic prepare, M07 dispatch, ACK and terminal settlement',async()=>{
  const f=effectsFixture();
  const claimedSnapshot={...f.snapshot,frozenFingerprint:'claimed-fp',orderSnapshot:{...f.snapshot.orderSnapshot,shippingAddressRef:'dest-claimed'}};
  f.op.cycleSnapshot=claimedSnapshot;
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'succeeded'});
  expect(f.trace).toEqual(['snapshot','claim','mandate','admit','reserve','prepare','validate','execute','ack','read','terminal']);
  expect(f.deps.inventory.reserve).toHaveBeenCalledWith(expect.objectContaining({snapshot:claimedSnapshot}));
  expect(f.rail.execute.mock.calls[0]).toEqual([f.deps.policy.executionInput(f.due,f.op,{orderId:'order',settlementIntentId:'intent'})]);
 });
 it('revoked mandate evidence refuses before admission, stock or dispatch even with the same method reference',async()=>{
  const f=effectsFixture();f.deps.store.readMandateEvidence=async()=>({authorized:false,authorizationRef:'method',authorizedAt:f.at});
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'refused',reason:'authorization_evidence_mismatch'});
  expect(f.deps.store.admitDeliveryAlignment).not.toHaveBeenCalled();expect(f.deps.inventory.reserve).not.toHaveBeenCalled();expect(f.rail.execute).not.toHaveBeenCalled();
 });
 it('deferred captured cases never prepare or execute and preserve the durable reference',async()=>{
  const f=effectsFixture();f.deps.store.admitDeliveryAlignment=async()=>({allowed:false,state:'protected',reason:'delivery_alignment_protected',deferred:true,caseRef:'captured'});
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'deferred',caseRef:'captured'});
  expect(f.rail.execute).not.toHaveBeenCalled();expect(f.deps.settlement.prepareRenewal).not.toHaveBeenCalled();
 });
 it('a missing channel refuses fresh work but keeps prepared attempts pending with or without an ACK', async () => {
  for (const reference of [undefined, null, 'ack']) {
   const f = effectsFixture();
   if (reference !== undefined) {
    f.op.state = 'attempt_prepared';
    f.op.externalAttemptRef = reference;
   }
   f.deps.paymentRails = { resolve: () => null };
   expect(await runOneAutomaticSubscriptionRenewal(f.deps, f.due)).toMatchObject({
    status: reference === undefined ? 'refused' : 'awaiting_provider', reason: 'settlement_channel_not_configured',
   });
   expect(f.deps.store.refuseBeforePayment).toHaveBeenCalledTimes(reference === undefined ? 1 : 0);
   expect(f.deps.failureHandoff.handoffFailure).not.toHaveBeenCalled();
   expect(f.deps.settlement.prepareRenewal).not.toHaveBeenCalled();
  }
 });
 it('prepared replay and ACK loss read back without executing again',async()=>{
  const f=effectsFixture();f.op.state='attempt_prepared';
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'succeeded'});
  expect(f.trace).toEqual(['snapshot','claim','find','ack','read','terminal']);expect(f.rail.execute).not.toHaveBeenCalled();
 });
 it('missing ACK and execution timeout remain ambiguous without a failure handoff or redispatch',async()=>{
  const f=effectsFixture();f.op.state='attempt_prepared';f.rail.findExternalAttempt=vi.fn(async()=>null);
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'awaiting_provider'});
  expect(f.rail.execute).not.toHaveBeenCalled();expect(f.deps.failureHandoff.handoffFailure).not.toHaveBeenCalled();
  const t=effectsFixture();t.rail.execute=vi.fn(async()=>{throw Error('timeout');});
  expect(await runOneAutomaticSubscriptionRenewal(t.deps,t.due)).toMatchObject({status:'awaiting_provider'});
  expect(t.deps.settlement.recordTerminalOutcome).not.toHaveBeenCalled();
 });
 it('initial refusal opens rung one before terminal outcome, independently of native counter',async()=>{
  const f=effectsFixture();f.rail.execute=vi.fn(async()=>({status:'requires_action',externalAttemptRef:'ack'}));
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'refused'});
  expect(f.trace.slice(-2)).toEqual(['case','terminal']);
  expect(f.deps.failureHandoff.handoffFailure).toHaveBeenCalledWith(expect.objectContaining({retryAttempt:1,failureClass:'sca_required',nextRetryAt:null}));
  expect(correlatedLogicalCycle(f.snapshot)).toBe(8);
  expect(()=>correlatedLogicalCycle({...f.snapshot,cycle:{status:'ambiguous',logicalCycleNumber:null,nativeRenewalCounter:4,activationCycleId:null,reason:'no evidence'}})).toThrow('correlation_required');
 });
 it('a failed case handoff never silently records a terminal refusal',async()=>{
  const f=effectsFixture();f.rail.execute=vi.fn(async()=>({status:'failed',externalAttemptRef:'ack',failure:{reason:'declined',failureClass:'temporary'}}));
  f.deps.failureHandoff.handoffFailure=async()=>{throw Error('case unavailable');};
  await expect(runOneAutomaticSubscriptionRenewal(f.deps,f.due)).rejects.toThrow('case unavailable');
  expect(f.deps.settlement.recordTerminalOutcome).not.toHaveBeenCalled();
 });
 it.each(['pending','unknown','succeeded','failed'] as const)('bare failed execution uses verified readback (%s)',async status=>{
  const f=effectsFixture();f.rail.execute=vi.fn(async()=>({status:'failed',externalAttemptRef:'ack'}));
  f.evidence.status=status;
  const result=await runOneAutomaticSubscriptionRenewal(f.deps,f.due);
  expect(f.rail.readOutcome).toHaveBeenCalledOnce();
  expect(result.status).toBe(status==='failed'?'refused':status==='succeeded'?'succeeded':'awaiting_provider');
  if(status==='pending'||status==='unknown') {
   expect(f.deps.failureHandoff.handoffFailure).not.toHaveBeenCalled();
   expect(f.deps.settlement.recordTerminalOutcome).not.toHaveBeenCalled();
  }
 });
 it('bare failed execution without an ACK stays ambiguous without a failure handoff',async()=>{
  const f=effectsFixture();f.rail.execute=vi.fn(async()=>({status:'failed',externalAttemptRef:null}));
  expect(await runOneAutomaticSubscriptionRenewal(f.deps,f.due)).toMatchObject({status:'awaiting_provider',reason:'provider_attempt_ack_missing'});
  expect(f.deps.failureHandoff.handoffFailure).not.toHaveBeenCalled();expect(f.rail.readOutcome).not.toHaveBeenCalled();
  expect(f.deps.settlement.recordTerminalOutcome).not.toHaveBeenCalled();
 });
 it('batch errors remain per-row and do not starve the next schedule',async()=>{
  const f=effectsFixture();f.deps.store.listDue=async()=>[f.due,f.due];let n=0;
  const snapshots=f.deps.store.buildCycleSnapshots;f.deps.store.buildCycleSnapshots=async input=>{if(n++===0)throw Error('fixture');return snapshots(input);};
  expect((await runAutomaticSubscriptionRenewals(f.deps)).map(r=>r.status)).toEqual(['error','succeeded']);
 });
 it('bounds concurrent batch execution, preserves input order, isolates errors, and omits 55P03 busy rows',async()=>{
  const f=effectsFixture();
  const rows=['sub-0','sub-1','sub-2','sub-3','sub-4'].map(id=>({...f.due,subscriptionId:id}));
  let inFlight=0,maxInFlight=0;
  const delays=[25,5,20,10,5];
  const results=await runRenewalBatchRows(rows,async row=>{
   const idx=Number(row.subscriptionId.slice(4));
   inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
   await new Promise(resolve=>setTimeout(resolve,delays[idx]));
   inFlight--;
   if(idx===1)throw {details:{code:'55P03',reason:'inventory_admission_busy'}};
   if(idx===3)throw new Error('boom');
   return {subscriptionId:row.subscriptionId,identityKey:`key-${idx}`,operationId:`op-${idx}`,status:'succeeded',replayed:false,reason:null};
  },f.deps.policy,{concurrency:3});
  expect(maxInFlight).toBeGreaterThanOrEqual(2);
  expect(maxInFlight).toBeLessThanOrEqual(3);
  expect(results.map(r=>({id:r.subscriptionId,status:r.status}))).toEqual([
   {id:'sub-0',status:'succeeded'},
   {id:'sub-2',status:'succeeded'},
   {id:'sub-3',status:'error'},
   {id:'sub-4',status:'succeeded'},
  ]);
 });
 it.each([0,-1,1.5,17,Number.NaN])('refuses invalid concurrency %s',async invalid=>{
  const f=effectsFixture();
  await expect(runRenewalBatchRows([f.due],async()=>({subscriptionId:f.due.subscriptionId,identityKey:'k',operationId:'o',status:'succeeded',replayed:false,reason:null}),f.deps.policy,{concurrency:invalid}))
   .rejects.toThrow('subscription_renewal_concurrency_invalid');
 });
 it('createNativeSubscriptionBinding refuses concurrency > 1 on a single PoolClient executor',()=>{
  const f=effectsFixture();
  const unused=async():Promise<never>=>{throw new Error('unused');};
  const base={
   population:'concurrency-guard',
   executor:{query:async()=>({rows:[]}),release:()=>{}},
   withTransaction:async <T,>(work:(db:{query:()=>Promise<{rows:Record<string,unknown>[]}>})=>Promise<T>)=>work({query:async()=>({rows:[]})}),
   withRunLease:async <T,>(_population:string,work:()=>Promise<T>)=>work(),
   codec:{due:()=>f.due,freeze:()=>f.snapshot,encode:()=>({}),decode:()=>f.snapshot,readback:()=>f.op,identity:()=>f.op.identityKey,fingerprint:()=>f.op.operationFingerprint},
   settlement:()=>f.deps.settlement,
   inventory:f.deps.inventory,
   paymentRails:f.deps.paymentRails,
   policy:f.deps.policy,
   retry:{readFrozenMandate:unused,retryInput:()=>{throw new Error('unused');},payments:{execute:unused,readOutcome:unused},recoveredTemplate:'recovered'},
   failureTemplate:'failed',
   recoveryPath:'/recover',
   workerId:'guard-worker',
   now:()=>f.at,
   catalogue:{version:'test',migration:'test'},
   readiness:async()=>({state:'ready' as const,candidate:{artifact:'test',configuration:'test',environment:'disposable' as const,database:'test',schema:'complete' as const},loadedPackages:[],issues:[]}),
  };
  expect(()=>createNativeSubscriptionBinding({...base,concurrency:1})).not.toThrow();
  expect(()=>createNativeSubscriptionBinding({...base,concurrency:2})).toThrow('subscription_renewal_concurrency_requires_pool');
  expect(()=>createNativeSubscriptionBinding({...base,concurrency:17})).toThrow('subscription_renewal_concurrency_invalid');
 });
 it('enforces taxDeferralCapMs across unavailable, pre-claim expired, and post-claim expired dynamic tax paths',async()=>{
  const scheduledAt='2024-01-10T10:00:00.000Z';
  const occurredAt='2024-01-10T12:00:00.000Z';
  const makeNetFixed=(mode:'unavailable'|'pre-claim-expired'|'post-claim-expired',capMs?:number)=>{
   const f=effectsFixture();
   f.due.scheduledAt=scheduledAt;
   f.due.scheduledInstant=Date.parse(scheduledAt);
   f.snapshot.pricingSnapshot={currency:'XXX',pricingMode:'net_fixed',totalAmountMinor:100,shippingAmountMinor:0,agreementPolicy:'lock_until_edit',proration:'none'};
   f.deps.store.readRenewal=async()=>null;
   if(mode==='post-claim-expired'){
    f.op.cycleSnapshot={...f.snapshot,pricingSnapshot:{...f.snapshot.pricingSnapshot,taxAmountMinor:15,taxCalculationRef:'ref-1',taxCalculationExpiresAt:'2024-01-10T11:00:00.000Z',taxEvidenceDigest:'e'.repeat(64)}};
   }
   f.deps.withTax=(snap,tax)=>({...snap,pricingSnapshot:{...snap.pricingSnapshot,taxAmountMinor:tax.taxAmountMinor,taxCalculationRef:tax.taxCalculationRef,taxCalculationExpiresAt:tax.taxCalculationExpiresAt,taxEvidenceDigest:tax.taxEvidenceDigest}});
   f.deps.dynamicTax={quote:async()=>{
    if(mode==='unavailable')return {kind:'unavailable',reason:'provider_down'};
    return {kind:'quoted',tax:{taxAmountMinor:15,taxCalculationRef:'ref-2',taxCalculationExpiresAt:mode==='pre-claim-expired'?'2024-01-10T11:00:00.000Z':'2024-01-10T13:00:00.000Z',taxEvidenceDigest:'e'.repeat(64)}};
   }};
   if(capMs!==undefined)f.deps.taxDeferralCapMs=capMs;
   return f;
  };
  for(const mode of ['unavailable','pre-claim-expired','post-claim-expired'] as const){
   const defaultCap=makeNetFixed(mode);
   expect(await runOneAutomaticSubscriptionRenewal(defaultCap.deps,defaultCap.due,occurredAt)).toMatchObject({status:'deferred'});
   const tightCap=makeNetFixed(mode,60*60*1000);
   expect(await runOneAutomaticSubscriptionRenewal(tightCap.deps,tightCap.due,occurredAt)).toMatchObject({status:'refused',reason:'tax_deferral_cap_exceeded'});
  }
 });
});
