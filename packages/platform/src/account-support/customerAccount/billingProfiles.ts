import { z } from 'zod';
import type { CustomerBillingProfilePort,CustomerBillingProfileInput,CustomerBillingProfileDelete,CustomerBillingProfilesResponse } from '../contracts/billing.js';
import type { CustomerAccountMutationHandlerRequest,CustomerAccountMutationHandlerResponder } from './accountMutationHandlers.js';
export interface BillingProfileTaxPolicy {
 normalizeTaxId(value: string): string | null;
 isValidTaxId(value: string): boolean;
 /** Reject the presence of client verification fields on writes, including explicit nulls. */
 rejectClientVerification?: boolean;
 /** Static messages for custom validation issues, suitable for translation keys. */
 errorCodes?: Readonly<{ invalidTaxId?: string; clientVerification?: string }>;
}
function sanitizeBillingProfileVerification(input: CustomerBillingProfileInput): CustomerBillingProfileInput {
 const hasTrustedAssertion = input.companyVerificationLevel === 'registry_verified'
  || input.companyVerificationLevel === 'provider_verified'
  || input.companyIdentitySource != null
  || input.companyIdentityEvidenceHash != null;
 if (!hasTrustedAssertion) return input;
 return {
  ...input,
  companyVerificationLevel: 'manual_unverified',
  companyIdentitySource: null,
  companyIdentityEvidenceHash: null,
 };
}

export function createCustomerBillingProfileSchemas(policy: BillingProfileTaxPolicy) {
 if (typeof policy.normalizeTaxId !== 'function' || typeof policy.isValidTaxId !== 'function') throw new Error('billing_tax_policy_invalid');
 const invalidTaxId = policy.errorCodes?.invalidTaxId ?? 'billing_tax_identifier_invalid';
 const clientVerification = policy.errorCodes?.clientVerification ?? 'billing_verification_fields_forbidden';
 const key = z.string().trim().min(8).max(180);
 const tax = z.string().trim().max(64).nullable().optional().transform((value,ctx) => {
  if (value === undefined) return undefined;
  if (!value) return null;
  let normalized: string | null;
  try { normalized = policy.normalizeTaxId(value); }
  catch { ctx.addIssue({ code: 'custom',message: invalidTaxId });return z.NEVER; }
  if (normalized === null || normalized === '') return null;
  if (typeof normalized !== 'string' || normalized.length > 64) {
   ctx.addIssue({ code: 'custom',message: invalidTaxId });
   return z.NEVER;
  }
  let valid = false;
  try { valid = policy.isValidTaxId(normalized) === true; }
  catch { valid = false; }
  if (!valid) {
   ctx.addIssue({ code: 'custom',message: invalidTaxId });
   return z.NEVER;
  }
  return normalized;
 });
 const fields = z.object({ idempotencyKey: key,profileId: z.guid().optional(),label: z.string().trim().max(120).nullable().optional(),fullName: z.string().trim().min(1).max(200),email: z.string().trim().toLowerCase().email().max(320),phone: z.string().trim().max(64).nullable().optional(),companyName: z.string().trim().max(200).nullable().optional(),taxId: tax,companyVerificationLevel: z.enum(['registry_verified','provider_verified','manual_unverified','invalid']).nullable().optional(),companyIdentitySource: z.string().trim().max(120).nullable().optional(),companyIdentityEvidenceHash: z.string().trim().max(160).nullable().optional(),isDefault: z.boolean().optional() }).strict();
 const input = policy.rejectClientVerification === true ? fields.superRefine((data,ctx) => {
  for (const field of ['companyVerificationLevel','companyIdentitySource','companyIdentityEvidenceHash'] as const) {
   if (Object.hasOwn(data,field)) ctx.addIssue({ code: 'custom',path: [field],message: clientVerification });
  }
 }) : fields;
 const profile = z.object({profileId:z.guid(),label:z.string().nullable(),fullName:z.string(),email:z.string().email(),phone:z.string().nullable(),companyName:z.string().nullable(),taxId:z.string().nullable(),companyVerificationLevel:z.enum(['registry_verified','provider_verified','manual_unverified','invalid']).nullable().optional(),companyIdentitySource:z.string().nullable().optional(),companyIdentityEvidenceHash:z.string().nullable().optional(),isDefault:z.boolean(),createdAt:z.iso.datetime({offset:true}),updatedAt:z.iso.datetime({offset:true})}).strict();
 const response = z.object({contractVersion:z.literal('customer.billing.v1'),ordererProfiles:z.array(profile)}).strict();
 return { input,response,remove: z.object({ idempotencyKey: key,profileId: z.guid() }).strict() };
}
/** An explicitly selected, authenticated principal/client pair; every RPC rechecks ownership. */
export function createPostgresCustomerBillingProfilePort(db: { query(sql: string,values?: unknown[]): Promise<{ rows: Record<string,unknown>[] }> },scope: { principalId: string; clientId: string },options: { tax: BillingProfileTaxPolicy; now(): string }): CustomerBillingProfilePort {
 z.guid().parse(scope.principalId);z.guid().parse(scope.clientId);const schemas = createCustomerBillingProfileSchemas(options.tax);
 const verify = (id: string) => { if (id.toLowerCase() !== scope.principalId.toLowerCase()) throw new Error('customer_billing_scope_mismatch'); };
 const call = async (name: string,args: unknown[] = []) => (await db.query(`SELECT public.${name}(${[scope.principalId,scope.clientId,...args].map((_,i)=>`$${i+1}`).join(',')}) AS value`,[scope.principalId,scope.clientId,...args])).rows[0]?.value;
 const book = async (): Promise<CustomerBillingProfilesResponse | null> => { const rows = await call('customer_billing_profiles_read');if (rows == null) return null;if (!Array.isArray(rows)) throw new Error('customer_billing_response_invalid');return { contractVersion: 'customer.billing.v1',ordererProfiles: rows.map((r: Record<string,unknown>) => ({ profileId: String(r.id),label: r.label as string|null,fullName: String(r.full_name),email: String(r.email),phone: r.phone as string|null,companyName: r.company_name as string|null,taxId: r.tax_id as string|null,companyVerificationLevel: r.company_verification_level as 'registry_verified'|'provider_verified'|'manual_unverified'|'invalid'|null,companyIdentitySource: r.company_identity_source as string|null,companyIdentityEvidenceHash: r.company_identity_evidence_hash as string|null,isDefault: Boolean(r.is_default),createdAt: String(r.created_at),updatedAt: String(r.updated_at) })) }; };
 const append = async (action: string,entity: string|null,input: unknown) => { const value = (await db.query('SELECT public.customer_account_event_append($1,$2,$3,$4,$5,$6,$7) AS value',[scope.principalId,scope.clientId,`customer.billing_profile_${action}`,'customer_orderer_profile',entity,input,options.now()])).rows[0]?.value;if (typeof value !== 'string') throw new Error('customer_billing_event_append_failed'); };
 return { async listBillingProfiles(id) { verify(id);return book(); },async upsertBillingProfile(id,input: CustomerBillingProfileInput) { verify(id);const value = sanitizeBillingProfileVerification(schemas.input.parse(input));if (!await book()) return null;if (value.isDefault && await call('customer_billing_profiles_clear_defaults',[options.now()]) !== true) return null;const result = await call('customer_billing_profile_write',[value.profileId ?? null,value,options.now()]);if (!result) return null;await append('upserted',value.profileId ?? null,value);return book(); },async deleteBillingProfile(id,input: CustomerBillingProfileDelete) { verify(id);const value = schemas.remove.parse(input);if (!await book()) return null;if (await call('customer_billing_profile_delete',[value.profileId]) !== true) return null;await append('deleted',value.profileId,value);return book(); } };
}
export function createCustomerBillingProfilesHandler<Request extends CustomerAccountMutationHandlerRequest,Response>(options: { port: CustomerBillingProfilePort; tax: BillingProfileTaxPolicy; authenticate(req: Request): Promise<{ok:true;userId:string}|{ok:false;code:'UNAUTHORIZED'|'FORBIDDEN';message:string}>;messages:{authentication:string;invalid:string;unlinked:string;failed:string;invalidResponse:string} },responder: CustomerAccountMutationHandlerResponder<Response>) {
 const schemas = createCustomerBillingProfileSchemas(options.tax);
 return async (req: Request,res: Response): Promise<void> => {
  if (!['GET','POST','PATCH','DELETE'].includes(req.method ?? '')) { responder.sendMethodNotAllowed(res,['GET','POST','PATCH','DELETE']);return; }
  let auth: Awaited<ReturnType<typeof options.authenticate>>;try { auth = await options.authenticate(req); } catch { responder.sendBffError(res,'UPSTREAM_UNAVAILABLE',options.messages.authentication);return; }
  if (!auth.ok) { responder.sendBffError(res,auth.code,auth.message);return; }
  try { let result: CustomerBillingProfilesResponse|null;
   if (req.method === 'GET') result = await options.port.listBillingProfiles(auth.userId);
   else if (req.method === 'DELETE') { const input = schemas.remove.safeParse(req.body);if (!input.success) { responder.sendBffError(res,'BAD_REQUEST',options.messages.invalid,{details:input.error.flatten()});return; }result = await options.port.deleteBillingProfile(auth.userId,input.data); }
   else { const input = schemas.input.safeParse(req.body);if (!input.success) { responder.sendBffError(res,'BAD_REQUEST',options.messages.invalid,{details:input.error.flatten()});return; }result = await options.port.upsertBillingProfile(auth.userId,sanitizeBillingProfileVerification(input.data)); }
   if (!result) responder.sendBffError(res,'FORBIDDEN',options.messages.unlinked);else if (!schemas.response.safeParse(result).success) responder.sendBffError(res,'INVALID_RESPONSE',options.messages.invalidResponse);else responder.sendBffSuccess(res,result);
  } catch { responder.sendBffError(res,'UPSTREAM_UNAVAILABLE',options.messages.failed); }
 };
}
