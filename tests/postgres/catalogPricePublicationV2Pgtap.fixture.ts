import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseError, Pool, type PoolClient } from "pg";
import { afterAll, expect } from "vitest";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { actorId, documentRow, fixture, graph, hash, insertGraph, installPublicationActors, json, sealedState, stageProductRows, transaction } from "./catalogPublicationFixture.js";
import { createAccountMutationsPrefixCluster, type AccountMutationsPrefixCluster, type AccountMutationsStore, type AccountProfile } from "./customerAccountMutations.fixture.js";

export const catalogPath = "config/platform-migration-manifest.json";
export const current = () => JSON.parse(readFileSync(catalogPath, "utf8")) as Parameters<typeof withPlatformCatalog>[0];
export const listForward = /_catalog_price_list_basis_select\.sql$/u;
export const recorderForward = /_catalog_price_publication_recorder_v2\.sql$/u;
export const coreModesForward = /_catalog_price_core_sku_modes_v2\.sql$/u;
export const readinessForward = /_catalog_price_readiness_v2\.sql$/u;
export const executeGrantForward = /_catalog_price_setup_v2_execute_grant\.sql$/u;
export const basisGate = "public.catalog_price_basis_gate(text)";
export const validator = "public.catalog_price_setup_v2_command_valid(jsonb)";
export const apply = "public.catalog_price_setup_apply(text,text)";
export const applyV2 = "public.catalog_price_setup_apply_v2(text,text,uuid)";
export const lockedV2 = "public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)";
export const recorder = "public.catalog_publication_record_command(jsonb)";
export const mutation = "public.catalog_price_setup_mutate_claimed(jsonb,timestamptz,jsonb)";
export const decision = "public.catalog_publication_decide_prices_v2(jsonb,jsonb,jsonb,jsonb,jsonb,timestamptz)";
export const assessment = "public.catalog_publication_assess_prices_v2(jsonb)";
export const targetVerdict = "public.catalog_publication_target_price_verdict(jsonb,timestamptz)";
export const privateRoutines = [mutation, lockedV2, decision, assessment,
  "public.catalog_publication_price_operations_v2(jsonb)",
  "public.catalog_publication_price_revision_facts_v2(uuid,jsonb)",
  "public.catalog_publication_price_tax_class_v2(jsonb,jsonb,boolean)",
  "public.catalog_publication_lock_price_plan_v2(jsonb,jsonb,jsonb)",
  "public.catalog_publication_price_receipt_facts_v2(public.catalog_price_setup_receipts,jsonb,jsonb,uuid,timestamptz)"];
export const replaced = [recorder, "public.catalog_price_setup_apply_claimed(jsonb,timestamptz)", targetVerdict];
export const preview = "public.catalog_price_setup_preview(uuid,uuid,integer)";
export const activation = "public.catalog_publication_activation_readiness(text[],text)";
export const snapshot = "public.catalog_publication_readiness_snapshot(text[],text,timestamptz)";
export const prices = "public.catalog_publication_price_reasons(uuid[],timestamptz)";
export const refusal = '{"reason": "command_invalid", "outcome": "validation_issue"}';
export const actorClaims = () => JSON.stringify({ sub: actorId, role: "authenticated" });
export const pairedGrants = () => readFileSync("tests/postgres/fixtures/catalogPricePublicationV2/grants.sql", "utf8");
export function prefix(forward: RegExp, include = false) {
  const manifest = current();
  for (const plan of [manifest, manifest.qualified, manifest.qualifiedAdmin]) {
    const boundary = plan.forward.findIndex(unit => forward.test(unit.file));
    expect(boundary).toBeGreaterThanOrEqual(0);
    plan.forward = plan.forward.slice(0, boundary + Number(include));
  }
  return manifest;
}

export const before = () => prefix(recorderForward);

export async function verifyPrefix(manifest: ReturnType<typeof current>, root: string, store: AccountMutationsStore) {
  const { installation, inventory, migrator } = store;
  if (installation.generation === "legacy") manifest.objectInventorySha256 = inventory;
  else if (installation.generation === "qualified-v2") manifest.qualified.objectInventorySha256.bootstrapMigrator.withRestore = inventory;
  else manifest.qualifiedAdmin.objectInventorySha256.installerManaged = inventory;
  writeFileSync(join(root, catalogPath), JSON.stringify(manifest));
  const runner = createPostgresMigrationRunner({ connectionString: migrator.options.connectionString! }, {
    installation, root, poolFactory: () => migrator,
  });
  expect(await runner.apply()).toEqual({ applied: [] });
}

type PriceClusterProfile = Extract<AccountProfile, "legacy" | "bootstrap" | "admin-managed">;
const priceClusters = new Map<string, AccountMutationsPrefixCluster>();

function getPricePrefixCluster(profile: PriceClusterProfile, legacyServiceRole: boolean): AccountMutationsPrefixCluster {
  const useLegacyServiceRole = profile === "legacy" && legacyServiceRole;
  const key = useLegacyServiceRole ? `${profile}:service_role` : profile;
  let cluster = priceClusters.get(key);
  if (!cluster) {
    cluster = createAccountMutationsPrefixCluster(profile, useLegacyServiceRole ? "price-legacy-sr" : `price-${profile}`, {
      ...(useLegacyServiceRole ? { legacyServiceRole: true } : {}),
      seedManifest: () => prefix(profile === "bootstrap" ? recorderForward : coreModesForward),
      ...(profile === "bootstrap" ? { tmpfsSizeMb: 1024 } : {}),
    });
    priceClusters.set(key, cluster);
  }
  return cluster;
}

export async function closePricePrefixClusters(): Promise<void> {
  const clusters = [...priceClusters.values()];
  priceClusters.clear();
  const settled = await Promise.allSettled(clusters.map(cluster => cluster.close()));
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) throw failure.reason;
}

afterAll(closePricePrefixClusters, postgresTeardownTimeoutMs);

export async function withPricePrefix(
  profile: PriceClusterProfile,
  forward: RegExp,
  include: boolean,
  label: string,
  verify: (store: AccountMutationsStore, root: string) => Promise<void>,
  options?: { legacyServiceRole?: boolean },
) {
  const manifest = prefix(forward, include);
  const cluster = getPricePrefixCluster(profile, options?.legacyServiceRole === true);
  await withPlatformCatalog(manifest, async root => {
    const store = await cluster.cloneAt(manifest, root, label);
    try {
      await verifyPrefix(manifest, root, store);
      await verify(store, root);
    } finally { await store.close(); }
  });
}

export async function withPriceUpgrade(profile: PriceClusterProfile,
  forward: RegExp, label: string, verify: (prior: AccountMutationsStore, fresh: AccountMutationsStore, upgrade: () => Promise<void>) => Promise<void>,
  options?: { legacyServiceRole?: boolean }) {
  const predecessor = prefix(forward);
  const candidate = prefix(forward, true);
  const cluster = getPricePrefixCluster(profile, options?.legacyServiceRole === true);
  await withPlatformCatalog(candidate, afterRoot => withPlatformCatalog(predecessor, async beforeRoot => {
    const prior = await cluster.cloneAt(predecessor, beforeRoot, `${label}-before`, afterRoot);
    try {
      const fresh = await cluster.cloneAt(candidate, afterRoot, `${label}-fresh`);
      try {
        const verified = await Promise.allSettled([
          verifyPrefix(predecessor, beforeRoot, prior),
          verifyPrefix(candidate, afterRoot, fresh),
        ]);
        const verifyFailure = verified.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (verifyFailure) throw verifyFailure.reason;
        const upgrade = async () => {
          expect(await prior.runner.apply()).toEqual({ applied: [candidate.forward.at(-1)!.file] });
          expect(await prior.runner.apply()).toEqual({ applied: [] });
        };
        await verify(prior, fresh, upgrade);
      } finally { await fresh.close(); }
    } finally { await prior.close(); }
  }));
}

export async function routineAttributes(db: Pool, signatures: string[]) {
  return (await db.query(`SELECT name, p.proowner::regrole::text AS owner, p.prosecdef AS definer,
    p.proconfig AS settings, p.proacl::text AS acl, p.provolatile AS volatility
    FROM unnest($1::text[]) WITH ORDINALITY AS lookup(name,n)
    JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(name) ORDER BY n`, [signatures])).rows;
}

export async function dormant(store: AccountMutationsStore) {
  const command = json({ schemaVersion: 2, commandKey: "dormant-basis-command", variantId: "10000000-0000-4000-8000-000000000001",
    priceListId: "10000000-0000-4000-8000-000000000002", amountKind: "net", expectedListAmountBasis: "tax_exclusive",
    unitPriceMinor: 100, mode: "one_time", minQty: 1, expected: { entryId: null, unitPriceMinor: null, amountKind: null } });
  return transaction(store.runtime, async db => {
    await db.query("SET LOCAL ROLE authenticated");
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actorId, role: "authenticated" })]);
    return (await db.query("SELECT public.catalog_price_setup_apply($1,$2)::text AS bytes", [command, hash(command)])).rows[0].bytes;
  });
}

export async function assertDormant(store: AccountMutationsStore) {
  const { owner, installation } = store;
  expect(await dormant(store)).toBe(refusal);
  expect((await owner.query("SELECT count(*)::int AS receipts FROM public.catalog_price_setup_receipts")).rows).toEqual([{ receipts: 0 }]);
  const facts = (await owner.query(`SELECT
    has_column_privilege('openlup_catalog_publication','public.price_lists','amount_basis','SELECT') AS basis,
    has_column_privilege('openlup_catalog_publication','public.price_lists','amount_basis','UPDATE') AS write_basis,
    has_column_privilege('openlup_catalog_publication','public.price_lists','amount_basis','SELECT WITH GRANT OPTION') AS delegation,
    has_column_privilege('openlup_catalog_publication','public.price_lists','name','SELECT') AS other_column,
    has_table_privilege('openlup_catalog_publication','public.price_lists','SELECT') AS whole_table,
    has_function_privilege('openlup_catalog_publication',to_regprocedure($1),'EXECUTE') AS first_execute,
    has_function_privilege('openlup_catalog_publication',to_regprocedure($2),'EXECUTE') AS second_execute`, [applyV2, lockedV2])).rows[0];
  expect(facts).toEqual({ basis: installation.generation === "qualified-v2", write_basis: false, delegation: false,
    other_column: false, whole_table: false, first_execute: false, second_execute: false });
  const [entry, gate, valid, record, ...routines] = await routineAttributes(owner, [apply, basisGate, validator, recorder, ...privateRoutines]);
  expect(record).toMatchObject({ owner: entry.owner, definer: installation.generation === "qualified-v2",
    settings: ["search_path=pg_catalog, public, pg_temp"] });
  expect(routines).toHaveLength(privateRoutines.length);
  for (const helper of [gate, valid, ...routines]) expect(helper).toMatchObject({
    owner: entry.owner, definer: helper.name === lockedV2, settings: ["search_path=pg_catalog, pg_temp"],
  });
  expect(routines.find(routine => routine.name === decision)).toMatchObject({ volatility: "v" });
  expect((await owner.query(`SELECT a.grantee FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE p.oid IN (SELECT to_regprocedure(name) FROM unnest($1::text[]) name) AND a.grantee<>p.proowner`, [privateRoutines])).rows).toEqual([]);
  const { rows: [{ present: hasServiceRole }] } = await owner.query(
    "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') AS present");
  if (installation.generation !== "legacy") expect(hasServiceRole).toBe(true);
  expect((await owner.query(`SELECT p.oid::regprocedure::text AS routine, r.rolname, a.privilege_type, a.is_grantable
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee
    WHERE p.oid=ANY(ARRAY[to_regprocedure($1)::oid,to_regprocedure($2)::oid]) AND a.grantee<>p.proowner
    ORDER BY routine, r.rolname`, [basisGate, validator])).rows).toEqual(hasServiceRole ? [
    { routine: basisGate.slice(7), rolname: "service_role", privilege_type: "EXECUTE", is_grantable: false },
    { routine: validator.slice(7), rolname: "service_role", privilege_type: "EXECUTE", is_grantable: false },
  ] : []);
}

export function standaloneCorePrice() {
  const data = fixture(), priceListId = randomUUID(), entryId = randomUUID();
  const edit = { schemaVersion: 2, commandKey: "standalone-core-quantum", variantId: data.skuId, priceListId, mode: "one_time",
    minQty: 1, amountKind: "gross", expectedListAmountBasis: "tax_inclusive", unitPriceMinor: 9,
    expected: { entryId, unitPriceMinor: 150, amountKind: "gross" } };
  return { data, priceListId, entryId, edit };
}

export async function seedStandaloneCorePrice(owner: Pool, { data, priceListId, entryId }: ReturnType<typeof standaloneCorePrice>,
  { subscriptionEligible = false, withPolicy = true } = {}) {
  await installPublicationActors(owner);
  await owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
    ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
  await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
  const publication = await transaction(owner, async db => {
    const draft = await graph(db, data, null, true, { lifecycle: "active", subscriptionEligible });
    const command = { schemaVersion: 2, action: "publish", productId: draft.productId, commandKey: draft.commandKey,
      candidateRef: draft.candidateRef, candidateDigest: draft.candidateDigest, expectedHead: null, changes: [] };
    const fingerprint = hash(json([command, actorId]));
    await documentRow(db, { ...draft, fingerprint });
    await db.query("UPDATE public.catalog_products SET publication_facts=$2,status='active',variant_axes=$3,attribute_values=$4 WHERE id=$1",
      [data.productId, draft.product, draft.product.axes, draft.product.attributes]);
    await db.query(`UPDATE public.catalog_skus SET publication_facts=$2,status='active',sellable_standalone=true,sellable_in_subscription=$3,
      option_values=$2::jsonb->'options',attribute_values=$2::jsonb->'attributes',combination_digest=decode($2::jsonb->>'optionDigest','hex'),
      net_content_dimension='mass',net_content_unit='openlup:g',net_content_unscaled=100,net_content_scale=0 WHERE id=$1`, [data.skuId, draft.facts, subscriptionEligible]);
    const seal = sealedState(draft.product, [{ skuId: data.skuId, digest: hash(json(draft.facts)) }]);
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
    await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
    const record = "SELECT public.catalog_publication_record_command($1) AS bytes";
    await db.query(record, [{ ...draft.decision, postStateText: seal, postStateDigest: hash(seal) }]);
    await db.query("RESET SESSION AUTHORIZATION");
    const { rows: [{ id: approvalId }] } = await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1", [data.productId]);
    const publish = { ...command, fingerprint, approvalId, product: draft.product, skus: [draft.facts] };
    await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
    const { rows: [{ bytes }] } = await db.query<{ bytes: string }>(record, [publish]);
    return { publish, bytes, code: draft.facts.code };
  });
  await owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Gross','ZZ','XXX','-infinity')", [priceListId]);
  await owner.query(`INSERT INTO public.price_entries(id,variant_id,price_list_id,mode,unit_price_minor,valid_from)
    VALUES($1,$2,$3,'one_time',150,'-infinity')`, [entryId, data.skuId, priceListId]);
  if (withPolicy) await insertSubscriptionPolicy(owner, priceListId, 10);
  return publication;
}

export const recordPricePublication = "SELECT public.catalog_publication_record_command($1) AS bytes";

export async function prepareInheritedPricePublication(owner: Pool, publication: Awaited<ReturnType<typeof seedStandaloneCorePrice>>,
  operation: ReturnType<typeof standaloneCorePrice>["edit"]) {
  return transaction(owner, async db => {
    const { product, skus } = publication.publish;
    const { draftId, revision } = product.source;
    const { rows: [{ payload }] } = await db.query("SELECT payload FROM public.catalog_draft_revisions WHERE draft_id=$1 AND revision=$2", [draftId, revision]);
    payload.product.sharedContent.catalogAction = "revise";
    payload.publication = { kind: "release", operations: [], evidence: { priceContext: {
      priceListId: operation.priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null,
    } } };
    payload.skus[0].priceOperations = [operation];
    const source = { draftId, revision: revision + 1, commandKey: randomUUID(), fingerprint: hash(json(payload)) };
    await db.query("UPDATE public.catalog_draft_heads SET revision=$2 WHERE draft_id=$1", [draftId, source.revision]);
    await db.query(`INSERT INTO public.catalog_draft_revisions(draft_id,revision,product_id,status,payload,command_key,fingerprint,actor_id)
      VALUES($1,$2,$3,'open',$4,$5,$6,$7)`, [draftId, source.revision, product.id, payload, source.commandKey, source.fingerprint, actorId]);
    await db.query("INSERT INTO public.catalog_draft_command_receipts(draft_id,command_key,fingerprint,revision) VALUES($1,$2,$3,$4)",
      [draftId, source.commandKey, source.fingerprint, source.revision]);
    const expectedHead = JSON.parse(publication.bytes).head;
    const candidateRef = `v1:${draftId}@${source.revision}/${expectedHead.publicationId}@${expectedHead.revision}`;
    const candidateDigest = hash(json(["catalog-candidate", 1, payload, [{ ...product.type, definitionDigest: product.definitionDigest }], expectedHead]));
    const nextProduct = { ...product, source, content: { ...product.content, catalogAction: "revise" as const } };
    const seal = sealedState(nextProduct, skus.map(sku => ({ skuId: sku.id, digest: hash(json(sku)) })));
    const common = { schemaVersion: 2, productId: product.id, candidateRef, candidateDigest };
    const approvalKey = randomUUID();
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
    await db.query(recordPricePublication, [{ ...common, action: "approve", commandKey: approvalKey, reason: null,
      postStateText: seal, postStateDigest: hash(seal) }]);
    const { rows: [{ id: approvalId }] } = await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1 AND command_key=$2",
      [product.id, approvalKey]);
    const command = { ...common, action: "publish", commandKey: randomUUID(), expectedHead, changes: [] };
    return {
      publish: { ...command, fingerprint: hash(json([command, actorId])), approvalId, product: nextProduct, skus },
      assessment: { productId: product.id, candidateRef, candidateDigest, action: "assess_price_v2", postState: { canonicalText: seal, digest: hash(seal), skus } },
    };
  });
}

export async function issueInheritedPrice(db: PoolClient, { publish }: Awaited<ReturnType<typeof prepareInheritedPricePublication>>) {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
  await db.query("UPDATE public.catalog_products SET publication_facts=$2 WHERE id=$1", [publish.productId, publish.product]);
  return (await db.query<{ bytes: string }>(recordPricePublication, [publish])).rows[0]!.bytes;
}

export async function pricePublicationEffects(db: Pool | PoolClient, { data }: ReturnType<typeof standaloneCorePrice>) {
  return (await db.query(`SELECT jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.price_entries e WHERE variant_id=$1),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.idempotency_key) FROM public.catalog_price_setup_receipts r WHERE metadata->>'variantId'=$1::uuid::text),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.command_key) FROM public.catalog_operator_receipts r WHERE scope_id=$2),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.revision) FROM public.catalog_publications p WHERE product_id=$2),
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.revision) FROM public.catalog_sku_revisions s WHERE sku_id=$1),
    (SELECT to_jsonb(h) FROM public.catalog_publication_heads h WHERE product_id=$2),
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.outbox_events o WHERE aggregate_id=$2))::text AS bytes`, [data.skuId, data.productId])).rows[0].bytes as string;
}


export function insertSubscriptionPolicy(db: Pool | PoolClient, listId: string, quantum: number, id = randomUUID(), expires: string | null = null) {
  return db.query(`INSERT INTO public.subscription_price_policy_revisions
    (id,revision_no,price_list_id,region_code,currency,channel,effective_from,effective_to,discount_bps,rounding_quantum_minor,rounding_rule,digest)
    VALUES ($1,1,$2,'ZZ','XXX','D2C','2000-01-01T00:00:00Z',$4,0,$3,'FLOOR_TO_QUANTUM',
      public.catalog_price_setup_policy_digest($1,1,$2,'ZZ','XXX','D2C','2000-01-01T00:00:00Z',$4,0,$3,'FLOOR_TO_QUANTUM'))`,
  [id, listId, quantum, expires]);
}

export const policyFixtures = {
  absent: null,
  positive: { quantum: 1, expires: null },
  "rounds to zero": { quantum: 1000, expires: null },
  expired: { quantum: 1, expires: "2000-02-01T00:00:00Z" },
};
export type SubscriptionEntry = readonly [kind: "gross" | "net", minQty: number, minor: number];
export const subscriptionRows = {
  absent: [],
  valid: [["gross", 1, 100]],
  "wrong kind": [["net", 1, 100]],
  "wrong threshold": [["gross", 2, 100]],
  "zero amount": [["gross", 1, 0]],
  multiple: [["gross", 1, 100], ["gross", 1, 110]],
} as const satisfies Record<string, readonly SubscriptionEntry[]>;

export async function capturePriceRefusal(db: PoolClient, call: () => Promise<string | null>) {
  await db.query("SAVEPOINT price_entry_call");
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    return JSON.stringify({ sqlstate: error.code, reason: error.message, constraint: error.constraint, field: error.detail, remedy: error.hint });
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT price_entry_call; RELEASE SAVEPOINT price_entry_call");
  }
}

