import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { createSchemaProbe } from "@openlup/core/readiness";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog";
import type { PgQueryExecutor } from "@openlup/platform/data";
import type { HttpRequest, HttpResponse } from "@openlup/platform/http";
import * as identity from "@openlup/platform/identity";
import type { ErasureReceipt, PrivacyEraseRequest } from "@openlup/platform/identity/contracts";
import { nativePrivacyContributors } from "../../server/runtime/auth/privacyBinding.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { buildIdentityReferenceRuntime } from "../identity/acceptance.conformance.js";
import type { AccountMutationsStore } from "./customerAccountMutations.fixture.js";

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
    VALUES ($1,$2,$3,$4,'identity.erasure.v1',$5,'[]','[]',now())`,
  [erasureId, input.idempotencyKey, subject.contactId, actor.principalId, versions]);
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
    now: () => new Date(), randomId: randomUUID });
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
  databaseName,
  eraseThrough,
  hash,
  ingresses,
  isHttp,
  missingOwner,
  mounts,
  operations,
  refusal,
  runtime,
  seed,
  state,
  unavailableCode,
  unit,
};
export type { Ingress, Observation, Operation, Runtime, Seed, Wire };
