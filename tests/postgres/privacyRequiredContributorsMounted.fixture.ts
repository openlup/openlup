import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { createSchemaProbe } from "@openlup/core/readiness";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog";
import type { PgQueryExecutor } from "@openlup/platform/data";
import type { HttpRequest, HttpResponse } from "@openlup/platform/http";
import * as identity from "@openlup/platform/identity";
import type { ErasureReceipt, PrivacyEraseRequest, PrivacyExport } from "@openlup/platform/identity/contracts";
import { nativePrivacyContributors } from "../../server/runtime/auth/privacyBinding.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { buildIdentityReferenceRuntime } from "../identity/acceptance.conformance.js";
import type { AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { utc } from "./nativeRenewalOccurrence.fixture.js";
import {
  args,
  occurrence,
  occurrenceCatalogue,
  occurrenceForwardPath,
  rootFixture,
  sliceOccurrencePlan,
  writer,
} from "./nativeRenewalOccurrenceWriter.fixture.js";
import { disposition as orderDraftReceiptDisposition } from "./orderDraftReceiptsV2.fixture.js";
import { transaction } from "./orderMoneyV2Storage.fixture.js";
import { call, type Db } from "./subscriptionNativeFixture.js";

const missingOwner = "customer-saved-addresses";
const unavailableCode = "PRIVACY_ASSESSMENT_UNAVAILABLE";
const ingresses = ["public", "private", "direct", "package", "retry", "job"] as const;
type Ingress = typeof ingresses[number];
type Operation = "export" | "erase";
type Wire = { status: number; body: {
  ok: boolean; data?: ErasureReceipt; error?: { code: string; details?: Record<string, unknown> };
}; cache?: string };
type Observation = { status: number; outcome?: string; privacyCode?: unknown };
type Runtime = typeof import("../../server/runtime/auth/referenceIdentity.js")
  & typeof import("../../server/runtime/auth/referenceIdentityPolicy.js")
  & typeof import("../../server/runtime/bffDispatch.js")
  & Pick<typeof import("../../server/runtime/auth/privacyBinding.js"), "composeNativePrivacy" | "nativePrivacyContributors">
  & Pick<typeof import("../../server/runtime/auth/subscriptionsPrivacyContributor.js"), "verifyMissingSubscriptionsPrivacySubject">
  & Pick<typeof identity, "createPostgresPrivacyUnitOfWork" | "createPrivacyOperations" | "createPostgresPrivacyStore" | "createPrivacyExportHandler" | "createPrivacyEraseHandler" | "PrivacyRefusal">;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const unit = (pool: Pool) => identity.createPostgresPrivacyUnitOfWork(
  { connectionString: "postgresql://unused.invalid/fixture" }, { poolFactory: () => pool },
);
const route = (operation: Operation) => `/api/bff/admin/identity/privacy/${operation}`;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
let runtime: Runtime, artifact: string, scratch: string;
let packages: Awaited<ReturnType<typeof buildIdentityReferenceRuntime>>;
const artifactDigest = () => hash(readFileSync(artifact));

async function seed(db: AccountMutationsStore, uncarried?: true) {
  const actor = { principalId: randomUUID() };
  const subject = { kind: "contact" as const, contactId: randomUUID() };
  const fresh = ingresses.map(() => ({ kind: "contact" as const, contactId: randomUUID() }));
  const erasureId = randomUUID();
  const input = { subject, idempotencyKey: randomUUID() };
  const registry = nativePrivacyContributors(identity.createPostgresPrivacyStore());
  expect(registry.map(owner => owner.id).sort()).toEqual(await identity.readRequiredPrivacyContributorIds(db.runtime));
  const versions = Object.fromEntries(registry.filter(owner => owner.id !== missingOwner).map(owner => [owner.id, owner.version]));
  await db.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'admin@example.invalid')", [actor.principalId]);
  await db.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [actor.principalId]);
  await db.owner.query("INSERT INTO public.clients(id,email) VALUES ($1,'prior@example.invalid')", [subject.contactId]);
  await db.owner.query("INSERT INTO public.clients(id,email) SELECT id,id::text||'@example.invalid' FROM unnest($1::uuid[]) AS id",
    [fresh.map(entry => entry.contactId)]);
  await db.owner.query(`INSERT INTO public.customer_saved_addresses(client_id,kind,line1,city,postal_code)
    VALUES ($1,'shipping','Fixture Street','Fixture Town','00000')`, [subject.contactId]);
  await db.owner.query(`INSERT INTO public.identity_privacy_erasures
    (erasure_id,idempotency_key,client_id,actor_principal_id,contract_version,contributor_versions,dispositions,retained_obligations,completed_at)
    VALUES ($1,$2,$3,$4,'identity.erasure.v1',$5,$6,'[]',now())`,
  [erasureId, input.idempotencyKey, subject.contactId, actor.principalId, versions, JSON.stringify([orderDraftReceiptDisposition])]);
  if (uncarried) {
    // An installed nonempty relation outside connected capture's carried set.
    const ref = { key: "fixture:repeat", version: 1 };
    const declaration = { ...ref, allowedCadences: [{ schemaVersion: 1, kind: "fixed_days", days: 28 }],
      policyRef: { key: "fixture:policy", version: 1 }, policyDigest: hash("fixture policy") };
    const bytes = canonicalCatalogDraftJson(declaration);
    const manifest = canonicalCatalogDraftJson({ id: "fixture:pack", version: 1, namespace: "fixture", openlupRange: "1.x",
      capabilities: {}, types: [], taxClasses: [], subscriptionProfiles: [ref],
      subscriptionProfileDefinitions: [{ ...declaration, profileDigest: hash(bytes) }] });
    await db.owner.query("SELECT public.catalog_definition_install('fixture:pack',1,$1)", [
      { manifest, types: [], taxClasses: [], profileDeclarationBytes: [bytes] },
    ]);
  }
  return { actor, input, erasureId, fresh };
}
type Seed = Awaited<ReturnType<typeof seed>>;

async function state(owner: Pool) {
  // Compare stored bytes in a single read without involving the serving handlers.
  return (await owner.query(`SELECT
    ARRAY(SELECT to_jsonb(t)::text FROM public.clients t ORDER BY id) AS clients,
    ARRAY(SELECT to_jsonb(t)::text FROM public.customer_saved_addresses t ORDER BY client_id) AS addresses,
    ARRAY(SELECT to_jsonb(t)::text FROM public.identity_privacy_erasures t ORDER BY erasure_id) AS receipts,
    ARRAY(SELECT to_jsonb(t)::text FROM public.identity_privacy_erasure_reconciliations t ORDER BY erasure_id,contributor_id) AS approvals,
    ARRAY(SELECT to_jsonb(t)::text FROM public.catalog_subscription_profile_receipts t ORDER BY profile_key,profile_version) AS uncarried`)).rows[0];
}

const databaseName = async (pool: Pool) =>
  (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;

function operations(db: AccountMutationsStore, fault?: "owner" | "reader", afterDeclaration?: (executor: PgQueryExecutor) => Promise<void>,
  lane = unit(db.runtime), store = runtime.createPostgresPrivacyStore()) {
  if (!fault && !afterDeclaration) return runtime.composeNativePrivacy({ store, unitOfWork: lane }).operations;
  const owners = runtime.nativePrivacyContributors(store);
  const read = store.readRequiredContributorIds.bind(store);
  if (fault === "reader" || afterDeclaration) store.readRequiredContributorIds = async executor => {
    if (fault === "reader") await executor.query("SELECT public.fixture_unavailable_reader()");
    const required = await read(executor);
    await afterDeclaration?.(executor);
    return required;
  };
  const registry = identity.createPersonalDataContributorRegistry(
    owners.filter(owner => fault !== "owner" || owner.id !== missingOwner), { requiredContributorIds: [] },
  );
  return runtime.createPrivacyOperations<PgQueryExecutor>({ store, registry, unitOfWork: lane,
    verifyMissingSubject: runtime.verifyMissingSubscriptionsPrivacySubject, now: () => new Date(), randomId: randomUUID });
}

function mounts(db: AccountMutationsStore, actor: Seed["actor"], privacy = operations(db), host = runtime) {
  const origin = "http://127.0.0.1:8080";
  const authorize = async () => ({ ...actor, ok: true as const, role: "admin" as const, isMachineActor: false as const });
  const env = { PLATFORM_BUNDLE: "node-postgres" };
  const composed = host.createReferenceIdentity({
    bundle: "node-postgres", migrationIdentity: db.inventory, env,
    ports: { privacy, operatorAuthorization: { authorize }, emailTrustPolicy: identity.createVerifierResultOnlyEmailTrustPolicy(),
      customerSession: { verifyAccessToken: vi.fn() }, customerProfile: { getCustomerMe: vi.fn() },
      operatorActions: { inviteAdminUser: vi.fn(), removeAdminUser: vi.fn() }, delivery: { deliver: vi.fn() } },
    createRoutes: () => (["export", "erase"] as const).map(operation => ({
      route: route(operation), pattern: new RegExp(`^${route(operation)}$`), params: [],
      availability: "direct-postgres", handler: () => { throw new Error("Guarded reference handler required"); },
    })),
  });
  const dispatch = host.createReferenceBffDispatcher(() => env, composed.preflight);
  const profile = { origin, directory: scratch, bundle: "node-postgres" as const, runId: "disposable",
    async assertOwned() { expect(db.owner.ended).toBe(false); } };
  async function mounted(ingress: Ingress, operation: Operation, input: PrivacyEraseRequest, admitted = true): Promise<Wire> {
    const wire: Wire = { status: 0, body: { ok: false } };
    const req = { method: "POST", url: route(operation), body: operation === "export" ? { subject: input.subject } : input,
      headers: { host: new URL(origin).host, origin, "content-type": "application/json", authorization: "Bearer synthetic" } } as HttpRequest;
    const res = {
      status(code: number) { wire.status = code; return this; },
      json(body: Wire["body"]) { wire.body = body; },
      setHeader(name: string, value: string) { if (name.toLowerCase() === "cache-control") wire.cache = value; },
    } as HttpResponse;
    const invoke = async () => {
      if (ingress === "public") await dispatch(composed.routes, req, res);
      else if (ingress === "private") await composed.routes.find(entry => entry.route === route(operation))!.handler(req, res);
      else await (operation === "export" ? host.createPrivacyExportHandler : host.createPrivacyEraseHandler)({
        operations: privacy, authorizeAdmin: authorize,
      })(req, res);
    };
    if (admitted) await host.withIdentityReferencePolicy(profile, invoke);
    else await invoke();
    return wire;
  }
  const erase = (input: PrivacyEraseRequest) => privacy.erase(actor, input);
  const invoke = (ingress: Ingress, operation: Operation, input: PrivacyEraseRequest) =>
    ingress === "public" || ingress === "private" || ingress === "direct"
      ? mounted(ingress, operation, input)
      : operation === "erase" ? erase(input) : privacy.export(actor, input.subject);
  async function ready() {
    const candidate = { artifact: artifactDigest(), configuration: hash(JSON.stringify(env)), environment: "isolated",
      database: await databaseName(db.runtime), schema: db.inventory };
    return host.admitReferenceIdentity({ runtime: composed, candidate, observed: packages,
      currentIdentity: () => ({ ...candidate, artifact: artifactDigest() }),
      schemaProbe: createSchemaProbe({ query: (sql, values) => db.owner.query(sql, [...(values ?? [])]) },
        async () => ({ database: await databaseName(db.owner), version: db.inventory })),
    });
  }
  return { mounted, invoke, erase, ready };
}

function refusal(wire: Wire, code: string): Observation {
  expect(wire).toMatchObject({ status: 503, cache: "no-store", body: { ok: false, error: {
    code: "UPSTREAM_UNAVAILABLE",
    details: { privacyCode: code, observed: expect.any(String), cause: expect.any(String), fix: expect.any(String), recheck: expect.any(String) },
  } } });
  expect(Object.keys(wire.body.error!.details!).sort()).toEqual(["cause", "fix", "observed", "privacyCode", "recheck"]);
  expect(wire.body).not.toHaveProperty("data");
  return { status: wire.status, privacyCode: wire.body.error?.details?.privacyCode };
}

const isHttp = (ingress: Ingress) => ingress === "public" || ingress === "private" || ingress === "direct";

async function eraseThrough(mount: ReturnType<typeof mounts>, ingress: Ingress, input: PrivacyEraseRequest): Promise<ErasureReceipt> {
  if (!isHttp(ingress)) return await mount.invoke(ingress, "erase", input) as ErasureReceipt;
  const result = await mount.mounted(ingress, "erase", input);
  expect(result).toMatchObject({ status: 200, body: { ok: true, data: { erasureId: expect.any(String) } }, cache: "no-store" });
  return result.body.data!;
}

const occurrenceHelper = "public.subscriptions__read_renewal_occurrences_for_privacy(uuid,uuid)";
const privacyForward = occurrenceForwardPath(occurrenceHelper);
const privacyPlan = sliceOccurrencePlan(occurrenceCatalogue, privacyForward, true);
const retention = { owner: "subscriptions", resource: "subscriptions.occurrence-evidence", disposition: "retain",
  reasonCode: "RENEWAL_OCCURRENCE_RETENTION", remote: false };
const retained = (list: unknown[]) => list.filter(value => (value as { resource?: string })?.resource === retention.resource);
const erasedRenewal = { code: "22023", message: "renewal_cycle_unavailable", detail: "/cycleKey privacy_erased" };
const inputFor = (contactId: string): PrivacyEraseRequest => ({ subject: { kind: "contact", contactId }, idempotencyKey: randomUUID() });
const rc = (db: PoolClient) => db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
const codeAt = (wire: Wire, code: string) => expect(wire.body).toMatchObject({ ok: false, error: { details: { privacyCode: code } } });

async function privacyActor(db: Db) {
  const principalId = randomUUID();
  await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1::uuid,$1::uuid::text||'@example.invalid')", [principalId]);
  await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [principalId]);
  return { principalId };
}

async function contact(db: Db, principalId: string | null = null, firstName: string | null = null) {
  const id = randomUUID();
  await db.query("INSERT INTO public.clients(id,email,principal_id,first_name) VALUES ($1::uuid,$1::uuid::text||'@example.invalid',$2,$3)", [id, principalId, firstName]);
  return inputFor(id);
}

async function cancelOccurrence(db: Db, f: { clientId: string; subscriptionId: string }, actor: string) {
  const key = randomUUID();
  const { at } = (await db.query(`SELECT coalesce(max(lease_expires_at) + interval '1 microsecond', clock_timestamp())::text AS at
    FROM public.subscription_renewal_operations WHERE subscription_id = $1`, [f.subscriptionId])).rows[0];
  expect(await call(db, "subscription_command_apply", [actor, f.clientId, key, f.subscriptionId, "cancel", {}, at]))
    .toMatchObject({ status: "applied", subscriptionStatus: "cancelled" });
  return key;
}

async function verifyCancellation(db: Db, f: { subscriptionId: string }, key: string) {
  expect((await db.query(`SELECT s.status AS parent,r.status,r.command->>'action' AS action
    FROM public.subscriptions s JOIN public.subscription_command_receipts r ON r.subscription_id=s.id
    WHERE s.id=$1 AND r.idempotency_key=$2`, [f.subscriptionId, key])).rows).toEqual([{ parent: "cancelled", status: "applied", action: "cancel" }]);
}

async function selectRoot(db: Db, f: Awaited<ReturnType<typeof rootFixture>>) {
  const result = await call(db, writer, args(f));
  expect(result).toMatchObject({ outcome: "created", cycleKey: f.cycleKey, originalAnchorAt: f.originalAnchorAt,
    operationId: f.agreement.operationId, commercialGenerationId: f.agreement.operationId, claimToken: expect.any(String) });
  return result;
}

async function persistRoot(owner: Pool, f: Awaited<ReturnType<typeof rootFixture>>) {
  const result = await transaction(owner, async db => { await rc(db); return selectRoot(db, f); });
  expect((await owner.query(`SELECT o.operation_id,o.commercial_generation_id,g.claim_token,
    to_char(g.lease_expires_at AT TIME ZONE 'UTC',${utc}) AS expires,g.lease_generation::int AS generation
    FROM public.${occurrence} o JOIN public.subscription_renewal_operations r ON r.id=o.operation_id
    JOIN public.subscription_cycle_generations g ON g.operation_id=r.id AND g.claim_token=r.claim_token
      AND g.lease_expires_at=r.lease_expires_at WHERE o.cycle_key=$1 AND r.scheduled_at=o.original_anchor_at`, [f.cycleKey])).rows)
    .toEqual([{ operation_id: result.operationId, commercial_generation_id: result.operationId,
      claim_token: result.claimToken, expires: result.leaseExpiresAt, generation: 1 }]);
}

async function receiptRetention(db: Db, receipt: ErasureReceipt, expected = [retention]) {
  expect(retained(receipt.obligations)).toEqual(expected);
  const { rows: [row] } = await db.query(`SELECT retained_obligations, dispositions FROM public.identity_privacy_erasures
    WHERE erasure_id=$1`, [receipt.erasureId]);
  expect(retained(row.retained_obligations)).toEqual(expected);
  expect(retained(row.dispositions.find((d: { contributorId: string }) => d.contributorId === "subscriptions").obligations)).toEqual(expected);
}

async function readExport(mount: ReturnType<typeof mounts>, input: PrivacyEraseRequest) {
  const wire = await mount.mounted("public", "export", input);
  expect(wire).toMatchObject({ status: 200, cache: "no-store", body: { ok: true } });
  return wire.body.data as unknown as PrivacyExport;
}

function checkProjection(exported: PrivacyExport, f: { subscriptionId: string; cycleKey: string; originalAnchorAt: string }) {
  const document = exported.documents.find(entry => entry.contributorId === "subscriptions");
  expect(document).toMatchObject({ version: "subscriptions.privacy-veto.v1",
    coverage: { complete: false, included: ["subscription IDs and statuses", "renewal occurrence evidence"],
      unavailable: ["full subscription export", "processor obligations"] } });
  expect(document?.renewalOccurrences).toEqual([{ subscriptionId: f.subscriptionId, cycleKey: f.cycleKey,
    rail: "v3", lifecycle: "active", originalAnchorAt: f.originalAnchorAt, effectiveDueAt: f.originalAnchorAt, cancellationEffectiveAt: null }]);
  expect(retained(document!.obligations)).toEqual([retention]);
  expect(exported.documents.find(entry => entry.contributorId === "customer-preferences")?.data).toEqual({ payment: [], delivery: [] });
}

function expectOccurrenceScope(wire: Wire, ...fixtureIds: string[]) {
  refusal(wire, unavailableCode);
  const error = wire.body.error!, details = error.details!;
  // This projection is captured by running the R4 cases on be5f59aaa before the recovery assertions.
  expect(JSON.stringify([wire.status, error.code, details.privacyCode, Object.keys(details)]))
    .toBe('[503,"UPSTREAM_UNAVAILABLE","PRIVACY_ASSESSMENT_UNAVAILABLE",["privacyCode","observed","cause","fix","recheck"]]');
  const serialized = JSON.stringify(wire.body);
  for (const id of fixtureIds) expect(serialized).not.toContain(id);
  expect({ cause: details.cause, fix: details.fix }).toEqual({
    cause: "Installed access, row visibility or evidence correlation could not be verified.",
    fix: "Ask the installation owner to verify the catalogue and runtime pairing on a READ COMMITTED connection. Check the installed helper ACL and the effective runtime role’s EXECUTE against the approved grants. Verify schema USAGE, carrier SELECT and policy lookup access for the roles performing each read, the helper owner’s authoritative access, the runtime role’s row visibility, and the correlation of contact, parent, receipt and occurrence evidence.",
  });
}

export function registerMountedPrivacyHooks() {
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "mounted-privacy-"));
    const entry = join(scratch, "entry.ts");
    const output = join(scratch, "build");
    artifact = join(output, "runtime.mjs");
    symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "dir");
    writeFileSync(entry, [
      ...["referenceIdentity", "referenceIdentityPolicy"].map(name =>
        `export * from ${JSON.stringify(resolve(`server/runtime/auth/${name}.ts`))};`),
      `export { createReferenceBffDispatcher } from ${JSON.stringify(resolve("server/runtime/bffDispatch.ts"))};`,
      `export { composeNativePrivacy, nativePrivacyContributors } from ${JSON.stringify(resolve("server/runtime/auth/privacyBinding.ts"))};`,
      `export { verifyMissingSubscriptionsPrivacySubject } from ${JSON.stringify(resolve("server/runtime/auth/subscriptionsPrivacyContributor.ts"))};`,
      'export { createPrivacyOperations, createPostgresPrivacyStore, createPrivacyExportHandler, createPrivacyEraseHandler, PrivacyRefusal } from "@openlup/platform/identity";',
    ].join("\n"));
    packages = await buildIdentityReferenceRuntime(entry, output);
    runtime = await import(pathToFileURL(artifact).href) as Runtime;
  }, postgresSetupTimeoutMs);
  afterAll(() => { if (scratch) rmSync(scratch, { force: true, recursive: true }); });
}

export {
  artifactDigest,
  barrier,
  cancelOccurrence,
  checkProjection,
  codeAt,
  contact,
  databaseName,
  erasedRenewal,
  eraseThrough,
  expectOccurrenceScope,
  hash,
  ingresses,
  inputFor,
  isHttp,
  missingOwner,
  mounts,
  occurrenceHelper,
  operations,
  persistRoot,
  privacyActor,
  privacyForward,
  privacyPlan,
  rc,
  readExport,
  receiptRetention,
  refusal,
  retained,
  retention,
  runtime,
  scratch,
  seed,
  selectRoot,
  state,
  unavailableCode,
  unit,
  verifyCancellation,
};
export type { Ingress, Observation, Operation, Runtime, Seed, Wire };
