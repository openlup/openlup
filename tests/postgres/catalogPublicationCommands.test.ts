import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseError, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresCatalogDraftStoreV3, createPostgresCatalogDraftStoreV4,
  createPostgresCatalogPublicationCommands, createPostgresCommerceQuoteCatalogReadPort, createCatalogProductTypeRegistry, withCatalogPublicationRules,
  buildCatalogReleaseDraftV3, catalogDefinitionDigest, catalogInternalGtin, catalogVariantOptions, readPostgresCatalogMembershipPage,
  type CatalogProductInput, type CatalogDraftPayloadV4, type CatalogPublicationCommand, type CatalogPublicationManifestV2 } from "@openlup/platform/catalog";
import { canonicalCatalogDraftJson, type CatalogDraftPayloadV3, type CatalogHeadRef, type CatalogPublishCommand } from "@openlup/platform/catalog/contracts";
import type { PgQueryExecutor } from "@openlup/platform/data";
import { readPublishedSkuTaxAssignments } from "@openlup/platform/commerce/server";
import { publicationWireVectors } from "@openlup/platform/catalog/testing";
import type { CatalogPublishedProduct, CatalogPublishedSku } from "@openlup/platform/catalog";
import * as pricing from "@openlup/platform/pricing";
import { createPostgresCommercePriceAuthorityReadPort } from "@openlup/platform/commerce/server/postgres";
import { createPostgresCatalogPublicationReads } from "../../server/adapters/postgres/catalogPublicationReads.js";
import { acquisitionFixture, boundOneTimePurchase } from "./acquisitionAdmissionFixture.js";
import { authoredPublicationDocument, createCharacterizationQuote, hash, transaction, malformedPublicationPackets, sealedPublicationRemedy } from "./catalogPublicationFixture.js";
import { withCatalogAdmissionFence } from "./destinationDocumentFixture.js";
import { closePostgres, runPostgresContainer, waitForPostgresTcpReady, postgresSetupTimeoutMs, postgresTeardownTimeoutMs,
  type PostgresContainer } from "../helpers/postgresContainer.js";

let fixtureRecorder: string, recorderMigration: string;
let pool: Pool, quotePool: Pool, authorPool: Pool, legacyPool: Pool, upgradePool: Pool, container: PostgresContainer;
const actor = randomUUID(), otherActor = randomUUID();
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}
const artifact = Buffer.from(`
  const wire = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : 1)));
  module.exports = {
    validateContent: () => [],
    validateProduct: () => [],
    identifyDocument: ({ schemaVersion, id, schemaId, documentRef, productSlug, revisionNo, name }) =>
      ({ schemaId: schemaId ?? ("example:document.v" + schemaVersion), documentRef: documentRef ?? id, productSlug, revisionNo, name }),
    inspectDocument(text) { return { ...this.identifyDocument(JSON.parse(text)), canonicallyEncoded: wire(JSON.parse(text)) === text }; },
    matchesDocument: (document, text) => wire(document) === text,
    deriveSkuFacts: () => ({ derived: 12 }),
    classifySkuChange: () => "compatible",
  };
`);
const publicationTaxClass = "example:publication-standard";
const articleType = {
  key: "example:article", version: 1,
  units: [{ code: "openlup:g", dimension: "mass", integral: false }],
  netContentUnits: ["openlup:g"],
  dimensions: [{ key: "finish", kind: "choice", values: ["matte", "gloss"] }],
  axes: [{ key: "finish", attributeKey: "finish" }],
  attributes: [{ key: "finish", scope: "variant", valueType: { kind: "enum", values: [{ id: "matte" }, { id: "gloss" }] },
    required: false, cardinality: { min: 0, max: 1 }, filterable: false, facetable: false, public: true, displayOrder: 0, labels: {} }],
} as const;
const registry = createCatalogProductTypeRegistry(withCatalogPublicationRules({ id: "example:rules", namespace: "example",
  version: 1, openlupRange: "1.x", capabilities: {}, taxClasses: [{ key: publicationTaxClass }], types: [
    articleType, { ...articleType, version: 2, taxClass: publicationTaxClass }, {
    key: "example:volume-item", version: 1,
    units: [{ code: "openlup:g", dimension: "mass", integral: false },
      { code: "example:ml", dimension: "volume", integral: false, factor: { canonicalUnit: "openlup:ml", unscaled: "1", scale: 0 } }],
    netContentUnits: ["openlup:g"],
    ...catalogVariantOptions([{ key: "volume", kind: "quantity", dimension: "volume", units: ["example:ml"], labels: {} }]),
  }] },
() => artifact).types);
const installed = registry.resolve({ key: "example:article", version: 1 })!;
const publicationType = registry.resolve({ key: articleType.key, version: 2 })!;
const volumeType = registry.resolve({ key: "example:volume-item", version: 1 })!;
beforeAll(async () => {
  container = await runPostgresContainer({ name: `catalog-publication-commands-${process.pid}`, password: randomUUID() });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Command proof needs PostgreSQL");
  pool = new Pool({ connectionString: container.connectionString });
  const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")) as
    { baseline: { file: string }; forward: { file: string }[] };
  for (const unit of [manifest.baseline, ...manifest.forward]) {
    if (unit.file.endsWith("_catalog_price_publication_recorder_v2.sql")) {
      recorderMigration = unit.file;
      await pool.query("CREATE DATABASE catalog_publication_upgrade TEMPLATE postgres");
      upgradePool = new Pool({ connectionString: container.connectionStringFor("catalog_publication_upgrade") });
      const { rows: [previous] } = await pool.query(`SELECT pg_get_functiondef('public.catalog_publication_record_command(jsonb)'::regprocedure) AS recorder`);
      fixtureRecorder = previous.recorder.replace("FUNCTION public.catalog_publication_record_command(", "FUNCTION pg_temp.fixture_record_publication(");
    }
    await pool.query(readFileSync(unit.file, "utf8"));
  }
  for (const db of [pool, upgradePool]) {
    for (const [index, id] of [actor, otherActor].entries()) {
      await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [id, `operator-${index}@example.invalid`]);
      await db.query(`INSERT INTO public.platform_human_memberships
        (principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',clock_timestamp())`, [id]);
    }
    for (const definition of [installed, volumeType]) {
      await db.query(`INSERT INTO public.catalog_type_versions(type_key,version,definition,definition_digest,validator_ref)
        VALUES($1,1,'{}',$2,$3)`, [definition.key, catalogDefinitionDigest(definition), definition.validatorRef]);
    }
    await db.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
      ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
    await db.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
  }
  // Clone the installation before the command tests introduce other catalogue data.
  await pool.query("CREATE DATABASE catalog_publication_quote TEMPLATE postgres");
  quotePool = new Pool({ connectionString: container.connectionStringFor("catalog_publication_quote") });
  // Membership discovery certifies all publication heads in its database.
  await pool.query("CREATE DATABASE catalog_publication_author TEMPLATE postgres");
  authorPool = new Pool({ connectionString: container.connectionStringFor("catalog_publication_author") });
  await pool.query("CREATE DATABASE catalog_publication_legacy TEMPLATE postgres");
  legacyPool = new Pool({ connectionString: container.connectionStringFor("catalog_publication_legacy") });
}, postgresSetupTimeoutMs);
afterAll(() => closePostgres(container, [pool, quotePool, authorPool, legacyPool, upgradePool]), postgresTeardownTimeoutMs);

function native(query?: (db: PgQueryExecutor, sql: string, args?: unknown[]) => ReturnType<PgQueryExecutor["query"]>, connection = pool) {
  let allowed = true;
  const api = createPostgresCatalogPublicationCommands({
    authorizeHuman: async (userId: string) => ({ ok: true, userId, role: "admin", isMachineActor: false }),
    catalogPublicationOwner: { run: work => transaction(connection, async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      return work({ query: (sql, args) => query ? query(db, sql, args) : db.query(sql, args) });
    }) },
    registry: { resolve(type) {
      if (!allowed) throw new Error("Rules were read on replay");
      return registry.resolve(type);
    } },
  });
  return { ...api, disableRules() { allowed = false; } };
}
type DraftIdentifier = NonNullable<CatalogDraftPayloadV3["skus"][number]["identifiers"]>[number];

function authored(sequence: number, internalIdentifier?: DraftIdentifier, skuId = randomUUID()) {
  const productId = randomUUID(), draftId = randomUUID(), documentId = randomUUID();
  const slug = `article-${sequence}`, code = `ARTICLE-${sequence}`;
  const barcodePrefix = String(590123412340 + sequence);
  const checksum = [...barcodePrefix].reduce((sum, digit, i) => sum + Number(digit) * (i % 2 === 0 ? 1 : 3), 0);
  const barcode = barcodePrefix + String((10 - checksum % 10) % 10);
  const document = authoredPublicationDocument(slug);
  const canonicalText = canonicalCatalogDraftJson(document), digest = hash(canonicalText);
  const ref = { id: documentId, productId, revisionNo: 1, schemaId: "example:document.v1",
    sourceRef: "example:source", documentRef: document.id, digest };
  const facts = { skuCode: code, title: "Example article", minQuantity: 1, isAddon: false, facts: { derived: 12 } };
  const identifier = internalIdentifier ?? { scheme: "gs1:gtin", issuer: "example", value: barcode, packagingLevel: "unit" as const };
  const payload: CatalogDraftPayloadV3 = { schemaVersion: 3, product: { id: productId, type: { key: installed.key, version: 1 },
    dimensions: ["finish"], slug, primarySkuId: skuId, documentRevision: ref,
    sharedContent: { schemaVersion: 1, catalogAction: "create", document, presentation: {}, publicationSkus: [facts],
      requestedModes: [{ skuCode: code, modes: [] }], offerMemberships: [] } },
    skus: [{ id: skuId, productId, code, options: { finish: { kind: "choice", value: "matte" } }, identifiers: [identifier],
      netContent: { dimension: "mass", unit: "openlup:g", unscaled: "100", scale: 0 } }],
    publication: { kind: "release", evidence: {}, operations: [
      { op: "create_product", productId, productSlug: slug, name: document.name },
      { op: "register_document_revision", productSlug: slug, revisionId: documentId, revisionNo: 1,
        documentRef: ref.documentRef, sourceRef: ref.sourceRef, canonicalText, digest, provenance: { source: "current_draft" } },
      { op: "move_document_pointer", productSlug: slug, documentRevisionNo: 1 },
      { op: "create_sku", productSlug: slug, documentRevisionNo: 1, skuId, ...facts },
      { op: "create_identifier", skuCode: code, ...identifier, quantity: 1, isPrimary: true, label: null, sourceRef: null },
      { op: "set_primary_sku", productSlug: slug, skuCode: code },
      { op: "set_product_presentation", productSlug: slug, presentation: {} },
    ] },
  };
  return { productId, draftId, skuId, slug, code, barcode, payload };
}
async function save(data: Pick<ReturnType<typeof authored>, "draftId" | "payload">, revision: number,
  payload: CatalogDraftPayloadV3 | CatalogDraftPayloadV4 = data.payload, db = pool) {
  const canonicalCommand = canonicalCatalogDraftJson({ schemaVersion: payload.schemaVersion, action: revision === 1 ? "create" : "revise",
    draftId: data.draftId, commandKey: randomUUID(), expectedRevision: revision - 1, payload });
  const saved = await createPostgresCatalogDraftStoreV4(db).apply({ canonicalCommand, fingerprint: hash(canonicalCommand), actorId: actor });
  if (!("record" in saved)) throw new Error(`Draft save failed: ${JSON.stringify(saved)}`);
  return saved.record;
}
async function prepare(data: { productId: string; draftId: string }, draftRevision: number, expectedHead: CatalogHeadRef | null, db = pool) {
  const { productId, draftId } = data;
  const api = native(undefined, db);
  const candidate = await api.prepareCandidate({ draftId, draftRevision, expectedHead }, (await api.authorize(actor))!);
  if (!("candidateRef" in candidate)) throw new Error(JSON.stringify(candidate));
  const postStateDigest = candidate.preparation?.postStateDigest;
  if (!postStateDigest) throw new Error(`No structural seal: ${JSON.stringify(candidate.preparation)}`);
  const common = { productId, candidateRef: candidate.candidateRef, candidateDigest: candidate.candidateDigest };
  return {
    approve: { ...common, action: "approve", reason: null, commandKey: randomUUID(), postStateDigest } as const,
    revoke: { ...common, action: "revoke", reason: null, commandKey: randomUUID() } as const,
    publish: { ...common, action: "publish", expectedHead, changes: [], commandKey: randomUUID() } as const,
  } satisfies Record<string, CatalogPublicationCommand>;
}

it("commits the sealed plan, refuses revocation after issuance and replays without fresh reads or effects", async () => {
  const data = authored(1);
  await save(data, 1);
  const command = await prepare(data, 1, null);
  const queries: string[] = [];
  const api = native((db, sql, args) => { queries.push(sql); return db.query(sql, args); });
  const who = (await api.authorize(actor))!, other = (await api.authorize(otherActor))!;
  expect(await api.execute(command.revoke, who)).toMatchObject({ outcome: "conflict", reason: "publication_approval_missing" });
  expect(await api.execute({ ...command.approve, postStateDigest: "0".repeat(64) }, who))
    .toMatchObject({ outcome: "conflict", reason: "publication_post_state_changed" });
  const approval = await api.execute(command.approve, who);
  expect(approval).toMatchObject({ outcome: "committed", receipt: { postStateDigest: command.approve.postStateDigest,
    decidedAt: /[.][0-9]{6}Z$/u } });
  const first = await api.execute(command.publish, who);
  expect(first).toMatchObject({ outcome: "committed", receipt: { head: { revision: 1 }, changes: [{ variantId: data.skuId }] } });
  expect(await api.execute(command.revoke, who)).toEqual({ outcome: "conflict", reason: "publication_candidate_already_issued",
    message: "This candidate is already issued; revoking it has no effect. No action is needed." });
  expect(await api.execute(command.publish, other)).toMatchObject({ outcome: "unauthorized" });
  expect(await api.execute({ ...command.revoke, commandKey: command.approve.commandKey }, who))
    .toMatchObject({ outcome: "conflict", reason: "publication_command_key_reused" });
  api.disableRules();
  queries.length = 0;
  expect(await api.execute(command.approve, who)).toEqual({ ...approval, outcome: "replayed" });
  expect(await api.execute(command.publish, who)).toEqual({ ...first, outcome: "replayed" });
  expect(queries.join("\n")).not.toMatch(/catalog_draft_heads|catalog_type_versions|catalog_price_setup_(claim|apply)|\b(INSERT|UPDATE|LOCK TABLE)\b/u);
  expect((await pool.query(`SELECT event_type FROM public.outbox_events WHERE aggregate_id=$1`, [data.productId])).rows)
    .toEqual([{ event_type: "catalog.publication.committed" }]);
});

it("keeps the issued publication receipt byte-identical after installing the price recorder", async () => {
  const data = authored(199);
  await save(data, 1, data.payload, upgradePool);
  const command = await prepare(data, 1, null, upgradePool);
  const api = native(undefined, upgradePool), who = (await api.authorize(actor))!;
  expect(await api.execute(command.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(command.publish, who)).toMatchObject({ outcome: "committed" });
  const receipts = async () => (await upgradePool.query(`SELECT result FROM public.catalog_operator_receipts
    WHERE scope_id=$1 AND command_key=$2`, [data.productId, command.publish.commandKey])).rows.map(row => Buffer.from(row.result, "utf8"));
  const original = await receipts();
  expect(original).toHaveLength(1);
  await upgradePool.query(readFileSync(recorderMigration, "utf8"));
  await upgradePool.query("UPDATE public.catalog_skus SET title='Live drift' WHERE id=$1", [data.skuId]);
  api.disableRules();
  expect(await api.execute(command.publish, who)).toMatchObject({ outcome: "replayed" });
  expect(await receipts()).toEqual(original);
  expect((await upgradePool.query("SELECT count(*)::int AS effects FROM public.outbox_events WHERE aggregate_id=$1",
    [data.productId])).rows).toEqual([{ effects: 1 }]);
});

it.each([1, 2147483647])("characterizes Prepare, Approve and Publish of factorless %i grams", async grams => {
  const data = authored(180 + Number(grams === 1));
  data.payload.skus[0]!.netContent!.unscaled = String(grams);
  await save(data, 1);
  const command = await prepare(data, 1, null);
  const api = native(), who = (await api.authorize(actor))!;
  expect(await api.execute(command.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(command.publish, who)).toMatchObject({ outcome: "committed" });
  expect((await pool.query(`SELECT net_weight_g, net_content_unscaled::text, net_content_scale, net_content_unit
    FROM public.catalog_skus WHERE id=$1`, [data.skuId])).rows).toEqual([{
    net_weight_g: grams, net_content_unscaled: String(grams), net_content_scale: 0, net_content_unit: "openlup:g",
  }]);
});

it("lets a new compensation issue equal business facts while retaining unchanged SKU revisions", async () => {
  const data = authored(2);
  const secondary = { scheme: "gs1:gtin", issuer: "example", value: "4006381333931", packagingLevel: "unit" as const };
  data.payload.skus[0]!.identifiers!.push(secondary);
  data.payload.publication.operations.splice(5, 0, { op: "create_identifier", skuCode: data.code,
    ...secondary, quantity: 1, isPrimary: false, label: null, sourceRef: null });
  await save(data, 1);
  const original = await prepare(data, 1, null);
  const api = native(), who = (await api.authorize(actor))!;
  expect(await api.execute(original.approve, who)).toMatchObject({ outcome: "committed" });
  const issue = await api.execute(original.publish, who);
  if (!("receipt" in issue) || !("head" in issue.receipt)) throw new Error(JSON.stringify(issue));
  const repaired = structuredClone(data.payload);
  repaired.product.sharedContent.catalogAction = "revise";
  repaired.publication = { kind: "compensation", evidence: {},
    operations: [{ op: "set_product_presentation", productSlug: data.slug, presentation: {} }] };
  await save(data, 2, repaired);
  await pool.query("UPDATE public.catalog_products SET name='Unpublished drift' WHERE id=$1", [data.productId]);
  const gtins = [data.barcode, secondary.value].map(value => value.padStart(14, "0"));
  await transaction(pool, async db => {
    await db.query("UPDATE public.catalog_sku_identifiers SET is_primary=false WHERE catalog_sku_id=$1", [data.skuId]);
    await db.query("UPDATE public.catalog_sku_identifiers SET is_primary=true WHERE catalog_sku_id=$1 AND normalized_value=$2", [data.skuId, gtins[1]]);
  });
  const commands = await prepare(data, 2, issue.receipt.head);
  expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(commands.publish, who)).toMatchObject({ outcome: "committed",
    receipt: { head: { revision: 2 }, previousHead: issue.receipt.head, changes: [] } });
  expect((await pool.query(`SELECT revision,issued_count FROM public.catalog_publications WHERE product_id=$1 ORDER BY revision`,
    [data.productId])).rows).toEqual([{ revision: 1, issued_count: 1 }, { revision: 2, issued_count: 0 }]);
  expect((await pool.query("SELECT normalized_value FROM public.catalog_sku_identifiers WHERE catalog_sku_id=$1 AND is_primary",
    [data.skuId])).rows).toEqual([{ normalized_value: gtins[0] }]);
  expect(await api.execute(original.publish, who)).toEqual({ ...issue, outcome: "replayed" });
});

it.each([[13, "matching"], [14, "cleared"]] as const)(
  "a fresh publish compares live code with the sealed SKU (%s: %s cache)", async (sequence, cache) => {
    const data = authored(sequence), api = native(), who = (await api.authorize(actor))!;
    await save(data, 1);
    const initial = await prepare(data, 1, null);
    expect(await api.execute(initial.approve, who)).toMatchObject({ outcome: "committed" });
    const issued = await api.execute(initial.publish, who);
    if (!("receipt" in issued) || !("head" in issued.receipt)) throw new Error(JSON.stringify(issued));
    const payload = structuredClone(data.payload);
    payload.product.sharedContent.catalogAction = "revise";
    payload.product.sharedContent.presentation = { routePath: { en: `/new-${sequence}` } };
    payload.publication.operations = [{ op: "set_product_presentation", productSlug: data.slug,
      presentation: payload.product.sharedContent.presentation }];
    await save(data, 2, payload);
    const next = await prepare(data, 2, issued.receipt.head);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    await pool.query(`UPDATE public.catalog_skus SET sku=$2, publication_facts=CASE WHEN $3::boolean
      THEN jsonb_set(publication_facts,'{code}',to_jsonb($2::text)) END WHERE id=$1`,
    [data.skuId, `RENAMED-${sequence}`, cache === "matching"]);
    expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "conflict", reason: "publication_sku_identity_changed",
      message: "A SKU code differs from its published identity. Restore the saved code or prepare a new SKU." });
  });

it("refuses a malformed stored roster before a decision or publication uses it", async () => {
  const data = authored(20), api = native(), who = (await api.authorize(actor))!;
  await save(data, 1);
  const initial = await prepare(data, 1, null);
  expect(await api.execute(initial.approve, who)).toMatchObject({ outcome: "committed" });
  const issued = await api.execute(initial.publish, who);
  if (!("receipt" in issued) || !("head" in issued.receipt)) throw new Error(JSON.stringify(issued));
  const { head } = issued.receipt;
  const payload = structuredClone(data.payload);
  const presentation = { routePath: { en: "/new-20" } };
  payload.product.sharedContent.catalogAction = "revise";
  payload.product.sharedContent.presentation = presentation;
  payload.publication.operations = [{ op: "set_product_presentation", productSlug: data.slug, presentation }];
  await save(data, 2, payload);
  const next = await prepare(data, 2, head);
  const { rows: [row] } = await pool.query("SELECT canonical_state FROM public.catalog_publications WHERE id=$1", [head.publicationId]);
  const manifest = JSON.parse(row!.canonical_state) as CatalogPublicationManifestV2;
  const store = (value: string, digest = hash(value)) => transaction(pool, async db => {
    await db.query("ALTER TABLE public.catalog_publications DISABLE TRIGGER catalog_publications_issued");
    await db.query("UPDATE public.catalog_publications SET canonical_state=$2,digest=$3 WHERE id=$1",
      [head.publicationId, value, digest]);
    await db.query("ALTER TABLE public.catalog_publications ENABLE TRIGGER catalog_publications_issued");
  });
  const readers = createPostgresCatalogPublicationReads({
    transactions: { run: work => transaction(pool, work) },
    authorizeHuman: async () => ({ ok: false }),
    acceptedSource: async (_db, _context, binding) => binding,
  });
  const binding = { kind: "order" as const, sourceId: randomUUID(), lineId: randomUUID(), productId: data.productId,
    skuId: data.skuId, skuRevisionId: manifest.skus[0]!.revisionId, publicationId: head.publicationId,
    documentRevisionId: manifest.product.document!.id };
  const cases = malformedPublicationPackets(row!.canonical_state);
  const refusal = (path: string) => ({ outcome: "validation_issue", reason: "publication_details_invalid", path, message: sealedPublicationRemedy });
  try {
    for (const { text, path, digest } of cases) {
      await store(text, digest);
      expect(await api.execute(next.approve, who)).toMatchObject(refusal(path));
      const preview = await api.prepareCandidate({ draftId: data.draftId, draftRevision: 2, expectedHead: head }, who);
      expect(preview).toMatchObject({ preparation: { structural: { outcome: "blocked-input",
        issues: [{ code: "catalog_publication_manifest_invalid", path, message: sealedPublicationRemedy }] } } });
      expect(preview).not.toHaveProperty("preparation.postStateDigest");
      expect(await readers.readbackV2(head)).toMatchObject(refusal(path));
      expect(await readers.reads.readback(head)).toEqual({
        ...refusal(path), outcome: "dependency_unavailable", reason: "publication_authority_unavailable",
      });
      expect(await readers.resolveRetained(binding, readers.authorizeReadScope("owner"))).toMatchObject(refusal(path));
    }
    await store(row!.canonical_state);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    for (const { text, path, digest } of cases) {
      await store(text, digest);
      expect(await api.execute(next.revoke, who)).toMatchObject(refusal(path));
      expect(await api.execute(next.publish, who)).toMatchObject(refusal(path));
    }
  } finally { await store(row!.canonical_state); }
});

it("resamples legacy GTINs committed between the first read and the catalogue fence", async () => {
  const data = authored(3);
  await save(data, 1);
  const commands = await prepare(data, 1, null);
  const api = native(), who = (await api.authorize(actor))!;
  expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  let crossed = false;
  const publisher = native(async (db, sql, args) => {
    if (sql.startsWith("LOCK TABLE")) {
      crossed = true;
      // The host defaults to repeatable read. The runner chooses READ COMMITTED
      // before authenticating and then observes the other's committed legacy row.
      await transaction(pool, async other => {
        const id = randomUUID();
        await other.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,'legacy-gtin','Legacy article')", [id]);
        await other.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,status,sellable_standalone) VALUES($1,$1,'LEGACY','Legacy article','draft',false)", [id]);
        await other.query(`INSERT INTO public.catalog_sku_identifiers
          (catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity)
          VALUES($1,'legacy','gtin',$2,'unit',1)`, [id, data.barcode]);
      });
    }
    return db.query(sql, args);
  });
  const publisherCapability = (await publisher.authorize(actor))!;
  expect(await publisher.execute(commands.publish, publisherCapability)).toMatchObject({ outcome: "conflict", reason: "publication_gtin_conflict" });
  expect(crossed).toBe(true);
  expect((await pool.query("SELECT id FROM public.catalog_products WHERE id=$1", [data.productId])).rows).toEqual([]);
});

it("duplicate_internal_sequence_refuses_gtin_conflict", async () => {
  const identifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(200), packagingLevel: "unit" } as const;
  const first = authored(200, identifier);
  const second = authored(201, { ...identifier, issuer: "another:internal" });
  const api = native(), who = (await api.authorize(actor))!;
  await save(first, 1);
  const initial = await prepare(first, 1, null);
  expect(await api.execute(initial.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(initial.publish, who)).toMatchObject({ outcome: "committed" });
  await save(second, 1);
  const duplicate = await prepare(second, 1, null);
  expect(await api.execute(duplicate.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(duplicate.publish, who)).toMatchObject({
    outcome: "conflict", reason: "publication_gtin_conflict",
    message: "This GTIN is already assigned. Verify the barcode and prepare the draft again.",
  });

  const replacement = catalogInternalGtin(201);
  second.payload.skus[0]!.identifiers![0]!.value = replacement;
  second.payload.publication.operations.find(operation => operation.op === "create_identifier")!.value = replacement;
  await save(second, 2);
  const retry = await prepare(second, 2, null);
  expect(await api.execute(retry.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(retry.publish, who)).toMatchObject({ outcome: "committed" });
});

it("waits for the draft-head write conflict before taking a decision timestamp", async () => {
  const data = authored(4);
  await save(data, 1);
  const commands = await prepare(data, 1, null);
  const blocker = await pool.connect();
  const started = latch();
  let settled = false;
  const api = native((db, sql, args) => {
    const result = db.query(sql, args);
    if (sql.includes("ORDER BY draft_id FOR NO KEY UPDATE")) started.resolve();
    return result;
  });
  const who = (await api.authorize(actor))!;
  await blocker.query("BEGIN");
  try {
    await blocker.query("UPDATE public.catalog_draft_heads SET revision=revision WHERE draft_id=$1", [data.draftId]);
    const decision = api.execute(commands.approve, who).finally(() => { settled = true; });
    await started.promise;
    const stamp = (await blocker.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time`)).rows[0].time;
    expect(settled).toBe(false);
    await blocker.query("COMMIT");
    const result = await decision;
    if (!("receipt" in result) || !("decidedAt" in result.receipt)) throw new Error(JSON.stringify(result));
    expect(result.receipt.decidedAt > stamp).toBe(true);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
});

it("keeps issuer helpers owner-only while preserving the released price wrapper grant", async () => {
  const { rows } = await pool.query(`SELECT role, signature, has_function_privilege(role,signature,'EXECUTE') AS allowed
    FROM unnest(ARRAY['anon','authenticated']) AS roles(role) CROSS JOIN unnest(ARRAY[
      'public.catalog_publication_record_command(jsonb)','public.catalog_price_setup_claim(text,text)',
      'public.catalog_price_setup_lock_context(uuid,uuid)','public.catalog_price_setup_apply_claimed(jsonb,timestamptz)',
      'public.catalog_price_setup_apply(text,text)']) AS functions(signature)`);
  expect(rows.filter(row => row.allowed)).toEqual([{ role: "authenticated", signature: "public.catalog_price_setup_apply(text,text)", allowed: true }]);
});

it("seals the new issue's receipt on a SKU physically authored in a retained draft revision", async () => {
  const data = authored(5);
  const genesis = structuredClone(data.payload);
  const retainedId = randomUUID(), retainedCode = "RETAINED-5";
  const base = structuredClone(genesis.skus[0]!);
  genesis.skus = [{ ...base, id: retainedId, code: retainedCode, options: { finish: { kind: "choice", value: "gloss" } }, identifiers: [] }];
  genesis.product.primarySkuId = retainedId;
  const retainedFacts = { skuCode: retainedCode, title: "Retained choice", minQuantity: 1, isAddon: false, facts: { derived: 12 } };
  genesis.product.sharedContent.publicationSkus = [retainedFacts];
  genesis.product.sharedContent.requestedModes = [];
  genesis.publication.operations = [];
  const original = await save(data, 1, genesis);

  const payload = structuredClone(data.payload);
  payload.publication.evidence.drafts = [{ draftId: original.draftId, revision: original.revision,
    commandKey: original.commandKey, fingerprint: original.fingerprint }];
  payload.publication.operations.push({ op: "create_sku", productSlug: data.slug, skuId: retainedId,
    documentRevisionNo: 1, ...retainedFacts });
  const issuing = await save(data, 2, payload);
  const commands = await prepare(data, 2, null);
  const api = native(), who = (await api.authorize(actor))!;
  expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(commands.publish, who)).toMatchObject({ outcome: "committed" });
  expect((await pool.query("SELECT full_facts::jsonb->'source' AS claim FROM public.catalog_sku_revisions WHERE sku_id=$1",
    [retainedId])).rows).toEqual([{ claim: { draftId: issuing.draftId, revision: issuing.revision,
    commandKey: issuing.commandKey, fingerprint: issuing.fingerprint } }]);
});

it.each([[6, "inactive"], [15, "missing"], [16, "expired"], [17, "wrong settlement"]] as const)(
  "rolls back a completed child price when the later list is refused (%s: %s)", async (sequence, problem) => {
  const data = authored(sequence);
  const goodList = randomUUID(), inactiveList = randomUUID();
  await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,valid_from)
    VALUES($1,'First','ZZ','XXX','active',statement_timestamp()-interval '1 hour')`, [goodList]);
  if (problem !== "missing") await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,valid_from,valid_to)
    VALUES($1,'Second',$2,'XXX',$3,statement_timestamp()-interval '1 hour',
      CASE WHEN $4::boolean THEN statement_timestamp()-interval '1 minute' END)`,
  [inactiveList, problem === "wrong settlement" ? "XY" : "ZZ", problem === "inactive" ? "draft" : "active", problem === "expired"]);
  const child = { schemaVersion: 1, variantId: data.skuId, mode: "one_time", minQty: 1, amountKind: "gross",
    unitPriceMinor: 1733, expected: { entryId: null, unitPriceMinor: null } } as const;
  data.payload.skus[0]!.priceOperations = [
    { ...child, commandKey: `publication-first-${sequence}`, priceListId: goodList },
    { ...child, commandKey: `publication-second-${sequence}`, priceListId: inactiveList },
  ];
  await save(data, 1);
  const commands = await prepare(data, 1, null);
  let changed = 0;
  let sqlFailure: string | undefined;
  const api = native(async (db, sql, args) => {
    const result = await db.query(sql, args).catch((error: Error) => { sqlFailure = error.message; throw error; });
    if (sql.startsWith("SELECT public.catalog_price_setup_apply_claimed") &&
        (result.rows[0]?.result as { outcome?: string } | undefined)?.outcome === "committed") changed++;
    return result;
  });
  const who = (await api.authorize(actor))!;
  expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(commands.publish, who), sqlFailure).toMatchObject(problem === "missing"
    ? { outcome: "validation_issue", reason: "price_list_not_found",
      message: "Select an installed, effective price list for the settlement region and currency, then prepare the draft again.",
      path: "skus.priceOperations.priceListId", subject: inactiveList }
    : { outcome: "validation_issue", reason: "price_list_not_active",
      message: "Activate the intended price list or select an effective list for the settlement region and currency." });
  expect(changed).toBe(1);
  expect((await pool.query("SELECT id FROM public.price_entries WHERE variant_id=$1", [data.skuId])).rows).toEqual([]);
  expect((await pool.query("SELECT idempotency_key FROM public.catalog_price_setup_receipts WHERE idempotency_key LIKE $1",
    [`publication-%-${sequence}`])).rows).toEqual([]);
  expect((await pool.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1", [data.productId])).rows).toEqual([]);
  if (problem === "inactive") {
    await pool.query("UPDATE public.price_lists SET status='active' WHERE id=$1", [inactiveList]);
    expect(await api.execute(commands.publish, who)).toMatchObject({ outcome: "committed" });
    expect((await pool.query("SELECT unit_price_minor FROM public.price_entries WHERE variant_id=$1", [data.skuId])).rows)
      .toEqual([{ unit_price_minor: 1733 }, { unit_price_minor: 1733 }]);
    const changed = authored(22), commandKey = `publication-first-${sequence}`;
    changed.payload.skus[0]!.priceOperations = [
      { ...child, commandKey, variantId: changed.skuId, priceListId: goodList, unitPriceMinor: 1800 },
    ];
    await save(changed, 1);
    const next = await prepare(changed, 1, null);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "conflict", reason: "command_key_reused",
      message: `Price command "${commandKey}". Give the changed price operation a fresh command key and prepare the draft again.` });
  }
});

it("asks the original administrator to replay a completed child price command", async () => {
  const data = authored(23), api = native(), who = (await api.authorize(actor))!;
  await save(data, 1);
  const first = await prepare(data, 1, null);
  expect(await api.execute(first.approve, who)).toMatchObject({ outcome: "committed" });
  const issued = await api.execute(first.publish, who);
  if (!("receipt" in issued) || !("head" in issued.receipt)) throw new Error(JSON.stringify(issued));

  const priceListId = randomUUID();
  await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,valid_from)
    VALUES($1,'Replay list','ZZ','XXX','active',statement_timestamp()-interval '1 hour')`, [priceListId]);
  const child = { schemaVersion: 1, commandKey: randomUUID(), priceListId, variantId: data.skuId,
    mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1200, expected: { entryId: null, unitPriceMinor: null } } as const;
  const text = pricing.canonicalCatalogPriceSetupCommand(child);
  const completed = await transaction(pool, async db => {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: otherActor, role: "authenticated" })]);
    return (await db.query("SELECT public.catalog_price_setup_apply($1,$2) AS result", [text, hash(text)])).rows[0]?.result;
  });
  expect(completed).toMatchObject({ outcome: "committed" });

  const payload = structuredClone(data.payload);
  const presentation = { title: "Revised article" };
  Object.assign(payload.product.sharedContent, { catalogAction: "revise", presentation });
  payload.skus[0]!.priceOperations = [child];
  payload.publication.operations = [{ op: "set_product_presentation", productSlug: data.slug, presentation }];
  await save(data, 2, payload);
  const next = await prepare(data, 2, issued.receipt.head);
  expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "unauthorized", reason: "operator_mismatch",
    message: "Have the administrator who completed the child price command replay it." });
  expect(await api.execute(next.publish, (await api.authorize(otherActor))!)).toMatchObject({ outcome: "committed" });
});

it.each(["publish", "revoke"] as const)("serializes %s before the competing command", async first => {
  const data = authored(first === "publish" ? 7 : 8);
  await save(data, 1);
  const commands = await prepare(data, 1, null);
  const inserted = latch(), release = latch(), waiting = latch();
  const leader = native(async (db, sql, args) => {
    const result = await db.query(sql, args);
    if (sql.startsWith("SELECT public.catalog_publication_record_command") &&
      JSON.parse(String(args?.[0])).action === first) {
      inserted.resolve();
      await release.promise;
    }
    return result;
  });
  const who = (await leader.authorize(actor))!;
  expect(await leader.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  const follower = native((db, sql, args) => {
    const result = db.query(sql, args);
    if (sql.includes("pg_advisory_xact_lock")) waiting.resolve();
    return result;
  });
  const claimant = (await follower.authorize(actor))!;
  const winner = leader.execute(commands[first], who);
  await Promise.race([inserted.promise, winner.then(result => { throw new Error(JSON.stringify(result)); })]);
  const next = follower.execute(first === "publish" ? commands.revoke : commands.publish, claimant);
  try { await waiting.promise; } finally { release.resolve(); }
  expect(await winner).toMatchObject({ outcome: "committed" });
  expect(await next).toMatchObject({ outcome: "conflict",
    reason: first === "publish" ? "publication_candidate_already_issued" : "publication_approval_missing" });
});

it("enforces marked GTIN uniqueness and still admits a later legacy unmarked identifier", async () => {
  const data = authored(9);
  await save(data, 1);
  const commands = await prepare(data, 1, null);
  const api = native(), who = (await api.authorize(actor))!;
  expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(commands.publish, who)).toMatchObject({ outcome: "committed" });
  const other = randomUUID();
  await pool.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,'later-legacy','Legacy article')", [other]);
  await pool.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,status,sellable_standalone) VALUES($1,$1,'LATER-LEGACY','Legacy article','draft',false)", [other]);
  const insert = (marker: string | null) => pool.query(`INSERT INTO public.catalog_sku_identifiers
    (catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,scheme)
    VALUES($1,'later-legacy','gtin',$2,'unit',1,$3)`, [other, data.barcode.padStart(14, "0"), marker]);
  await expect(insert("gs1:gtin")).rejects.toMatchObject({ code: "23505", constraint: "catalog_publication_gtin_key" });
  await expect(insert(null)).resolves.toMatchObject({ rowCount: 1 });
  expect((await pool.query("SELECT scheme FROM public.catalog_sku_identifiers WHERE catalog_sku_id=$1", [data.skuId])).rows)
    .toEqual([{ scheme: "gs1:gtin" }]);
});

it.each([
  ["document", "publication_document_required", 10],
  ["primarySkuId", "publication_primary_sku_required", 11],
  ["reserved carrier", "publication_reserved_carrier", 12],
] as const)("refuses %s before calling the recorder", async (field, reason, sequence) => {
  const data = authored(sequence);
  if (field === "reserved carrier") {
    const vector = publicationWireVectors.find(item => item.name === "reserved scalar in nested facts")!;
    const entry = data.payload.product.sharedContent.publicationSkus[0]!;
    entry.facts = vector.apply({ facts: entry.facts } as CatalogPublishedSku).facts as typeof entry.facts;
  } else {
    const skip = field === "document"
      ? ["move_document_pointer", "create_sku", "create_identifier", "set_primary_sku"] : ["set_primary_sku"];
    data.payload.publication.operations = data.payload.publication.operations.filter(operation => !skip.includes(operation.op));
  }
  await save(data, 1);
  const called: string[] = [];
  const api = native((db, sql, args) => { called.push(sql); return db.query(sql, args); });
  const who = (await api.authorize(actor))!;
  const preview = await api.prepareCandidate({ draftId: data.draftId, draftRevision: 1, expectedHead: null }, who);
  if (!("candidateRef" in preview)) throw new Error(JSON.stringify(preview));
  const { candidateRef, candidateDigest } = preview;
  expect(await api.execute({ candidateRef, candidateDigest, productId: data.productId, action: "approve",
    commandKey: randomUUID(), postStateDigest: "a".repeat(64) }, who)).toMatchObject({
    outcome: "validation_issue", reason, path: field === "reserved carrier" ?
      "product.sharedContent.publicationSkus.0.facts.values.0.cANonical_TeXt" : `product.${field}`,
  });
  expect(called.every(query => !query.includes("catalog_publication_record_command"))).toBe(true);
});

describe("publication activation prices", () => {
  const listId = randomUUID();
  const quoteListId = randomUUID();
  const authorListId = randomUUID();
  const legacyListId = randomUUID();
  beforeAll(async () => {
    await installActivationPrices(pool, listId);
    await installActivationPrices(quotePool, quoteListId);
    await installActivationPrices(authorPool, authorListId);
    await installActivationPrices(legacyPool, legacyListId, "legacy");
  });

  async function installActivationPrices(db: Pool, listId: string, pricing: "d2c" | "legacy" = "d2c") {
    await db.query("UPDATE public.price_lists SET status='draft' WHERE status='active'");
    await db.query(`INSERT INTO public.price_lists(id,name,region_code,currency,valid_from)
      VALUES($1,'Effective list','ZZ','XXX',statement_timestamp()-interval '1 hour')`, [listId]);
    if (pricing === "d2c") await db.query(`INSERT INTO public.subscription_price_policy_revisions
      (id,revision_no,price_list_id,region_code,currency,channel,effective_from,discount_bps,rounding_quantum_minor,rounding_rule,digest)
      SELECT id,1,$1,'ZZ','XXX','D2C',at,1000,10,'FLOOR_TO_QUANTUM',
        public.catalog_price_setup_policy_digest(id,1,$1,'ZZ','XXX','D2C',at,NULL,1000,10,'FLOOR_TO_QUANTUM')
      FROM (SELECT gen_random_uuid() AS id,date_trunc('milliseconds',statement_timestamp()-interval '1 hour') AS at) timing`, [listId]);
    const base = randomUUID();
    await db.query("INSERT INTO public.catalog_products(id,slug,name,status) VALUES($1,'priced-core','Core item','active')", [base]);
    await db.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,status,sellable_standalone)
      VALUES($1,$1,'PRICED-CORE','Core item','active',true)`, [base]);
    await seedBasePrice(base, db, listId);
    if (pricing === "legacy") await seedSubscriptionEntry(base, db, listId);
    const promotion = {
      status: "active", trigger_type: "automatic", code: null, discount_type: "percentage", applies_to_kind: "order_total",
      valid_from: "2020-01-01T00:00:00Z", valid_to: null, redemption_limit_global: null,
      region_availability: ["ZZ"], benefit_lane: "product", benefit_value_minor: null, v2_mirror_of: null,
    };
    for (const definition of [
      { ...promotion, id: "example:acquisition", promotion_engine_version: "promotion-engine.v2",
        discount_value: 50, stacking_rule: "exclusive", redemption_limit_per_customer: 1, benefit_kind: "target_percentage",
        benefit_value_bps: 5000, eligibility: { first_subscription_purchase: true },
        applies_to_payload: { cart_mode: "subscription", acquisitionTerms: {
          schemaVersion: "subscription-acquisition.v1", revision: "example:terms-1", delivery2DiscountBps: 3500,
        } } },
      { ...promotion, id: "example:bundle", promotion_engine_version: "promotion-engine.v1",
        discount_value: 5, stacking_rule: "stackable_with_any", redemption_limit_per_customer: null, benefit_kind: "percentage",
        benefit_value_bps: 500, eligibility: { min_cart_minor: 12000 }, applies_to_payload: { cart_mode: "one_time" } },
    ]) {
      const text = JSON.stringify(definition);
      await db.query(`INSERT INTO public.commerce_promotion_definitions(promotion_id,definition_fingerprint,definition,active)
        VALUES($1,$2,$3,true)`, [definition.id, hash(text), text]);
    }
    await db.query(`INSERT INTO public.platform_job_controls(job_name,active_driver,enabled,last_status,last_success_at,metadata)
      VALUES('platform-watchdog','worker',true,'success',statement_timestamp(),'{"promotionReady":true}'),
      ('promotion-claim-sweep','worker',true,'success',statement_timestamp(),'{}')
      ON CONFLICT(job_name) DO UPDATE SET enabled=excluded.enabled,last_status=excluded.last_status,
        last_success_at=excluded.last_success_at,metadata=excluded.metadata`);
    expect((await db.query("SELECT public.commerce_offer_policy_v2_readiness() AS result")).rows[0]?.result)
      .toMatchObject({ ready: true, reasons: [] });
  }

  async function seedBasePrice(skuId: string, db = pool, priceListId: string = listId) {
    const id = randomUUID();
    await db.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,amount_kind,unit_price_minor,valid_from)
      VALUES($1,$2,$3,'one_time',1,'gross',1000,statement_timestamp()-interval '1 minute')`, [id, priceListId, skuId]);
    return id;
  }

  async function seedSubscriptionEntry(skuId: string, db: Pool, priceListId: string) {
    const id = randomUUID();
    await db.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,amount_kind,unit_price_minor,valid_from)
      VALUES($1,$2,$3,'subscription',1,'gross',900,statement_timestamp()-interval '1 minute')`, [id, priceListId, skuId]);
    return id;
  }

  const builderSku = (code: string, sequence: number, grams: string) => ({
    code, title: code, netContent: { dimension: "mass", unit: "openlup:g", unscaled: grams, scale: 0 } as const,
    grossMass: { dimension: "mass", unit: "openlup:g", unscaled: "120", scale: 0 } as const,
    identifiers: [{ scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(sequence),
      packagingLevel: "unit" as const, isPrimary: true }],
    sell: { oneTime: true, subscription: false }, facts: { derived: 12 }, logisticsRef: `example:fulfillment/${code}`,
  });

  it("requires a released SKU before changing its eligibility", async () => {
    const { release, activation } = buildCatalogReleaseDraftV3({ namespace: "example",
      type: { key: installed.key, version: installed.version }, slug: "new-eligibility", name: "New eligibility",
      presentation: { title: "New eligibility" }, skus: [{ ...builderSku("NEW-ELIGIBILITY", 209, "100"),
        options: { finish: { kind: "choice", value: "matte" } }, attributes: { finish: "matte" } }] });
    const payload = structuredClone(release.payload);
    payload.product.sharedContent.requestedModes = activation.payload.product.sharedContent.requestedModes;
    payload.publication.operations.push(...activation.payload.publication.operations.filter(operation => operation.op === "set_eligibility"));
    const draftId = randomUUID();
    await save({ draftId, payload }, 1, payload, authorPool);
    const api = native(undefined, authorPool);
    const result = await api.prepareCandidate({ draftId, draftRevision: 1, expectedHead: null }, (await api.authorize(actor))!);
    expect(result).toMatchObject({ preparation: { structural: { outcome: "blocked-input", issues: [
      { code: "catalog_publication_operation_source_mismatch", path: "publication.operations.7", subject: "NEW-ELIGIBILITY" },
    ] } } });
  });

  async function publishBuiltProduct(input: CatalogProductInput, pricing: "d2c" | "d2c-recovery" | "legacy") {
    const db = pricing === "legacy" ? legacyPool : authorPool;
    const priceListId = pricing === "legacy" ? legacyListId : authorListId;
    const { release, activation } = buildCatalogReleaseDraftV3(input);
    const data = { productId: release.payload.product.id, draftId: randomUUID(), payload: release.payload };
    const api = native(undefined, db), who = (await api.authorize(actor))!;
    const states = async () => (await db.query(`SELECT p.status AS product_status, s.status, h.publication_id
      FROM public.catalog_products p JOIN public.catalog_skus s ON s.product_id=p.id
      JOIN public.catalog_publication_heads h ON h.product_id=p.id WHERE p.id=$1`, [data.productId])).rows;
    await save(data, 1, release.payload, db);
    const first = await prepare(data, 1, null, db);
    expect(await api.execute(first.approve, who)).toMatchObject({ outcome: "committed" });
    const initial = await api.execute(first.publish, who);
    if (!("receipt" in initial) || !("head" in initial.receipt)) throw new Error(JSON.stringify(initial));
    const releaseHead = initial.receipt.head;
    const draftStates = input.skus.map(() => ({ product_status: "draft", status: "draft", publication_id: releaseHead.publicationId }));
    expect(await states()).toEqual(draftStates);
    async function seedBasePrices() {
      for (const sku of release.payload.skus) await seedBasePrice(sku.id, db, priceListId);
    }
    if (pricing !== "d2c-recovery") await seedBasePrices();
    await save(data, 2, activation.payload, db);
    const next = await prepare(data, 2, releaseHead, db);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    async function expectPriceRefusal() {
      expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "validation_issue", reason: "publication_sku_price_not_ready" });
      expect(await states()).toEqual(draftStates);
    }
    if (pricing === "d2c-recovery") {
      await expectPriceRefusal();
      await seedBasePrices();
      const conflicting = await seedSubscriptionEntry(release.payload.skus[0]!.id, db, priceListId);
      await expectPriceRefusal();
      await db.query("UPDATE public.price_entries SET active=false WHERE id=$1", [conflicting]);
    }
    if (pricing === "legacy") {
      await expectPriceRefusal();
      for (const sku of release.payload.skus) await seedSubscriptionEntry(sku.id, db, priceListId);
    }
    const result = await api.execute(next.publish, who);
    if (!("receipt" in result) || !("head" in result.receipt)) throw new Error(JSON.stringify(result));
    expect(result.outcome).toBe("committed");
    return { head: result.receipt.head, skus: activation.payload.skus };
  }

  it("two_skus_build_release_price_then_activate", async () => {
    const { head, skus } = await publishBuiltProduct({ namespace: "example", type: { key: installed.key, version: installed.version },
      slug: "two-finishes", name: "Example article", presentation: { title: "Example article" }, skus: [
        { ...builderSku("FINISH-MATTE", 203, "100"), primary: true, minQuantity: 2, options: { finish: { kind: "choice", value: "matte" } }, attributes: { finish: "matte" } },
        { ...builderSku("FINISH-GLOSS", 204, "100"), options: { finish: { kind: "choice", value: "gloss" } }, attributes: { finish: "gloss" } },
      ] }, "d2c-recovery");
    const membership = await readPostgresCatalogMembershipPage(authorPool, { offerVersion: "classic", limit: 100, mode: "one_time" });
    if (!("protocol" in membership) || membership.protocol !== "governed") throw new Error(JSON.stringify(membership));
    expect(membership.items.map(({ skuId, logisticsRef, head }) => ({ skuId, logisticsRef, head })))
      .toEqual(skus.map(sku => ({ skuId: sku.id, logisticsRef: sku.logisticsRef, head })).sort((a, b) => a.skuId.localeCompare(b.skuId)));
  });

  it("batches multi-sku projection, gtin, identifier, price context lock and effective price checks", async () => {
    const recorded: { sql: string; args: unknown[] | undefined }[] = [];
    const api = native((db, sql, args) => {
      recorded.push({ sql, args });
      return db.query(sql, args);
    }, authorPool);
    const who = (await api.authorize(actor))!;
    const { release, activation } = buildCatalogReleaseDraftV3({
      namespace: "example",
      type: { key: installed.key, version: installed.version },
      slug: "batched-two-finishes",
      name: "Batched example article",
      presentation: { title: "Batched example article" },
      skus: [
        { ...builderSku("BATCH-MATTE", 291, "100"), primary: true, options: { finish: { kind: "choice", value: "matte" } }, attributes: { finish: "matte" } },
        { ...builderSku("BATCH-GLOSS", 292, "100"), options: { finish: { kind: "choice", value: "gloss" } }, attributes: { finish: "gloss" } },
      ],
    });
    const data = { productId: release.payload.product.id, draftId: randomUUID(), payload: release.payload };
    await save(data, 1, release.payload, authorPool);
    const first = await prepare(data, 1, null, authorPool);
    expect(await api.execute(first.approve, who)).toMatchObject({ outcome: "committed" });

    recorded.length = 0;
    const initial = await api.execute(first.publish, who);
    if (!("receipt" in initial) || !("head" in initial.receipt)) throw new Error(JSON.stringify(initial));
    const count = (pattern: RegExp) => recorded.filter(entry => pattern.test(entry.sql)).length;
    expect(count(/current_user\s*=\s*'openlup_catalog_publication'/u)).toBe(1);
    expect(count(/lpad\(i\.normalized_value,14,'0'\)/u)).toBe(1);
    expect(count(/INSERT INTO public\.catalog_skus\(/u)).toBe(1);
    expect(count(/UPDATE public\.catalog_skus s SET/u)).toBe(1);
    expect(count(/INSERT INTO public\.catalog_sku_identifiers AS i/u)).toBe(1);

    const pricedActivation = structuredClone(activation.payload);
    for (const sku of pricedActivation.skus) {
      sku.priceOperations = [{
        schemaVersion: 1, commandKey: randomUUID(), variantId: sku.id, priceListId: authorListId,
        mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1500,
        expected: { entryId: null, unitPriceMinor: null },
      }];
    }
    await save(data, 2, pricedActivation, authorPool);
    const next = await prepare(data, 2, initial.receipt.head, authorPool);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });

    recorded.length = 0;
    const activated = await api.execute(next.publish, who);
    expect(activated).toMatchObject({ outcome: "committed" });
    expect(count(/current_user\s*=\s*'openlup_catalog_publication'/u)).toBe(1);
    expect(count(/lpad\(i\.normalized_value,14,'0'\)/u)).toBe(1);
    const lockQueries = recorded.filter(entry => /public\.catalog_price_setup_lock_context\(/u.test(entry.sql));
    expect(lockQueries).toHaveLength(1);
    expect(lockQueries[0]!.args?.[1]).toEqual(pricedActivation.skus.map(sku => sku.id).sort());
    expect(count(/UPDATE public\.catalog_skus s SET/u)).toBe(1);
    expect(count(/INSERT INTO public\.catalog_sku_identifiers AS i/u)).toBe(1);
    expect(count(/FOR NO KEY UPDATE OF entry/u)).toBe(1);
  });

  it("quantity_option_in_ml_with_gram_net_content_publishes", async () => {
    const volume = { dimension: "volume", unit: "example:ml", unscaled: "50", scale: 0 } as const;
    const { skus } = await publishBuiltProduct({ namespace: "example", type: { key: volumeType.key, version: volumeType.version },
      slug: "labelled-volume", name: "Labelled volume", presentation: { title: "Labelled volume" }, skus: [
        { ...builderSku("VOLUME-50ML", 205, "52"), grossMass: { dimension: "mass", unit: "openlup:g", unscaled: "60", scale: 0 },
          options: { volume: { kind: "quantity", value: volume } }, attributes: { volume } },
      ] }, "d2c");
    expect((await authorPool.query("SELECT net_weight_g, option_values->'volume'->'value' AS volume FROM public.catalog_skus WHERE id=$1",
      [skus[0]!.id])).rows).toEqual([{ net_weight_g: 52, volume }]);
  });

  it("activates with a stored subscription price when the list has no D2C policy history", async () => {
    const { head } = await publishBuiltProduct({ namespace: "example", type: { key: installed.key, version: installed.version },
      slug: "legacy-priced-item", name: "Legacy priced item", presentation: { title: "Legacy priced item" }, skus: [
        { ...builderSku("LEGACY-PRICE", 206, "100"), options: { finish: { kind: "choice", value: "matte" } },
          attributes: { finish: "matte" } },
      ] }, "legacy");
    expect(head.revision).toBe(2);
  });

  async function approvedActivation(sequence: number, isAddon: boolean, missing?: "logistics" | "purchase mode",
    { grams = 100, governed = false, db = pool, internalIdentifier, bundledPrice = false }: {
      grams?: number; governed?: boolean; db?: Pool; internalIdentifier?: DraftIdentifier; bundledPrice?: boolean;
    } = {}) {
    const data = authored(sequence, internalIdentifier), api = native(undefined, db), who = (await api.authorize(actor))!;
    const sku = data.payload.skus[0]!;
    sku.netContent = { ...sku.netContent!, unscaled: String(grams) };
    sku.grossMass = { ...sku.netContent, unscaled: String(grams + 10) };
    if (missing !== "logistics") sku.logisticsRef = "example:logistics";
    data.payload.product.sharedContent.publicationSkus[0]!.isAddon = isAddon;
    const create = data.payload.publication.operations.find(operation => operation.op === "create_sku")!;
    create.isAddon = isAddon;
    if (sku.logisticsRef) data.payload.publication.operations.push({ op: "set_sku_metadata", skuCode: data.code, logisticsRef: sku.logisticsRef });
    const draft: CatalogDraftPayloadV3 | CatalogDraftPayloadV4 = governed
      ? { ...data.payload, schemaVersion: 4 } : data.payload;
    let revision = 1;
    if (internalIdentifier) {
      const missing = structuredClone(draft);
      missing.skus[0]!.identifiers = [];
      missing.publication.operations = missing.publication.operations.filter(operation => operation.op !== "create_identifier");
      await save(data, revision, missing, db);
      const blocked = await api.prepareCandidate({ draftId: data.draftId, draftRevision: revision, expectedHead: null }, who);
      expect(blocked).toMatchObject({ preparation: { structural: { outcome: "blocked-input", issues: expect.arrayContaining([
        { code: "unit_trade_identifier_missing", path: "skus.0.identifiers", phase: "structural", subject: data.code,
          message: "Add a valid unit trade identifier to the SKU, then prepare the draft again. For a product without a GS1 barcode, mint one with catalogInternalGtin." },
      ]) } } });
      revision += 1;
    }
    await save(data, revision, draft, db);
    const first = await prepare(data, revision, null, db);
    expect(await api.execute(first.approve, who)).toMatchObject({ outcome: "committed" });
    const issue = await api.execute(first.publish, who);
    if (!("receipt" in issue) || !("head" in issue.receipt)) throw new Error(JSON.stringify(issue));

    const payload = structuredClone(draft);
    if (bundledPrice) payload.skus[0]!.priceOperations = [{ schemaVersion: 1, commandKey: randomUUID(), variantId: data.skuId,
      priceListId: listId, mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1000,
      expected: { entryId: null, unitPriceMinor: null } }];
    const membership = { skuCode: data.code, admitted: true, offerVersion: "example:open" };
    const content = payload.product.sharedContent;
    content.catalogAction = "revise";
    content.offerMemberships = [membership];
    content.requestedModes = [{ skuCode: data.code, modes: ["one_time"] }];
    const eligibility = [
      { op: "set_eligibility", skuCode: data.code, sellableStandalone: true, sellableInSubscription: false },
      { op: "set_offer_membership", ...membership },
    ] as const;
    payload.publication.operations = payload.schemaVersion === 4 ? [
      { op: "set_product_lifecycle", productSlug: data.slug, expectedState: "draft", state: "active", children: [] },
      { op: "set_sku_lifecycle", skuCode: data.code, expectedState: "draft", state: "active" },
      ...eligibility,
    ] : [
      { op: "set_product_status", productSlug: data.slug, status: "active" },
      { op: "set_sku_status", skuCode: data.code, status: "active" },
      ...eligibility,
    ];
    if (missing === "purchase mode") {
      content.requestedModes = [{ skuCode: data.code, modes: [] }];
      content.offerMemberships = [];
      payload.publication.operations = payload.publication.operations.slice(0, 1);
    }
    await save(data, revision + 1, payload, db);
    const next = await prepare(data, revision + 1, issue.receipt.head, db);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    const command = governed ? {
      ...next.publish, changes: [{ variantId: data.skuId, expectedRevision: 1, state: "active" }],
    } as const : next.publish;
    return { ...data, api, who, command, head: issue.receipt.head };
  }

  it("projects only recognized readiness evidence and rolls back the staged Publish until exact retry", async () => {
    const { command, productId, skuId, head } = await approvedActivation(71, false, undefined, { bundledPrice: true });
    let inject: (sql: string, result: Awaited<ReturnType<PgQueryExecutor["query"]>>) => Awaited<ReturnType<PgQueryExecutor["query"]>>;
    const api = native(async (db, sql, args) => inject(sql, await db.query(sql, args)));
    const who = (await api.authorize(actor))!;
    const probe = (sql: string) => sql.startsWith("SELECT public.commerce_offer_policy_v2_readiness()");
    const writer = (sql: string) => sql.startsWith("SELECT public.catalog_price_setup_apply_claimed");
    const project = (sql: string) => sql.includes("list.id AS list_id, price.invalid_shape");
    const remedies: Record<string, string> = {
      bundle_5_policy_invalid: "Fix: Restore exactly one qualifying automatic one-time bundle with the promotion owner.",
      promotion_claim_sweep_not_ready: "Fix: Ask the operations owner to enable the promotion claim sweep and verify its configured driver can run it. Recheck: Wait for the next run or have the owner trigger one. Verify successful evidence from the past 15 minutes.",
      promotion_watchdog_not_ready: "Fix: Ask the operations owner to enable the watchdog, verify its operations principal is active, and resolve any enabled failed jobs. Recheck: Wait for the next run or have the owner trigger one. Verify a healthy, successful watchdog run from the past six hours.",
    };
    const refuse = async (subject: string, hard = false) => {
      const result = await api.execute(command, who);
      expect(result).toEqual({ outcome: hard ? "dependency_unavailable" : "validation_issue",
        reason: hard ? "publication_authority_unavailable" : "publication_price_readiness", path: "pricing.readiness", subject,
        message: expect.stringMatching(/^Observed: .+ Cause: .+ Fix: .+ Recheck: .+$/u) });
      expect(JSON.stringify(result)).not.toContain("unapproved_input");
      if (Object.hasOwn(remedies, subject)) expect(result).toHaveProperty("message", expect.stringContaining(remedies[subject]!));
      expect((await pool.query("SELECT publication_id FROM public.catalog_publication_heads WHERE product_id=$1", [productId])).rows)
        .toEqual([{ publication_id: head.publicationId }]);
      expect((await pool.query("SELECT id FROM public.price_entries WHERE variant_id=$1", [skuId])).rows).toEqual([]);
    };
    inject = (sql, result) => project(sql) ? { rows: result.rows.map(row => ({ ...row, list_id: randomUUID() })) } : result;
    await refuse("effective_price_list_changed");
    inject = (sql, result) => project(sql) ? { rows: result.rows.map(row => ({ ...row, list_id: null })) } : result;
    expect(await api.execute(command, who)).toMatchObject({ reason: "price_list_not_active" });
    const raise = (site: typeof probe, code: string, message: string, detail?: string) => {
      inject = (sql, result) => {
        if (site(sql)) throw Object.assign(new Error(message), { code, detail });
        return result;
      };
    };
    for (const reason of pricing.CATALOG_PRICE_SETUP_HARD_REFUSALS) {
      for (const site of [probe, writer]) {
        raise(site, "55000", "catalog_price_setup_" + reason, "unapproved_input");
        await refuse(reason, true);
      }
    }
    for (const reason of ["first_subscription_pair_invalid", "first_subscription_mirror_not_ready", "bundle_5_policy_invalid",
      "catalog_1490_legacy_1340_invalid", "promotion_claim_sweep_not_ready", "promotion_watchdog_not_ready",
      "legacy_frozen_records_invalid", "automatic_v2_money_invalid"]) {
      inject = (sql, result) => probe(sql) ? { rows: [{ result: { ready: false, reasons: ["unapproved_input", reason] } }] } : result;
      await refuse(reason);
    }
    inject = (sql, result) => probe(sql) ? { rows: [{ result: { ready: false, reasons: Array(33).fill("bundle_5_policy_invalid") } }] } : result;
    await refuse("readiness_unverified");
    inject = (sql, result) => probe(sql) ? { rows: [] } : result;
    await refuse("readiness_unverified");
    raise(writer, "55000", "catalog_price_setup_readiness_would_fail", '["unapproved_input","bundle_5_policy_invalid"]');
    await refuse("bundle_5_policy_invalid");
    raise(writer, "55000", "catalog_price_setup_readiness_would_fail", "unapproved_input");
    await refuse("readiness_unverified");
    for (const [site, code, message] of [
      [writer, "22023", "catalog_price_setup_readiness_would_fail"],
      [probe, "55000", "catalog_price_setup_readiness_would_fail"],
      [probe, "55000", "catalog_price_setup_unapproved_input"],
      [writer, "22023", "catalog_price_setup_settlement_context_unverified"],
    ] as const) {
      raise(site, code, message);
      const result = await api.execute(command, who);
      expect(result).toMatchObject({ outcome: "dependency_unavailable", reason: "publication_authority_unavailable" });
      expect(result).not.toHaveProperty("subject");
    }
    raise(writer, "40001", "catalog_price_setup_expected_state_mismatch");
    expect(await api.execute(command, who)).toMatchObject({ outcome: "conflict", reason: "publication_price_changed" });
    inject = (_sql, result) => result;
    expect(await api.execute(command, who)).toMatchObject({ outcome: "committed" });
    expect(await api.execute(command, who)).toMatchObject({ outcome: "replayed" });
    expect((await pool.query("SELECT id FROM public.price_entries WHERE variant_id=$1", [skuId])).rows).toHaveLength(1);
  });

  it.each(["restore first", "enable first"] as const)("commits governed withdrawal, parent-only restore and %s", async order => {
    const data = authored(order === "restore first" ? 81 : 82), api = native(), who = (await api.authorize(actor))!;
    const payload: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
    const sku = payload.skus[0]!;
    sku.grossMass = { ...sku.netContent!, unscaled: "110" };
    sku.logisticsRef = "example:logistics";
    payload.publication.operations.push({ op: "set_sku_metadata", skuCode: data.code, logisticsRef: sku.logisticsRef });
    const reads = createPostgresCatalogPublicationReads({ transactions: { run: work => transaction(pool, work) },
      authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }) });
    const reader = (await reads.authorize(null))!;
    const issue = async (revision: number, previous: CatalogHeadRef | null, changes: CatalogPublishCommand["changes"] = []) => {
      await save(data, revision, payload);
      const commands = await prepare(data, revision, previous);
      expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
      const publish = { ...commands.publish, changes };
      const result = await api.execute(publish, who);
      if (result.outcome !== "committed" || !("head" in result.receipt)) throw Error(JSON.stringify(result));
      expect(result.receipt.schemaVersion).toBe(3);
      return { publish, result, head: result.receipt.head };
    };
    const initial = await issue(1, null);
    expect(await reads.readbackV2(initial.head)).toMatchObject({ outcome: "unsupported",
      reason: "catalog_publication_use_readback_v3", message: "Read this governed issue with readbackV3." });
    const entry = await seedBasePrice(data.skuId);
    const membership = { skuCode: data.code, admitted: true, offerVersion: "example:governed" };
    const enable = { op: "set_eligibility", skuCode: data.code, sellableStandalone: true, sellableInSubscription: true } as const;
    const restore = { op: "restore_sku", skuCode: data.code, expectedState: "withdrawn" } as const;
    const content = payload.product.sharedContent;
    content.catalogAction = "revise";
    content.offerMemberships = [membership];
    content.requestedModes = [{ skuCode: data.code, modes: ["one_time", "subscription"] }];
    payload.publication.operations = [
      { op: "set_product_lifecycle", productSlug: data.slug, expectedState: "draft", state: "active", children: [] },
      { op: "set_sku_lifecycle", skuCode: data.code, expectedState: "draft", state: "active" },
      enable, { op: "set_offer_membership", ...membership },
    ];
    const active = await issue(2, initial.head, [{ variantId: data.skuId, expectedRevision: 1, state: "active" }]);
    payload.publication.operations = [{ op: "set_product_lifecycle", productSlug: data.slug, expectedState: "active", state: "withdrawn",
      children: [{ skuCode: data.code, expectedState: "active" }] }];
    const withdrawn = await issue(3, active.head, [{ variantId: data.skuId, expectedRevision: 2, state: "withdrawn" }]);
    const dark = await reads.readbackV3(withdrawn.head);
    expect(dark).toMatchObject({ schemaVersion: 3, product: { lifecycleState: "withdrawn" }, items: [{
      facts: { status: "active", lifecycleState: "withdrawn", memberships: [{ admitted: true, offerVersion: membership.offerVersion }],
        sellableStandalone: false, sellableInSubscription: false, netContent: sku.netContent, grossMass: sku.grossMass,
        source: { revision: 3 } },
    }] });
    await expect(pool.query("UPDATE public.catalog_products SET status='draft' WHERE id=$1", [data.productId]))
      .rejects.toMatchObject({ constraint: "catalog_lifecycle_raw_status_fenced" });
    await expect(pool.query("UPDATE public.catalog_skus SET sellable_in_subscription=true WHERE id=$1", [data.skuId]))
      .rejects.toMatchObject({ constraint: "catalog_lifecycle_raw_status_fenced" });
    const legacy = structuredClone(data.payload);
    legacy.product.sharedContent.catalogAction = "revise";
    legacy.publication.operations = [{ op: "set_product_status", productSlug: data.slug, status: "active" }];
    const downgrade = canonicalCatalogDraftJson({ schemaVersion: 3, action: "revise", draftId: data.draftId,
      expectedRevision: 3, commandKey: "legacy-status", payload: legacy });
    expect(await createPostgresCatalogDraftStoreV4(pool).apply({ canonicalCommand: downgrade, fingerprint: hash(downgrade), actorId: actor }))
      .toMatchObject({ outcome: "validation_issue" });

    payload.publication.operations = [{ op: "restore_product", productSlug: data.slug, expectedState: "withdrawn" }];
    const parent = await issue(4, withdrawn.head);
    expect(parent.result.receipt).toMatchObject({ changes: [] });
    const parentPage = await reads.readbackV3(parent.head);
    expect(parentPage).toMatchObject({ product: { lifecycleState: "active" }, items: [{
      reference: "items" in dark ? dark.items[0]!.reference : undefined,
      facts: { lifecycleState: "withdrawn", sellableStandalone: false, sellableInSubscription: false },
    }] });

    payload.publication.operations = order === "restore first" ? [restore, enable] : [enable, restore];
    sku.priceOperations = [{ schemaVersion: 1, commandKey: randomUUID(), variantId: data.skuId, priceListId: listId,
      mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1500, expected: { entryId: entry, unitPriceMinor: 1000 } }];
    const saved = await save(data, 5, payload);
    expect(saved.payload).toEqual(payload);
    const commands = await prepare(data, 5, parent.head);
    const publish = { ...commands.publish, changes: [{ variantId: data.skuId, expectedRevision: 3, state: "active" as const }] };
    expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
    expect(await api.execute(commands.revoke, who)).toMatchObject({ outcome: "committed" });
    expect(await api.execute(publish, who)).toMatchObject({ outcome: "conflict", reason: "publication_approval_missing" });
    expect(await api.execute({ ...commands.approve, commandKey: randomUUID() }, who)).toMatchObject({ outcome: "committed" });

    const fail = native(async (db, sql, args) => {
      const value = await db.query(sql, args);
      if (sql.includes("catalog_publication_record_command")) await db.query("SELECT 1/0");
      return value;
    });
    expect(await fail.execute(publish, (await fail.authorize(actor))!)).toMatchObject({ outcome: "dependency_unavailable" });
    expect((await pool.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND active", [data.skuId])).rows)
      .toEqual([{ id: entry }]);
    expect(await reads.receipt({ productId: data.productId, commandKey: publish.commandKey }, reader)).toEqual({ outcome: "absent" });
    expect((await pool.query("SELECT count(*)::int AS count FROM public.outbox_events WHERE aggregate_id=$1 AND aggregate_type='catalog.publication'",
      [data.productId])).rows).toEqual([{ count: 4 }]);
    const restored = await api.execute(publish, who);
    expect(restored).toMatchObject({ outcome: "committed", receipt: { schemaVersion: 3, changes: [{ state: "active", variantRevision: 4 }] } });
    const connection = new Pool({ connectionString: container.connectionString });
    try {
      const reopened = native(undefined, connection);
      reopened.disableRules();
      expect(await reopened.execute(withdrawn.publish, (await reopened.authorize(actor))!)).toEqual({ ...withdrawn.result, outcome: "replayed" });
    } finally { await connection.end(); }
  });

  it("asks for the logistics reference on the SKU being activated", async () => {
    const { api, who, command, code } = await approvedActivation(24, false, "logistics");
    expect(await api.execute(command, who)).toMatchObject({ outcome: "validation_issue",
      reason: "catalog_publication_v3_activation_readiness_failed", path: "skus.0.logisticsRef",
      message: `SKU ${code}. Supply the logistics reference for this SKU.` });
  });

  it("asks for a purchase mode on the primary SKU before product activation", async () => {
    const { api, who, command } = await approvedActivation(25, false, "purchase mode");
    expect(await api.execute(command, who)).toMatchObject({ outcome: "validation_issue",
      reason: "catalog_publication_v3_active_primary_required", path: "product.primarySkuId",
      message: "Activate the primary SKU with a purchase mode, or leave the product in draft." });
  });

  it("refuses an unpriced add-on even when the store passes readiness and rolls back activation", async () => {
    const { api, who, command, code, skuId, productId, head } = await approvedActivation(18, true);
    expect(await api.execute(command, who)).toMatchObject({ outcome: "validation_issue", reason: "publication_sku_price_not_ready",
      message: expect.stringContaining(`SKU ${code}. Set a positive gross base price`) });
    expect((await pool.query(`SELECT s.status,s.sellable_standalone,p.status AS product_status,h.publication_id
      FROM public.catalog_skus s JOIN public.catalog_products p ON p.id=s.product_id
      JOIN public.catalog_publication_heads h USING(product_id) WHERE s.id=$1`, [skuId])).rows)
      .toEqual([{ status: "draft", sellable_standalone: false, product_status: "draft", publication_id: head.publicationId }]);
    expect((await pool.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1", [productId])).rows).toHaveLength(1);
    expect((await pool.query("SELECT command_key FROM public.catalog_operator_receipts WHERE scope_id=$1 AND command_key=$2",
      [productId, command.commandKey])).rows).toEqual([]);
    await seedBasePrice(skuId);
    const override = (await pool.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
      VALUES($1,$2,'any',1000,statement_timestamp()-interval '1 minute') RETURNING id`, [listId, skuId])).rows[0]?.id;
    expect(await api.execute(command, who)).toMatchObject({ outcome: "validation_issue", reason: "publication_sku_price_shape_invalid",
      message: expect.stringContaining(`SKU ${code}. Use gross one-time or subscription pricing`) });
    await pool.query("DELETE FROM public.price_entries WHERE id=$1", [override]);
    expect(await api.execute(command, who)).toMatchObject({ outcome: "committed" });
  });

  it("publishes a zero-price-operation activation on an occupied store and rolls back on incomplete proof", async () => {
    const store = await acquisitionFixture();
    const db = store.owner;
    try {
      const publicationList = randomUUID();
      await db.query("DELETE FROM public.price_entries WHERE price_list_id=$1", [store.list]);
      await db.query("DELETE FROM public.catalog_skus WHERE id=$1", [store.product]);
      await db.query("INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX') ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text");
      await db.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
      await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,'publisher@example.invalid')", [actor]);
      await db.query(`INSERT INTO public.platform_human_memberships
        (principal_id,role,membership_state,membership_provenance,membership_accepted_at)
        VALUES($1,'admin','active','legacy',statement_timestamp())`, [actor]);
      await db.query(`INSERT INTO public.catalog_type_versions(type_key,version,definition,definition_digest,validator_ref)
        VALUES($1,1,'{}',$2,$3)`, [installed.key,catalogDefinitionDigest(installed),installed.validatorRef]);
      await installActivationPrices(db, publicationList);
      const eligible = await approvedActivation(211,false,undefined,{db});
      const blocked = await approvedActivation(212,false,undefined,{db});
      await seedBasePrice(eligible.skuId,db,publicationList);
      await seedBasePrice(blocked.skuId,db,publicationList);
      const id = await boundOneTimePurchase(store.runtime,"PRICED-CORE",1000,"XXX","priced-core");
      const publisher = native(undefined,await store.publication());
      const who = (await publisher.authorize(actor))!;
      expect(await publisher.execute(eligible.command,who)).toMatchObject({outcome:"committed"});
      await db.query("UPDATE public.outbox_events SET metadata=metadata-'boundary' WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'",[id]);
      const state = async () => (await db.query(`SELECT p.status,s.sellable_standalone,h.publication_id FROM public.catalog_products p
        JOIN public.catalog_skus s ON s.product_id=p.id JOIN public.catalog_publication_heads h USING(product_id) WHERE s.id=$1`,
      [blocked.skuId])).rows;
      const before = await state();
      expect(await publisher.execute(blocked.command,who)).toMatchObject({outcome:"dependency_unavailable"});
      expect(await state()).toEqual(before);
      expect((await db.query("SELECT 1 FROM public.catalog_operator_receipts WHERE scope_id=$1 AND command_key=$2",
        [blocked.productId,blocked.command.commandKey])).rows).toEqual([]);
    } finally { await store.close(); }
  }, postgresSetupTimeoutMs);

  it("sku_with_internal_identifier_publishes_and_quotes", async () => {
    const identifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(202), packagingLevel: "unit" } as const;
    const { api, who, command, code, skuId, slug } =
      await approvedActivation(202, false, undefined, { db: quotePool, internalIdentifier: identifier });
    await seedBasePrice(skuId, quotePool, quoteListId);
    expect(await api.execute(command, who)).toMatchObject({ outcome: "committed" });
    await transaction(quotePool, async db => {
      // The price-readiness seed has no document and cannot participate in the quote read.
      await db.query("UPDATE public.catalog_skus SET sellable_standalone=false WHERE sku='PRICED-CORE'");
      const catalog = createPostgresCommerceQuoteCatalogReadPort(db, { verifyDocument: async (payload, envelope) => {
        expect(payload).toEqual(authoredPublicationDocument(envelope.product.slug));
      } });
      expect(await catalog.listQuoteCatalogItems()).toContainEqual(expect.objectContaining({
        skuId, skuCode: code, variantId: skuId, productSlug: slug, sellability: { oneTime: true, subscription: false },
      }));
      await db.query("UPDATE public.catalog_skus SET sellable_standalone=true WHERE sku='PRICED-CORE'");
    });
  });

  it.each([
    { sequence: 182, grams: 1, receiptVersion: 2 },
    { sequence: 183, grams: 100, receiptVersion: 2 },
    { sequence: 184, grams: 2_147_483_647, receiptVersion: 2 },
    { sequence: 185, grams: 125, receiptVersion: 3 },
  ])("quotes a requested SKU from a v$receiptVersion publication with $grams grams and independent gross", async ({ sequence, grams, receiptVersion }) => {
    const governed = receiptVersion === 3;
    const { api, who, command, code, skuId, slug } = await approvedActivation(sequence, false, undefined, { grams, governed, db: quotePool });
    await seedBasePrice(skuId, quotePool, quoteListId);
    expect(await api.execute(command, who)).toMatchObject({ outcome: "committed", receipt: { schemaVersion: receiptVersion } });
    expect((await quotePool.query(`SELECT net_weight_g, gross_mass_unscaled::text AS gross,
      publication_facts->'schemaVersion' AS facts_version FROM public.catalog_skus WHERE id=$1`, [skuId])).rows)
      .toEqual([{ net_weight_g: grams, gross: String(grams + 10), facts_version: governed ? 3 : null }]);
    const db = await quotePool.connect();
    try {
      await db.query("BEGIN");
      // The price-readiness seed has no document. Every published fixture stays visible to the released scan.
      await db.query("UPDATE public.catalog_skus SET sellable_standalone=false WHERE sku='PRICED-CORE'");
      const catalog = createPostgresCommerceQuoteCatalogReadPort(db, { verifyDocument: async (payload, envelope) => {
        expect(payload).toEqual(authoredPublicationDocument(envelope.product.slug));
        expect(envelope.documentRevision.digest).toBe(hash(canonicalCatalogDraftJson(payload)));
      } });
      const quote = createCharacterizationQuote(pricing, catalog, pricing.createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db)));
      const result = await quote.createServerAuthoritativeQuote({ mode: "one_time", promoCodes: [], lines: [{ sku: code, quantity: 2 }] });
      // Pinned integrated main b30c9f805 offers the net grams and prices two sale units at 2,000.
      expect(result.quote).toMatchObject({ totalGross: { amountMinor: 2000, currency: "XXX" }, context: { grams: [grams] },
        lines: [{ sku: code, productSlug: slug, quantity: 2, unitPriceGross: { amountMinor: 1000, currency: "XXX" } }] });
    } finally {
      await db.query("ROLLBACK").finally(() => db.release());
    }
  });

  it("returns publication busy when activation reaches the purchase fence and commits on retry", async () => {
    const { api, who, command, head, productId, skuId } =
      await approvedActivation(186, false, undefined, { governed: true, db: quotePool });
    await seedBasePrice(skuId, quotePool, quoteListId);
    const { rows: [client] } = await quotePool.query<{ id: string }>(
      "INSERT INTO public.clients(email) VALUES('fence-buyer@example.invalid') RETURNING id");
    await withCatalogAdmissionFence(quotePool, {
      key: randomUUID(), clientId: client!.id, skuIds: [skuId], revisionIds: [], priceListId: quoteListId, timeoutMs: 2000,
    }, async () => {
      await expect(api.execute(command, who)).resolves.toMatchObject({ outcome: "conflict", reason: "publication_busy" });
      expect((await quotePool.query("SELECT publication_id FROM public.catalog_publication_heads WHERE product_id=$1", [productId])).rows)
        .toEqual([{ publication_id: head.publicationId }]);
    });
    await expect(api.execute(command, who)).resolves.toMatchObject({ outcome: "committed" });
  });

  it("holds the reused LC3 context after readiness and through issuance", async () => {
    const { command, skuId } = await approvedActivation(19, false);
    const entryId = await seedBasePrice(skuId);
    const read = latch(), issue = latch();
    const publisher = native(async (db, sql, args) => {
      const result = await db.query(sql, args);
      if (sql.startsWith("SELECT public.commerce_offer_policy_v2_readiness()")) {
        read.resolve();
        await issue.promise;
      }
      return result;
    });
    const pending = publisher.execute(command, (await publisher.authorize(actor))!);
    const text = pricing.canonicalCatalogPriceSetupCommand({ schemaVersion: 1, commandKey: randomUUID(), variantId: skuId,
      priceListId: listId, mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1,
      expected: { entryId, unitPriceMinor: 1000 } });
    const price = () => transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='500ms'");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: otherActor, role: "authenticated" })]);
      return db.query("SELECT public.catalog_price_setup_apply($1,$2)", [text, hash(text)]);
    });
    try {
      await Promise.race([read.promise, pending.then(result => { throw new Error(JSON.stringify(result)); })]);
      await expect(price()).rejects.toMatchObject({ code: "55P03", where: expect.stringContaining("catalog_price_setup_lock_context") });
    } finally {
      issue.resolve();
      await pending;
    }
    expect(await pending).toMatchObject({ outcome: "committed" });
    await expect(price()).rejects.toMatchObject({ message: "catalog_price_setup_readiness_would_fail" });
  });

  it("requires an effective price before presentation-only compensation restores a dark add-on", async () => {
    const { api, who, command, skuId, ...data } = await approvedActivation(21, true);
    const entry = await seedBasePrice(skuId);
    const issued = await api.execute(command, who);
    if (!("receipt" in issued) || !("head" in issued.receipt)) throw new Error(JSON.stringify(issued));
    const { head } = issued.receipt;
    const payload = structuredClone(data.payload);
    payload.product.sharedContent.catalogAction = "revise";
    payload.product.sharedContent.offerMemberships = [{ skuCode: data.code, admitted: true, offerVersion: "example:open" }];
    payload.product.sharedContent.requestedModes = [{ skuCode: data.code, modes: ["one_time"] }];
    payload.publication = { kind: "compensation", evidence: {},
      operations: [{ op: "set_product_presentation", productSlug: data.slug, presentation: {} }] };
    const draft = { ...data, skuId };
    await save(draft, 3, payload);
    const next = await prepare(draft, 3, head);
    expect(await api.execute(next.approve, who)).toMatchObject({ outcome: "committed" });
    await pool.query("UPDATE public.catalog_skus SET sellable_standalone=false WHERE id=$1", [skuId]);
    await pool.query("DELETE FROM public.price_entries WHERE id=$1", [entry]);
    expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "validation_issue", reason: "publication_sku_price_not_ready",
      message: expect.stringContaining(`SKU ${data.code}`) });
    const state = () => pool.query(`SELECT s.sellable_standalone,h.publication_id FROM public.catalog_skus s
      JOIN public.catalog_publication_heads h USING(product_id) WHERE s.id=$1`, [skuId]);
    expect((await state()).rows).toEqual([{ sellable_standalone: false, publication_id: head.publicationId }]);
    await seedBasePrice(skuId);
    expect(await api.execute(next.publish, who)).toMatchObject({ outcome: "committed", receipt: { changes: [] } });
    expect((await state()).rows[0]?.sellable_standalone).toBe(true);
  });

  it("allows withdrawal-only publications after tax class retirement, active sibling edits alongside retired withdrawn SKU overrides, and overriding a retired type default (DATA-2)", async () => {
    await authorPool.query(`INSERT INTO public.catalog_type_versions(type_key,version,definition,definition_digest,validator_ref)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [publicationType.key, publicationType.version, { taxClass: publicationTaxClass },
      catalogDefinitionDigest(publicationType), publicationType.validatorRef]);
    await authorPool.query(`INSERT INTO public.catalog_tax_classes VALUES
      ($1,'Publication standard','active'),
      ('example:data2-prod-retire','Product class to retire','active'),
      ('example:data2-sku-retire','SKU override to retire','active'),
      ('example:data2-active-a','Active replacement A','active'),
      ('example:data2-active-b','Active replacement B','active')
      ON CONFLICT (key) DO UPDATE SET status=EXCLUDED.status`, [publicationTaxClass]);

    const api = native(undefined, authorPool);
    const who = (await api.authorize(actor))!;
    const commit = async (
      data: ReturnType<typeof authored>,
      rev: number,
      draftPayload: CatalogDraftPayloadV4,
      expectedHead: CatalogHeadRef | null,
      changes: readonly { variantId: string; expectedRevision: number; state: "active" | "withdrawn" }[] = [],
    ) => {
      await save(data, rev, draftPayload, authorPool);
      const prep = await prepare(data, rev, expectedHead, authorPool);
      expect(await api.execute(prep.approve, who)).toMatchObject({ outcome: "committed" });
      const pub = await api.execute({ ...prep.publish, changes: [...changes] }, who);
      if (pub.outcome !== "committed" || !("head" in pub.receipt)) throw new Error(JSON.stringify(pub));
      return pub.receipt;
    };
    const makeTwoSkuDraft = (seq: number) => {
      const data = authored(seq);
      data.payload.product.type = { key: publicationType.key, version: publicationType.version };
      const draft: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
      const sku2Id = randomUUID(), sku2Code = `${data.code}-S2`;
      const sku2Identifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(seq + 100), packagingLevel: "unit" } as const;
      const sku2Facts = { ...draft.product.sharedContent.publicationSkus[0]!, skuCode: sku2Code };
      draft.skus[0]!.grossMass = { ...draft.skus[0]!.netContent!, unscaled: "110" };
      draft.skus[0]!.logisticsRef = "example:logistics-1";
      draft.skus.push({
        ...structuredClone(draft.skus[0]!),
        id: sku2Id, code: sku2Code, options: { finish: { kind: "choice", value: "gloss" } },
        identifiers: [sku2Identifier], logisticsRef: "example:logistics-2",
      });
      draft.product.sharedContent.publicationSkus.push(sku2Facts);
      draft.product.sharedContent.requestedModes.push({ skuCode: sku2Code, modes: [] });
      draft.publication.operations.push(
        { op: "set_sku_metadata", skuCode: data.code, logisticsRef: "example:logistics-1" },
        { op: "create_sku", productSlug: data.slug, documentRevisionNo: 1, skuId: sku2Id, ...sku2Facts },
        { op: "create_identifier", skuCode: sku2Code, ...sku2Identifier, quantity: 1, isPrimary: true, label: null, sourceRef: null },
        { op: "set_sku_metadata", skuCode: sku2Code, logisticsRef: "example:logistics-2" },
      );
      return { data, draft, sku2Id, sku2Code };
    };

    try {
      // Sub-case A: Active product with product.taxClass + SKU taxClassOverride -> retire both -> partial withdrawal, sibling edits, restore refusal, full withdrawal.
      const { data: p1, draft: p1v1, sku2Id, sku2Code } = makeTwoSkuDraft(441);
      p1v1.product.taxClass = "example:data2-prod-retire";
      p1v1.skus[1]!.taxClassOverride = "example:data2-sku-retire";
      const r1 = await commit(p1, 1, p1v1, null);

      await seedBasePrice(p1.skuId, authorPool, authorListId);
      await seedBasePrice(sku2Id, authorPool, authorListId);
      const p1v2 = structuredClone(p1v1);
      p1v2.product.sharedContent.catalogAction = "revise";
      p1v2.product.sharedContent.presentation = { routePath: { en: "/data2-p1" } };
      p1v2.product.sharedContent.requestedModes = [
        { skuCode: p1.code, modes: ["one_time"] },
        { skuCode: sku2Code, modes: ["one_time"] },
      ];
      p1v2.product.sharedContent.offerMemberships = [
        { skuCode: p1.code, offerVersion: "example:open", admitted: true },
        { skuCode: sku2Code, offerVersion: "example:open", admitted: true },
      ];
      p1v2.publication.operations = [
        { op: "set_product_presentation", productSlug: p1.slug, presentation: p1v2.product.sharedContent.presentation },
        { op: "set_product_lifecycle", productSlug: p1.slug, expectedState: "draft", state: "active", children: [] },
        { op: "set_sku_lifecycle", skuCode: p1.code, expectedState: "draft", state: "active" },
        { op: "set_sku_lifecycle", skuCode: sku2Code, expectedState: "draft", state: "active" },
        { op: "set_eligibility", skuCode: p1.code, sellableStandalone: true, sellableInSubscription: false },
        { op: "set_eligibility", skuCode: sku2Code, sellableStandalone: true, sellableInSubscription: false },
        { op: "set_offer_membership", skuCode: p1.code, offerVersion: "example:open", admitted: true },
        { op: "set_offer_membership", skuCode: sku2Code, offerVersion: "example:open", admitted: true },
      ];
      const r2 = await commit(p1, 2, p1v2, r1.head, [
        { variantId: p1.skuId, expectedRevision: 1, state: "active" },
        { variantId: sku2Id, expectedRevision: 1, state: "active" },
      ]);

      // Retire BOTH product.taxClass and sku2.taxClassOverride!
      await authorPool.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key IN ('example:data2-prod-retire','example:data2-sku-retire')");

      // A1: Partial withdrawal-only of sku2 succeeds even though both product.taxClass and sku2.taxClassOverride are retired.
      const p1v3 = structuredClone(p1v2);
      p1v3.publication.operations = [
        { op: "set_sku_lifecycle", skuCode: sku2Code, expectedState: "active", state: "withdrawn" },
      ];
      const r3 = await commit(p1, 3, p1v3, r2.head, [
        { variantId: sku2Id, expectedRevision: 2, state: "withdrawn" },
      ]);

      // A2: Non-withdrawal edit on active sibling sku1 (migrating product.taxClass to active) succeeds while withdrawn sku2 preserves retired historical taxClassOverride.
      const p1v4 = structuredClone(p1v3);
      p1v4.product.taxClass = "example:data2-active-a";
      p1v4.product.sharedContent.presentation = { routePath: { en: "/data2-p1-migrated" } };
      p1v4.publication.operations = [
        { op: "set_product_presentation", productSlug: p1.slug, presentation: p1v4.product.sharedContent.presentation },
      ];
      const r4 = await commit(p1, 4, p1v4, r3.head);

      // Verify active sibling resolves cleanly and withdrawn SKU retains its historical retired override.
      expect(await readPublishedSkuTaxAssignments(authorPool, {
        expectedSelectionDigest: null,
        skus: [{ skuId: p1.skuId, sku: p1.code }],
      })).toMatchObject({ kind: "published", assignments: [{ skuId: p1.skuId, taxClassKey: "example:data2-active-a" }] });
      await expect(readPublishedSkuTaxAssignments(authorPool, {
        expectedSelectionDigest: null,
        skus: [{ skuId: sku2Id, sku: sku2Code }],
      })).rejects.toMatchObject({ code: "tax_class_missing" });

      // A3: Another non-withdrawal edit on active sibling (leaving product.taxClass and withdrawn sku2 untouched) also succeeds.
      const p1v5 = structuredClone(p1v4);
      p1v5.product.sharedContent.presentation = { routePath: { en: "/data2-p1-edited-again" } };
      p1v5.publication.operations = [
        { op: "set_product_presentation", productSlug: p1.slug, presentation: p1v5.product.sharedContent.presentation },
      ];
      const r5 = await commit(p1, 5, p1v5, r4.head);

      // A4: Restoring withdrawn sku2 back to active while its taxClassOverride is still retired MUST refuse.
      const p1RestoreBad = structuredClone(p1v5);
      p1RestoreBad.publication.operations = [
        { op: "restore_sku", skuCode: sku2Code, expectedState: "withdrawn" },
        { op: "set_eligibility", skuCode: sku2Code, sellableStandalone: true, sellableInSubscription: false },
      ];
      await save(p1, 6, p1RestoreBad, authorPool);
      const prepRestoreBad = await prepare(p1, 6, r5.head, authorPool);
      expect(await api.execute(prepRestoreBad.approve, who)).toMatchObject({
        outcome: "validation_issue",
        reason: "publication_tax_class_unavailable",
      });

      // A5: Retire product.taxClass ('example:data2-active-a') -> full product withdrawal-only succeeds with frozen tax classes!
      await authorPool.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key='example:data2-active-a'");
      const p1v7 = structuredClone(p1v5);
      p1v7.publication.operations = [
        {
          op: "set_product_lifecycle",
          productSlug: p1.slug,
          expectedState: "active",
          state: "withdrawn",
          children: [
            { skuCode: p1.code, expectedState: "active" as const },
            { skuCode: sku2Code, expectedState: "withdrawn" as const },
          ].sort((a, b) => a.skuCode < b.skuCode ? -1 : 1),
        },
      ];
      const r7 = await commit(p1, 7, p1v7, r5.head, [
        { variantId: p1.skuId, expectedRevision: 2, state: "withdrawn" },
      ]);
      expect(r7.head.revision).toBe(6);

      // Sub-case B: Active product inheriting publicationTaxClass -> retire publicationTaxClass -> withdrawal-only succeeds, AND new drafts overriding retired type default succeed!
      const pDefault = authored(442);
      pDefault.payload.product.type = { key: publicationType.key, version: publicationType.version };
      const pDefV1: CatalogDraftPayloadV4 = { ...structuredClone(pDefault.payload), schemaVersion: 4 };
      pDefV1.skus[0]!.grossMass = { ...pDefV1.skus[0]!.netContent!, unscaled: "110" };
      pDefV1.skus[0]!.logisticsRef = "example:logistics-def";
      pDefV1.publication.operations.push({ op: "set_sku_metadata", skuCode: pDefault.code, logisticsRef: "example:logistics-def" });
      const defR1 = await commit(pDefault, 1, pDefV1, null);
      await seedBasePrice(pDefault.skuId, authorPool, authorListId);
      const pDefV2 = structuredClone(pDefV1);
      pDefV2.product.sharedContent.catalogAction = "revise";
      pDefV2.product.sharedContent.presentation = { routePath: { en: "/data2-default-type" } };
      pDefV2.product.sharedContent.requestedModes = [{ skuCode: pDefault.code, modes: ["one_time"] }];
      pDefV2.product.sharedContent.offerMemberships = [{ skuCode: pDefault.code, offerVersion: "example:open", admitted: true }];
      pDefV2.publication.operations = [
        { op: "set_product_presentation", productSlug: pDefault.slug, presentation: pDefV2.product.sharedContent.presentation },
        { op: "set_product_lifecycle", productSlug: pDefault.slug, expectedState: "draft", state: "active", children: [] },
        { op: "set_sku_lifecycle", skuCode: pDefault.code, expectedState: "draft", state: "active" },
        { op: "set_eligibility", skuCode: pDefault.code, sellableStandalone: true, sellableInSubscription: false },
        { op: "set_offer_membership", skuCode: pDefault.code, offerVersion: "example:open", admitted: true },
      ];
      const defR2 = await commit(pDefault, 2, pDefV2, defR1.head, [
        { variantId: pDefault.skuId, expectedRevision: 1, state: "active" },
      ]);

      // Retire the product type's default tax class!
      await authorPool.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key=$1", [publicationTaxClass]);

      // B1: Withdrawal-only on the product inheriting the retired type default succeeds!
      const pDefV3 = structuredClone(pDefV2);
      pDefV3.publication.operations = [
        { op: "set_product_lifecycle", productSlug: pDefault.slug, expectedState: "active", state: "withdrawn",
          children: [{ skuCode: pDefault.code, expectedState: "active" }] },
      ];
      await commit(pDefault, 3, pDefV3, defR2.head, [
        { variantId: pDefault.skuId, expectedRevision: 2, state: "withdrawn" },
      ]);

      // B2: Draft inheriting retired type default without override still refuses.
      const unoverridden = authored(443);
      unoverridden.payload.product.type = { key: publicationType.key, version: publicationType.version };
      const unoverriddenPayload: CatalogDraftPayloadV4 = { ...structuredClone(unoverridden.payload), schemaVersion: 4 };
      await save(unoverridden, 1, unoverriddenPayload, authorPool);
      const prepUnoverridden = await prepare(unoverridden, 1, null, authorPool);
      expect(await api.execute(prepUnoverridden.approve, who)).toMatchObject({
        outcome: "validation_issue",
        reason: "publication_tax_class_unavailable",
      });

      // B3: Draft overriding retired type default via active product.taxClass succeeds!
      const prodOverride = authored(444);
      prodOverride.payload.product.type = { key: publicationType.key, version: publicationType.version };
      const prodOverridePayload: CatalogDraftPayloadV4 = { ...structuredClone(prodOverride.payload), schemaVersion: 4 };
      prodOverridePayload.product.taxClass = "example:data2-active-b";
      await commit(prodOverride, 1, prodOverridePayload, null);

      // B4: Draft overriding retired type default via active sku.taxClassOverride on every live SKU (with product.taxClass = null) succeeds!
      const { data: skuOverrideAll, draft: skuOverrideAllPayload } = makeTwoSkuDraft(445);
      skuOverrideAllPayload.product.taxClass = null;
      skuOverrideAllPayload.skus[0]!.taxClassOverride = "example:data2-active-b";
      skuOverrideAllPayload.skus[1]!.taxClassOverride = "example:data2-active-b";
      await commit(skuOverrideAll, 1, skuOverrideAllPayload, null);

      // B5: Draft with product.taxClass = null where only one of two live SKUs overrides retired type default refuses!
      const { data: skuOverridePartial, draft: skuOverridePartialPayload } = makeTwoSkuDraft(446);
      skuOverridePartialPayload.product.taxClass = null;
      skuOverridePartialPayload.skus[0]!.taxClassOverride = "example:data2-active-b";
      skuOverridePartialPayload.skus[1]!.taxClassOverride = null;
      await save(skuOverridePartial, 1, skuOverridePartialPayload, authorPool);
      const prepPartial = await prepare(skuOverridePartial, 1, null, authorPool);
      expect(await api.execute(prepPartial.approve, who)).toMatchObject({
        outcome: "validation_issue",
        reason: "publication_tax_class_unavailable",
      });

      // B6: Direct native SQL check — even if a tax class is retired AFTER the TS check right before catalog_publication_record_command,
      // native SQL independently refuses a live SKU inheriting a retired type default!
      await authorPool.query("UPDATE public.catalog_tax_classes SET status='active' WHERE key=$1", [publicationTaxClass]);
      const sqlRace = authored(447);
      sqlRace.payload.product.type = { key: publicationType.key, version: publicationType.version };
      const sqlRacePayload: CatalogDraftPayloadV4 = { ...structuredClone(sqlRace.payload), schemaVersion: 4 };
      await save(sqlRace, 1, sqlRacePayload, authorPool);
      const prepSqlRace = await prepare(sqlRace, 1, null, authorPool);
      expect(await api.execute(prepSqlRace.approve, who)).toMatchObject({ outcome: "committed" });
      const retireBeforeSqlPublish = native(async (db, sql, args) => {
        if (sql.startsWith("SELECT public.catalog_publication_record_command") && JSON.parse(String(args?.[0])).action === "publish") {
          await db.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key=$1", [publicationTaxClass]);
        }
        return db.query(sql, args);
      }, authorPool);
      expect(await retireBeforeSqlPublish.execute(prepSqlRace.publish, (await retireBeforeSqlPublish.authorize(actor))!)).toMatchObject({
        outcome: "validation_issue",
        reason: "publication_tax_class_unavailable",
      });
    } finally {
      await authorPool.query("UPDATE public.catalog_tax_classes SET status='active' WHERE key=$1", [publicationTaxClass]);
    }
  }, 60_000);
});


const publicationTest = it.extend("publicationUrl", { scope: "file" }, async () => {
  const forward = "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql";
  await transaction(pool, async db => {
    await db.query("SET LOCAL openlup.qualified.role_mode = 'installer-managed'");
    await db.query(readFileSync(forward, "utf8"));
  });
  const password = randomUUID();
  await pool.query(`ALTER ROLE openlup_catalog_publication PASSWORD '${password}'`);
  const url = new URL(container.connectionString);
  url.username = "openlup_catalog_publication";
  url.password = password;
  return url.href;
});

publicationTest("checks every proposed price list during Prepare through the publication login", async ({ publicationUrl }) => {
  const publisher = new Pool({ connectionString: publicationUrl, max: 1 });
  const missing = randomUUID(), inactive = randomUUID(), future = randomUUID(), expired = randomUUID();
  const wrongRegion = randomUUID(), wrongCurrency = randomUUID(), valid = randomUUID();
  const installedLists = [inactive, future, expired, wrongRegion, wrongCurrency, valid];
  try {
    const data = authored(40);
    await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,valid_from,valid_to) VALUES
      ($1,'Inactive','ZZ','XXX','archived',now()-interval '1 hour',NULL),
      ($2,'Future','ZZ','XXX','active',now()+interval '1 hour',NULL),
      ($3,'Expired','ZZ','XXX','active',now()-interval '2 hours',now()-interval '1 hour'),
      ($4,'Other region','AA','XXX','active',now()-interval '1 hour',NULL),
      ($5,'Other currency','ZZ','XTS','active',now()-interval '1 hour',NULL),
      ($6,'Effective','ZZ','XXX','active',now()-interval '1 hour',NULL)`,
    installedLists);
    const prices = [missing, ...installedLists].map(priceListId => ({
      schemaVersion: 1 as const, commandKey: randomUUID(), priceListId, variantId: data.skuId,
      mode: "one_time" as const, minQty: 1 as const, amountKind: "gross" as const, unitPriceMinor: 1733,
      expected: { entryId: null, unitPriceMinor: null },
    }));
    data.payload.skus[0]!.priceOperations = prices;
    await save(data, 1);
    const api = native(undefined, publisher), who = (await api.authorize(actor))!;
    const priceIssues = async (draftRevision: number) => {
      const preview = await api.prepareCandidate({ draftId: data.draftId, draftRevision, expectedHead: null }, who);
      expect(preview).toMatchObject({ preparation: { postStateDigest: expect.any(String) } });
      if (!("issues" in preview)) throw new Error(JSON.stringify(preview));
      return preview.issues.filter(({ code }) => code.startsWith("price_list_") || code === "price_validation_unavailable");
    };
    expect(await priceIssues(1)).toEqual([
      { path: "skus.0.priceOperations.0.priceListId", code: "price_list_not_found" },
      ...[1, 2, 3, 4, 5].map(index => ({ path: `skus.0.priceOperations.${index}.priceListId`, code: "price_list_not_active" })),
    ]);
    data.payload.skus[0]!.priceOperations = [prices.at(-1)!];
    await save(data, 2);
    expect(await priceIssues(2)).toEqual([]);
  } finally {
    await publisher.end();
    await pool.query("DELETE FROM public.price_lists WHERE id=ANY($1::uuid[])", [installedLists]);
  }
});

publicationTest("commits deferred publication checks through the restricted login", async ({ publicationUrl }) => {
  const publisher = new Pool({ connectionString: publicationUrl, max: 1 });
  try {
    expect((await publisher.query(`SELECT session_user,current_user,rolsuper,rolinherit,rolbypassrls,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid=oid OR member=oid) AS memberships,
      has_column_privilege('public.catalog_publications','canonical_state','SELECT') AS issue_read,
      has_table_privilege('public.catalog_publications','INSERT') AS issue_insert,
      has_table_privilege('public.catalog_publications','UPDATE,DELETE,TRUNCATE') AS issue_mutation,
      has_any_column_privilege('public.catalog_product_document_revisions','UPDATE') AS document_mutation,
      has_any_column_privilege('public.catalog_attribute_projection','UPDATE') AS projection_mutation,
      has_any_column_privilege('public.outbox_events','SELECT,UPDATE') AS outbox_read_or_update,
      has_column_privilege('public.catalog_draft_heads','revision','UPDATE') AS draft_fence,
      has_column_privilege('public.catalog_draft_heads','status','UPDATE') AS draft_status_update,
      has_function_privilege('public.catalog_publication_record_command(jsonb)','EXECUTE') AS recorder,
      has_function_privilege('public.catalog_draft_apply(text,text,text)','EXECUTE') AS draft_writer
      FROM pg_catalog.pg_roles WHERE rolname=current_user`)).rows).toEqual([{
      session_user: "openlup_catalog_publication", current_user: "openlup_catalog_publication", rolsuper: false,
      rolinherit: false, rolbypassrls: false, memberships: false, issue_read: true, issue_insert: false, issue_mutation: false,
      document_mutation: false, projection_mutation: false, outbox_read_or_update: false, draft_fence: true,
      draft_status_update: false, recorder: true, draft_writer: false,
    }]);
    const refuseStatement = (sql: string, args?: unknown[]) => transaction(publisher, async db => {
      await db.query("SAVEPOINT permission_probe");
      await expect(db.query(sql, args)).rejects.toMatchObject({ code: "42501" });
      await db.query("ROLLBACK TO SAVEPOINT permission_probe");
    });
    for (const sql of [
      "INSERT INTO public.catalog_publication_decisions(actor_id) SELECT NULL::uuid WHERE false",
      "INSERT INTO public.catalog_operator_receipts(actor_id) SELECT NULL::uuid WHERE false",
      "INSERT INTO public.outbox_events(event_type) SELECT NULL::text WHERE false",
      "INSERT INTO public.price_entries(mode) SELECT NULL::text WHERE false",
      "INSERT INTO public.catalog_price_setup_receipts(status) SELECT NULL::text WHERE false",
      "SELECT public.catalog_price_setup_claim(NULL,NULL)",
      "SELECT public.catalog_price_setup_apply_claimed(NULL,NULL)",
      "SELECT value_text FROM public.commerce_settings",
      "SELECT principal_id FROM public.platform_human_memberships",
      "SELECT description FROM public.catalog_products",
      "SELECT created_at FROM public.catalog_sku_identifiers",
    ]) await refuseStatement(sql);
    await refuseStatement("SELECT public.catalog_publication_record_command('{}'::jsonb)");
    await pool.query("INSERT INTO public.catalog_tax_classes VALUES ('example:standard','Standard','active')");
    expect(await transaction(publisher, db => db.query("SELECT status FROM public.catalog_tax_classes FOR SHARE")))
      .toMatchObject({ rows: [{ status: "active" }] });
    await expect(publisher.query("UPDATE public.catalog_tax_classes SET status='retired'")).rejects.toMatchObject({ code: "42501" });
    const data = authored(26), priceListId = randomUUID();
    data.payload.skus[0]!.attributes = { finish: "matte" };
    await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,valid_from)
      VALUES($1,'Publication list','ZZ','XXX','active',statement_timestamp()-interval '1 hour')`, [priceListId]);
    data.payload.skus[0]!.priceOperations = [{ schemaVersion: 1, commandKey: randomUUID(), variantId: data.skuId, priceListId,
      mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1733, expected: { entryId: null, unitPriceMinor: null } }];
    await save(data, 1);
    await refuseStatement("UPDATE public.catalog_draft_heads SET revision=revision+1 WHERE draft_id=$1", [data.draftId]);
    const prepared = await prepare(data, 1, null);
    let sqlFailure: string | undefined;
    const api = native(async (db, sql, args) => db.query(sql, args).catch((error: Error) => {
      sqlFailure = error.message;
      throw error;
    }), publisher);
    const who = (await api.authorize(actor))!;
    const readers = createPostgresCatalogPublicationReads({ transactions: { run: work => transaction(publisher, work) },
      authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }) });
    await publisher.query("CREATE TEMP TABLE publication_session_fixture (id pg_catalog.uuid)");
    const { rows: paths } = await publisher.query(`SELECT expected.signature, p.proconfig
      FROM unnest($1::text[]) WITH ORDINALITY AS expected(signature, position)
      LEFT JOIN pg_catalog.pg_proc p ON p.oid=expected.signature::pg_catalog.regprocedure
      ORDER BY expected.position`, [[
      "public.catalog_publication_record_command(jsonb)",
      "public.catalog_publication_admit()",
      "public.catalog_publication_assert_receipt(uuid,text)",
      "public.catalog_publication_assert_issued(uuid,uuid)",
      "public.catalog_publication_candidate_source(uuid,text,text)",
      "public.platform_human_membership_is_administrator(uuid)",
      "public.catalog_price_setup_region_code()",
      "public.catalog_price_setup_settlement_currency()",
    ]]);
    expect(paths).toHaveLength(8);
    for (const { signature, proconfig } of paths)
      expect(proconfig, signature).toContainEqual(expect.stringMatching(/^search_path=pg_catalog, (?:public, )?pg_temp$/u));
    expect(await readers.reads.current(data.productId)).toEqual({ outcome: "unpublished" });
    expect(await api.prepareCandidate({ draftId: data.draftId, draftRevision: 1, expectedHead: null }, who), sqlFailure)
      .toMatchObject({ candidateDigest: prepared.approve.candidateDigest, preparation: { postStateDigest: expect.any(String) } });
    const approved = await api.execute(prepared.approve, who);
    expect(approved, sqlFailure).toMatchObject({ outcome: "committed" });

    const otherProduct = randomUUID();
    await pool.query("INSERT INTO public.catalog_products(id,slug,name) VALUES ($1,'unrelated-publication','Unrelated product')", [otherProduct]);
    const bindingRefusal = { code: "42501", message: "catalog_publication_write_binding_required" };
    let mixedError: unknown;
    const mixed = createPostgresCatalogPublicationCommands({ registry,
      authorizeHuman: async (userId: string) => ({ ok: true, userId, role: "admin", isMachineActor: false }),
      catalogPublicationOwner: { run: work => transaction(publisher, async db => {
        const receipt = await work(db);
        expect(await db.query("UPDATE public.catalog_products SET name='Unbound edit' WHERE id=$1", [otherProduct])).toMatchObject({ rowCount: 1 });
        return receipt;
      }).catch(error => { mixedError = error; throw error; }) },
    });
    await mixed.execute(prepared.publish, (await mixed.authorize(actor))!);
    expect(mixedError).toMatchObject(bindingRefusal);
    expect((await pool.query("SELECT name FROM public.catalog_products WHERE id=$1", [otherProduct])).rows).toEqual([{ name: "Unrelated product" }]);
    expect((await pool.query("SELECT id FROM public.catalog_publications WHERE product_id=$1", [data.productId])).rows).toEqual([]);

    const published = await api.execute(prepared.publish, who);
    expect(published, sqlFailure).toMatchObject({ outcome: "committed", receipt: { head: { revision: 1 } } });
    if (!("receipt" in published) || !("head" in published.receipt)) throw new Error("publication receipt required");
    const { head, commandKey } = published.receipt;
    await refuseStatement("INSERT INTO pg_temp.catalog_publication_issued_products SELECT NULL::uuid WHERE false");
    expect(await readers.reads.current(data.productId)).toMatchObject({ outcome: "found", head });
    expect(await readers.readbackV2(head)).toMatchObject({ outcome: "page", head, schemaVersion: 2 });
    expect(await readers.reads.history(data.productId, null)).toMatchObject({ outcome: "page", receipts: [{ head }] });
    expect(await readers.receipt({ productId: data.productId, commandKey }, (await readers.authorize(actor))!))
      .toEqual({ outcome: "found", receipt: published.receipt });
    expect((await pool.query("SELECT revision FROM public.catalog_publication_heads WHERE product_id=$1", [data.productId])).rows)
      .toEqual([{ revision: 1 }]);
    expect((await pool.query("SELECT mode,min_qty,amount_kind,unit_price_minor FROM public.price_entries WHERE variant_id=$1", [data.skuId])).rows)
      .toEqual([{ mode: "one_time", min_qty: 1, amount_kind: "gross", unit_price_minor: 1733 }]);
    const priceBefore = (await pool.query("SELECT id,active,unit_price_minor FROM public.price_entries WHERE variant_id=$1", [data.skuId])).rows;
    const priceKey = randomUUID();
    const replacement = pricing.canonicalCatalogPriceSetupCommand({ ...data.payload.skus[0]!.priceOperations![0]!,
      commandKey: priceKey, unitPriceMinor: 1999, expected: { entryId: priceBefore[0]!.id, unitPriceMinor: 1733 } });
    await expect(transaction(publisher, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
      expect((await db.query("SELECT public.catalog_price_setup_apply($1,$2) AS result", [replacement, hash(replacement)])).rows[0]?.result)
        .toMatchObject({ outcome: "committed", receipt: { current: { unitPriceMinor: 1999 } } });
    })).rejects.toMatchObject(bindingRefusal);
    expect((await pool.query("SELECT id,active,unit_price_minor FROM public.price_entries WHERE variant_id=$1", [data.skuId])).rows).toEqual(priceBefore);
    expect((await pool.query("SELECT 1 FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1", [priceKey])).rowCount).toBe(0);
    expect((await pool.query("SELECT attribute_key,text_value FROM public.catalog_attribute_projection WHERE sku_id=$1", [data.skuId])).rows)
      .toEqual([{ attribute_key: "finish", text_value: "matte" }]);
    expect((await pool.query(`SELECT e.event_type, e.idempotency_key=h.publication_id::text AS matches
      FROM public.outbox_events e JOIN public.catalog_publication_heads h ON h.product_id=e.aggregate_id
      WHERE e.aggregate_id=$1`, [data.productId])).rows).toEqual([{ event_type: "catalog.publication.committed", matches: true }]);

    // Every statement succeeds. The real COMMIT on the publishing connection refuses it.
    for (const [sql, args] of [
      ["UPDATE public.catalog_products SET name='Unbound product' WHERE id=$1", [data.productId]],
      ["UPDATE public.catalog_skus SET status='archived' WHERE id=$1", [data.skuId]],
      ["DELETE FROM public.catalog_sku_identifiers WHERE catalog_sku_id=$1", [data.skuId]],
      [`INSERT INTO public.catalog_product_document_revisions
        (product_id,revision_no,schema_id,document_ref,document_payload,source_ref,provenance,digest)
        VALUES ($1,2,'example:document.v1','unbound','{}','example:source','{}',$2)`, [data.productId, "0".repeat(64)]],
      [`INSERT INTO public.catalog_attribute_projection
        (sku_id,publication_revision,attribute_key,definition_version,value_ordinal,value_kind,text_value)
        VALUES ($1,2,'finish',1,1,'enum','matte')`, [data.skuId]],
    ] as const) {
      let wrote = false;
      await expect(transaction(publisher, async db => {
        expect(await db.query(sql, [...args])).toMatchObject({ rowCount: 1 });
        wrote = true;
      })).rejects.toMatchObject(bindingRefusal);
      expect(wrote).toBe(true);
    }

    const repaired = structuredClone(data.payload);
    delete repaired.skus[0]!.priceOperations;
    repaired.product.sharedContent.catalogAction = "revise";
    repaired.publication = { kind: "compensation", evidence: {},
      operations: [{ op: "set_product_presentation", productSlug: data.slug, presentation: {} }] };
    await save(data, 2, repaired);
    const compensation = await prepare(data, 2, head);
    expect(await api.execute(compensation.approve, who), sqlFailure).toMatchObject({ outcome: "committed" });
    // Keep the runner's approved write set so the next attempt exercises the SQL check at COMMIT.
    const recorder = "SELECT public.catalog_publication_record_command($1::jsonb) AS result";
    const projection: { sql: string; args: unknown[] | undefined }[] = [];
    let recorded: unknown[] | undefined;
    const preview = native((db, sql, args) => {
      if (sql === recorder) {
        recorded = args;
        throw new Error("Discard the tentative compensation");
      }
      if (/^(INSERT|UPDATE|DELETE) /u.test(sql)) projection.push({ sql, args });
      return db.query(sql, args);
    }, publisher);
    await preview.execute(compensation.publish, (await preview.authorize(actor))!);
    expect(recorded).toHaveLength(1);
    await save(data, 3, repaired);
    await expect(transaction(publisher, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
      for (const { sql, args } of projection) await db.query(sql, args);
      expect((await db.query(recorder, recorded)).rows[0]?.result).toEqual(expect.any(String));
    })).rejects.toMatchObject({ code: "23514", constraint: "catalog_publication_draft_advanced" });
    expect(await readers.reads.current(data.productId)).toMatchObject({ outcome: "found", head });

    await pool.query("UPDATE public.catalog_products SET name='Unpublished drift' WHERE id=$1", [data.productId]);
    const currentCompensation = await prepare(data, 3, head);
    expect(await api.execute(currentCompensation.approve, who), sqlFailure).toMatchObject({ outcome: "committed" });
    expect(await api.execute(currentCompensation.publish, who), sqlFailure)
      .toMatchObject({ outcome: "committed", receipt: { previousHead: head, head: { revision: 2 }, changes: [] } });
  } finally { await publisher.end(); }
});

publicationTest("commits approval and publication with a session temporary uuid type", async ({ publicationUrl }) => {
  const data = authored(27);
  await save(data, 1);
  const prepared = await prepare(data, 1, null);
  const publisher = new Pool({ connectionString: publicationUrl, max: 1, idleTimeoutMillis: 0 });
  try {
    await publisher.query("CREATE TYPE pg_temp.uuid AS (value text)");
    // Caller-side casts use the built-in type. The functions' own paths must protect their casts.
    await publisher.query("SET search_path = pg_catalog, public, pg_temp");
    let sqlFailure: string | undefined;
    const api = native(async (db, sql, args) => db.query(sql, args).catch((error: Error) => {
      sqlFailure = error.message;
      throw error;
    }), publisher);
    const who = (await api.authorize(actor))!;
    expect(await api.execute(prepared.approve, who), sqlFailure).toMatchObject({
      outcome: "committed", receipt: { productId: data.productId, postStateDigest: prepared.approve.postStateDigest },
    });
    expect(await api.execute(prepared.publish, who), sqlFailure).toMatchObject({
      outcome: "committed", receipt: { productId: data.productId, head: { revision: 1 },
        changes: [{ variantId: data.skuId, sku: data.code, variantRevision: 1 }] },
    });
  } finally { await publisher.end(); }
});

publicationTest("publishes and reads a governed genesis through the restricted login", async ({ publicationUrl }) => {
  const publisher = new Pool({ connectionString: publicationUrl });
  try {
    const data = authored(85), draft: CatalogDraftPayloadV4 = { ...data.payload, schemaVersion: 4 };
    await save(data, 1, draft);
    const commands = await prepare(data, 1, null);
    const api = native(undefined, publisher), who = (await api.authorize(actor))!;
    expect(await api.execute(commands.approve, who)).toMatchObject({ outcome: "committed" });
    const result = await api.execute(commands.publish, who);
    if (result.outcome !== "committed" || !("head" in result.receipt)) throw Error(JSON.stringify(result));
    const reads = createPostgresCatalogPublicationReads({ transactions: { run: work => transaction(publisher, work) },
      authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }) });
    expect(await reads.readbackV3(result.receipt.head)).toMatchObject({ outcome: "page", schemaVersion: 3 });
  } finally { await publisher.end(); }
});

it("refuses governed archive and the five legacy lifecycle RPCs before changing live data", async () => {
  const data = authored(83), api = native(), who = (await api.authorize(actor))!;
  const payload: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
  await save(data, 1, payload);
  const initial = await prepare(data, 1, null);
  expect(await api.execute(initial.approve, who)).toMatchObject({ outcome: "committed" });
  const issued = await api.execute(initial.publish, who);
  if (issued.outcome !== "committed" || !("head" in issued.receipt)) throw Error(JSON.stringify(issued));
  payload.product.sharedContent.catalogAction = "revise";
  payload.publication.operations = [{ op: "set_sku_lifecycle", skuCode: data.code, expectedState: "draft", state: "archived" }];
  await save(data, 2, payload);
  const preview = await api.prepareCandidate({ draftId: data.draftId, draftRevision: 2, expectedHead: issued.receipt.head }, who);
  expect(preview).toMatchObject({ issues: expect.arrayContaining([{ code: "catalog_publication_v3_compile_archive_refused", path: "publication.operations.0" }]) });
  payload.publication.operations = [{ op: "set_product_lifecycle", productSlug: data.slug, expectedState: "draft", state: "archived", children: [] }];
  await save(data, 3, payload);
  const archive = await prepare(data, 3, issued.receipt.head);
  expect(await api.execute(archive.approve, who)).toMatchObject({ outcome: "committed" });
  expect(await api.execute(archive.publish, who)).toMatchObject({ outcome: "validation_issue",
    reason: "catalog_archive_barrier_unavailable", message: expect.stringContaining("Keep the product or SKU withdrawn") });
  for (const routine of ["admin_archive_catalog_sku", "admin_activate_catalog_product", "admin_archive_catalog_product",
    "admin_restore_catalog_product", "admin_deactivate_catalog_product"])
    await expect(pool.query(`SELECT public.${routine}($1,$2,'preview')`, [actor, "missing"]))
      .rejects.toMatchObject({ code: "42501", message: "legacy_catalog_mutation_fenced" });
  expect((await pool.query("SELECT revision FROM public.catalog_publication_heads WHERE product_id=$1", [data.productId])).rows)
    .toEqual([{ revision: 1 }]);
});

it("requires explicit adoption before a legacy issued head can carry v4 effects", async () => {
  const data = authored(84), api = native(), who = (await api.authorize(actor))!;
  await save(data, 1);
  const initial = await prepare(data, 1, null);
  expect(await api.execute(initial.approve, who)).toMatchObject({ outcome: "committed" });
  const issued = await api.execute(initial.publish, who);
  if (issued.outcome !== "committed" || !("head" in issued.receipt)) throw Error(JSON.stringify(issued));
  const reads = createPostgresCatalogPublicationReads({ transactions: { run: work => transaction(pool, work) },
    authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }) });
  expect(await reads.readbackV3(issued.receipt.head)).toMatchObject({ outcome: "unsupported",
    reason: "catalog_publication_use_readback_v2", message: "Read this legacy issue with readbackV2." });
  const payload: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
  payload.product.sharedContent.catalogAction = "revise";
  payload.publication.operations = [{ op: "set_product_lifecycle", productSlug: data.slug, expectedState: "draft", state: "active", children: [] }];
  await save(data, 2, payload);
  const preview = await api.prepareCandidate({ draftId: data.draftId, draftRevision: 2, expectedHead: issued.receipt.head }, who);
  const legacyRemedy = {
    code: "catalog_lifecycle_evidence_unavailable", message: expect.stringContaining("Keep revising it with schema-3 drafts"),
  };
  expect(preview).toMatchObject({ preparation: { structural: { issues: expect.arrayContaining([
    expect.objectContaining({ ...legacyRemedy, path: "publication" }),
    expect.objectContaining({ ...legacyRemedy, path: "publication.operations" }),
  ]) } } });
  expect(preview).not.toHaveProperty("preparation.postStateDigest");
  expect(await api.execute(initial.publish, who)).toEqual({ ...issued, outcome: "replayed" });
});

publicationTest("issues verified v2 effects across the three installed price entry points and verifies deferred rollback", async ({ publicationUrl }) => {
  const data = authored(221, undefined, "f0000000-0000-4000-8000-000000000001");
  data.payload.product.type = { key: publicationType.key, version: publicationType.version };
  await pool.query(`INSERT INTO public.catalog_type_versions(type_key,version,definition,definition_digest,validator_ref)
    VALUES($1,$2,$3,$4,$5)`, [publicationType.key, publicationType.version, { taxClass: publicationTaxClass },
    catalogDefinitionDigest(publicationType), publicationType.validatorRef]);
  await pool.query("INSERT INTO public.catalog_tax_classes VALUES ($1,'Publication standard','active')", [publicationTaxClass]);
  const publisher = new Pool({ connectionString: publicationUrl, max: 1 });
  const priceListId = randomUUID(), netListId = randomUUID(), childKey = randomUUID(), unrelated = randomUUID();
  const payload: CatalogDraftPayloadV4 = { ...data.payload, schemaVersion: 4 };
  const sku = payload.skus[0]!;
  const companionSkuId = "10000000-0000-4000-8000-000000000001", companionCode = `${data.code}-OTHER`;
  const companionIdentifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(221), packagingLevel: "unit" } as const;
  payload.skus.push({ ...structuredClone(sku), id: companionSkuId, code: companionCode,
    options: { finish: { kind: "choice", value: "gloss" } }, identifiers: [companionIdentifier] });
  const companionFacts = { ...payload.product.sharedContent.publicationSkus[0]!, skuCode: companionCode };
  payload.product.sharedContent.publicationSkus.push(companionFacts);
  payload.product.sharedContent.requestedModes.push({ skuCode: companionCode, modes: [] });
  payload.publication.operations.push({ op: "create_sku", productSlug: data.slug, documentRevisionNo: 1,
    skuId: companionSkuId, ...companionFacts }, { op: "create_identifier", skuCode: companionCode,
    ...companionIdentifier, quantity: 1, isPrimary: true, label: null, sourceRef: null });
  sku.grossMass = { ...sku.netContent!, unscaled: "110" };
  sku.logisticsRef = "example:logistics";
  payload.publication.operations.push({ op: "set_sku_metadata", skuCode: data.code, logisticsRef: sku.logisticsRef });
  await save(data, 1, payload);
  const next = await prepare(data, 1, null);
  await pool.query(readFileSync("tests/postgres/fixtures/catalogPricePublicationV2/grants.sql", "utf8"));
  const { rows: priorLists } = await pool.query(`UPDATE public.price_lists SET status='draft'
    WHERE status='active' AND region_code='ZZ' AND currency='XXX' RETURNING id`);
  try {
    await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,amount_basis,valid_from)
      VALUES($1,'Recorder list','ZZ','XXX','tax_inclusive',clock_timestamp()-interval '1 hour')`, [priceListId]);
    await pool.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,'writer-unrelated','Original')", [unrelated]);
    const control = native();
    expect(await control.execute(next.approve, (await control.authorize(actor))!)).toMatchObject({ outcome: "committed" });
    const context = { priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null };
    const operation = { schemaVersion: 2, commandKey: childKey, variantId: data.skuId, priceListId, mode: "one_time",
      minQty: 1, amountKind: "gross", unitPriceMinor: 2032, expectedListAmountBasis: "tax_inclusive",
      expected: { entryId: null as string | null, unitPriceMinor: null as number | null, amountKind: null as string | null } };
    const seedSource = (draft: CatalogDraftPayloadV4, head: CatalogHeadRef | null, edits: (typeof operation)[],
      priceContext: Omit<typeof context, "tax"> & { tax: unknown } = context) => {
      const source = { ...draft, publication: { ...draft.publication, evidence: { ...draft.publication.evidence, priceContext } },
        skus: draft.skus.map((sku, index) => ({ ...sku, priceOperations: edits.filter(edit =>
          edit.variantId === sku.id || (index === 0 && !draft.skus.some(item => item.id === edit.variantId))) })) };
      const digest = hash(`["catalog-candidate",1,${canonicalCatalogDraftJson(source)},${canonicalCatalogDraftJson([
        { ...draft.product.type, definitionDigest: catalogDefinitionDigest(publicationType) },
      ])},${canonicalCatalogDraftJson(head)}]`);
      return { source, digest };
    };
    const effects = async (db: PgQueryExecutor = pool) => (await db.query(`SELECT
      (SELECT count(*)::int FROM public.catalog_skus WHERE id=$2) AS skus,
      (SELECT jsonb_build_array(s.status,s.sellable_standalone) FROM public.catalog_skus s WHERE id=$2) AS activation,
      (SELECT publication_id FROM public.catalog_publication_heads WHERE product_id=$1) AS head,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.price_entries e WHERE variant_id IN ($2,$3)) AS price_rows,
      (SELECT count(*)::int FROM public.price_entries WHERE variant_id=$2) AS prices,
      (SELECT count(*)::int FROM public.catalog_price_setup_receipts WHERE metadata->>'variantId'=$2::uuid::text) AS child_receipts,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY idempotency_key) FROM public.catalog_price_setup_receipts c
        WHERE metadata->>'variantId' IN ($2::uuid::text,$3::uuid::text)) AS child_receipt_rows,
      (SELECT count(*)::int FROM public.catalog_operator_receipts WHERE scope_id=$1 AND kind='publish') AS receipts,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY kind,command_key) FROM public.catalog_operator_receipts r WHERE scope_id=$1) AS command_rows,
      (SELECT jsonb_agg(to_jsonb(d) ORDER BY id) FROM public.catalog_publication_decisions d WHERE product_id=$1) AS decisions,
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY revision) FROM public.catalog_publications p WHERE product_id=$1) AS publication_rows,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY revision,sku_id) FROM public.catalog_sku_revisions r WHERE product_id=$1) AS sku_revisions,
      (SELECT to_jsonb(p) FROM public.catalog_products p WHERE id=$1) AS product_projection,
      (SELECT to_jsonb(s) FROM public.catalog_skus s WHERE (product_id,id)=($1,$2)) AS sku_projection,
      (SELECT count(*)::int FROM public.catalog_publication_heads WHERE product_id=$1) AS heads,
      (SELECT count(*)::int FROM public.outbox_events WHERE aggregate_id=$1) AS outbox,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.outbox_events e WHERE aggregate_id=$1) AS outbox_rows`, [data.productId, data.skuId, companionSkuId])).rows[0];
    function refusal(error: unknown, message: string) {
      expect(error).toBeInstanceOf(DatabaseError);
      expect(Object.getPrototypeOf(error)).toBe(DatabaseError.prototype);
      expect(error).toMatchObject({ code: "23514", message, constraint: message });
      expect(Reflect.ownKeys(error as DatabaseError).filter(key => key !== "stack" && key !== "message").sort()).toEqual([
        "code", "column", "constraint", "dataType", "detail", "file", "hint", "internalPosition", "internalQuery", "length",
        "line", "name", "position", "routine", "schema", "severity", "table", "where",
      ].sort());
    }
    const claims = JSON.stringify({ sub: actor, role: "authenticated" });
    const holdPrice = (db: PoolClient) => db.query("SELECT public.catalog_price_setup_lock_context($1,$2)", [priceListId, data.skuId]);
    const insertBase = (db: PoolClient, id: string, validFrom: string) => db.query(`INSERT INTO public.price_entries
      (id,price_list_id,variant_id,mode,unit_price_minor,valid_from) VALUES($1,$2,$3,'one_time',2490,clock_timestamp()+$4::interval)`,
    [id, priceListId, data.skuId, validFrom]);
    async function commitDuringWait<T>(reader: PgQueryExecutor, query: () => Promise<T>,
      hold: (peer: PoolClient) => Promise<unknown>, write: (peer: PoolClient) => Promise<unknown>) {
      const { rows: [{ pid }] } = await reader.query("SELECT pg_backend_pid() AS pid");
      let pending: Promise<T> | undefined;
      try {
        await transaction(pool, async peer => {
          await peer.query("SET LOCAL lock_timeout = '3s'");
          await hold(peer);
          pending = query();
          void pending.catch(() => undefined);
          for (let attempt = 0; attempt < 300; attempt++) {
            if ((await peer.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [pid])).rows[0].blocked) {
              await write(peer);
              return;
            }
            await peer.query("SELECT pg_sleep(0.01)");
          }
          throw new Error("The publication price call did not wait for its peer");
        });
        return await pending!;
      } finally {
        await pending?.catch(() => undefined);
      }
    }
    const recordSql = "SELECT public.catalog_publication_record_command($1) AS result";
    const saveSource = async (db: PgQueryExecutor, source: unknown, revision: number) => {
      await db.query("ALTER TABLE public.catalog_draft_revisions DISABLE TRIGGER catalog_draft_revisions_immutable");
      await db.query("UPDATE public.catalog_draft_revisions SET payload=$1 WHERE draft_id=$2 AND revision=$3", [source, data.draftId, revision]);
      await db.query("ALTER TABLE public.catalog_draft_revisions ENABLE TRIGGER catalog_draft_revisions_immutable");
    };
    const approvalSeal = async (db: PgQueryExecutor, commandKey: string) => {
      const { rows: [saved] } = await db.query(`SELECT post_state_canonical_text,post_state_digest
        FROM public.catalog_publication_decisions WHERE product_id=$1 AND command_key=$2`, [data.productId, commandKey]);
      const { post_state_canonical_text, post_state_digest } = saved ?? {};
      if (typeof post_state_canonical_text !== "string" || typeof post_state_digest !== "string") throw new Error("Missing the saved approval seal");
      return { post_state_canonical_text, post_state_digest };
    };
    const persistApproval = (candidate: ReturnType<typeof seedSource>, command: typeof next.approve, revision: number) =>
      transaction(pool, async db => {
        const seal = await approvalSeal(db, command.commandKey);
        await saveSource(db, candidate.source, revision);
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await db.query(recordSql, [JSON.stringify({ ...command, candidateDigest: candidate.digest, commandKey: randomUUID(),
          postStateText: seal.post_state_canonical_text, postStateDigest: seal.post_state_digest })]);
        return (await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1 AND candidate_digest=$2",
          [data.productId, candidate.digest])).rows[0].id as string;
      });
    const assessmentSql = "SELECT public.catalog_publication_assess_prices_v2($1) AS result";
    const readerSql = "SELECT * FROM public.catalog_publication_lock_effective_base_price_v2($1,$2,$3)";
    const assessPacket = (packet: Record<string, unknown>, canonicalText: string, digest: string) => ({
      action: "assess_price_v2", productId: data.productId, candidateRef: packet.candidateRef,
      candidateDigest: packet.candidateDigest, postState: { canonicalText, digest, skus: packet.skus },
    });
    const assess = async (db: PgQueryExecutor, packet: ReturnType<typeof assessPacket>) => {
      const { result } = (await db.query(assessmentSql, [packet])).rows[0];
      if (typeof result !== "string") throw new Error("Missing canonical assessment output");
      const verdict = JSON.parse(result);
      expect(canonicalCatalogDraftJson(verdict)).toBe(result);
      return verdict;
    };
    const assessmentTarget = (op: typeof operation, previous = op.expected.entryId === null ? null : op.expected) =>
      ({ skuId: op.variantId, reason: null, previous });
    type PriceRefusal = { code: string; message: string; constraint?: string; detail?: string; hint?: string };
    const rollbackProbe = new Error("Roll back the successful probe");
    const missingFreshPrice = "catalog_publication_price_edit_required";
    const issueRequired = {
      code: "23514", message: "catalog_publication_price_issue_required", constraint: "catalog_publication_price_issue_required",
      detail: "approvalId, commandKey", hint: "Publish the saved draft through Publish with its active approval.",
    };
    const editRequired = { code: "23514", message: missingFreshPrice };
    const verifyRefusal = async (db: PgQueryExecutor, execute: () => Promise<unknown>, expected: PriceRefusal) => {
      await db.query("SAVEPOINT refused_price_case");
      await expect(execute()).rejects.toMatchObject(expected);
      await db.query("ROLLBACK TO SAVEPOINT refused_price_case; RELEASE SAVEPOINT refused_price_case");
    };
    const approvalCount = async (db: PgQueryExecutor, candidateDigest: string) => (await db.query(
      "SELECT count(*)::int AS count FROM public.catalog_publication_decisions WHERE product_id=$1 AND candidate_digest=$2",
      [data.productId, candidateDigest])).rows[0].count;
    let rawIssue: string | undefined, recorderError: unknown, stagedPacket: Record<string, unknown> | undefined;
    const issue = async (forceRollback: boolean, release: CatalogPublishCommand & { action: "publish" } = next.publish,
      approvalCommand = next.approve, draft = payload, revision = 1, edits = [operation],
      probe?: "refuse" | "capture" | "first-offer", selectedSource = draft) => {
      recorderError = undefined;
      const { source, digest: candidateDigest } = seedSource(selectedSource, release.expectedHead, edits);
      const api = native(async (db, sql, args) => {
        // PR 5 routes v2 around the legacy host gate. The SQL recorder still
        // runs its installed readiness checks for the actual price mutation.
        if (sql === "SELECT public.commerce_offer_policy_v2_readiness() AS result") return { rows: [{ result: { ready: true } }] };
        if (!sql.startsWith("SELECT public.catalog_publication_record_command")) return db.query(sql, args);
        // The released host stages the fixture. Replace just the current draft's
        // owner-seeded payload before calling the installed price recorder.
        const packet = JSON.parse(String(args?.[0]));
        const approval = await approvalSeal(db, approvalCommand.commandKey);
        await saveSource(db, source, revision);
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        const record = (body: unknown) => db.query(sql, [JSON.stringify(body)]);
        try {
          await db.query("RESET SESSION AUTHORIZATION");
          if (probe === "first-offer" || (edits.length === 1 && !probe)) {
            expect(await approvalCount(db, candidateDigest)).toBe(0);
            const advice = await assess(db, assessPacket({ ...packet, candidateDigest }, approval.post_state_canonical_text, approval.post_state_digest));
            if (probe === "first-offer") {
              expect(advice).toMatchObject({ outcome: "blocked-input", reason: missingFreshPrice, sqlstate: "23514", pair: { skuId: data.skuId, priceListId } });
              expect(advice).not.toHaveProperty("postStateDigest");
            }
            if (edits.length === 1 && !probe) {
              expect(advice).toEqual({ outcome: "pass", postStateDigest: approval.post_state_digest,
                targets: [assessmentTarget(edits[0])] });
              const badPacket = assessPacket({ ...packet, candidateDigest }, approval.post_state_canonical_text, "0".repeat(64));
              await db.query("SAVEPOINT assessment_digest");
              await expect(db.query(assessmentSql, [badPacket])).rejects.toMatchObject({ code: "23514", message: "catalog_publication_manifest_invalid" });
              await db.query("ROLLBACK TO SAVEPOINT assessment_digest; RELEASE SAVEPOINT assessment_digest");
            }
          }
          await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
          await record({ ...approvalCommand, candidateDigest, commandKey: randomUUID(),
            postStateText: approval.post_state_canonical_text, postStateDigest: approval.post_state_digest });
          const approvalId = (await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1 AND candidate_digest=$2",
            [data.productId, candidateDigest])).rows[0].id;
          if (typeof approvalId !== "string") throw new Error("Missing approval ID");
          const publish = { ...packet, candidateDigest, approvalId, fingerprint: hash(canonicalCatalogDraftJson([
            { schemaVersion: 2, ...release, candidateDigest }, actor,
          ])) };
          if (!forceRollback && !probe && revision === 1) {
            await db.query("SAVEPOINT wrong_seal");
            const error = await record({ ...publish, skus: [{ ...packet.skus[0], title: "Unapproved facts" }] }).catch(reason => reason);
            refusal(error, "catalog_publication_post_state_changed");
            await db.query("ROLLBACK TO SAVEPOINT wrong_seal; RELEASE SAVEPOINT wrong_seal");
          }
          stagedPacket = publish;
          if (probe === "first-offer") {
            await db.query("RESET SESSION AUTHORIZATION");
            await verifyRefusal(db, () => db.query(readerSql, [data.skuId, priceListId, approvalId]), issueRequired);
            const beforeIssue = await effects(db);
            await verifyRefusal(db, async () => {
              await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
              return record(publish);
            }, editRequired);
            expect(await effects(db)).toEqual(beforeIssue);
            await db.query(fixtureRecorder);
            await db.query("SELECT pg_temp.fixture_record_publication($1)", [publish]);
            const beforeRead = await effects(db);
            await verifyRefusal(db, () => db.query(readerSql, [data.skuId, priceListId, approvalId]), editRequired);
            expect(await effects(db)).toEqual(beforeRead);
            throw rollbackProbe;
          }
          if (probe === "capture") throw new Error("Release the host locks before calling the recorder directly");
          const result = await record(publish);
          if (probe === "refuse") throw new Error("Expected the publication recorder to refuse the probe");
          const storedIssue = result.rows[0].result;
          if (typeof storedIssue !== "string") throw new Error("Missing raw issue receipt");
          rawIssue = storedIssue;
          if (forceRollback) expect((await db.query("UPDATE public.catalog_products SET name='Unbound' WHERE id=$1 RETURNING id",
            [unrelated])).rows).toEqual([{ id: unrelated }]);
          return result;
        } catch (error) { recorderError = error; throw error; }
      });
      return api.execute(release, (await api.authorize(actor))!);
    };
    const before = await effects();
    expect(await issue(true)).not.toMatchObject({ outcome: "committed" });
    expect(rawIssue, String(recorderError)).toEqual(expect.any(String));
    expect(recorderError).toBeUndefined();
    expect(await effects()).toEqual(before);
    expect((await pool.query("SELECT name FROM public.catalog_products WHERE id=$1", [unrelated])).rows)
      .toEqual([{ name: "Original" }]);
    await issue(false, next.publish, next.approve, payload, 1, [operation, { ...operation, commandKey: randomUUID() }], "refuse");
    expect.soft(recorderError, "duplicate SKU and list refuses before mutation").toMatchObject({ code: "23514",
      constraint: "catalog_publication_price_target_duplicate", hint: "Split or consolidate the edits." });
    expect(await effects()).toEqual(before);
    const issued = await issue(false);
    expect(issued, String(recorderError)).toMatchObject({ outcome: "committed", receipt: { schemaVersion: 3 } });
    if (!("receipt" in issued && "head" in issued.receipt)) throw new Error("Missing governed head");
    const firstHead = issued.receipt.head;
    expect(await effects()).toMatchObject({ skus: 1, prices: 1, child_receipts: 1, receipts: 1, heads: 1, outbox: 1 });
    await transaction(pool, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      const { rows } = await db.query(readerSql, [data.skuId, priceListId, stagedPacket!.approvalId]);
      expect(rows).toEqual([{ id: expect.any(String), unit_price_minor: operation.unitPriceMinor, amount_kind: "gross" }]);
      expect((await db.query("SELECT metadata->>'publicationId' AS issue FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1",
        [operation.commandKey])).rows).toEqual([{ issue: firstHead.publicationId }]);
    });
    await transaction(publisher, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
      expect((await db.query("SELECT public.catalog_publication_assert_receipt($1,$2) AS receipt",
        [data.productId, next.publish.commandKey])).rows[0].receipt).toBe(rawIssue);
    });
    const isolationFailure = { code: "22023", message: "catalog_publication_isolation_unsupported", detail: "isolation",
      hint: "Restart Prepare in REPEATABLE READ READ ONLY or the locked operation in READ COMMITTED READ WRITE." };
    for (const mode of ["ISOLATION LEVEL REPEATABLE READ READ WRITE", "ISOLATION LEVEL READ COMMITTED READ ONLY"]) {
      await expect(transaction(publisher, async db => {
        await db.query(`SET TRANSACTION ${mode}`);
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await db.query(recordSql, [{ ...stagedPacket, commandKey: randomUUID() }]);
      }), `recorder refuses ${mode}`).rejects.toMatchObject(isolationFailure);
      await expect(transaction(pool, async db => {
        await db.query(`SET TRANSACTION ${mode}`);
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await db.query(readerSql, [data.skuId, priceListId, stagedPacket!.approvalId]);
      }), `reader refuses ${mode}`).rejects.toMatchObject(isolationFailure);
    }
    const membership = { skuCode: data.code, admitted: true, offerVersion: "example:open" };
    const membershipOnly = structuredClone(payload);
    membershipOnly.product.sharedContent.catalogAction = "revise";
    membershipOnly.product.sharedContent.offerMemberships = [membership];
    membershipOnly.publication.operations = [{ op: "set_offer_membership", ...membership }];
    await save(data, 2, membershipOnly);
    const enrollment = await prepare(data, 2, issued.receipt.head);
    const who = (await control.authorize(actor))!;
    expect(await control.execute(enrollment.approve, who)).toMatchObject({ outcome: "committed" });
    const beforeEnrollment = await effects();
    const omitted = structuredClone(membershipOnly);
    omitted.publication.operations = [];
    omitted.product.sharedContent.offerMemberships = [];
    const mixed = [{ ...operation, commandKey: randomUUID(), priceListId: randomUUID() },
      { ...operation, commandKey: randomUUID(), priceListId: randomUUID() }];
    for (const [label, source, edits] of [
      ["first offer with unchanged flags and no edit", membershipOnly, []],
      ["first offer with both saved declarations absent", omitted, []],
      ["first offer with an old matching receipt", membershipOnly, [operation]],
      ["missing required edit beats mixed scope", membershipOnly, mixed],
    ] as const) {
      await issue(false, enrollment.publish, enrollment.approve, membershipOnly, 2, [...edits], "first-offer", source);
      expect(recorderError, label).toBe(rollbackProbe);
      expect(await effects(), label).toEqual(beforeEnrollment);
    }
    const asPublisher = async (db: PgQueryExecutor) => {
      await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
    };

    const { rows: [firstBase] } = await pool.query(`UPDATE public.price_entries SET valid_from='-infinity'
      WHERE variant_id=$1 AND mode='one_time' AND active RETURNING id`, [data.skuId]);
    const membershipEdit = { ...operation, commandKey: randomUUID(), expected: {
      entryId: firstBase.id, unitPriceMinor: operation.unitPriceMinor, amountKind: operation.amountKind,
    } };
    const admitted = await issue(false, enrollment.publish, enrollment.approve, membershipOnly, 2, [membershipEdit]);
    expect(admitted, String(recorderError)).toMatchObject({ outcome: "committed", receipt: { head: { revision: 2 } } });
    if (!("receipt" in admitted && "head" in admitted.receipt)) throw new Error("Missing admitted head");
    const admittedHead = admitted.receipt.head;
    await transaction(pool, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      const { rows } = await db.query(readerSql, [data.skuId, priceListId, stagedPacket!.approvalId]);
      expect(rows).toEqual([{ id: expect.any(String), unit_price_minor: membershipEdit.unitPriceMinor, amount_kind: "gross" }]);
      expect((await db.query(`SELECT response_payload #>> '{receipt,previous,validFrom}' AS start, metadata->>'publicationId' AS issue
        FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1`, [membershipEdit.commandKey])).rows)
        .toEqual([{ start: "-infinity", issue: admittedHead.publicationId }]);
    });

    const revised = structuredClone(membershipOnly);
    revised.product.sharedContent.requestedModes = [{ skuCode: data.code, modes: ["subscription"] }];
    revised.publication.operations = [
      { op: "set_product_lifecycle", productSlug: data.slug, expectedState: "draft", state: "active", children: [] },
      { op: "set_sku_lifecycle", skuCode: data.code, expectedState: "draft", state: "active" },
      { op: "set_eligibility", skuCode: data.code, sellableStandalone: false, sellableInSubscription: true },
      { op: "set_offer_membership", ...membership },
    ];
    await pool.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
      VALUES($1,$2,'subscription',1800,clock_timestamp()-interval '1 hour')`, [priceListId, data.skuId]);
    await save(data, 3, revised);
    const activation = await prepare(data, 3, admittedHead);
    expect(await control.execute(activation.approve, who)).toMatchObject({ outcome: "committed" });
    const publish = { ...activation.publish, changes: [{ variantId: data.skuId,
      expectedRevision: admitted.receipt.changes.find(item => item.variantId === data.skuId)!.variantRevision, state: "active" }] } as const;
    const beforeActivation = await effects();
    await issue(false, publish, activation.approve, revised, 3, [], "first-offer");
    expect(recorderError, "already admitted SKU gains a sellable mode without a fresh edit").toBe(rollbackProbe);
    expect(await effects()).toEqual(beforeActivation);
    const { rows: [current] } = await pool.query(`SELECT id FROM public.price_entries
      WHERE variant_id=$1 AND mode='one_time' AND active`, [data.skuId]);
    const edit = { ...operation, unitPriceMinor: 2100, commandKey: randomUUID(),
      expected: { entryId: current.id, unitPriceMinor: operation.unitPriceMinor, amountKind: operation.amountKind } };
    // Capture the sealed packet using the host, then release its projection locks before the price race.
    const competingEdit = { ...edit, commandKey: randomUUID() };
    const candidate = seedSource(revised, admittedHead, [competingEdit]);
    await issue(false, publish, activation.approve, revised, 3, [competingEdit], "capture");
    expect(stagedPacket).toMatchObject({ candidateDigest: candidate.digest, action: "publish" });
    const { rows: [{ payload: savedSource }] } = await pool.query(
      "SELECT payload FROM public.catalog_draft_revisions WHERE draft_id=$1 AND revision=3", [data.draftId]);
    const scheduled = randomUUID();
    const pendingApproval = await persistApproval(candidate, activation.approve, 3);
    const beforePriceRace = await effects();
    try {
      const command = { ...stagedPacket, approvalId: pendingApproval };
      const seal = await approvalSeal(pool, activation.approve.commandKey);
      const failure = await transaction(publisher, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        return commitDuringWait(db, () => db.query(recordSql, [command]), async peer => {
          await holdPrice(peer);
          await transaction(pool, async assessor => {
            await assessor.query("SET LOCAL lock_timeout = '100ms'");
            await assessor.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
            expect(await assess(assessor, assessPacket(command, seal.post_state_canonical_text, seal.post_state_digest)))
              .toEqual({ outcome: "pass", postStateDigest: seal.post_state_digest, targets: [assessmentTarget(competingEdit)] });
          });
        }, peer => insertBase(peer, scheduled, "1 hour"));
      }).catch((error: unknown) => error);
      refusal(failure, "catalog_price_setup_pending_entry");
      expect((await pool.query("SELECT id FROM public.price_entries WHERE id=$1", [scheduled])).rows).toEqual([{ id: scheduled }]);
    } finally {
      await pool.query("DELETE FROM public.price_entries WHERE id=$1", [scheduled]);
      await transaction(pool, db => saveSource(db, savedSource, 3));
    }
    expect(await effects()).toEqual(beforePriceRace);
    const activated = await issue(false, publish, activation.approve, revised, 3, [edit]);
    expect(activated, String(recorderError)).toMatchObject({ outcome: "committed", receipt: { head: { revision: 3 } } });
    if (!("receipt" in activated && "head" in activated.receipt)) throw new Error("Missing activated head");
    expect(await effects()).toMatchObject({ skus: 1, activation: ["active", false], prices: 4, child_receipts: 3, receipts: 3, heads: 1, outbox: 3 });
    expect((await pool.query(`SELECT previous.valid_to=live.valid_from AS shared_instant
      FROM public.price_entries previous JOIN public.price_entries live USING(variant_id,price_list_id,mode)
      WHERE previous.id=$1 AND live.active`, [current.id])).rows).toEqual([{ shared_instant: true }]);

    // Exercise the installed SQL entry points with a saved price-only candidate.
    // The released host still compiles material catalogue changes before calling the recorder.
    const priceOnly = structuredClone(revised);
    priceOnly.product.sharedContent.presentation = { title: "Publication price witness" };
    priceOnly.publication.operations = [{ op: "set_product_presentation", productSlug: data.slug,
      presentation: priceOnly.product.sharedContent.presentation }];
    const { draftId, revision } = await save(data, 4, priceOnly);
    const head = activated.receipt.head;
    const last = stagedPacket as { skus: CatalogPublishedSku[] } | undefined;
    if (!last) throw new Error("Missing activation packet");
    const priceOnlyPrepared = await prepare(data, revision, head);
    let compiledSeal: { postStateText: string; postStateDigest: string } | undefined;
    const captureCompiler = native(async (db, sql, args) => {
      if (sql.startsWith("SELECT public.catalog_publication_record_command")) {
        compiledSeal = JSON.parse(String(args?.[0]));
        throw rollbackProbe;
      }
      return db.query(sql, args);
    });
    await captureCompiler.execute(priceOnlyPrepared.approve, (await captureCompiler.authorize(actor))!);
    if (!compiledSeal) throw new Error("Missing the private compiler's price witness seal");
    const { postStateText, postStateDigest } = compiledSeal;
    const { product, skus: sealedRoster } = JSON.parse(postStateText) as { product: CatalogPublishedProduct; skus: unknown };
    expect(postStateDigest).toBe(priceOnlyPrepared.approve.postStateDigest);
    expect(sealedRoster).toEqual(last.skus.map(sku => ({ skuId: sku.id, digest: hash(canonicalCatalogDraftJson(sku)) })));
    const stagePriceOnlyProduct = (db: PgQueryExecutor) => db.query(
      "UPDATE public.catalog_products SET name=$2,publication_facts=$3 WHERE id=$1", [data.productId, product.name, product]);
    const approvalPacket = { action: "approve", productId: data.productId, reason: null,
      candidateRef: `v1:${draftId}@${revision}/${head.publicationId}@${head.revision}`,
      postStateText, postStateDigest };
    const bindPriceOnly = async (db: PgQueryExecutor, candidate: ReturnType<typeof seedSource>,
      beforeApproval?: (packet: ReturnType<typeof assessPacket>) => Promise<void>) => {
      const decisionKey = randomUUID(), publishKey = randomUUID();
      const candidateDigest = candidate.digest;
      await saveSource(db, candidate.source, revision);
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      if (beforeApproval) {
        expect(await approvalCount(db, candidateDigest)).toBe(0);
        await beforeApproval(assessPacket({ ...approvalPacket, candidateDigest, skus: last.skus },
          approvalPacket.postStateText, approvalPacket.postStateDigest));
      }
      await db.query(recordSql, [{ ...approvalPacket, commandKey: decisionKey, candidateDigest }]);
      const { rows: [{ id: approvalId }] } = await db.query(`SELECT id FROM public.catalog_publication_decisions
        WHERE product_id=$1 AND command_key=$2`, [data.productId, decisionKey]);
      if (typeof approvalId !== "string") throw new Error("Missing saved price-only approval ID");
      const packet = { action: "publish", productId: data.productId, candidateRef: approvalPacket.candidateRef,
        candidateDigest, commandKey: publishKey, expectedHead: head, changes: [] };
      return { ...packet, fingerprint: hash(canonicalCatalogDraftJson([{ schemaVersion: 2, ...packet }, actor])),
        product, skus: last.skus, approvalId };
    };
    const priceChanged = {
      code: "40001", message: "catalog_publication_price_changed", constraint: "catalog_publication_price_changed",
      detail: "expected, receipt entries", hint: "Read the current predecessor ID, amount and kind and use them in a fresh edit.",
    };
    const keyReused = { code: "40001", message: "command_key_reused", constraint: "command_key_reused" };
    const contextMismatch = { code: "23514", message: "catalog_publication_price_context_mismatch",
      constraint: "catalog_publication_price_context_mismatch" };
    const savedAmount = edit.unitPriceMinor;
    const completed = seedSource(priceOnly, head, [edit]);

    const receiptField = (path: string, value: string | number | null) => async (db: PoolClient) => {
      const field = path.split(".");
      const { rowCount } = await db.query(`UPDATE public.catalog_price_setup_receipts
        SET response_payload=CASE WHEN $3::jsonb IS NULL THEN response_payload #- $2::text[]
          ELSE jsonb_set(response_payload,$2::text[],$3::jsonb,false) END
        WHERE idempotency_key=$1 AND response_payload #> $2::text[] IS NOT NULL`,
      [edit.commandKey, field, value === null ? null : JSON.stringify(value)]);
      expect(rowCount).toBe(1);
    };
    const moveSettlement = (field: "currency" | "region_code", setting: string, value: string) => async (db: PoolClient) => {
      await db.query(`UPDATE public.price_lists SET ${field}=$2 WHERE id=$1`, [priceListId, value]);
      await db.query("UPDATE public.commerce_settings SET value_text=$2 WHERE key=$1", [setting, value]);
    };
    const liveEntryId = (await pool.query(`SELECT id FROM public.price_entries
      WHERE variant_id=$1 AND mode='one_time' AND active`, [data.skuId])).rows[0].id as string;
    const oldStart = "2001-01-01T00:00:00Z";
    const inactiveList = { code: "23514", message: "active_price_list_not_found", constraint: "active_price_list_not_found" };
    const priceNotReady = { code: "23514", message: "catalog_publication_sku_price_not_ready",
      constraint: "catalog_publication_sku_price_not_ready" };
    const candidateCases = [
      ["priceContext.priceListId", seedSource(priceOnly, head, [edit], { ...context, priceListId: randomUUID() })],
      ["priceContext.amountBasis", seedSource(priceOnly, head, [edit], { ...context, amountBasis: "tax_exclusive" })],
      ["priceContext.tax", seedSource(priceOnly, head, [edit], { ...context, tax: {} })],
    ] as const;
    const evidenceCases = [
      ["outcome", receiptField("outcome", "replayed")],
      ["actorId", receiptField("receipt.actorId", randomUUID())],
      ["commandKey", receiptField("receipt.commandKey", randomUUID())],
      ["variantId", receiptField("receipt.variantId", randomUUID())],
      ["priceListId", receiptField("receipt.priceListId", randomUUID())],
      ["amountBasis", receiptField("receipt.amountBasis", "tax_exclusive")],
      ["previous", receiptField("receipt.previous", null)],
      ["previous.entryId", receiptField("receipt.previous.entryId", randomUUID())],
      ["previous.unitPriceMinor", receiptField("receipt.previous.unitPriceMinor", operation.unitPriceMinor + 1)],
      ["previous.amountKind", receiptField("receipt.previous.amountKind", "net")],
      ["previous.validFrom", receiptField("receipt.previous.validFrom", oldStart)],
      ["previous.validFrom malformed", receiptField("receipt.previous.validFrom", "2026-02-30T00:00:00Z")],
      ["current", receiptField("receipt.current", null)],
      ["current.entryId", receiptField("receipt.current.entryId", randomUUID())],
      ["current.unitPriceMinor", receiptField("receipt.current.unitPriceMinor", savedAmount + 1)],
      ["current.unitPriceMinor has the wrong type", receiptField("receipt.current.unitPriceMinor", String(savedAmount))],
      ["current.amountKind", receiptField("receipt.current.amountKind", "net")],
      ["current.validFrom", receiptField("receipt.current.validFrom", oldStart)],
      ["current.validFrom missing", receiptField("receipt.current.validFrom", null)],
      ["current.validFrom malformed", receiptField("receipt.current.validFrom", "tomorrow")],
      ["effective row amount drift", (db: PoolClient) => db.query("UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1 WHERE id=$1",
        [liveEntryId])],
      ["effective row kind drift", (db: PoolClient) => db.query("UPDATE public.price_entries SET amount_kind='net' WHERE id=$1", [liveEntryId])],
      ["effective row timestamp only", (db: PoolClient) => db.query(`UPDATE public.price_entries SET valid_from=valid_from-interval '1 microsecond'
        WHERE variant_id=$1 AND mode='one_time' AND active`, [data.skuId])],
      ["predecessor row timestamp only", (db: PoolClient) => db.query(`UPDATE public.price_entries SET valid_from='2001-01-01T00:00:00Z'
        WHERE id=$1`, [edit.expected.entryId])],
      ["current receipt entry is no longer effective", (db: PoolClient) => db.query(`UPDATE public.price_entries SET active=false
        WHERE variant_id=$1 AND mode='one_time' AND active`, [data.skuId])],
      ["completed replay refuses an active price whose validity ended", async (db: PoolClient) => {
        const { rows } = await db.query(`UPDATE public.price_entries SET valid_to=transaction_timestamp()
          WHERE id=$1 RETURNING active, valid_from<valid_to AND valid_to<=clock_timestamp() AS expired`, [liveEntryId]);
        expect(rows).toEqual([{ active: true, expired: true }]);
      }],
      ["inherited subscription price is no longer ready", (db: PoolClient) => db.query(`UPDATE public.price_entries SET active=false
        WHERE variant_id=$1 AND mode='subscription' AND active`, [data.skuId]), priceNotReady],
      ["approved list is no longer effective", (db: PoolClient) => db.query("UPDATE public.price_lists SET status='draft' WHERE id=$1",
        [priceListId]), inactiveList],
      ["priceContext.currency with the same list", moveSettlement("currency", "settlement_currency", "EUR"), contextMismatch],
      ["priceContext.regionCode with the same list", moveSettlement("region_code", "settlement_region", "QZ"), contextMismatch],
      ["a reused child key despite same-list settlement drift", async (db: PoolClient) => {
        await db.query("UPDATE public.catalog_price_setup_receipts SET request_fingerprint=$2 WHERE idempotency_key=$1",
          [edit.commandKey, hash("different command")]);
        await moveSettlement("region_code", "settlement_region", "QZ")(db);
      }, keyReused],
    ] as const;
    type PriceCase = { name: string; candidate: ReturnType<typeof seedSource>; listId?: string;
      mutate?: (db: PoolClient) => Promise<unknown>; assessment?: PriceRefusal; issuance?: PriceRefusal; reader?: PriceRefusal; replay?: boolean;
      pair?: { skuId: string; priceListId: string }; wrongSeal?: boolean;
      requestSkuId?: string; committedEdits?: (typeof operation)[]; assessmentTargets?: ReturnType<typeof assessmentTarget>[];
      seedReader?: (db: PoolClient, packet: Awaited<ReturnType<typeof bindPriceOnly>>) => Promise<unknown> };
    const matrix = async (cases: PriceCase[]) => {
      for (const item of cases) {
        const original = await effects();
        await expect.soft(transaction(pool, async db => {
          await item.mutate?.(db);
          const packet = await bindPriceOnly(db, item.candidate, async input => {
            if (item.wrongSeal) {
              const changed = structuredClone(input);
              changed.postState.skus = last.skus.map(sku => ({ ...sku, title: "Unapproved facts" }));
              await verifyRefusal(db, () => assess(db, changed), changedSeal);
            }
            const beforeAssessment = await effects(db);
            const evaluated = await assess(db, input);
            if (item.assessment) {
              expect(evaluated).toMatchObject({ outcome: "blocked-input", reason: item.assessment.message, sqlstate: item.assessment.code });
              if (item.assessment.detail) expect(evaluated.field).toBe(item.assessment.detail);
              if (item.assessment.hint) expect(evaluated.remedy).toBe(item.assessment.hint);
              expect(evaluated).not.toHaveProperty("postStateDigest");
              expect(evaluated.pair).toEqual(item.pair ?? null);
            } else {
              expect(evaluated).toStrictEqual({ outcome: "pass", postStateDigest: input.postState.digest, targets: item.assessmentTargets });
            }
            expect(await effects(db)).toEqual(beforeAssessment);
          });
          await stagePriceOnlyProduct(db);
          const beforeIssue = await effects(db);
          const runIssue = async () => {
            await asPublisher(db);
            return db.query(recordSql, [item.wrongSeal ? { ...packet,
              skus: packet.skus.map(sku => ({ ...sku, title: "Unapproved facts" })) } : packet]);
          };
          if (item.issuance) {
            await verifyRefusal(db, runIssue, item.issuance);
            expect(await effects(db)).toEqual(beforeIssue);
            await db.query(fixtureRecorder);
            await db.query("SELECT pg_temp.fixture_record_publication($1)", [packet]);
          } else {
            const result = await runIssue();
            expect(JSON.parse(result.rows[0].result)).toMatchObject({ head: { revision: head.revision + 1 } });
            await db.query("RESET SESSION AUTHORIZATION");
            if (item.replay) expect(await effects(db)).toMatchObject({ price_rows: beforeIssue.price_rows, child_receipt_rows: beforeIssue.child_receipt_rows });
          }
          await item.seedReader?.(db, packet);
          if (item.wrongSeal) {
            await db.query("SET LOCAL session_replication_role='replica'");
            await db.query(`UPDATE public.catalog_sku_revisions SET full_facts=full_facts || ' '
              WHERE sku_id=$1`, [data.skuId]);
            await db.query("SET LOCAL session_replication_role='origin'");
          }
          const beforeReader = await effects(db);
          const args = [item.requestSkuId ?? data.skuId, item.listId ?? priceListId, packet.approvalId];
          if (item.reader) await verifyRefusal(db, () => db.query(readerSql, args), item.reader);
          else if (item.committedEdits) {
            const starts = new Set<string>();
            for (const op of item.committedEdits) {
              const { rows: [effect] } = await db.query(`SELECT
                r.status,r.metadata,r.response_payload,e.valid_from::text AS start,
                jsonb_build_object('id',e.id,'unit_price_minor',e.unit_price_minor,'amount_kind',e.amount_kind) AS price,
                e.valid_from=(r.response_payload #>> '{receipt,current,validFrom}')::timestamptz AS receipt_start,
                CASE WHEN prior.id IS NOT NULL THEN NOT prior.active AND prior.valid_to=e.valid_from END AS predecessor_closed
                FROM public.catalog_price_setup_receipts r
                JOIN public.price_entries e ON (e.variant_id,e.price_list_id,e.mode,e.min_qty)=($1,$2,'one_time',1)
                  AND e.active AND e.id=(r.response_payload #>> '{receipt,current,entryId}')::uuid
                LEFT JOIN public.price_entries prior ON prior.id=$4
                WHERE r.scope='catalog.price_setup.base' AND r.idempotency_key=$3`,
              [op.variantId, op.priceListId, op.commandKey, op.expected.entryId]);
              expect(effect).toMatchObject({ status: "completed", receipt_start: true,
                predecessor_closed: op.expected.entryId === null ? null : true,
                metadata: { publicationId: beforeReader.head, actorId: actor, variantId: op.variantId, priceListId: op.priceListId },
                response_payload: { outcome: "committed", receipt: { commandKey: op.commandKey,
                  previous: op.expected.entryId === null ? null : op.expected,
                  current: { unitPriceMinor: op.unitPriceMinor, amountKind: op.amountKind } } },
                start: expect.any(String), price: { id: expect.any(String), unit_price_minor: op.unitPriceMinor, amount_kind: op.amountKind } });
              expect(effect.price.id).not.toBe(op.expected.entryId);
              starts.add(effect.start);
              expect((await db.query(readerSql, [op.variantId, op.priceListId, packet.approvalId])).rows).toEqual([effect.price]);
            }
            expect(starts.size).toBe(1);
          } else {
            const { rows: [price] } = await db.query(readerSql, args);
            const { rows: [entry] } = await db.query(`SELECT id,unit_price_minor,amount_kind FROM public.price_entries
              WHERE (variant_id,price_list_id)=($1,$2) AND mode='one_time' AND min_qty=1 AND active`, args.slice(0,2));
            expect(price).toEqual(entry);
            expect(price).toHaveProperty("id", expect.any(String));
          }
          expect(await effects(db)).toEqual(beforeReader);
          throw rollbackProbe;
        }), item.name).rejects.toBe(rollbackProbe);
        expect.soft(await effects(), item.name).toEqual(original);
      }
    };
    const grossPair = { skuId: data.skuId, priceListId };
    const changedSeal = { code: "23514", message: "catalog_publication_post_state_changed" };
    const replayCases: PriceCase[] = evidenceCases.map(([name, mutate, expected = priceChanged]) => ({
      name, mutate, candidate: completed, assessment: expected, issuance: expected, reader: expected,
      pair: [priceChanged, priceNotReady, keyReused].includes(expected) ? grossPair : undefined,
    }));
    const contextCases: PriceCase[] = candidateCases.map(([name, candidate]) => ({ name, candidate, assessment: contextMismatch,
      issuance: contextMismatch, reader: contextMismatch }));

    const live = liveEntryId;
    const replayTarget = assessmentTarget(edit, { entryId: live, unitPriceMinor: savedAmount, amountKind: edit.amountKind });
    const tinyEdit = { ...edit, commandKey: randomUUID(), unitPriceMinor: 1,
      expected: { entryId: live, unitPriceMinor: savedAmount, amountKind: "gross" } };
    const tinyCandidate = seedSource(priceOnly, head, [tinyEdit]);
    const seedActualReceipt = async (db: PoolClient, editValue: typeof operation) => {
      // The disposable issue needs matching receipt evidence even when the price verdict refuses.
      await db.query(`WITH prior AS (
        UPDATE public.price_entries SET active=false,valid_to=transaction_timestamp() WHERE id=$1 RETURNING valid_from
      ), current_price AS (
        INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
        VALUES($2,$3,'one_time',$4,$5,transaction_timestamp()) RETURNING id,valid_from
      ) INSERT INTO public.catalog_price_setup_receipts(scope,idempotency_key,request_fingerprint,status,metadata,response_payload)
      SELECT 'catalog.price_setup.base',$6,$7,'completed',jsonb_build_object('actorId',$8::uuid,'variantId',$3::uuid,'priceListId',$2::uuid),
        jsonb_build_object('outcome','committed','receipt',jsonb_build_object('actorId',$8::uuid,'variantId',$3::uuid,'priceListId',$2::uuid,
          'commandKey',$6::text,'amountBasis',$9::text,'previous',CASE WHEN $1::uuid IS NOT NULL THEN $10::jsonb ||
            jsonb_build_object('validFrom',(SELECT valid_from FROM prior)) END,
          'current',jsonb_build_object('entryId',id,'unitPriceMinor',$4::integer,'amountKind',$5::text,'validFrom',valid_from))) FROM current_price`,
      [editValue.expected.entryId, editValue.priceListId, editValue.variantId, editValue.unitPriceMinor, editValue.amountKind,
        editValue.commandKey, hash(canonicalCatalogDraftJson(editValue)), actor, editValue.expectedListAmountBasis, editValue.expected]);
    };
    const pendingPrice = { code: "23514", message: "catalog_price_setup_pending_entry" };
    const wrongKind = { code: "23514", message: "base_price_amount_kind_invalid" };
    const wrongListCount = { code: "23514", message: "active_price_list_ambiguous" };
    const inProgress = { code: "40001", message: "command_in_progress" };
    const operatorMismatch = { code: "42501", message: "operator_mismatch" };
    const invalidOperation = { code: "23514", message: "price_operation_invalid" };
    const fresh = { ...tinyEdit, unitPriceMinor: 2280 };
    const badPredecessorStart = receiptField("receipt.previous.validFrom", oldStart);
    const wrongShape = { code: "23514", message: "price_shape_invalid" };
    const companionEdit: typeof operation = { ...operation, variantId: companionSkuId, commandKey: randomUUID() };
    const companionCandidate = seedSource(priceOnly, head, [companionEdit, edit]);
    const firstPair = { skuId: companionSkuId, priceListId };
    const companionReplacement = { ...companionEdit, expected: { entryId: randomUUID(), unitPriceMinor: 1920, amountKind: "gross" } };
    const fixedPublicationClock = async (db: PoolClient) => {
      // Replace only the clock expressions in a rolled-back fixture. Keep all
      // installed entry points and their queries around the exact instant.
      for (const signature of [
        'public.catalog_publication_assess_prices_v2(jsonb)',
        'public.catalog_publication_record_command(jsonb)',
        'public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)',
      ]) {
        const { rows: [{ definition }] } = await db.query("SELECT pg_get_functiondef($1::regprocedure) AS definition", [signature]);
        const sampled = signature.includes("assess_prices") ? ",clock_timestamp());" : "at_price := clock_timestamp();";
        const exact = definition.replace(sampled, sampled.replace("clock_timestamp()", "transaction_timestamp()"));
        expect(exact).not.toBe(definition);
        await db.query(exact);
      }
    };
    const exactStart = async (db: PoolClient) => {
      await fixedPublicationClock(db);
      await db.query("UPDATE public.price_entries SET valid_from=transaction_timestamp() WHERE id=$1", [live]);
    };
    const seedMismatchedReplay = (db: PoolClient) => db.query(`INSERT INTO public.catalog_price_setup_receipts
      (scope,idempotency_key,request_fingerprint,status,metadata,response_payload)
      SELECT scope,$2,$3,status,metadata,jsonb_set(response_payload,'{receipt,commandKey}',to_jsonb($2::text))
      FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1`,
    [edit.commandKey, fresh.commandKey, hash(canonicalCatalogDraftJson(fresh))]);
    const grossCases: PriceCase[] = [
      { name: "eligible replay at PostgreSQL precision", candidate: completed, replay: true, assessmentTargets: [replayTarget] },
      { name: "two fresh pairs preserve the ordered assessment targets and both issued price tuples",
        candidate: seedSource(priceOnly, head, [fresh, companionReplacement]), committedEdits: [companionReplacement, fresh],
        assessmentTargets: [assessmentTarget(companionReplacement), assessmentTarget(fresh)],
        mutate: db => db.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
          VALUES($1,$2,$3,'one_time',$4,$5,'-infinity')`, [companionReplacement.expected.entryId, priceListId, companionSkuId,
          companionReplacement.expected.unitPriceMinor, companionReplacement.expected.amountKind]) },
      { name: "a corrupt second pair refuses readback of the valid first pair", candidate: companionCandidate,
        mutate: async db => {
          await seedActualReceipt(db, companionEdit);
          await badPredecessorStart(db);
        }, requestSkuId: companionSkuId, assessment: priceChanged, issuance: priceChanged, reader: priceChanged, pair: grossPair },
      { name: "tied replay defects across distinct pairs follow UUID order", candidate: companionCandidate,
        mutate: async db => {
          await seedActualReceipt(db, companionEdit);
          await badPredecessorStart(db);
          await db.query(`UPDATE public.catalog_price_setup_receipts SET response_payload=jsonb_set(
            response_payload,'{receipt,current,validFrom}',to_jsonb($2::text)) WHERE idempotency_key=$1`, [companionEdit.commandKey, oldStart]);
        }, assessment: priceChanged, issuance: priceChanged, reader: priceChanged, pair: firstPair },
      { name: "wrong-shaped sibling wins over a bad predecessor timestamp", candidate: completed,
        mutate: async db => {
          await badPredecessorStart(db);
          await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,valid_from)
            VALUES($1,$2,'one_time',2,1900,'-infinity')`, [priceListId, data.skuId]);
        }, assessment: wrongShape, issuance: wrongShape, reader: wrongShape, pair: grossPair },
      { name: "wrong-kind sibling wins when a completed receipt names it", candidate: completed,
        mutate: async db => {
          const sibling = randomUUID();
          await db.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,valid_from)
            SELECT $1,price_list_id,variant_id,mode,min_qty,unit_price_minor,'net',valid_from FROM public.price_entries WHERE id=$2`,
          [sibling, live]);
          await receiptField("receipt.current.entryId", sibling)(db);
        }, assessment: wrongKind, issuance: wrongKind, reader: wrongKind, pair: grossPair },
      { name: "a sole wrong-kind row still refuses when its receipt identity fails", candidate: completed,
        mutate: async db => {
          await badPredecessorStart(db);
          await db.query("UPDATE public.price_entries SET amount_kind='net' WHERE id=$1", [live]);
        }, assessment: wrongKind, issuance: wrongKind, reader: wrongKind, pair: grossPair },
      { name: "exact-start predecessor wins over stale expectation", candidate: seedSource(priceOnly, head, [fresh]),
        mutate: async db => {
          await exactStart(db);
          await db.query("UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1 WHERE id=$1", [live]);
        }, assessment: pendingPrice, issuance: pendingPrice, reader: priceChanged, pair: grossPair, seedReader: seedMismatchedReplay },
      { name: "exact-start receipt reads the actual effective row", candidate: completed, replay: true, assessmentTargets: [replayTarget],
        mutate: async db => {
          await exactStart(db);
          await db.query("UPDATE public.price_entries SET valid_to=transaction_timestamp() WHERE id=$1", [edit.expected.entryId]);
          await db.query(`UPDATE public.catalog_price_setup_receipts SET response_payload=jsonb_set(
            response_payload,'{receipt,current,validFrom}',to_jsonb(transaction_timestamp())) WHERE idempotency_key=$1`, [edit.commandKey]);
        } },
      { name: "compiler facts change after assessment", candidate: completed, wrongSeal: true, issuance: changedSeal, assessmentTargets: [replayTarget],
        reader: { code: "23514", message: "catalog_publication_sku_revision_invalid" } },
      ...replayCases, ...contextCases,
      { name: "unbound operation", candidate: seedSource(priceOnly, head, [{ ...fresh, variantId: randomUUID() }]),
        assessment: invalidOperation, issuance: invalidOperation, reader: invalidOperation },
      { name: "receipt actor mismatch", candidate: completed, mutate: db => db.query(`UPDATE public.catalog_price_setup_receipts
        SET metadata=jsonb_set(metadata,'{actorId}',to_jsonb($2::text)) WHERE idempotency_key=$1`, [edit.commandKey, otherActor]),
        assessment: operatorMismatch, issuance: operatorMismatch, reader: operatorMismatch, pair: grossPair },
      { name: "fresh gross", candidate: seedSource(priceOnly, head, [fresh]), assessmentTargets: [assessmentTarget(fresh)] },
      ...([
        ["fingerprint", "NEW.request_fingerprint := repeat('0',64);", keyReused],
        ["completion status", "NEW.status := 'in_progress'; NEW.response_payload := NULL;", inProgress],
        ["publication identity", "NEW.metadata := NEW.metadata - 'publicationId';", priceChanged],
        ["fenced instant", `
          UPDATE public.price_entries SET valid_to=valid_to-interval '1 microsecond'
            WHERE id=(NEW.response_payload #>> '{receipt,previous,entryId}')::uuid;
          UPDATE public.price_entries SET valid_from=valid_from-interval '1 microsecond'
            WHERE id=(NEW.response_payload #>> '{receipt,current,entryId}')::uuid;
          NEW.response_payload := jsonb_set(NEW.response_payload,'{receipt,current,validFrom}',
            to_jsonb((NEW.response_payload #>> '{receipt,current,validFrom}')::timestamptz-interval '1 microsecond'));`, priceChanged],
      ] as const).map(([name, alteration, issuance]) => ({
        name: `fresh eligible edit rejects a corrupted post-write ${name}`,
        candidate: seedSource(priceOnly, head, [fresh]), issuance, assessmentTargets: [assessmentTarget(fresh)],
        mutate: async (db: PoolClient) => {
          await db.query(`CREATE FUNCTION pg_temp.break_price_completion() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN ${alteration} RETURN NEW; END; $$;
            CREATE TRIGGER fixture_break_price_completion BEFORE UPDATE ON public.catalog_price_setup_receipts
            FOR EACH ROW WHEN (NEW.status='completed') EXECUTE FUNCTION pg_temp.break_price_completion();`);
        },
        seedReader: (db: PoolClient) => seedActualReceipt(db, fresh),
      })),
      { name: "retained subscription with a zero-rounded edit", candidate: tinyCandidate,
        mutate: async db => {
          await db.query("UPDATE public.price_entries SET active=false WHERE variant_id=$1 AND mode='subscription'", [data.skuId]);
          await db.query(`INSERT INTO public.subscription_price_policy_revisions
            (id,revision_no,price_list_id,region_code,currency,channel,effective_from,discount_bps,rounding_quantum_minor,rounding_rule,digest)
            SELECT id,1,$1,'ZZ','XXX','D2C',at,1000,10,'FLOOR_TO_QUANTUM',
              public.catalog_price_setup_policy_digest(id,1,$1,'ZZ','XXX','D2C',at,NULL,1000,10,'FLOOR_TO_QUANTUM')
            FROM (SELECT gen_random_uuid() AS id,date_trunc('milliseconds',clock_timestamp()-interval '1 hour') AS at) timing`, [priceListId]);
        }, seedReader: db => seedActualReceipt(db, tinyEdit), assessment: priceNotReady, issuance: priceNotReady, reader: priceNotReady, pair: grossPair },
      { name: "duplicate pair wins over a repeated completed key", candidate: seedSource(priceOnly, head, [edit, { ...edit, unitPriceMinor: savedAmount + 1 }]),
        ...Object.fromEntries(["assessment", "issuance", "reader"].map(lane => [lane, { code: "23514", message: "catalog_publication_price_target_duplicate" }])) },
      { name: "amount-only stale expectation", candidate: seedSource(priceOnly, head, [{ ...fresh, expected: { ...fresh.expected, unitPriceMinor: savedAmount + 1 } }]),
        assessment: priceChanged, issuance: priceChanged, reader: issueRequired, pair: grossPair },
      { name: "kind-only stale expectation", candidate: seedSource(priceOnly, head, [{ ...fresh, expected: { ...fresh.expected, amountKind: "net" } }]),
        assessment: priceChanged, issuance: priceChanged, reader: issueRequired, pair: grossPair },
      { name: "future entry wins over stale expectation and replay reads the actual row", candidate: seedSource(priceOnly, head, [fresh]),
        mutate: async db => { await insertBase(db, randomUUID(), "1 hour"); await db.query("UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1 WHERE id=$1", [live]); },
        assessment: pendingPrice, issuance: pendingPrice, reader: priceChanged, pair: grossPair, seedReader: seedMismatchedReplay },
      { name: "wrong kind wins over wrong shape", candidate: completed,
        mutate: db => db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,valid_from)
          VALUES($1,$2,'one_time',2,1900,'net','-infinity')`, [priceListId, data.skuId]),
        assessment: wrongKind, issuance: wrongKind, reader: wrongKind, pair: grossPair },
      { name: "ambiguous effective lists", candidate: completed,
        mutate: db => db.query(`INSERT INTO public.price_lists(id,name,region_code,currency,valid_from)
          VALUES(gen_random_uuid(),'Second recorder list','ZZ','XXX','-infinity')`),
        assessment: wrongListCount, issuance: wrongListCount, reader: wrongListCount },
      { name: "in-progress receipt wins over settlement drift", candidate: completed,
        mutate: async db => {
          await db.query("UPDATE public.catalog_price_setup_receipts SET status='in_progress',response_payload=NULL WHERE idempotency_key=$1", [edit.commandKey]);
          await moveSettlement("region_code", "settlement_region", "QZ")(db);
        }, assessment: inProgress, issuance: inProgress, reader: inProgress, pair: grossPair },
    ];
    await matrix(grossCases);

    const grossReaderApproval = stagedPacket?.approvalId;
    expect(grossReaderApproval).toEqual(expect.any(String));
    const readerArgs = [data.skuId, priceListId, grossReaderApproval];
    const { rows: [{ definition: readerDefinition }] } = await pool.query(`SELECT
      pg_get_functiondef('public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)'::regprocedure) AS definition`);
    const afterReceiptLocks = "END LOOP;\n  evidence := evidence || jsonb_build_object('plan',plan";
    const receiptRaceFence = "test:publication-reader-receipt-locks";
    // Pause the installed reader after its real row-lock probes, before the owner observes receipts.
    const pausedReader = readerDefinition.replace(afterReceiptLocks,
      `END LOOP;\n  PERFORM pg_advisory_xact_lock(hashtextextended('${receiptRaceFence}',0));\n  evidence := evidence || jsonb_build_object('plan',plan`);
    expect(pausedReader).not.toBe(readerDefinition);
    const beforeReceiptRace = await effects();
    const { rows: [removedReceipt] } = await pool.query(`DELETE FROM public.catalog_price_setup_receipts r
      WHERE r.scope='catalog.price_setup.base' AND r.idempotency_key=$1 RETURNING to_jsonb(r) AS receipt`, [edit.commandKey]);
    const restoreReceipt = `INSERT INTO public.catalog_price_setup_receipts
      SELECT * FROM jsonb_populate_record(NULL::public.catalog_price_setup_receipts,$1::jsonb)`;
    try {
      expect(removedReceipt?.receipt).toMatchObject({ status: "completed", response_payload: { receipt: { commandKey: edit.commandKey } } });
      await pool.query(pausedReader);
      await expect(transaction(pool, async reader => {
        await reader.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ WRITE");
        await reader.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        return commitDuringWait(reader, () => reader.query(readerSql, readerArgs),
          peer => peer.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [receiptRaceFence]),
          async peer => {
            const inserted = await peer.query(restoreReceipt, [removedReceipt.receipt]);
            expect(inserted.rowCount).toBe(1);
          });
      }), "locked readback refuses a matching receipt committed after its row-lock miss").rejects.toMatchObject(issueRequired);
      expect(await effects()).toEqual(beforeReceiptRace);
    } finally {
      await pool.query(readerDefinition);
      if (removedReceipt) await pool.query(restoreReceipt + " ON CONFLICT (scope,idempotency_key) DO NOTHING", [removedReceipt.receipt]);
    }
    await transaction(pool, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      expect((await db.query(readerSql, readerArgs)).rows).toEqual([
        { id: live, unit_price_minor: savedAmount, amount_kind: edit.amountKind },
      ]);
    });

    const grossRace = await transaction(pool, db => bindPriceOnly(db, seedSource(priceOnly, head, [fresh])));
    const assessPriceOnly = async (mode: string, packet: typeof grossRace, op: typeof operation) => transaction(pool, async db => {
      await db.query(`SET TRANSACTION ${mode}`);
      await db.query("SET LOCAL lock_timeout='100ms'");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      expect(await assess(db, assessPacket(packet, postStateText, postStateDigest))).toEqual({
        outcome: "pass", postStateDigest, targets: [assessmentTarget(op)],
      });
    });
    const repeatableReadOnly = "ISOLATION LEVEL REPEATABLE READ READ ONLY";
    const advisoryStart = (await pool.query("SELECT valid_from::text AS start FROM public.price_entries WHERE id=$1", [live])).rows[0].start;
    const advisoryFuture = randomUUID();
    const beforeAdvisory = await effects();
    const waitForPeers = async (peer: PoolClient, pids: number[]) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        const { rows: [{ waiting }] } = await peer.query(`SELECT bool_and(pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting
          FROM unnest($1::int[]) p(pid)`, [pids]);
        if (waiting) return;
        await peer.query("SELECT pg_sleep(0.01)");
      }
      throw new Error("A publication price entry point did not reach the peer fence");
    };
    const sharedWait = async (
      hold: (peer: PoolClient) => Promise<unknown>,
      observe: (peer: PoolClient) => Promise<void>,
      probes: [Pool, string, unknown[], PriceRefusal][],
    ) => {
      const pids: number[] = [];
      const ready = latch();
      const waiters: Promise<unknown>[] = [];
      try {
        await transaction(pool, async peer => {
          await hold(peer);
          for (const [connection, sql, args, expected] of probes) {
            const result = transaction(connection, async db => {
              await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
              pids.push((await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
              if (pids.length === probes.length) ready.resolve();
              return db.query(sql, args);
            });
            const assertion = expect(result).rejects.toMatchObject(expected);
            void assertion.catch(() => ready.resolve());
            waiters.push(assertion);
          }
          await ready.promise;
          expect(pids).toHaveLength(probes.length);
          await waitForPeers(peer, pids);
          await observe(peer);
        });
        await Promise.all(waiters);
      } finally {
        await Promise.allSettled(waiters);
      }
    };
    try {
      await sharedWait(holdPrice, async peer => {
        await assessPriceOnly(repeatableReadOnly, grossRace, fresh);
        await insertBase(peer, advisoryFuture, "1 hour");
        await peer.query("UPDATE public.price_entries SET valid_from=valid_from-interval '1 microsecond' WHERE id=$1", [live]);
      }, [
        [publisher, recordSql, [grossRace], pendingPrice],
        [pool, readerSql, [data.skuId, priceListId, grossReaderApproval], priceChanged],
      ]);
    } finally {
      await pool.query("DELETE FROM public.price_entries WHERE id=$1", [advisoryFuture]);
      await pool.query("UPDATE public.price_entries SET valid_from=$2 WHERE id=$1", [live, advisoryStart]);
    }
    expect(await effects()).toEqual(beforeAdvisory);

    await transaction(pool, async db => {
      await db.query("UPDATE public.price_lists SET status='draft' WHERE id=$1", [priceListId]);
      await db.query(`INSERT INTO public.price_lists(id,name,region_code,currency,amount_basis,valid_from)
        VALUES($1,'Exclusive recorder list','ZZ','XXX','tax_exclusive',clock_timestamp()-interval '1 hour')`, [netListId]);
      await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
        VALUES($1,$2,'subscription',1800,'net',clock_timestamp()-interval '1 hour')`, [netListId, data.skuId]);
    });
    const tax = { market: "ZZ", taxClassKey: publicationTaxClass, classMapRevision: "v1", classMapDigest: hash("class map") };
    const netContext = { ...context, priceListId: netListId, amountBasis: "tax_exclusive", tax };
    const netEdit = { ...operation, commandKey: randomUUID(), priceListId: netListId, amountKind: "net",
      expectedListAmountBasis: netContext.amountBasis };
    const netCandidate = seedSource(priceOnly, head, [netEdit], netContext);
    await matrix([{ name: "fresh net", candidate: netCandidate, listId: netListId, assessmentTargets: [assessmentTarget(netEdit)] }]);

    // Complete a price command independently so the next issuance has a real predecessor.
    const netEntryId = await transaction(pool, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      const command = canonicalCatalogDraftJson(netEdit);
      const { result } = (await db.query("SELECT public.catalog_price_setup_apply($1,$2) AS result", [command, hash(command)])).rows[0];
      expect(result).toMatchObject({ outcome: "committed", receipt: { amountBasis: "tax_exclusive", current: { amountKind: "net" } } });
      return result.receipt.current.entryId as string;
    });
    const driftedBasisCandidate = seedSource(priceOnly, head, [netEdit], { ...context, priceListId: netListId });
    await matrix([false, true].map(convertBase => {
      const expected = convertBase ? priceChanged : wrongKind;
      return {
        name: convertBase ? "a converted gross base cannot replay the old net receipt" : "a gross list refuses an otherwise verified net receipt and base",
        candidate: driftedBasisCandidate, listId: netListId, pair: { skuId: data.skuId, priceListId: netListId },
        assessment: expected, issuance: expected, reader: expected,
        mutate: async db => {
          await db.query("UPDATE public.price_lists SET amount_basis='tax_inclusive' WHERE id=$1", [netListId]);
          await db.query(`UPDATE public.price_entries SET amount_kind='gross' WHERE price_list_id=$1
            AND (mode='subscription' OR id=$2)`, [netListId, convertBase ? netEntryId : null]);
        },
      };
    }));
    const netReplacement = { ...netEdit, commandKey: randomUUID(), unitPriceMinor: 2250,
      expected: { entryId: netEntryId, unitPriceMinor: netEdit.unitPriceMinor, amountKind: netEdit.amountKind } };
    const classMapMismatch = "catalog_publication_price_class_map_mismatch";
    const classUnavailable = "catalog_publication_tax_class_unavailable";
    const taxCases = [
      ["priceContext.tax.market", { ...tax, market: "" }, classMapMismatch],
      ["priceContext.tax.taxClassKey", { ...tax, taxClassKey: "example:other" }, classMapMismatch],
      ["priceContext.tax.classMapRevision", { ...tax, classMapRevision: "" }, classMapMismatch],
      ["priceContext.tax.classMapDigest", { ...tax, classMapDigest: "invalid" }, classMapMismatch],
      ["retired installed tax class", tax, classUnavailable],
    ] as const;
    await matrix(taxCases.map(([name, evidence, reason]) => {
      const expected = { code: "23514", message: reason, constraint: reason };
      const candidate = seedSource(priceOnly, head, [netEdit], { ...netContext,
        tax: reason === classUnavailable ? { ...evidence, classMapDigest: "invalid" } : evidence });
      return { name, candidate, listId: netListId, assessment: expected, issuance: expected, reader: expected,
        mutate: reason === classUnavailable ? db => db.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key=$1", [publicationTaxClass]) : undefined };
    }));

    const expiring = seedSource(priceOnly, head, [netReplacement], netContext);
    const packet = await transaction(pool, db => bindPriceOnly(db, expiring));
    const holdTaxClass = (peer: PoolClient) => peer.query("LOCK TABLE public.catalog_tax_classes IN ACCESS EXCLUSIVE MODE");
    const crossExpiry = (expiry: string) => async (peer: PoolClient) => {
      expect((await peer.query("SELECT clock_timestamp() < $1::timestamptz AS open", [expiry])).rows).toEqual([{ open: true }]);
      await peer.query("SELECT pg_sleep(greatest(extract(epoch FROM $1::timestamptz-clock_timestamp()),0)+0.05)", [expiry]);
    };
    const beforeTaxWait = await effects();
    const { rows: [{ expires }] } = await pool.query(`UPDATE public.price_lists SET valid_to=clock_timestamp()+interval '2 seconds'
      WHERE id=$1 RETURNING valid_to::text AS expires`, [netListId]);
    try {
      await assessPriceOnly(repeatableReadOnly, packet, netReplacement);
      await assessPriceOnly("ISOLATION LEVEL READ COMMITTED READ ONLY", packet, netReplacement);
      await expect(transaction(publisher, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        return commitDuringWait(db, () => db.query(recordSql, [packet]), holdTaxClass, crossExpiry(expires));
      }), "fresh issuance samples after the tax-class relation wait crosses list expiry").rejects.toMatchObject(inactiveList);
      expect(await effects()).toEqual(beforeTaxWait);
    } finally {
      await pool.query("UPDATE public.price_lists SET valid_to=NULL WHERE id=$1", [netListId]);
    }
    await assessPriceOnly(repeatableReadOnly, packet, netReplacement);
    const candidateFence = (db: PoolClient) => db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [`catalog-publication-candidate:${canonicalCatalogDraftJson(packet.candidateRef)}`]);
    const revokePending = async (db: PoolClient) => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      await db.query(recordSql, [{ action: "revoke", productId: data.productId, candidateRef: packet.candidateRef,
        candidateDigest: packet.candidateDigest, commandKey: randomUUID(), reason: "Withdraw the pending decision" }]);
    };
    const beforeRevocation = await effects();
    await sharedWait(candidateFence, async peer => {
      await assessPriceOnly(repeatableReadOnly, packet, netReplacement);
      await revokePending(peer);
    }, [
      [publisher, recordSql, [packet], { code: "23514", message: "catalog_publication_approval_missing" }],
      [pool, readerSql, [data.skuId, netListId, packet.approvalId], { code: "23514", message: "catalog_publication_approval_wrong" }],
    ]);
    expect(await effects()).toMatchObject({ head: beforeRevocation.head, price_rows: beforeRevocation.price_rows,
      child_receipt_rows: beforeRevocation.child_receipt_rows, publication_rows: beforeRevocation.publication_rows });
    await assessPriceOnly(repeatableReadOnly, packet, netReplacement);
    const freshPacket = await transaction(pool, db => bindPriceOnly(db, expiring));
    const { rows: [{ expires: readerExpiry }] } = await pool.query(`UPDATE public.price_lists SET valid_to=clock_timestamp()+interval '2 seconds'
      WHERE id=$1 RETURNING valid_to::text AS expires`, [netListId]);
    try {
      await assessPriceOnly(repeatableReadOnly, freshPacket, netReplacement);
      await transaction(publisher, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await stagePriceOnlyProduct(db);
        await db.query(recordSql, [freshPacket]);
      });
      const beforeReadWait = await effects();
      await expect(transaction(pool, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        return commitDuringWait(db, () => db.query(readerSql, [data.skuId, netListId, freshPacket.approvalId]),
          holdTaxClass, crossExpiry(readerExpiry));
      }), "reader samples after the tax-class relation wait crosses list expiry").rejects.toMatchObject(inactiveList);
      expect(await effects()).toEqual(beforeReadWait);
    } finally {
      await pool.query("UPDATE public.price_lists SET valid_to=NULL WHERE id=$1", [netListId]);
    }
  } finally {
    await pool.query("UPDATE public.price_lists SET status='draft' WHERE id=ANY($1::uuid[])", [[priceListId, netListId]]);
    await pool.query("UPDATE public.price_lists SET status='active' WHERE id=ANY($1::uuid[])", [priorLists.map(row => row.id)]);
    await publisher.end();
  }
}, 60_000);

it("batches multi-revision history reads and multi-draft V4 list reads into constant PG queries", async () => {
  const data = authored(410);
  const api = native();
  const who = (await api.authorize(actor))!;
  const heads: CatalogHeadRef[] = [];
  for (let rev = 1; rev <= 4; rev++) {
    if (rev === 1) {
      await save(data, 1);
    } else {
      const revisedPayload = structuredClone(data.payload);
      revisedPayload.product.sharedContent.catalogAction = "revise";
      revisedPayload.product.sharedContent.presentation = { routePath: { en: `/batch-rev-${rev}` } };
      revisedPayload.publication.operations = [{
        op: "set_product_presentation",
        productSlug: data.slug,
        presentation: revisedPayload.product.sharedContent.presentation,
      }];
      await save(data, rev, revisedPayload);
    }
    const expectedHead = heads.at(-1) ?? null;
    const prepared = await prepare(data, rev, expectedHead);
    expect(await api.execute(prepared.approve, who)).toMatchObject({ outcome: "committed" });
    const issued = await api.execute(prepared.publish, who);
    expect(issued).toMatchObject({ outcome: "committed", receipt: { head: { revision: rev } } });
    if (!("receipt" in issued) || !("head" in issued.receipt)) throw new Error("publication receipt required");
    heads.push(issued.receipt.head);
  }

  const historyQueries: string[] = [];
  const readers = createPostgresCatalogPublicationReads({
    transactions: {
      run: work => transaction(pool, db => work({
        query: (sql, args) => {
          historyQueries.push(sql);
          return db.query(sql, args);
        },
      })),
    },
    authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }),
  });
  const history = await readers.reads.history(data.productId, null);
  expect(history).toMatchObject({
    outcome: "page",
    nextCursor: null,
    receipts: [...heads].reverse().map(head => ({ head })),
  });
  // Constant O(1) queries per page: 2 tx setup + 3 currentIssue + 1 joined page + 1 batched manifest check = 7.
  expect(historyQueries).toHaveLength(7);

  // Save 4 valid drafts in legacyPool (free of intentionally corrupted drafts in pool) and verify V4 list uses 2 PG queries.
  for (const seq of [411, 412, 413, 414]) {
    const draft = authored(seq);
    await save(draft, 1, draft.payload, legacyPool);
  }
  const listQueries: string[] = [];
  const countingDb: PgQueryExecutor = {
    query: (sql, args) => {
      listQueries.push(sql);
      return legacyPool.query(sql, args);
    },
  };
  const draftPage = await createPostgresCatalogDraftStoreV4(countingDb).list({ limit: 10 }, actor);
  expect(draftPage.items.length).toBeGreaterThanOrEqual(4);
  expect(draftPage.items.every(item => item.payload.product.id === item.productId)).toBe(true);
  expect(listQueries).toHaveLength(2);
}, 60_000);

it("publishes governed product.taxClass and sku.taxClassOverride, clears back to inheritance, and refuses unknown or retired tax classes", async () => {
  await pool.query(`INSERT INTO public.catalog_type_versions(type_key,version,definition,definition_digest,validator_ref)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [publicationType.key, publicationType.version, { taxClass: publicationTaxClass },
    catalogDefinitionDigest(publicationType), publicationType.validatorRef]);
  await pool.query(`INSERT INTO public.catalog_tax_classes VALUES
    ($1,'Publication standard','active'),
    ('example:standard','Standard','active'),
    ('example:reduced','Reduced','active'),
    ('example:retired-override','Retired override','retired')
    ON CONFLICT (key) DO UPDATE SET status=EXCLUDED.status`, [publicationTaxClass]);

  const api = native();
  const who = (await api.authorize(actor))!;
  const reads = createPostgresCatalogPublicationReads({
    transactions: { run: work => transaction(pool, work) },
    authorizeHuman: async () => ({ ok: true, userId: actor, role: "admin", isMachineActor: false }),
  });

  // 1. V3 drafts reject taxClass/taxClassOverride; malformed V4 values reject with payload_invalid; omitted keys keep identical JSON/fingerprint.
  const parityData = authored(430);
  const v3Bad = {
    ...structuredClone(parityData.payload),
    product: { ...structuredClone(parityData.payload.product), taxClass: "example:reduced" },
  };
  const v3Cmd = canonicalCatalogDraftJson({
    schemaVersion: 3, action: "create", draftId: randomUUID(), commandKey: randomUUID(), expectedRevision: 0, payload: v3Bad,
  });
  expect(await createPostgresCatalogDraftStoreV4(pool).apply({
    canonicalCommand: v3Cmd,
    fingerprint: hash(v3Cmd),
    actorId: actor,
  })).toMatchObject({ outcome: "validation_issue" });
  expect((await pool.query<{ res: unknown }>("SELECT public.catalog_draft_apply($1,$2,$3) AS res", [v3Cmd, hash(v3Cmd), actor])).rows[0]!.res)
    .toMatchObject({ outcome: "validation_issue", reason: "payload_invalid" });

  for (const invalidKey of ["", "x".repeat(121)]) {
    const v4BadProd = { ...structuredClone(parityData.payload), schemaVersion: 4 } as CatalogDraftPayloadV4;
    v4BadProd.product.taxClass = invalidKey;
    const cmdProd = canonicalCatalogDraftJson({
      schemaVersion: 4, action: "create", draftId: randomUUID(), commandKey: randomUUID(), expectedRevision: 0, payload: v4BadProd,
    });
    expect(await createPostgresCatalogDraftStoreV4(pool).apply({ canonicalCommand: cmdProd, fingerprint: hash(cmdProd), actorId: actor }))
      .toMatchObject({ outcome: "validation_issue", reason: "command_invalid" });
    expect((await pool.query<{ res: unknown }>("SELECT public.catalog_draft_apply($1,$2,$3) AS res", [cmdProd, hash(cmdProd), actor])).rows[0]!.res)
      .toMatchObject({ outcome: "validation_issue", reason: "payload_invalid" });

    const v4BadSku = { ...structuredClone(parityData.payload), schemaVersion: 4 } as CatalogDraftPayloadV4;
    v4BadSku.skus[0]!.taxClassOverride = invalidKey;
    const cmdSku = canonicalCatalogDraftJson({
      schemaVersion: 4, action: "create", draftId: randomUUID(), commandKey: randomUUID(), expectedRevision: 0, payload: v4BadSku,
    });
    expect(await createPostgresCatalogDraftStoreV4(pool).apply({ canonicalCommand: cmdSku, fingerprint: hash(cmdSku), actorId: actor }))
      .toMatchObject({ outcome: "validation_issue", reason: "command_invalid" });
    expect((await pool.query<{ res: unknown }>("SELECT public.catalog_draft_apply($1,$2,$3) AS res", [cmdSku, hash(cmdSku), actor])).rows[0]!.res)
      .toMatchObject({ outcome: "validation_issue", reason: "payload_invalid" });
  }

  const omittedLeft = canonicalCatalogDraftJson({ ...structuredClone(parityData.payload), schemaVersion: 4 });
  const omittedRight = canonicalCatalogDraftJson(JSON.parse(JSON.stringify({
    ...structuredClone(parityData.payload),
    schemaVersion: 4,
    product: { ...structuredClone(parityData.payload.product), taxClass: undefined },
    skus: [{ ...structuredClone(parityData.payload.skus[0]!), taxClassOverride: undefined }],
  })));
  expect(omittedRight).toBe(omittedLeft);

  // 2. Multi-SKU governed publication: product.taxClass overrides type_default; sku.taxClassOverride wins over product.taxClass; null clears back to inheritance.
  const data = authored(431);
  data.payload.product.type = { key: publicationType.key, version: publicationType.version };
  const payload: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
  const companionSkuId = randomUUID(), companionCode = `${data.code}-ALT`;
  const companionIdentifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(431), packagingLevel: "unit" } as const;
  const companionFacts = { ...payload.product.sharedContent.publicationSkus[0]!, skuCode: companionCode };
  payload.skus.push({
    ...structuredClone(payload.skus[0]!), id: companionSkuId, code: companionCode,
    options: { finish: { kind: "choice", value: "gloss" } }, identifiers: [companionIdentifier],
    taxClassOverride: "example:standard",
  });
  payload.product.taxClass = "example:reduced";
  payload.product.sharedContent.publicationSkus.push(companionFacts);
  payload.product.sharedContent.requestedModes.push({ skuCode: companionCode, modes: [] });
  payload.publication.operations.push(
    { op: "create_sku", productSlug: data.slug, documentRevisionNo: 1, skuId: companionSkuId, ...companionFacts },
    { op: "create_identifier", skuCode: companionCode, ...companionIdentifier, quantity: 1, isPrimary: true, label: null, sourceRef: null },
  );

  await save(data, 1, payload);
  const prep1 = await prepare(data, 1, null);
  expect(await api.execute(prep1.approve, who)).toMatchObject({ outcome: "committed" });
  const pub1 = await api.execute(prep1.publish, who);
  if (pub1.outcome !== "committed" || !("head" in pub1.receipt)) throw Error(JSON.stringify(pub1));
  const head1 = pub1.receipt.head;

  const read1 = await reads.readbackV3(head1);
  expect(read1).toMatchObject({ schemaVersion: 3, product: { taxClass: "example:reduced" } });
  const read1Skus = (read1 as { items: { facts: CatalogPublishedSku }[] }).items.map(item => item.facts);
  expect(Object.hasOwn(read1Skus.find(item => item.id === data.skuId)!, "taxClassOverride")).toBe(false);
  expect(read1Skus.find(item => item.id === companionSkuId)?.taxClassOverride).toBe("example:standard");

  const tax1 = await readPublishedSkuTaxAssignments(pool, {
    expectedSelectionDigest: null,
    skus: [{ skuId: data.skuId, sku: data.code }, { skuId: companionSkuId, sku: companionCode }],
  });
  expect(tax1).toMatchObject({ kind: "published" });
  if (tax1.kind !== "published") throw new Error(JSON.stringify(tax1));
  expect(tax1.assignments.find(row => row.skuId === data.skuId)?.taxClassKey).toBe("example:reduced");
  expect(tax1.assignments.find(row => row.skuId === companionSkuId)?.taxClassKey).toBe("example:standard");

  // Clear overrides back to inheritance via explicit null values.
  const payload2: CatalogDraftPayloadV4 = structuredClone(payload);
  payload2.product.taxClass = null;
  payload2.skus[1]!.taxClassOverride = null;
  payload2.product.sharedContent.catalogAction = "revise";
  payload2.product.sharedContent.presentation = { routePath: { en: "/cleared-tax-override" } };
  payload2.publication.operations = [{ op: "set_product_presentation", productSlug: data.slug,
    presentation: payload2.product.sharedContent.presentation }];
  await save(data, 2, payload2);
  const prep2 = await prepare(data, 2, head1);
  expect(await api.execute(prep2.approve, who)).toMatchObject({ outcome: "committed" });
  const pub2 = await api.execute(prep2.publish, who);
  if (pub2.outcome !== "committed" || !("head" in pub2.receipt)) throw Error(JSON.stringify(pub2));
  const tax2 = await readPublishedSkuTaxAssignments(pool, {
    expectedSelectionDigest: null,
    skus: [{ skuId: data.skuId, sku: data.code }, { skuId: companionSkuId, sku: companionCode }],
  });
  expect(tax2).toMatchObject({ kind: "published" });
  if (tax2.kind !== "published") throw new Error(JSON.stringify(tax2));
  expect(tax2.assignments.find(row => row.skuId === data.skuId)?.taxClassKey).toBe(publicationTaxClass);
  expect(tax2.assignments.find(row => row.skuId === companionSkuId)?.taxClassKey).toBe(publicationTaxClass);

  // 3. Unknown or retired product.taxClass / sku.taxClassOverride refuses fail-closed at approve, and retiring after approve refuses at publish (TS and SQL).
  for (const [seq, mutation] of [
    [432, (p: CatalogDraftPayloadV4) => { p.product.taxClass = "example:unknown-class"; }],
    [433, (p: CatalogDraftPayloadV4) => { p.skus[0]!.taxClassOverride = "example:retired-override"; }],
  ] as const) {
    const bad = authored(seq);
    bad.payload.product.type = { key: publicationType.key, version: publicationType.version };
    const badPayload: CatalogDraftPayloadV4 = { ...structuredClone(bad.payload), schemaVersion: 4 };
    mutation(badPayload);
    await save(bad, 1, badPayload);
    const prepBad = await prepare(bad, 1, null);
    expect(await api.execute(prepBad.approve, who)).toMatchObject({
      outcome: "validation_issue",
      reason: "publication_tax_class_unavailable",
    });
  }

  for (const [seq, tempKey, mutation] of [
    [434, "example:temp-product", (p: CatalogDraftPayloadV4) => { p.product.taxClass = "example:temp-product"; }],
    [435, "example:temp-sku", (p: CatalogDraftPayloadV4) => { p.skus[0]!.taxClassOverride = "example:temp-sku"; }],
  ] as const) {
    await pool.query("INSERT INTO public.catalog_tax_classes VALUES ($1,'Temp','active') ON CONFLICT (key) DO UPDATE SET status='active'", [tempKey]);
    const victim = authored(seq);
    victim.payload.product.type = { key: publicationType.key, version: publicationType.version };
    const v1Payload: CatalogDraftPayloadV4 = { ...structuredClone(victim.payload), schemaVersion: 4 };
    await save(victim, 1, v1Payload);
    const prep1 = await prepare(victim, 1, null);
    expect(await api.execute(prep1.approve, who)).toMatchObject({ outcome: "committed" });
    const pubV1 = await api.execute(prep1.publish, who);
    if (pubV1.outcome !== "committed" || !("head" in pubV1.receipt)) throw new Error(JSON.stringify(pubV1));
    const victimHead = pubV1.receipt.head;

    const v2Payload: CatalogDraftPayloadV4 = structuredClone(v1Payload);
    v2Payload.product.sharedContent.catalogAction = "revise";
    v2Payload.product.sharedContent.presentation = { routePath: { en: `/victim-${seq}` } };
    v2Payload.publication.operations = [{ op: "set_product_presentation", productSlug: victim.slug,
      presentation: v2Payload.product.sharedContent.presentation }];
    mutation(v2Payload);
    await save(victim, 2, v2Payload);
    const prepV = await prepare(victim, 2, victimHead);
    expect(await api.execute(prepV.approve, who)).toMatchObject({ outcome: "committed" });
    await pool.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key=$1", [tempKey]);
    expect(await api.execute(prepV.publish, who)).toMatchObject({
      outcome: "validation_issue",
      reason: "publication_tax_class_unavailable",
    });

    await transaction(pool, async db => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
      const { rows: [approvalRow] } = await db.query<{ id: string }>(
        "SELECT id FROM public.catalog_publication_decisions WHERE candidate_ref=$1 AND candidate_digest=$2",
        [prepV.publish.candidateRef, prepV.publish.candidateDigest]);
      const { rows: [draftRev] } = await db.query<{ command_key: string; fingerprint: string }>(
        "SELECT command_key, fingerprint FROM public.catalog_draft_revisions WHERE draft_id=$1 AND revision=2",
        [victim.draftId]);
      const skuMap = v2Payload.skus[0]!;
      const source = { draftId: victim.draftId, revision: 2, commandKey: draftRev!.command_key, fingerprint: draftRev!.fingerprint };
      const pubProduct = {
        schemaVersion: 3, id: victim.productId, slug: victim.slug, name: "Example article", status: "draft", lifecycleState: "draft",
        type: v2Payload.product.type, definitionDigest: catalogDefinitionDigest(publicationType),
        axes: v2Payload.product.dimensions, attributes: {}, primarySkuId: victim.skuId,
        document: { ...v2Payload.product.documentRevision, productSlug: victim.slug }, presentation: v2Payload.product.sharedContent.presentation,
        source, content: v2Payload.product.sharedContent,
        ...(v2Payload.product.taxClass !== undefined ? { taxClass: v2Payload.product.taxClass } : {}),
      };
      const pubSku = {
        schemaVersion: 3, id: skuMap.id, productId: victim.productId, code: victim.code, title: "Example article", status: "draft",
        lifecycleState: "draft", minQuantity: 1, isAddon: false, sellableStandalone: false, sellableInSubscription: false,
        netContent: skuMap.netContent, grossMass: null, options: skuMap.options, optionDigest: hash(canonicalCatalogDraftJson(skuMap.options)),
        attributes: {}, facts: { derived: 12 }, identifiers: [], assetRefs: [], logisticsRef: null, memberships: [], source,
        ...(skuMap.taxClassOverride !== undefined ? { taxClassOverride: skuMap.taxClassOverride } : {}),
      };
      const cmdObj = {
        schemaVersion: 2, action: "publish", productId: victim.productId, commandKey: prepV.publish.commandKey,
        candidateRef: prepV.publish.candidateRef, candidateDigest: prepV.publish.candidateDigest,
        expectedHead: victimHead, changes: [],
      };
      const fp = hash(canonicalCatalogDraftJson([cmdObj, actor]));
      await expect(db.query("SELECT public.catalog_publication_record_command($1::jsonb)", [JSON.stringify({
        ...cmdObj, fingerprint: fp, approvalId: approvalRow!.id, product: pubProduct, skus: [pubSku],
      })])).rejects.toMatchObject({ code: "23514", message: "catalog_publication_tax_class_unavailable" });
    });
  }
}, 60_000);

it("executes v3 and v4 draft writes with taxClass and taxClassOverride under restricted draft-caller ACL", async () => {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("CREATE ROLE mv5_restricted_draft_caller NOINHERIT NOLOGIN");
    await db.query("GRANT USAGE ON SCHEMA public TO mv5_restricted_draft_caller");
    await db.query("GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_draft_heads, public.catalog_draft_sku_reservations TO mv5_restricted_draft_caller");
    await db.query("GRANT SELECT, INSERT ON TABLE public.catalog_draft_revisions, public.catalog_draft_command_receipts TO mv5_restricted_draft_caller");
    for (const table of ["catalog_draft_heads", "catalog_draft_sku_reservations", "catalog_draft_revisions", "catalog_draft_command_receipts"]) {
      await db.query(`CREATE POLICY mv5_restricted_${table} ON public.${table} FOR ALL TO mv5_restricted_draft_caller USING (true) WITH CHECK (true)`);
    }
    await db.query("GRANT EXECUTE ON FUNCTION public.catalog_draft_apply(text,text,text), public.catalog_draft_get(uuid,integer,text), public.catalog_draft_list(uuid,integer), public.catalog_draft_record(uuid,integer) TO mv5_restricted_draft_caller");
    await db.query("SET LOCAL ROLE mv5_restricted_draft_caller");

    const v3Draft = authored(436);
    const v3Cmd = canonicalCatalogDraftJson({
      schemaVersion: 3, action: "create", draftId: v3Draft.draftId,
      commandKey: randomUUID(), expectedRevision: 0, payload: v3Draft.payload,
    });
    expect(await createPostgresCatalogDraftStoreV3(db).apply({
      canonicalCommand: v3Cmd, fingerprint: hash(v3Cmd), actorId: actor,
    })).toMatchObject({ outcome: "committed", record: { revision: 1 } });

    const v4Draft = authored(437);
    const v4Payload: CatalogDraftPayloadV4 = {
      ...structuredClone(v4Draft.payload),
      schemaVersion: 4,
      product: { ...structuredClone(v4Draft.payload.product), taxClass: "example:reduced" },
      skus: [{ ...structuredClone(v4Draft.payload.skus[0]!), taxClassOverride: "example:standard" }],
    };
    const v4Cmd = canonicalCatalogDraftJson({
      schemaVersion: 4, action: "create", draftId: v4Draft.draftId,
      commandKey: randomUUID(), expectedRevision: 0, payload: v4Payload,
    });
    expect(await createPostgresCatalogDraftStoreV4(db).apply({
      canonicalCommand: v4Cmd, fingerprint: hash(v4Cmd), actorId: actor,
    })).toMatchObject({ outcome: "committed", record: { revision: 1 } });

    const badDraft = authored(438);
    const badPayload = {
      ...structuredClone(badDraft.payload),
      schemaVersion: 4,
      product: { ...structuredClone(badDraft.payload.product), taxClass: "" },
    };
    const badCmd = JSON.stringify({
      schemaVersion: 4, action: "create", draftId: badDraft.draftId,
      commandKey: randomUUID(), expectedRevision: 0, payload: badPayload,
    });
    const badResult = await db.query<{ result: unknown }>(
      "SELECT public.catalog_draft_apply($1::text, $2::text, $3::text) AS result",
      [badCmd, hash(badCmd), actor],
    );
    expect(badResult.rows[0]?.result).toMatchObject({ outcome: "validation_issue", reason: "payload_invalid" });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}, 30_000);

publicationTest("resolves per-SKU taxClassOverride in tax_exclusive Price V2 assessment, issuance, and locked readback (DATA-3)", async ({ publicationUrl }) => {
  await pool.query(readFileSync("tests/postgres/fixtures/catalogPricePublicationV2/grants.sql", "utf8"));
  await pool.query(`INSERT INTO public.catalog_tax_classes VALUES
    ('example:data3-a','DATA-3 class A','active'),
    ('example:data3-b','DATA-3 class B','active'),
    ('example:data3-retired','DATA-3 retired','retired')
    ON CONFLICT (key) DO UPDATE SET status=EXCLUDED.status`);

  // Verify the two new private Price V2 helper routines remain owner-only.
  const helperSigs = [
    "public.catalog_publication_price_plan_tax_classes_v2(jsonb,jsonb,jsonb,jsonb,boolean)",
    "public.catalog_publication_lock_price_plan_skus_v2(jsonb,jsonb,jsonb,jsonb)",
  ];
  expect((await pool.query(`SELECT r.rolname, f.sig
    FROM pg_catalog.pg_roles r CROSS JOIN unnest($1::text[]) f(sig)
    WHERE r.rolname IN ('anon','authenticated','service_role','openlup_catalog_publication')
      AND has_function_privilege(r.oid,f.sig::regprocedure,'EXECUTE')`, [helperSigs])).rows).toEqual([]);
  expect((await pool.query(`SELECT f.sig FROM unnest($1::text[]) f(sig)
    WHERE has_function_privilege('public',f.sig::regprocedure,'EXECUTE')`, [helperSigs])).rows).toEqual([]);

  const { rows: priorLists } = await pool.query<{ id: string }>(`UPDATE public.price_lists SET status='draft'
    WHERE status='active' AND region_code='ZZ' AND currency='XXX' RETURNING id`);
  const netListId = randomUUID();
  await pool.query(`INSERT INTO public.price_lists(id,name,region_code,currency,amount_basis,valid_from)
    VALUES($1,'DATA-3 exclusive list','ZZ','XXX','tax_exclusive',clock_timestamp()-interval '1 hour')`, [netListId]);
  const publisher = new Pool({ connectionString: publicationUrl, max: 1 });
  const claims = JSON.stringify({ sub: actor, role: "authenticated" });
  const recordSql = "SELECT public.catalog_publication_record_command($1) AS result";
  const assessmentSql = "SELECT public.catalog_publication_assess_prices_v2($1) AS result";
  const readerSql = "SELECT * FROM public.catalog_publication_lock_effective_base_price_v2($1,$2,$3)";

  const runPriceV2Scenario = async (options: {
    seq: number;
    productTaxClass: string | null | undefined;
    sku1Override: string | null | undefined;
    sku2Override: string | null | undefined;
    priceSku2?: boolean;
    taxClassKey: string;
    expectedRefusal?: string;
    mutateBeforeCheck?: (db: PoolClient) => Promise<void>;
  }) => {
    const data = authored(options.seq);
    // Use classless type (example:article v1, definition = '{}').
    const draftV1: CatalogDraftPayloadV4 = { ...structuredClone(data.payload), schemaVersion: 4 };
    const sku2Id = randomUUID(), sku2Code = `${data.code}-ALT`;
    const sku2Identifier = { scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(options.seq + 200), packagingLevel: "unit" } as const;
    const sku2Facts = { ...draftV1.product.sharedContent.publicationSkus[0]!, skuCode: sku2Code };
    draftV1.skus[0]!.grossMass = { ...draftV1.skus[0]!.netContent!, unscaled: "110" };
    draftV1.skus[0]!.logisticsRef = "example:logistics-d3";
    draftV1.skus.push({
      ...structuredClone(draftV1.skus[0]!),
      id: sku2Id, code: sku2Code, options: { finish: { kind: "choice", value: "gloss" } },
      identifiers: [sku2Identifier],
    });
    if (options.productTaxClass !== undefined) draftV1.product.taxClass = options.productTaxClass;
    if (options.sku1Override !== undefined) draftV1.skus[0]!.taxClassOverride = options.sku1Override;
    if (options.sku2Override !== undefined) draftV1.skus[1]!.taxClassOverride = options.sku2Override;
    draftV1.product.sharedContent.publicationSkus.push(sku2Facts);
    draftV1.product.sharedContent.requestedModes.push({ skuCode: sku2Code, modes: [] });
    draftV1.publication.operations.push(
      { op: "set_sku_metadata", skuCode: data.code, logisticsRef: "example:logistics-d3" },
      { op: "create_sku", productSlug: data.slug, documentRevisionNo: 1, skuId: sku2Id, ...sku2Facts },
      { op: "create_identifier", skuCode: sku2Code, ...sku2Identifier, quantity: 1, isPrimary: true, label: null, sourceRef: null },
      { op: "set_sku_metadata", skuCode: sku2Code, logisticsRef: "example:logistics-d3" },
    );

    // Publish initial draft (revision 1) via standard TS pipeline.
    await save(data, 1, draftV1);
    const prep1 = await prepare(data, 1, null);
    const api = native();
    const who = (await api.authorize(actor))!;
    expect(await api.execute(prep1.approve, who)).toMatchObject({ outcome: "committed" });
    const pub1 = await api.execute(prep1.publish, who);
    if (pub1.outcome !== "committed" || !("head" in pub1.receipt)) throw new Error(JSON.stringify(pub1));
    const head1 = pub1.receipt.head;

    // Prepare revision 2 presentation update so compiler produces a sealed post-state for Price V2.
    const draftV2 = structuredClone(draftV1);
    draftV2.product.sharedContent.catalogAction = "revise";
    draftV2.product.sharedContent.presentation = { title: `DATA-3 scenario ${options.seq}` };
    draftV2.publication.operations = [
      { op: "set_product_presentation", productSlug: data.slug, presentation: draftV2.product.sharedContent.presentation },
    ];
    await save(data, 2, draftV2);
    const prep2 = await prepare(data, 2, head1);
    let capturedApprove: { postStateText: string; postStateDigest: string } | undefined;
    const rollbackMarker = new Error("capture seal");
    const captureApi = native(async (db, sql, args) => {
      if (sql.startsWith("SELECT public.catalog_publication_record_command")) {
        capturedApprove = JSON.parse(String(args?.[0]));
        throw rollbackMarker;
      }
      return db.query(sql, args);
    });
    await captureApi.execute(prep2.approve, (await captureApi.authorize(actor))!);
    if (!capturedApprove) throw new Error("Missing captured seal");
    const approveSeal = capturedApprove;

    const { product: sealedProduct } = JSON.parse(approveSeal.postStateText) as { product: CatalogPublishedProduct };
    const { rows: revSkus } = await pool.query<{ facts: CatalogPublishedSku }>(
      `SELECT r.full_facts::jsonb AS facts FROM public.catalog_sku_revisions r
       WHERE r.product_id=$1 AND r.publication_id=$2 ORDER BY r.sku_id::text COLLATE "C"`, [data.productId, head1.publicationId]);
    const sealedSkus = revSkus.map(row => row.facts);

    const edit1 = {
      schemaVersion: 2, commandKey: randomUUID(), variantId: data.skuId, priceListId: netListId,
      mode: "one_time", minQty: 1, amountKind: "net", unitPriceMinor: 2100,
      expectedListAmountBasis: "tax_exclusive",
      expected: { entryId: null, unitPriceMinor: null, amountKind: null },
    };
    const edit2 = {
      schemaVersion: 2, commandKey: randomUUID(), variantId: sku2Id, priceListId: netListId,
      mode: "one_time", minQty: 1, amountKind: "net", unitPriceMinor: 2200,
      expectedListAmountBasis: "tax_exclusive",
      expected: { entryId: null, unitPriceMinor: null, amountKind: null },
    };
    const edits = options.priceSku2 ? [edit1, edit2] : [edit1];
    const priceContext = {
      priceListId: netListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_exclusive",
      tax: { market: "ZZ", taxClassKey: options.taxClassKey, classMapRevision: "v1", classMapDigest: hash("data3-map") },
    };
    const seededSource = {
      ...draftV2,
      publication: { ...draftV2.publication, evidence: { ...draftV2.publication.evidence, priceContext } },
      skus: draftV2.skus.map(s => ({ ...s, priceOperations: edits.filter(e => e.variantId === s.id) })),
    };
    const candidateRef = `v1:${data.draftId}@2/${head1.publicationId}@${head1.revision}`;
    const candidateDigest = hash(`["catalog-candidate",1,${canonicalCatalogDraftJson(seededSource)},${canonicalCatalogDraftJson([
      { ...draftV2.product.type, definitionDigest: catalogDefinitionDigest(installed) },
    ])},${canonicalCatalogDraftJson(head1)}]`);

    await transaction(pool, async db => {
      await db.query("SET LOCAL session_replication_role=replica");
      await db.query("UPDATE public.catalog_draft_revisions SET payload=$3 WHERE draft_id=$1 AND revision=$2", [data.draftId, 2, seededSource]);
      await db.query("SET LOCAL session_replication_role=origin");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
      await db.query(recordSql, [{
        action: "approve", productId: data.productId, candidateRef, candidateDigest, commandKey: randomUUID(),
        reason: null, postStateText: approveSeal.postStateText, postStateDigest: approveSeal.postStateDigest,
      }]);
    });
    const { rows: [{ id: approvalId }] } = await pool.query<{ id: string }>(
      "SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1 AND candidate_digest=$2",
      [data.productId, candidateDigest]);

    const publishCommand = {
      schemaVersion: 2, action: "publish", productId: data.productId, commandKey: randomUUID(),
      candidateRef, candidateDigest, expectedHead: head1, changes: [],
    };
    const publishPacket = {
      ...publishCommand,
      fingerprint: hash(canonicalCatalogDraftJson([publishCommand, actor])),
      approvalId, product: sealedProduct, skus: sealedSkus,
    };
    const assessInput = {
      action: "assess_price_v2", productId: data.productId, candidateRef, candidateDigest,
      postState: { canonicalText: approveSeal.postStateText, digest: approveSeal.postStateDigest, skus: sealedSkus },
    };

    const verifyAllThree = async () => {
      // 1. Assessment (read-only when no rollback-scoped mutation is injected)
      const client = await pool.connect();
      let verdict: { outcome: string; reason?: string };
      try {
        await client.query("BEGIN");
        if (options.mutateBeforeCheck) await options.mutateBeforeCheck(client);
        else await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        const { result } = (await client.query<{ result: string }>(assessmentSql, [assessInput])).rows[0]!;
        verdict = JSON.parse(result) as { outcome: string; reason?: string };
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      if (options.expectedRefusal) {
        expect(verdict, `assessment seq=${options.seq}`).toMatchObject({ outcome: "blocked-input", reason: options.expectedRefusal });
      } else {
        expect(verdict, `assessment seq=${options.seq}`).toMatchObject({ outcome: "pass", postStateDigest: approveSeal.postStateDigest });
      }

      // 2. Issuance (READ COMMITTED READ WRITE as openlup_catalog_publication)
      if (options.expectedRefusal) {
        const issueClient = await pool.connect();
        try {
          await issueClient.query("BEGIN");
          if (options.mutateBeforeCheck) await options.mutateBeforeCheck(issueClient);
          await issueClient.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
          await issueClient.query("UPDATE public.catalog_products SET name=$2,publication_facts=$3 WHERE id=$1",
            [data.productId, sealedProduct.name, sealedProduct]);
          await issueClient.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
          await expect(issueClient.query(recordSql, [publishPacket]), `issuance seq=${options.seq}`)
            .rejects.toMatchObject({ code: "23514", message: options.expectedRefusal, constraint: options.expectedRefusal });
        } finally {
          await issueClient.query("ROLLBACK");
          issueClient.release();
        }

        // 3. Locked readback on an already-issued publication fails with the same refusal when mutated.
        if (options.mutateBeforeCheck) {
          await transaction(publisher, async db => {
            await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
            await db.query("UPDATE public.catalog_products SET name=$2,publication_facts=$3 WHERE id=$1",
              [data.productId, sealedProduct.name, sealedProduct]);
            await db.query(recordSql, [publishPacket]);
          });
          const readClient = await pool.connect();
          try {
            await readClient.query("BEGIN");
            await options.mutateBeforeCheck(readClient);
            await readClient.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
            await expect(readClient.query(readerSql, [data.skuId, netListId, approvalId]), `reader seq=${options.seq}`)
              .rejects.toMatchObject({ code: "23514", message: options.expectedRefusal, constraint: options.expectedRefusal });
          } finally {
            await readClient.query("ROLLBACK");
            readClient.release();
          }
        }
      } else {
        await transaction(publisher, async db => {
          await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
          await db.query("UPDATE public.catalog_products SET name=$2,publication_facts=$3 WHERE id=$1",
            [data.productId, sealedProduct.name, sealedProduct]);
          const res = await db.query<{ result: string }>(recordSql, [publishPacket]);
          expect(JSON.parse(res.rows[0]!.result)).toMatchObject({ schemaVersion: 3, head: { revision: 2 } });
        });
        // 3. Locked readback (READ COMMITTED READ WRITE) succeeds and returns the net base price.
        await transaction(pool, async db => {
          await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
          const read = await db.query(readerSql, [data.skuId, netListId, approvalId]);
          expect(read.rows).toEqual([{ id: expect.any(String), unit_price_minor: 2100, amount_kind: "net" }]);
        });
      }
    };

    await verifyAllThree();
  };

  try {
    // (1a) Classless type + product.taxClass = null + active per-SKU taxClassOverride on priced SKU-1 succeeds!
    await runPriceV2Scenario({
      seq: 451, productTaxClass: null, sku1Override: "example:data3-b", sku2Override: null,
      taxClassKey: "example:data3-b",
    });

    // (1b) Classless type + product.taxClass = null + SKU-1 has active override, SKU-2 has null override, BOTH priced -> tax_class_unavailable!
    await runPriceV2Scenario({
      seq: 452, productTaxClass: null, sku1Override: "example:data3-b", sku2Override: null,
      priceSku2: true, taxClassKey: "example:data3-b", expectedRefusal: "catalog_publication_tax_class_unavailable",
    });

    // (2a) Product with product.taxClass = 'A' and priced SKU-1 overriding 'B' accepts matching priceContext.tax.taxClassKey = 'B'!
    await runPriceV2Scenario({
      seq: 453, productTaxClass: "example:data3-a", sku1Override: "example:data3-b", sku2Override: null,
      taxClassKey: "example:data3-b",
    });

    // (2b) Product with product.taxClass = 'A' and priced SKU-1 overriding 'B' REFUSES priceContext.tax.taxClassKey = 'A' (class map mismatch)!
    await runPriceV2Scenario({
      seq: 454, productTaxClass: "example:data3-a", sku1Override: "example:data3-b", sku2Override: null,
      taxClassKey: "example:data3-a", expectedRefusal: "catalog_publication_price_class_map_mismatch",
    });

    // (2c) Multi-SKU heterogeneous tax classes in same tax_exclusive plan (SKU-1='B', SKU-2='A') refuse fail-closed with class_map_mismatch!
    await runPriceV2Scenario({
      seq: 455, productTaxClass: "example:data3-a", sku1Override: "example:data3-b", sku2Override: null,
      priceSku2: true, taxClassKey: "example:data3-a", expectedRefusal: "catalog_publication_price_class_map_mismatch",
    });
    await runPriceV2Scenario({
      seq: 456, productTaxClass: "example:data3-a", sku1Override: "example:data3-b", sku2Override: null,
      priceSku2: true, taxClassKey: "example:data3-b", expectedRefusal: "catalog_publication_price_class_map_mismatch",
    });

    // (2d) Product with active product.taxClass = 'A', priced SKU-1 overrides 'B' which is retired -> refuses tax_class_unavailable across assess, issuance, and reader!
    await runPriceV2Scenario({
      seq: 457, productTaxClass: "example:data3-a", sku1Override: "example:data3-b", sku2Override: null,
      taxClassKey: "example:data3-b", expectedRefusal: "catalog_publication_tax_class_unavailable",
      mutateBeforeCheck: async db => {
        await db.query("UPDATE public.catalog_tax_classes SET status='retired' WHERE key='example:data3-b'");
      },
    });
  } finally {
    await pool.query("UPDATE public.catalog_tax_classes SET status='active' WHERE key IN ('example:data3-a','example:data3-b')");
    await pool.query("UPDATE public.price_lists SET status='draft' WHERE id=$1", [netListId]);
    await pool.query("UPDATE public.price_lists SET status='active' WHERE id=ANY($1::uuid[])", [priorLists.map(row => row.id)]);
    await publisher.end();
  }
}, 90_000);
