import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { catalogInternalGtin, createCatalogProductTypeRegistry, readPostgresCatalogActivationReadiness, readPostgresCatalogMembershipPage, withCatalogPublicationRules, type CatalogMembershipPageInput } from "@openlup/platform/catalog";
import { closePostgres, runPostgresContainer, waitForPostgresTcpReady, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, type PostgresContainer } from "../helpers/postgresContainer.js";
import { documentRow, fixture, graph, hash, insertGraph, installCatalogueReadGrants, installPublicationActors, json, membershipSignature,
  publicationDocuments, publicFunctionGrants, installAfter, stageProductRows, transaction, type Graph } from "./catalogPublicationFixture.js";

const forward = "db/platform/migrations/20261124120000_catalog_publication_reads.sql";
const membershipSql = "SELECT public.catalog_offer_memberships_page($1,$2::jsonb,$3,$4) AS result";
const filterOffer = "test:filter";
const emptyOffer = "test:known-empty";
let container: PostgresContainer, pool: Pool;

beforeAll(async () => {
  container = await runPostgresContainer({ name: `catalog-discovery-${process.pid}`, password: randomUUID() });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Catalogue discovery requires PostgreSQL");
  pool = new Pool({ connectionString: container.connectionString });
  await pool.query("CREATE ROLE service_role; CREATE ROLE unrelated LOGIN");
  const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")) as { baseline: { file: string }; forward: { file: string }[] };
  const position = manifest.forward.findIndex(unit => unit.file === forward);
  expect(position).toBeGreaterThan(0);
  const prefix = [manifest.baseline, ...manifest.forward.slice(0, position)];
  for (const { file } of prefix) await pool.query(readFileSync(file, "utf8"));
  await pool.query(readFileSync(forward, "utf8"));
  await pool.query(readFileSync("db/platform/migrations/20261124140000_catalog_publication_readiness.sql", "utf8"));
  await installCatalogueReadGrants(pool);
  await installPublicationActors(pool);
  await pool.query("CREATE TABLE public.membership_serialization_witness(id int PRIMARY KEY, value int); INSERT INTO public.membership_serialization_witness VALUES (1,0),(2,0)");
}, postgresSetupTimeoutMs);
afterAll(() => closePostgres(container, pool), postgresTeardownTimeoutMs);

const fixedId = (index: number): ReturnType<typeof randomUUID> => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const byOffer = (offerVersion: string, mode: CatalogMembershipPageInput["mode"] = null) => ({ offerVersion, mode, limit: 1 });
async function headDigest() {
  return (await pool.query("SELECT public.catalog_publication_read_head()->>'headDigest' AS digest")).rows[0]!.digest as string;
}
async function page(input: CatalogMembershipPageInput, db: Pool | PoolClient = pool) {
  const value = await readPostgresCatalogMembershipPage(db, input);
  if ("outcome" in value) throw new Error(value.reason);
  return value;
}

async function seed(db: PoolClient, options: {
  code?: string; id?: ReturnType<typeof randomUUID>; offer?: string; admitted?: boolean; productActive?: boolean; skuActive?: boolean;
  oneTime?: boolean; subscription?: boolean; documentText?: string; registrationText?: string | Record<string, never>; extraSkuCount?: number;
} = {}) {
  const issue = await graph(db, { ...fixture(), ...(options.id ? { skuId: options.id } : {}), skuCode: options.code }, null, true, { documentText: options.documentText, registrationText: options.registrationText });
  issue.product.status = options.productActive === false ? "draft" : "active";
  issue.facts.status = options.skuActive === false ? "draft" : "active";
  issue.facts.sellableStandalone = options.oneTime ?? true;
  issue.facts.sellableInSubscription = options.subscription ?? true;
  issue.facts.memberships = [{ offerVersion: options.offer ?? filterOffer, admitted: options.admitted ?? true }];
  await db.query("UPDATE public.catalog_products SET status=$2 WHERE id=$1", [issue.productId, issue.product.status]);
  await insertGraph(db, issue, { extraSkuCount: options.extraSkuCount });
  return issue;
}

it("distinguishes legacy, governed empty and unreadable authority, and refuses unknown offers and old heads", async () => {
  await transaction(pool, db => stageProductRows(db, fixture()));
  await transaction(pool, async db => {
    const legacy = fixture();
    await db.query("SAVEPOINT orphan");
    await stageProductRows(db, legacy);
    await db.query("UPDATE public.catalog_skus SET publication_facts='{}' WHERE id=$1", [legacy.skuId]);
    expect((await db.query(membershipSql, [emptyOffer, null, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
    await db.query("ROLLBACK TO SAVEPOINT orphan");
  });
  expect(await page(byOffer(emptyOffer))).toEqual({ protocol: "legacy", headDigest: null, items: [], nextCursor: null });
  const legacyCursor = { skuId: fixedId(1), headDigest: "f".repeat(64), mode: null, offerVersion: emptyOffer };
  expect(await readPostgresCatalogMembershipPage(pool, { ...byOffer(emptyOffer), cursor: legacyCursor }))
    .toEqual({ outcome: "conflict", reason: "catalog_publication_head_moved", retryable: true });
  const denied = await transaction(pool, db => seed(db, { offer: emptyOffer, admitted: false }));
  expect(await page(byOffer(emptyOffer))).toEqual({ protocol: "governed", headDigest: await headDigest(), items: [], nextCursor: null });
  expect(await readPostgresCatalogMembershipPage(pool, byOffer("test:unknown"))).toMatchObject({ outcome: "validation_issue" });
  await transaction(pool, async db => {
    await db.query("SET LOCAL session_replication_role=replica");
    await db.query("DELETE FROM public.catalog_publication_heads WHERE product_id=$1", [denied.productId]);
    expect(await readPostgresCatalogMembershipPage(db, byOffer(emptyOffer))).toMatchObject({ outcome: "dependency_unavailable" });
    expect((await db.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    await db.query("ROLLBACK");
  });
  const staleOffer = "test:stale";
  await transaction(pool, async db => {
    await seed(db, { offer: staleOffer });
    await seed(db, { offer: staleOffer });
  });
  const previous = await page(byOffer(staleOffer));
  expect(previous.nextCursor).not.toBeNull();
  await transaction(pool, db => seed(db, { offer: "test:other-product" }));
  await transaction(pool, async db => {
    expect((await db.query(membershipSql, [staleOffer, previous.nextCursor, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "head_moved" });
    expect(await readPostgresCatalogMembershipPage(db, { ...byOffer(staleOffer), cursor: previous.nextCursor }))
      .toEqual({ outcome: "conflict", reason: "catalog_publication_head_moved", retryable: true });
    expect((await db.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
  });
});

it("preserves the caller savepoint and an acknowledged concurrent command after an unknown offer", async () => {
  await transaction(pool, db => seed(db, { offer: "test:registered" }));
  const calls = await transaction(pool, async db => {
    await db.query("SAVEPOINT caller_membership");
    let pause!: () => void, dispatch!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const dispatched = new Promise<void>(resolve => { dispatch = resolve; });
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.startsWith("SELECT")) {
        pause();
        await dispatched;
      }
      return db.query(sql, args);
    });
    const read = readPostgresCatalogMembershipPage({ query }, byOffer("test:unknown"));
    await paused;
    try {
      const insert = await db.query("INSERT INTO public.commerce_settings(key,value_text) VALUES ('membership_caller_witness','retained')");
      expect(insert.rowCount).toBe(1);
    } finally {
      dispatch();
    }
    await expect(read).resolves.toMatchObject({ outcome: "validation_issue" });
    await db.query("RELEASE SAVEPOINT caller_membership");
    return query.mock.calls;
  });
  expect((await pool.query("SELECT value_text FROM public.commerce_settings WHERE key='membership_caller_witness'")).rows)
    .toEqual([{ value_text: "retained" }]);
  expect(calls).toEqual([["SELECT public.catalog_offer_memberships_page($1,$2,$3,$4) AS result", ["test:unknown", null, 1, null]]]);
});

it("filters before limit for each mode and resolves evidence only for emitted rows", async () => {
  await transaction(pool, async db => {
    await seed(db, { id: fixedId(1), admitted: false });
    await seed(db, { id: fixedId(2), productActive: false });
    await seed(db, { id: fixedId(3), skuActive: false });
    await seed(db, { id: fixedId(4), oneTime: false });
    await seed(db, { id: fixedId(5), subscription: false });
    await seed(db, { id: fixedId(6) });
    await seed(db, { id: fixedId(7) });
  });
  await transaction(pool, async db => {
    await db.query("SET LOCAL track_functions='pl'");
    for (const [mode, first] of [["one_time", 5], ["subscription", 4], [null, 4]] as const) {
      const query = byOffer(filterOffer, mode);
      const firstPage = await page(query, db);
      expect(firstPage.items.map(item => item.skuId)).toEqual([fixedId(first)]);
      expect(firstPage.nextCursor).toMatchObject({ skuId: fixedId(first), offerVersion: filterOffer, mode });
      const rest = await page({ ...query, cursor: firstPage.nextCursor, limit: 2 }, db);
      expect(rest.items.map(item => item.skuId)).toEqual([fixedId(first === 4 && mode === null ? 5 : 6),
        fixedId(first === 4 && mode === null ? 6 : 7)]);
      expect(Boolean(rest.nextCursor)).toBe(mode === null);
    }
    const lookupCount = await db.query(`SELECT calls FROM pg_stat_xact_user_functions WHERE funcname='catalog_publication_selected_evidence'`);
    expect(lookupCount.rows.map(row => Number(row.calls))).toEqual([9]);
  });
});

it.each([
  { change: "cleared", live: [] },
  { change: "denial", live: [{ offerVersion: "test:projection-denial", admitted: false }] },
  { change: "admission", live: [{ offerVersion: "test:projection-admission", admitted: true }] },
])("refuses a committed $change membership that differs from the seal", async ({ change, live }) => {
  const sealedOffer = `test:sealed-${change}`;
  const offer = live[0]?.offerVersion ?? sealedOffer;
  const input = byOffer(offer, change === "admission" ? "one_time" : null);
  const issue = await transaction(pool, db => seed(db, { offer: sealedOffer, oneTime: change !== "admission" }));
  const consistent = await page(byOffer(sealedOffer));
  expect(consistent.items.map(item => item.skuId)).toEqual([issue.skuId]);
  const update = (memberships: typeof live) => pool.query(
    "UPDATE public.catalog_skus SET publication_facts=jsonb_set(publication_facts,'{memberships}',$2::jsonb) WHERE id=$1",
    [issue.skuId, json(memberships)],
  );
  await update(live);
  try {
    const drift = "catalog_publication_live_drift";
    expect(await readPostgresCatalogMembershipPage(pool, input))
      .toEqual({ outcome: "dependency_unavailable", reason: drift });
    await transaction(pool, async db => {
      expect((await db.query(membershipSql, [offer, null, 1, input.mode])).rows[0]?.result)
        .toEqual({ kind: "refusal", reason: "inconsistent_evidence", detail: drift });
      expect((await db.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    });
  } finally {
    await update([{ offerVersion: sealedOffer, admitted: true }]);
  }
  expect(await page(byOffer(sealedOffer))).toEqual(consistent);
});

it("rejects cross-offer and cross-mode cursors in adapter and SQL before authority", async () => {
  const cursorOffer = "test:cursor";
  const otherOffer = "test:cursor-other";
  await transaction(pool, async db => {
    await seed(db, { offer: cursorOffer });
    await seed(db, { offer: cursorOffer });
    await seed(db, { offer: otherOffer });
  });
  const original = await page(byOffer(cursorOffer, "one_time"));
  expect(original.nextCursor).not.toBeNull();
  for (const [offer, mode] of [[otherOffer, "one_time"], [cursorOffer, "subscription"]] as const) {
    const db = { query: vi.fn() };
    await expect(readPostgresCatalogMembershipPage(db, { ...byOffer(offer, mode), cursor: original.nextCursor })).resolves.toMatchObject({ outcome: "validation_issue" });
    expect(db.query).not.toHaveBeenCalled();
    await transaction(pool, async client => {
      expect((await client.query(membershipSql, [offer, original.nextCursor, 1, mode])).rows[0]?.result)
        .toEqual({ kind: "refusal", reason: "invalid_request" });
      expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    });
  }
});

async function moveDocument(db: PoolClient, first: Graph) {
  const second = await graph(db, { productId: first.productId, skuId: first.skuId, draftId: first.draftId,
    skuCode: first.facts.code, documentId: randomUUID() }, first.head, false,
    { registerExisting: true, documentText: json(publicationDocuments.second) });
  second.document.revisionNo = 2;
  second.product.status = first.product.status;
  const payload = (await db.query("SELECT payload FROM public.catalog_draft_revisions WHERE draft_id=$1 AND revision=2", [first.draftId])).rows[0]!.payload;
  payload.product.documentRevision = second.document;
  payload.publication.operations[0].revisionNo = 2;
  const fingerprint = hash(json(payload));
  second.source.fingerprint = fingerprint;
  second.candidateDigest = hash(json(["catalog-candidate", 1, payload, [{ ...second.product.type, definitionDigest: hash("synthetic installed definition") }], first.head]));
  second.decision.candidateDigest = second.candidateDigest;
  // The fixture builder uses document revision 1. Advance the saved draft to revision 2.
  await db.query("SET LOCAL session_replication_role=replica");
  await db.query("UPDATE public.catalog_draft_revisions SET payload=$2,fingerprint=$3 WHERE draft_id=$1 AND revision=2", [first.draftId, payload, fingerprint]);
  await db.query("UPDATE public.catalog_draft_command_receipts SET fingerprint=$2 WHERE draft_id=$1 AND revision=2", [first.draftId, fingerprint]);
  await db.query("SET LOCAL session_replication_role=origin");
  await documentRow(db, second);
  const inherited = { skuId: first.skuId, revisionId: first.skuRevisionId, revision: 1, digest: hash(json(first.facts)) };
  await insertGraph(db, second, { inherit: inherited, existingDocument: true });
  return { second, inherited };
}

it("binds the new issue and document to the inherited SKU revision and refuses each damaged carrier", async () => {
  const ownOffer = "test:exact";
  const [first, { second, inherited }] = await transaction(pool, async db => {
    const first = await seed(db, { offer: ownOffer });
    return [first, await moveDocument(db, first)] as const;
  });
  expect((await page(byOffer(ownOffer))).items).toMatchObject([{ head: second.head, document: second.document, skuRevision: inherited }]);
  const substituted = json({ ...first.facts, title: "Substituted article" });
  await transaction(pool, db => seed(db, { offer: ownOffer }));
  for (const [sql, args] of [
    ["UPDATE public.catalog_publications SET digest=repeat('1',64) WHERE id=$1", [second.issueId]],
    ["UPDATE public.catalog_publications SET previous_id=NULL WHERE id=$1", [second.issueId]],
    ["DELETE FROM public.catalog_operator_receipts WHERE publication_id=$1", [second.issueId]],
    [`WITH replaced AS (UPDATE public.catalog_sku_revisions SET full_facts=$2 WHERE id=$1 RETURNING sku_id)
       UPDATE public.catalog_skus s SET publication_facts=$2::text::jsonb FROM replaced WHERE s.id=replaced.sku_id`,
    [first.skuRevisionId, substituted]],
    ["UPDATE public.catalog_operator_receipts SET result=$2 WHERE publication_id=$1", [second.issueId, "[".repeat(30_000) + "0" + "]".repeat(30_000)]],
    ["UPDATE public.catalog_operator_receipts SET fingerprint=repeat('f',64) WHERE publication_id=$1", [second.issueId]],
    ["UPDATE public.catalog_operator_receipts SET result=jsonb_set(result::jsonb,'{head,revision}','12')::text WHERE publication_id=$1", [second.issueId]],
    ["UPDATE public.catalog_product_document_revisions SET document_payload='{}' WHERE id=$1", [second.documentId]],
    [`WITH replaced AS (UPDATE public.catalog_sku_revisions SET full_facts=$2,digest=$3 WHERE id=$1 RETURNING sku_id)
       UPDATE public.catalog_skus s SET publication_facts=$2::text::jsonb FROM replaced WHERE s.id=replaced.sku_id`,
    [first.skuRevisionId, substituted, hash(substituted)]],
  ] as const) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role=replica");
      await client.query(sql, [...args]);
      expect((await client.query(membershipSql, [ownOffer, null, 100, null])).rows[0]?.result)
        .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
      expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  }
  expect((await page({ ...byOffer(ownOffer), limit: 100 })).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ head: second.head, document: second.document, skuRevision: inherited }),
  ]));
});

it.each(["null", "wrong identity", "extra field"] as const)(
  "refuses a %s receipt change before deferred admission and leaves the transaction usable", async damage => {
    const offer = `test:pending-receipt-${damage}`;
    await transaction(pool, async db => {
      const issue = await seed(db, { offer });
      const { rows: [row] } = await db.query<{ result: string }>(
        "SELECT result FROM public.catalog_operator_receipts WHERE publication_id=$1", [issue.issueId]);
      const receipt = JSON.parse(row!.result);
      expect(receipt.changes).toHaveLength(1);
      const [change] = receipt.changes;
      const bad = damage === "null" ? null : damage === "wrong identity"
        ? { ...change, variantId: randomUUID() } : { ...change, extra: true };
      await db.query("SAVEPOINT damaged_receipt");
      // Keep the issue's pending checks and restore its receipt before commit.
      await db.query("SET LOCAL session_replication_role=replica");
      await db.query("UPDATE public.catalog_operator_receipts SET result=$2 WHERE publication_id=$1",
        [issue.issueId, json({ ...receipt, changes: [bad] })]);
      await db.query("SET LOCAL session_replication_role=origin");
      expect((await db.query(membershipSql, [offer, null, 1, null])).rows[0]?.result)
        .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
      expect(await readPostgresCatalogMembershipPage(db, byOffer(offer)))
        .toMatchObject({ outcome: "dependency_unavailable" });
      expect((await db.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      await db.query("ROLLBACK TO SAVEPOINT damaged_receipt");
      expect((await page({ ...byOffer(offer), limit: 100 }, db)).items.map(item => item.skuId)).toContain(issue.skuId);
    });
  },
);

it("refuses malformed registration bytes before deferred admission and leaves the transaction usable", async () => {
  const offer = "test:pending-document";
  await transaction(pool, async db => {
    await db.query("SAVEPOINT pending_document");
    await seed(db, { offer, documentText: "{}", registrationText: {} });
    expect((await db.query(membershipSql, [offer, null, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
    expect((await db.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    await db.query("ROLLBACK TO SAVEPOINT pending_document");
    await seed(db, { offer, documentText: "{}", registrationText: "{}" });
    expect((await page(byOffer(offer), db)).items).toHaveLength(1);
  });
  expect((await page(byOffer(offer))).items).toHaveLength(1);
});

it("prioritizes a sealed member when a legacy row takes over its old code", async () => {
  const offer = "test:sealed-claim";
  const sealed = await transaction(pool, db => seed(db, { offer }));
  await transaction(pool, async db => {
    await db.query("SAVEPOINT takeover");
    await db.query("SET LOCAL session_replication_role=replica");
    await db.query("UPDATE public.catalog_skus SET sku=$2 WHERE id=$1", [sealed.skuId, "renamed"]);
    await stageProductRows(db, fixture(), undefined, sealed.facts.code);
    expect(await readPostgresCatalogMembershipPage(db, byOffer(offer)))
      .toMatchObject({ outcome: "dependency_unavailable", reason: "catalog_publication_live_drift" });
    await db.query("UPDATE public.catalog_skus SET publication_facts=NULL WHERE id=$1", [sealed.skuId]);
    expect((await db.query(membershipSql, [offer, null, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
    await db.query("ROLLBACK TO SAVEPOINT takeover");
  });
});

it("authenticates the manifest before expanding the roster or deciding an offer is unknown", async () => {
  const issue = await transaction(pool, db => seed(db, { offer: "test:roster", extraSkuCount: 1 }));
  await transaction(pool, async db => {
    await db.query("SAVEPOINT truncated");
    await db.query("SET LOCAL session_replication_role=replica");
    const current = (await db.query("SELECT canonical_state FROM public.catalog_publications WHERE id=$1", [issue.issueId])).rows[0]!;
    const manifest = JSON.parse(current.canonical_state);
    expect(manifest.skus).toHaveLength(2);
    const duplicate = { ...manifest, skus: [manifest.skus[0], { ...manifest.skus[1], revisionId: manifest.skus[0].revisionId }] };
    manifest.skus = manifest.skus.filter((ref: { skuId: string }) => ref.skuId === issue.skuId);
    await db.query("UPDATE public.catalog_publications SET canonical_state=$2 WHERE id=$1", [issue.issueId, json(manifest)]);
    expect((await db.query(membershipSql, ["test:missing-roster-offer", null, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
    await db.query("ROLLBACK TO SAVEPOINT truncated");
    await db.query("SAVEPOINT duplicate_reference");
    await db.query("SET LOCAL session_replication_role=replica");
    const bytes = json(duplicate);
    await db.query("UPDATE public.catalog_publications SET canonical_state=$2,digest=$3 WHERE id=$1", [issue.issueId, bytes, hash(bytes)]);
    expect((await db.query(membershipSql, ["test:missing-roster-offer", null, 1, null])).rows[0]?.result)
      .toEqual({ kind: "refusal", reason: "inconsistent_evidence" });
    await db.query("ROLLBACK TO SAVEPOINT duplicate_reference");
  });
});

it("refuses invalid SQL request bounds and cursor shape as values before reading authority", async () => {
  const offer = "test:bounds";
  const sealed = await transaction(pool, db => seed(db, { offer }));
  const digest = await headDigest();
  await transaction(pool, async db => {
    expect((await db.query(membershipSql, [offer, null, 100, "subscription"])).rows[0]?.result)
      .toMatchObject({ kind: "page", value: { protocol: "governed" } });
    await db.query("SAVEPOINT bad_authority");
    await db.query("SET LOCAL session_replication_role=replica");
    await db.query("DELETE FROM public.catalog_publication_heads WHERE product_id=$1", [sealed.productId]);
    const cursor = { skuId: sealed.skuId, headDigest: digest, offerVersion: offer, mode: null };
    const invalidArguments: unknown[][] = [
      [offer, null, 0, null], [offer, null, 101, null], [offer, null, null, null],
      ["", null, 1, null], ["x".repeat(241), null, 1, null], [" padded ", null, 1, null], [null, null, 1, null],
      [offer, null, 1, "invalid"], [offer, "[]", 1, null], [offer, { ...cursor, extra: true }, 1, null],
      [offer, { ...cursor, skuId: "not-a-uuid" }, 1, null], [offer, { ...cursor, headDigest: Number("1".repeat(64)) }, 1, null],
      [offer, { ...cursor, headDigest: "f".repeat(63) }, 1, null],
      [offer, { ...cursor, offerVersion: "test:other" }, 1, null], [offer, { ...cursor, mode: "one_time" }, 1, null],
    ];
    for (const args of invalidArguments) {
      expect((await db.query(membershipSql, args)).rows[0]?.result).toEqual({ kind: "refusal", reason: "invalid_request" });
    }
    await db.query("ROLLBACK TO SAVEPOINT bad_authority");
  });
});

const helperSignatures = [
  "public.catalog_publication_read_json(text,text,integer)",
  "public.catalog_publication_read_manifest(uuid,text,text)",
  "public.catalog_publication_read_sku_revision(uuid,jsonb)",
  "public.catalog_publication_read_head()",
  "public.catalog_publication_selected_evidence(uuid,uuid)",
];

it("grants membership execution independently of effective helper and ledger privileges", async () => {
  const offer = "test:grants";
  await transaction(pool, db => seed(db, { offer }));
  expect(await publicFunctionGrants(pool, [membershipSignature, ...helperSignatures])).toEqual([]);
  for (const role of ["unrelated", "anon", "authenticated", "service_role", "openlup_catalog_publication", "postgres"]) {
    const canRead = role === "service_role" || role === "openlup_catalog_publication" || role === "postgres";
    const permissions = await pool.query(`SELECT name,has_function_privilege($1::name,name,'EXECUTE') AS allowed
      FROM unnest($2::text[]) name`, [role, [membershipSignature, ...helperSignatures]]);
    expect(permissions.rows).toEqual([membershipSignature, ...helperSignatures].map(name => ({
      name, allowed: role === "postgres" || (canRead && name === membershipSignature),
    })));
    const run = transaction(pool, async db => {
      await db.query(`SET LOCAL ROLE ${role}`);
      return readPostgresCatalogMembershipPage(db, byOffer(offer));
    });
    if (canRead) await expect(run).resolves.toMatchObject({ protocol: "governed" });
    else {
      await expect(run).resolves.toEqual({ outcome: "unauthorized", reason: "catalog_publication_read_not_authorized" });
      await expect(transaction(pool, async db => {
        await db.query(`SET LOCAL ROLE ${role}`);
        await db.query(membershipSql, [offer, null, 1, null]);
      })).rejects.toMatchObject({ code: "42501" });
    }
    if (role !== "postgres" && role !== "openlup_catalog_publication") for (const table of [
      "catalog_publications", "catalog_publication_heads", "catalog_sku_revisions", "catalog_operator_receipts",
    ]) await expect(transaction(pool, async db => {
      await db.query(`SET LOCAL ROLE ${role}`);
      await db.query(`SELECT * FROM public.${table} LIMIT 1`);
    })).rejects.toMatchObject({ code: "42501" });
  }
  for (const call of [
    "catalog_publication_read_json(NULL,NULL,NULL)",
    "catalog_publication_read_manifest(NULL,NULL,NULL)",
    "catalog_publication_read_sku_revision(NULL,NULL)",
    "catalog_publication_read_head()",
    "catalog_publication_selected_evidence(NULL,NULL)",
  ]) await expect(transaction(pool, async db => {
    await db.query("SET LOCAL ROLE openlup_catalog_publication");
    await db.query(`SELECT public.${call}`);
  })).rejects.toMatchObject({ code: "42501" });
});

it("maps internal function and relation denials to dependency unavailable", async () => {
  await transaction(pool, async db => {
    for (const grant of [false, true]) {
      await db.query("SAVEPOINT denied_dependency");
      await db.query(`ALTER FUNCTION ${membershipSignature} OWNER TO unrelated`);
      await db.query("GRANT EXECUTE ON FUNCTION public.catalog_publication_text_valid(jsonb,integer,boolean) TO unrelated");
      if (grant) await db.query("GRANT EXECUTE ON FUNCTION public.catalog_publication_read_head() TO unrelated");
      await db.query("SET LOCAL ROLE service_role");
      const observed = vi.fn();
      const result = await readPostgresCatalogMembershipPage({ query: (sql, args) => db.query(sql, args).catch(error => {
        observed(error);
        throw error;
      }) }, byOffer("test:grants"));
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({
        code: "42501", message: grant ? expect.stringMatching(/^permission denied for (table|relation)/u)
          : "permission denied for function catalog_publication_read_head",
      }));
      expect(result).toEqual({ outcome: "dependency_unavailable", reason: "catalog_publication_read_unavailable" });
      await db.query("ROLLBACK TO SAVEPOINT denied_dependency");
    }
  });
});

const transactionConflict = { outcome: "conflict", reason: "catalog_publication_transaction_conflict", retryable: true };

it("preserves a PostgreSQL serialization failure at execution", async () => {
  const db = await pool.connect();
  const observed = vi.fn();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await db.query("SELECT value FROM public.membership_serialization_witness WHERE id=1");
    await pool.query("UPDATE public.membership_serialization_witness SET value=value+1 WHERE id=1");
    const execution = await readPostgresCatalogMembershipPage({ query: (sql, args) => db.query(
      `WITH touched AS MATERIALIZED (SELECT id FROM public.membership_serialization_witness WHERE id=1 FOR UPDATE)
       SELECT result FROM touched CROSS JOIN (${sql}) AS membership`, args,
    ).catch(error => { observed(error.code); throw error; }) }, byOffer("test:serialization"));
    expect(execution).toEqual(transactionConflict);
    expect(observed).toHaveBeenCalledWith("40001");
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

it("preserves a PostgreSQL serialization failure at commit", async () => {
  const read = byOffer("test:serialization-commit");
  await transaction(pool, db => seed(db, { offer: read.offerVersion }));
  const first = await pool.connect(), second = await pool.connect();
  const observed = vi.fn();
  try {
    await first.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await second.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await first.query("SELECT value FROM public.membership_serialization_witness WHERE id=2");
    await second.query("SELECT value FROM public.membership_serialization_witness WHERE id=1");
    await first.query("UPDATE public.membership_serialization_witness SET value=value+1 WHERE id=1");
    await second.query("UPDATE public.membership_serialization_witness SET value=value+1 WHERE id=2");
    const commit = await readPostgresCatalogMembershipPage({ query: async (sql, args) => {
      const value = await second.query(sql, args);
      expect(value.rows[0]?.result).toMatchObject({ kind: "page" });
      await first.query("COMMIT");
      await second.query("COMMIT").catch(error => { observed(error.code); throw error; });
      return value;
    } }, read);
    expect(commit).toEqual(transactionConflict);
    expect(observed).toHaveBeenCalledWith("40001");
  } finally {
    await Promise.all([first.query("ROLLBACK"), second.query("ROLLBACK")]);
    first.release();
    second.release();
  }
});

it("excludes withdrawn governed members before paginating fresh-sale rights", async () => {
  await installAfter(pool, "db/platform/migrations/20261124140000_catalog_publication_readiness.sql");
  const offerVersion = "test:governed-member";
  await transaction(pool, async db => {
    const firstProduct = { ...fixture(), skuId: fixedId(700) };
    const first = await graph(db, firstProduct, null, true, { lifecycle: "active" });
    first.facts.memberships = [{ offerVersion, admitted: true }];
    await insertGraph(db, first);
    const withdrawn = await graph(db, firstProduct, first.head, true, { lifecycle: "withdrawn" });
    withdrawn.facts.memberships = first.facts.memberships;
    await insertGraph(db, withdrawn);
    const live = await graph(db, { ...fixture(), skuId: fixedId(701) }, null, true, { lifecycle: "active" });
    live.facts.memberships = first.facts.memberships;
    await insertGraph(db, live);
  });
  expect(await page(byOffer(offerVersion, "one_time"))).toMatchObject({
    items: [{ skuId: fixedId(701) }], nextCursor: null,
  });
});

it("resolves per-SKU taxClassOverride on classless and overridden governed products in tax_exclusive activation readiness (DATA-3)", async () => {
  const rulesArtifact = Buffer.from(`
    const wire = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : 1)));
    module.exports = {
      validateContent: () => [], validateProduct: () => [],
      identifyDocument: ({ schemaVersion, id, productSlug, revisionNo, name }) =>
        ({ schemaId: "example:document.v" + schemaVersion, documentRef: id, productSlug, revisionNo, name }),
      inspectDocument(text) { return { ...this.identifyDocument(JSON.parse(text)), canonicallyEncoded: wire(JSON.parse(text)) === text }; },
      matchesDocument: (document, text) => wire(document) === text,
      deriveSkuFacts: () => ({ derived: 12 }), classifySkuChange: () => "compatible",
    };
  `);
  const registry = createCatalogProductTypeRegistry(withCatalogPublicationRules({
    id: "example:rules", namespace: "example", version: 1, openlupRange: "1.x", capabilities: {}, taxClasses: [],
    types: [{
      key: "example:article", version: 1,
      units: [{ code: "openlup:g", dimension: "mass", integral: false }],
      netContentUnits: ["openlup:g"],
      dimensions: [{ key: "finish", kind: "choice", values: ["matte", "gloss"] }],
      axes: [{ key: "finish", attributeKey: "finish" }],
      attributes: [{ key: "finish", scope: "variant", valueType: { kind: "enum", values: [{ id: "matte" }, { id: "gloss" }] },
        required: false, cardinality: { min: 0, max: 1 }, filterable: false, facetable: false, public: true, displayOrder: 0, labels: {} }],
    }],
  }, () => rulesArtifact).types);
  const offerVersion = "test:exclusive-override";
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
      ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
    await db.query("UPDATE public.price_lists SET status='draft' WHERE status='active' AND region_code='ZZ' AND currency='XXX'");
    const listId = randomUUID();
    await db.query(`INSERT INTO public.price_lists(id,name,region_code,currency,amount_basis,valid_from)
      VALUES($1,'Exclusive discovery list','ZZ','XXX','tax_exclusive','-infinity')`, [listId]);
    await db.query(`INSERT INTO public.catalog_tax_classes(key,label,status) VALUES
      ('example:disc-a','Class A','active'),
      ('example:disc-b','Class B','active'),
      ('example:disc-retired','Retired','retired')
      ON CONFLICT(key) DO UPDATE SET status=EXCLUDED.status`);

    const seedExclusive = async (seq: number, productTaxClass: string | null | undefined, skuOverride: string | null | undefined) => {
      const issue = await graph(db, fixture(), null, true, { lifecycle: "active" });
      if (productTaxClass !== undefined) issue.product.taxClass = productTaxClass;
      if (skuOverride !== undefined) issue.facts.taxClassOverride = skuOverride;
      issue.facts.logisticsRef = "example:stock";
      issue.facts.grossMass = { dimension: "mass", unit: "openlup:g", unscaled: "120", scale: 0 };
      issue.facts.identifiers = [{ scheme: "gs1:gtin", issuer: "example:internal", value: catalogInternalGtin(seq), packagingLevel: "unit",
        quantity: 1, isPrimary: true, label: null, sourceRef: null }];
      issue.facts.memberships = [{ offerVersion, admitted: true }];
      await insertGraph(db, issue);
      await db.query(`UPDATE public.catalog_skus SET gross_mass_dimension='mass',gross_mass_unit='openlup:g',
        gross_mass_unscaled=120,gross_mass_scale=0 WHERE id=$1`, [issue.skuId]);
      await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
        VALUES($1,$2,'one_time',1500,'net','-infinity'),($1,$2,'subscription',1400,'net','-infinity')`, [listId, issue.skuId]);
      return issue;
    };

    const classlessWithOverride = await seedExclusive(901, null, "example:disc-b");
    const productOverriddenBySku = await seedExclusive(902, "example:disc-a", "example:disc-b");
    const retiredProductOverriddenBySku = await seedExclusive(903, "example:disc-retired", "example:disc-b");
    const digest = (await db.query("SELECT public.catalog_publication_read_head()->>'headDigest' AS digest")).rows[0]!.digest as string;

    const codes = [classlessWithOverride.facts.code, productOverriddenBySku.facts.code, retiredProductOverriddenBySku.facts.code];
    const packet = (await db.query("SELECT public.catalog_publication_readiness_snapshot($1::text[],$2,clock_timestamp()) AS result", [codes, digest])).rows[0]!.result;
    expect(packet.value.items.map((item: { taxClassKey: string | null }) => item.taxClassKey))
      .toEqual(["example:disc-b", "example:disc-b", "example:disc-b"]);

    const packetLane = { run: <T>(work: (tx: { query: (sql: string) => Promise<{ rows: { result: unknown }[] }> }) => Promise<T>) =>
      work({ query: async sql => ({ rows: sql.startsWith("SELECT") ? [{ result: packet }] : [] }) }) };
    const seenKeys: string[] = [];
    const mappedB = await readPostgresCatalogActivationReadiness(packetLane, {
      registry,
      assess: () => [],
      hasTaxClassMapping: context => {
        seenKeys.push(context.taxClassKey);
        return context.taxClassKey === "example:disc-b";
      },
    }, { skuCodes: codes, expectedHeadDigest: digest });
    expect(mappedB).toMatchObject({
      protocol: "governed",
      items: [
        { skuId: classlessWithOverride.skuId, ready: true, reasons: [] },
        { skuId: productOverriddenBySku.skuId, ready: true, reasons: [] },
        { skuId: retiredProductOverriddenBySku.skuId, ready: true, reasons: [] },
      ],
    });
    expect(seenKeys).toEqual(["example:disc-b", "example:disc-b", "example:disc-b"]);

    const onlyAMapped = await readPostgresCatalogActivationReadiness(packetLane, {
      registry,
      assess: () => [],
      hasTaxClassMapping: context => context.taxClassKey === "example:disc-a",
    }, { skuCodes: codes, expectedHeadDigest: digest });
    expect(onlyAMapped).toMatchObject({
      protocol: "governed",
      items: [
        { skuId: classlessWithOverride.skuId, ready: false, reasons: ["catalog_publication_price_class_map_mismatch"] },
        { skuId: productOverriddenBySku.skuId, ready: false, reasons: ["catalog_publication_price_class_map_mismatch"] },
        { skuId: retiredProductOverriddenBySku.skuId, ready: false, reasons: ["catalog_publication_price_class_map_mismatch"] },
      ],
    });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});
