import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { draftEffectCounts, draftHandoff, governedCore, ownerSql, prelockDraft, productPromotion,
  runtimeSql, sampleDraftTime, seedGovernedDraft, type GovernedFixture } from "./catalogAdmissionOwnerWrite.fixture.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

const marker = "pg_temp.catalog_admission_owner_origin_writes";
const markerAbsent = `SELECT to_regclass('${marker}') IS NULL AS absent`;
const identity = "SELECT current_user,session_user,current_setting('role') AS role,pg_backend_pid() pid,pg_current_xact_id()::text xid";
const immutable = { code: "55000", message: "catalog_acceptance_immutable", constraint: "catalog_owner_origin" };
const replayHint = "Replay the owner command with its original acceptance and evidence.";
const collisionHint = "Drop or rename the caller's temporary relation pg_temp.catalog_admission_owner_origin_writes, or use a fresh session, then retry.";
const governedCheckoutClosed = { code: "55000", message: "catalog_admission_quote_authority_required" };
let store: LifecycleInstallation, fixture: GovernedFixture;
beforeAll(async () => {
  store = await lifecycleInstallation("qualified-v2", { freshCluster: true });
  fixture = await seedGovernedDraft(store.owner, { product: 3 });
  const { rows } = await store.owner.query<{ definition: string }>(
    "SELECT pg_get_functiondef('public.catalog_admission_runtime_checkout(text,text,uuid,jsonb)'::regprocedure) AS definition");
  await expect(store.runtime.query(runtimeSql, ["write", fixture.original.key, fixture.original.clientId, {}]))
    .rejects.toMatchObject(governedCheckoutClosed);
  // Keep the production signature, owner/ACL, prelock and settings on the isolated installation.
  await store.owner.query(rows[0]!.definition.replace("  <<prelock>>", `  IF p_operation='write' THEN
    IF current_setting('test.owner_origin_fault',true)='issuer_acl' THEN
      ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO service_role;
    END IF;
    RETURN public.catalog_admission_write_governed_draft(p_key,p_client,p_payload);
  END IF;
  <<prelock>>`));
  // Exercise the issuer through a consuming guard before the installed guard adopts the marker.
  // This fixture binds claims through the adjustment returned by the core's modifying CTE.
  await store.owner.query(`CREATE SEQUENCE public.fixture_order_insert;
    CREATE FUNCTION public.fixture_require_owner_origin() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE expected uuid; marker_oid oid; owner_oid oid; matches boolean;
    BEGIN
      IF TG_TABLE_NAME='commerce_orders' THEN
        expected:=NEW.id;
        PERFORM nextval('public.fixture_order_insert');
        IF current_setting('test.owner_origin_fault',true)='guard_acl' THEN
          IF (SELECT order_id FROM ${marker}) IS DISTINCT FROM expected THEN
            RAISE EXCEPTION 'Fixture expected the exact order UUID before changing its ACL';
          END IF;
          GRANT SELECT (order_id) ON TABLE ${marker} TO service_role;
        ELSIF current_setting('test.owner_origin_fault',true)='wrong_order' THEN
          UPDATE ${marker} SET order_id=gen_random_uuid();
        END IF;
      ELSIF TG_TABLE_NAME='commerce_promotion_claims' THEN
        SELECT a.order_id INTO expected FROM public.commerce_order_adjustments a WHERE a.id=NEW.adjustment_id;
        IF expected IS DISTINCT FROM NEW.order_id THEN
          RAISE EXCEPTION 'Fixture claim guard could not resolve its adjustment';
        END IF;
      ELSE
        expected:=NEW.order_id;
      END IF;
      SELECT relowner INTO owner_oid FROM pg_class WHERE oid='public.commerce_orders'::regclass;
      marker_oid:=to_regclass('${marker}');
      IF current_setting('session_replication_role')='origin'
        AND EXISTS (SELECT 1 FROM pg_roles WHERE oid=owner_oid AND rolname=current_user) AND EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
          WHERE c.oid=marker_oid AND c.relnamespace=pg_my_temp_schema() AND c.relkind='r'
            AND c.relpersistence='t' AND c.relowner=owner_oid AND c.relnatts=1
            AND a.attnum=1 AND NOT a.attisdropped AND a.attname='order_id' AND a.atttypid='uuid'::regtype
            AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',owner_oid))) WHERE grantee<>owner_oid)
            AND NOT EXISTS (SELECT 1 FROM aclexplode(a.attacl) WHERE grantee<>owner_oid)
      ) THEN
        SELECT EXISTS (SELECT 1 FROM ${marker} WHERE order_id=expected) INTO matches;
        IF matches THEN RETURN NEW; END IF;
      END IF;
      RAISE EXCEPTION 'catalog_acceptance_immutable' USING ERRCODE='55000', CONSTRAINT='catalog_owner_origin',
        HINT=CASE WHEN current_setting('test.owner_origin_fault',true)='guard_acl' THEN
          'Revoke the direct SELECT (order_id) grant on ${marker} to service_role, then retry.'
          ELSE 'Replay the owner command with its original acceptance and evidence.' END;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.fixture_require_owner_origin() FROM PUBLIC;`);
  for (const table of ["commerce_orders", "commerce_order_items", "commerce_order_adjustments",
    "commerce_promotion_claims", "commerce_order_draft_receipts"]) {
    await store.owner.query(`CREATE TRIGGER fixture_require_owner_origin BEFORE INSERT ON public.${table}
      FOR EACH ROW EXECUTE FUNCTION public.fixture_require_owner_origin()`);
  }
  await store.owner.query(`CREATE FUNCTION public.fixture_insert_receipt_again(p_order uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      INSERT INTO public.commerce_order_draft_receipts(idempotency_key,request_fingerprint,order_id,response_payload)
      SELECT idempotency_key,request_fingerprint,order_id,response_payload
      FROM public.commerce_order_draft_receipts WHERE order_id=p_order
    $$;
    REVOKE ALL ON FUNCTION public.fixture_insert_receipt_again(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.fixture_insert_receipt_again(uuid) TO service_role;`);
}, postgresSetupTimeoutMs);
afterAll(async () => { await store?.close(); }, postgresTeardownTimeoutMs);

it("writes a real promotion through the restricted login and keeps governed checkout closed at COMMIT", async () => {
  const baseline = await draftEffectCounts(store.owner);
  const db = await store.runtime.connect();
  const { key, clientId } = fixture.original;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const before = (await db.query(identity)).rows[0];
    expect(before).toMatchObject({ current_user: "service_role", session_user: "lifecycle_r", role: "service_role" });
    await prelockDraft(db, fixture);
    const atTime = await sampleDraftTime(db);
    const value = await draftHandoff(db, fixture, atTime);
    const { rows } = await db.query(runtimeSql, ["write", key, clientId, value]);
    const id = String(rows[0]!.result.orderDraft.orderId).slice(6);
    expect((await db.query(identity)).rows[0]).toEqual(before);
    expect((await db.query(markerAbsent)).rows).toEqual([{ absent: true }]);
    await db.query("SAVEPOINT after_write");
    await expect(db.query("SELECT public.fixture_insert_receipt_again($1)", [id]))
      .rejects.toMatchObject({ ...immutable, hint: replayHint });
    await db.query("ROLLBACK TO SAVEPOINT after_write");
    expect((await db.query(identity)).rows[0]).toEqual(before);
    const { rows: claims } = await db.query(`SELECT a.promotion_id,a.amount_minor::integer amount,a.kind,a.scope,
      c.order_id=o.id AND c.client_id=o.client_id AND c.promotion_id=a.promotion_id
        AND c.definition_fingerprint=a.definition_fingerprint AND c.amount_off_minor=a.amount_minor AS bound,
      c.status,e.event_key,a.created_at=$2 AND c.reserved_at=$2 AS same_at
      FROM public.commerce_orders o JOIN public.commerce_order_adjustments a ON a.order_id=o.id
      JOIN public.commerce_promotion_claims c ON c.adjustment_id=a.id
      JOIN public.commerce_promotion_claim_events e ON e.claim_id=c.id WHERE o.id=$1`, [id, atTime]);
    expect(claims).toEqual([{ promotion_id: productPromotion, amount: 3, kind: "promotion_discount", scope: "order_total",
      bound: true, status: "reserved", event_key: `reserved:${id}`, same_at: true }]);
    expect(await draftEffectCounts(store.owner)).toEqual(baseline);
    await expect(db.query("COMMIT")).rejects.toMatchObject(governedCheckoutClosed);
    expect((await db.query(markerAbsent)).rows).toEqual([{ absent: true }]);
    expect(await draftEffectCounts(store.owner)).toEqual(baseline);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

it("keeps the governed writer private to the order owner", async () => {
  expect((await store.runtime.query(`SELECT p.proowner=c.relowner AS owner, p.prosecdef AS definer, p.proconfig AS config,
    has_function_privilege(session_user,p.oid,'EXECUTE') AS login,
    has_function_privilege(current_user,p.oid,'EXECUTE') AS selected_role,
    has_function_privilege(0::oid,p.oid,'EXECUTE') AS public
    FROM pg_proc p,pg_class c WHERE p.oid=$1::regprocedure AND c.oid='public.commerce_orders'::regclass`, [governedCore])).rows)
    .toEqual([{ owner: true, definer: false, config: ["search_path=pg_catalog, pg_temp"], login: false, selected_role: false, public: false }]);
  const { key, clientId } = fixture.original;
  await expect(store.runtime.query(ownerSql, [key, clientId, {}])).rejects.toMatchObject({ code: "42501" });
});

it.each([
  { fault: "issuer_acl", setup: "SET LOCAL test.owner_origin_fault='issuer_acl'", reachesOrder: false,
    hint: "The marker inherited a grant from the order owner's default privileges. Inspect pg_default_acl and use ALTER DEFAULT PRIVILEGES to revoke the order owner's default table grants to other roles that apply to temporary tables, then retry." },
  { fault: "guard_acl", setup: "SET LOCAL test.owner_origin_fault='guard_acl'", reachesOrder: true,
    hint: "Revoke the direct SELECT (order_id) grant on pg_temp.catalog_admission_owner_origin_writes to service_role, then retry." },
  { fault: "wrong_order", setup: "SET LOCAL test.owner_origin_fault='wrong_order'", reachesOrder: true, hint: replayHint },
  { fault: "caller table", setup: `CREATE TEMP TABLE ${marker}(order_id uuid PRIMARY KEY)`, reachesOrder: false, hint: collisionHint },
  { fault: "wrong relation kind", setup: `CREATE TEMP VIEW ${marker} AS SELECT gen_random_uuid() AS order_id`, reachesOrder: false, hint: collisionHint },
])("refuses $fault at its own boundary and retries on the same backend", async ({ setup, reachesOrder, hint }) => {
  const db = await store.runtime.connect();
  const current = { ...fixture, original: { ...fixture.original, key: randomUUID() } };
  const { key, clientId } = current.original;
  const counts = await draftEffectCounts(store.owner);
  const probe = async () => (await store.owner.query("SELECT last_value::integer, is_called FROM public.fixture_order_insert")).rows[0]!;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const before = (await db.query(identity)).rows[0];
    await prelockDraft(db, current);
    const value = await draftHandoff(db, current, await sampleDraftTime(db));
    const args = ["write", key, clientId, value];
    const inserts = await probe();
    await db.query("SAVEPOINT before_fault");
    await db.query(setup);
    await expect(db.query(runtimeSql, args)).rejects.toMatchObject({ ...immutable, hint });
    await db.query("ROLLBACK TO SAVEPOINT before_fault");
    expect(await probe()).toEqual(reachesOrder
      ? { last_value: inserts.last_value + Number(inserts.is_called), is_called: true } : inserts);
    expect((await db.query(markerAbsent)).rows).toEqual([{ absent: true }]);
    expect(await draftEffectCounts(store.owner)).toEqual(counts);
    expect((await db.query(runtimeSql, args)).rows[0]!.result.orderDraft.replayed).toBe(false);
    expect((await db.query(markerAbsent)).rows).toEqual([{ absent: true }]);
    expect((await db.query(identity)).rows[0]).toEqual(before);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
  expect(await draftEffectCounts(store.owner)).toEqual(counts);
});

it.each([
  { table: "commerce_orders", guard: "commerce_orders_catalog_owner_origin_guard",
    mutation: "UPDATE public.commerce_orders SET total_amount_minor=total_amount_minor+1 WHERE id=$1",
    code: "23514", message: "commerce_order_line_sum_mismatch" },
  { table: "commerce_order_draft_receipts", guard: "commerce_order_draft_receipts_catalog_owner_origin_guard",
    mutation: "UPDATE public.commerce_order_draft_receipts SET request_fingerprint=repeat('a',32) WHERE order_id=$1",
    code: "22023", message: "catalog_acceptance_receipt_mismatch" },
])("surfaces a late $message after successful runtime DML at ordinary COMMIT", async ({ table, guard, mutation, code, message }) => {
  const baseline = await draftEffectCounts(store.owner);
  const current = { ...fixture, original: { ...fixture.original, key: randomUUID() } };
  const { key, clientId } = current.original;
  await store.owner.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${guard}`);
  const db = await store.runtime.connect();
  const sql = "SELECT current_user,session_user,pg_backend_pid() pid,pg_current_xact_id()::text xid";
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const before = (await db.query(sql)).rows[0];
    expect(before).toMatchObject({ current_user: "service_role", session_user: "lifecycle_r" });
    await prelockDraft(db, current);
    const atTime = await sampleDraftTime(db), value = await draftHandoff(db, current, atTime);
    const { rows } = await db.query(runtimeSql, ["write", key, clientId, value]);
    const id = String(rows[0]!.result.orderDraft.orderId).slice(6);
    expect((await db.query(mutation, [id])).rowCount).toBe(1);
    expect((await db.query(sql)).rows[0]).toEqual(before);
    expect(await draftEffectCounts(store.owner)).toEqual(baseline);
    await expect(db.query("COMMIT")).rejects.toMatchObject({ code, message });
    expect(await draftEffectCounts(store.owner)).toEqual(baseline);
  } finally {
    await db.query("ROLLBACK");
    db.release();
    await store.owner.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${guard}`);
  }
});
