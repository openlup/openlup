import {expect,it,vi} from 'vitest';
import {createCustomerBillingProfileSchemas,createCustomerBillingProfilesHandler,createPostgresCustomerBillingProfilePort} from '@openlup/platform/account-support';
import type {CustomerBillingProfilePort} from '@openlup/platform/account-support/contracts';
import {bffResponder} from '../../../server/_lib/bff/response.js';
const tax={normalizeTaxId:(s:string)=>s.replace(/\D/g,''),isValidTaxId:()=>true};
const input={idempotencyKey:'billing-request',fullName:' A ',email:'BUYER@example.invalid'};
it('keeps fixed validation limits even with a permissive adopter tax callback',()=>{
  const s=createCustomerBillingProfileSchemas(tax);
  expect(s.input.parse(input)).toMatchObject({fullName:'A',email:'buyer@example.invalid'});
  for(const data of[{...input,label:'x'.repeat(121)},{...input,fullName:''},{...input,phone:'x'.repeat(65)},{...input,companyVerificationLevel:'unknown'},{...input,companyIdentitySource:'x'.repeat(121)},{...input,companyIdentityEvidenceHash:'x'.repeat(161)},{...input,extra:true}])expect(s.input.safeParse(data).success).toBe(false);
  expect(s.input.parse({...input,taxId:'letters'}).taxId).toBeNull();
  expect(s.input.parse(input)).not.toHaveProperty('taxId');
});
it('delegates tax normalization and validation to custom non-Polish policies',()=>{
  const nonPolishPolicy={
    normalizeTaxId:(s:string)=>s.trim().toUpperCase().replace(/[\s-]+/g,'')||null,
    isValidTaxId:(s:string)=>/^DE\d{9}$/.test(s),
  };
  const nonPolish=createCustomerBillingProfileSchemas(nonPolishPolicy);
  expect(nonPolish.input.parse({...input,taxId:' de 123-456-789 '}).taxId).toBe('DE123456789');
  expect(nonPolish.input.safeParse({...input,taxId:'123'}).success).toBe(false);
  expect(nonPolish.input.safeParse({...input,taxId:'FR123456789'}).success).toBe(false);
});
function response(){const res={status:vi.fn(),json:vi.fn(),setHeader:vi.fn()};res.status.mockReturnValue(res);res.json.mockReturnValue(res);return res;}
it('binds authenticated CRUD and preserves malformed, unlinked, invalid-response and upstream refusals',async()=>{const result={contractVersion:'customer.billing.v1' as const,ordererProfiles:[]};const port:CustomerBillingProfilePort={listBillingProfiles:vi.fn(async()=>result),upsertBillingProfile:vi.fn(async()=>result),deleteBillingProfile:vi.fn(async()=>result)};let allowed=true;const handler=createCustomerBillingProfilesHandler({port,tax,authenticate:async()=>allowed?{ok:true as const,userId:'session'}:{ok:false as const,code:'UNAUTHORIZED' as const,message:'Denied'},messages:{authentication:'Authentication failed',invalid:'Invalid',unlinked:'Unlinked',failed:'Unavailable',invalidResponse:'Invalid response'}},bffResponder);for(const method of ['GET','POST','PATCH','DELETE']){const res=response();await handler({method,body:method==='DELETE'?{idempotencyKey:'billing-delete',profileId:'e5000000-0000-4000-8000-000000000001'}:input},res as never);expect(res.status).toHaveBeenCalledWith(200);}expect(port.upsertBillingProfile).toHaveBeenCalledWith('session',expect.objectContaining({fullName:'A'}));const invalid=response();await handler({method:'POST',body:{}},invalid as never);expect(invalid.status).toHaveBeenCalledWith(400);expect(invalid.json.mock.calls[0][0].error.details).toHaveProperty('fieldErrors');allowed=false;const denied=response();await handler({method:'GET'},denied as never);expect(denied.status).toHaveBeenCalledWith(401);allowed=true;vi.mocked(port.listBillingProfiles).mockResolvedValueOnce(null).mockResolvedValueOnce({contractVersion:'wrong'} as never).mockRejectedValueOnce(Error('database failed'));for(const code of [403,502,503]){const res=response();await handler({method:'GET'},res as never);expect(res.status).toHaveBeenCalledWith(code);}const unsupported=response();await handler({method:'PUT'},unsupported as never);expect(unsupported.status).toHaveBeenCalledWith(405);});

it('strips self-asserted verification assertions in the billing profile handler',async()=>{
  const result={contractVersion:'customer.billing.v1' as const,ordererProfiles:[]};
  const port:CustomerBillingProfilePort={listBillingProfiles:vi.fn(async()=>result),upsertBillingProfile:vi.fn(async()=>result),deleteBillingProfile:vi.fn(async()=>result)};
  const handler=createCustomerBillingProfilesHandler({port,tax,authenticate:async()=>({ok:true as const,userId:'session'}),messages:{authentication:'Authentication failed',invalid:'Invalid',unlinked:'Unlinked',failed:'Unavailable',invalidResponse:'Invalid response'}},bffResponder);
  const spoofedRes=response();
  await handler({method:'POST',body:{...input,companyVerificationLevel:'registry_verified',companyIdentitySource:'spoofed-registry',companyIdentityEvidenceHash:'sha256:spoofed'}},spoofedRes as never);
  expect(spoofedRes.status).toHaveBeenCalledWith(200);
  expect(port.upsertBillingProfile).toHaveBeenCalledWith('session',expect.objectContaining({companyVerificationLevel:'manual_unverified',companyIdentitySource:null,companyIdentityEvidenceHash:null}));
});

it('coerces self-asserted verification in upsertBillingProfile',async()=>{
  const principal='e5000000-0000-4000-8000-000000000001';
  const client='e5000000-0000-4000-8000-000000000002';
  const now='2024-11-11T00:00:00.000Z';
  const calls:Array<{sql:string;values?:unknown[]}>=[];
  const db={
    async query(sql:string,values?:unknown[]){
      calls.push({sql,values});
      if(sql.includes('customer_billing_profiles_read'))return{rows:[{value:[]}]};
      if(sql.includes('customer_billing_profiles_clear_defaults'))return{rows:[{value:true}]};
      if(sql.includes('customer_billing_profile_write'))return{rows:[{value:'e5000000-0000-4000-8000-000000000003'}]};
      if(sql.includes('customer_account_event_append'))return{rows:[{value:'e5000000-0000-4000-8000-000000000004'}]};
      return{rows:[]};
    },
  };
  const port=createPostgresCustomerBillingProfilePort(db,{principalId:principal,clientId:client},{tax,now:()=>now});

  await port.upsertBillingProfile(principal,{
    ...input,
    isDefault:true,
    companyVerificationLevel:'registry_verified',
    companyIdentitySource:'client-forged',
    companyIdentityEvidenceHash:'sha256:forged',
  });
  const writeCall=calls.find(c=>c.sql.includes('customer_billing_profile_write'));
  expect(writeCall?.values?.[3]).toMatchObject({
    companyVerificationLevel:'manual_unverified',
    companyIdentitySource:null,
    companyIdentityEvidenceHash:null,
  });
});

it('uses configured tax validation codes without forwarding exception text',()=>{
  for(const policy of [
    {...tax,normalizeTaxId:()=>{throw new Error('private');}},
    {...tax,normalizeTaxId:()=>'a'.repeat(65)},
    {...tax,isValidTaxId:()=>false},
    {...tax,isValidTaxId:()=>{throw new Error('private');}},
  ]){
    for(const code of [undefined,'invoice.tax.invalid']){
      const schema=createCustomerBillingProfileSchemas({...policy,errorCodes:{invalidTaxId:code}}).input;
      const parsed=schema.safeParse({...input,taxId:'123'});
      expect(parsed.success).toBe(false);
      if(!parsed.success) expect(parsed.error.flatten().fieldErrors.taxId).toEqual([code ?? 'billing_tax_identifier_invalid']);
    }
  }
});

it('rejects every client verification field by presence before self-service writes when configured',async()=>{
  const strict={...tax,rejectClientVerification:true,errorCodes:{clientVerification:'invoice.verification.read_only'}};
  const port:CustomerBillingProfilePort={listBillingProfiles:vi.fn(),upsertBillingProfile:vi.fn(),deleteBillingProfile:vi.fn()};
  const handler=createCustomerBillingProfilesHandler({port,tax:strict,authenticate:async()=>({ok:true as const,userId:'session'}),
    messages:{authentication:'Denied',invalid:'Invalid',unlinked:'Unlinked',failed:'Unavailable',invalidResponse:'Invalid response'}},bffResponder);
  for(const field of ['companyVerificationLevel','companyIdentitySource','companyIdentityEvidenceHash']){
    for(const value of [undefined,null,field==='companyVerificationLevel'?'manual_unverified':'client']){
      const res=response();
      await handler({method:'PATCH',body:{...input,[field]:value}},res as never);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].error.details.fieldErrors[field]).toEqual(['invoice.verification.read_only']);
    }
  }
  expect(port.upsertBillingProfile).not.toHaveBeenCalled();
  expect(createCustomerBillingProfileSchemas(strict).input.parse(input)).toEqual(createCustomerBillingProfileSchemas(tax).input.parse(input));
});

it('refuses client verification in the direct port before even reading or clearing defaults',async()=>{
  const principalId='e5000000-0000-4000-8000-000000000001',clientId='e5000000-0000-4000-8000-000000000002';
  const query=vi.fn();
  const port=createPostgresCustomerBillingProfilePort({query},{principalId,clientId},{
    tax:{...tax,rejectClientVerification:true},now:()=>new Date(0).toISOString(),
  });
  await expect(port.upsertBillingProfile(principalId,{...input,isDefault:true,companyVerificationLevel:'registry_verified'}))
    .rejects.toThrow('billing_verification_fields_forbidden');
  expect(query).not.toHaveBeenCalled();
});
