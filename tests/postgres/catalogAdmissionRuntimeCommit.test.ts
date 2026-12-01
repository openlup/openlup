import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { draftEffectCounts, draftHandoff, governedCore, ownerSql, prelockDraft, productPromotion,
  runtimeSql, sampleDraftTime, seedGovernedDraft, type GovernedFixture } from "./catalogAdmissionOwnerWrite.fixture.js";
import { prepareLifecycleMigrationPrefix } from "./subscriptionLifecycleClosureFixture.js";
import { seedGovernedOneTimeCatalogue, writeGovernedOneTimeOwnerOrder } from "./catalogGovernedOneTime.fixture.js";

const marker = "pg_temp.catalog_admission_owner_origin_writes";
const markerAbsent = `SELECT to_regclass('${marker}') IS NULL AS absent`;
const identity = "SELECT current_user,session_user,current_setting('role') AS role,pg_backend_pid() pid,pg_current_xact_id()::text xid";
const immutable = { code: "55000", message: "catalog_acceptance_immutable", constraint: "catalog_owner_origin" };
const replayHint = "Replay the owner command with its original acceptance and evidence.";
const collisionHint = "Drop or rename the caller's temporary relation pg_temp.catalog_admission_owner_origin_writes, or use a fresh session, then retry.";
const governedCheckoutClosed = { code: "55000", message: "catalog_admission_quote_authority_required" };
const cutover = "db/platform/migrations/20261129170000_catalog_governed_draft_origin_cutover.sql";
const afterCutover = "db/platform/migrations/20261129170001_";
type Prefix = Awaited<ReturnType<typeof prepareLifecycleMigrationPrefix>>;
let store: Prefix, fixture: GovernedFixture;
beforeAll(async () => {
  store = await prepareLifecycleMigrationPrefix("qualified-v2", "dark");
  await store.runnerBefore(cutover).apply();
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

describe("governed origin cutover", () => {
  let successor: Prefix;
  let publishedSku: string, sealedOrder: string;
  const purchaseItem = "public.catalog_admission_guard_purchase_item(public.commerce_order_items)";
  let darkDeferred: string;
  async function definition(signature: string) {
    return (await successor.owner.query<{ body: string }>("SELECT pg_get_functiondef($1::regprocedure) AS body", [signature])).rows[0]!.body;
  }
  beforeAll(async () => {
    successor = await prepareLifecycleMigrationPrefix("qualified-v2", "governed-origin");
    await successor.runnerBefore(cutover).apply();
    darkDeferred = await definition(purchaseItem);
    await successor.owner.query("CREATE ROLE cutover_observer NOLOGIN");
  }, postgresSetupTimeoutMs);
  afterAll(async () => { await successor?.close(); }, postgresTeardownTimeoutMs);

  async function retainedCutoverState() {
    return (await successor.owner.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY position) FROM public.platform_schema_migrations m) AS ledger,
      (SELECT jsonb_agg(jsonb_build_array(t.oid, t.tgenabled, pg_get_triggerdef(t.oid)) ORDER BY t.oid)
        FROM pg_trigger t WHERE t.tgrelid IN ('public.commerce_orders'::regclass, 'public.commerce_order_items'::regclass,
          'public.commerce_order_adjustments'::regclass, 'public.commerce_promotion_claims'::regclass,
          'public.outbox_events'::regclass, 'public.commerce_order_draft_receipts'::regclass)) AS triggers,
      (SELECT jsonb_agg(jsonb_build_array(p.oid, p.proacl, pg_get_functiondef(p.oid)) ORDER BY p.oid)
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f') AS routines,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.commerce_orders o) AS orders,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY order_id) FROM public.commerce_order_draft_receipts r) AS receipts,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.outbox_events e) AS events`)).rows[0];
  }

  function cutoverWaitingForOrders() {
    return expect.poll(async () => (await successor.owner.query(`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE relation='public.commerce_orders'::regclass AND mode='ShareRowExclusiveLock' AND NOT granted
    ) AS blocked`)).rows[0]?.blocked, { timeout: 3500, interval: 20 }).toBe(true);
  }

  it.each([
    ["SET path", "GRANT lifecycle_r TO cutover_observer WITH ADMIN FALSE, INHERIT FALSE, SET TRUE",
      "REVOKE lifecycle_r FROM cutover_observer", "protected_membership_graph_differs"],
    ["inherited path", "GRANT lifecycle_r TO cutover_observer WITH ADMIN FALSE, INHERIT TRUE, SET FALSE",
      "REVOKE lifecycle_r FROM cutover_observer", "protected_membership_graph_differs"],
    ["ADMIN path", "GRANT lifecycle_r TO cutover_observer WITH ADMIN TRUE, INHERIT FALSE, SET FALSE",
      "REVOKE lifecycle_r FROM cutover_observer", "protected_membership_graph_differs"],
    ["parameter grant", "GRANT SET ON PARAMETER session_replication_role TO cutover_observer",
      "REVOKE SET ON PARAMETER session_replication_role FROM cutover_observer", "catalog_origin_cutover_authority_unverified"],
    ["role default", "ALTER ROLE cutover_observer SET session_replication_role=replica",
      "ALTER ROLE cutover_observer RESET session_replication_role", "catalog_origin_cutover_authority_unverified"],
  ] as const)("rolls back the forward when a %s changes after entry qualification", async (_label, fault, restore, refusal) => {
    const before = await retainedCutoverState();
    const blocker = await successor.owner.connect();
    try {
      await blocker.query("BEGIN; LOCK public.commerce_orders IN ROW EXCLUSIVE MODE");
      const apply = successor.runnerBefore(afterCutover).apply().then(value => ({ value }), (error: Error) => ({ error }));
      await cutoverWaitingForOrders();
      await blocker.query(fault);
      await blocker.query("COMMIT");
      expect(await apply).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining(refusal) }) });
      expect(await retainedCutoverState()).toEqual(before);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await successor.owner.query(restore);
    }
  });

  it.each([
    ["issuer body", governedCore],
    ["guard body", "public.catalog_admission_owner_origin_guard()"],
  ] as const)("refuses independent drift in the %s before changing bindings", async (_label, signature) => {
    const owner = successor.owner;
    const installed = await definition(signature);
    expect(installed).toContain("BEGIN");
    try {
      await owner.query(installed.replace("BEGIN", "BEGIN\n  -- Fixture retains a distinguishable routine body."));
      const drifted = await retainedCutoverState();
      await expect(successor.runnerBefore(afterCutover).apply()).rejects.toThrow("catalog_origin_cutover_callable_roster_unverified");
      expect(await retainedCutoverState()).toEqual(drifted);
    } finally { await owner.query(installed); }
  });

  it("refuses an executable grant on the private marker issuer", async () => {
    const owner = successor.owner;
    try {
      await owner.query(`GRANT EXECUTE ON FUNCTION ${governedCore} TO authenticated`);
      const drifted = await retainedCutoverState();
      await expect(successor.runnerBefore(afterCutover).apply()).rejects.toThrow("catalog_origin_cutover_callable_roster_unverified");
      expect(await retainedCutoverState()).toEqual(drifted);
    } finally { await owner.query(`REVOKE EXECUTE ON FUNCTION ${governedCore} FROM authenticated`); }
  });

  it("refuses drift in the installed outbox trigger mode", async () => {
    const owner = successor.owner;
    const trigger = "TRIGGER channel_purchase_outbox_truncate";
    try {
      await owner.query(`ALTER TABLE public.outbox_events DISABLE ${trigger}`);
      const drifted = await retainedCutoverState();
      await expect(successor.runnerBefore(afterCutover).apply()).rejects.toThrow("catalog_origin_cutover_trigger_roster_unverified");
      expect(await retainedCutoverState()).toEqual(drifted);
    } finally { await owner.query(`ALTER TABLE public.outbox_events ENABLE ${trigger}`); }
  });

  it("counts retained order, receipt and outbox evidence and permits row-scoped owner repair", async () => {
    const owner = successor.owner;
    const key = randomUUID();
    const orderId = (await owner.query(`INSERT INTO public.commerce_orders(status,total_amount_minor,currency_code)
      VALUES('pending_payment',0,'XXX') RETURNING id`)).rows[0]!.id;
    const eventRows = await owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
      VALUES('commerce_order',$1,'commerce.order_draft.created',$2,'{}','{}'),
        ('commerce_order',$1,'example.order.created',$2,'{}','{"boundary":"catalog_admission_write_governed_draft"}') RETURNING id,event_type`,
    [orderId, key]);
    const eventId = eventRows.rows.find(row => row.event_type === "commerce.order_draft.created")!.id;
    await owner.query(`INSERT INTO public.commerce_order_draft_receipts(idempotency_key,request_fingerprint,order_id,response_payload)
      VALUES($1,repeat('a',32),$2,'{"orderDraft":{}}')`, [key, orderId]);
    const clean = await retainedCutoverState();
    const guardOrder = "commerce_orders_catalog_owner_origin_guard";
    const guardReceipt = "commerce_order_draft_receipts_catalog_owner_origin_guard";
    async function editEvidence(guarded: "insert" | "remove") {
      const db = await owner.connect();
      try {
        await db.query(`BEGIN; LOCK public.commerce_orders, public.commerce_order_draft_receipts, public.outbox_events
          IN SHARE ROW EXCLUSIVE MODE`);
        const modes = (await db.query("SELECT tgname,tgenabled FROM pg_trigger WHERE tgname=ANY($1) ORDER BY tgname",
          [[guardOrder, guardReceipt]])).rows;
        expect(modes).toEqual([{ tgname: guardReceipt, tgenabled: "O" }, { tgname: guardOrder, tgenabled: "O" }]);
        await db.query(`ALTER TABLE public.commerce_orders DISABLE TRIGGER ${guardOrder};
          ALTER TABLE public.commerce_order_draft_receipts DISABLE TRIGGER ${guardReceipt}`);
        const orderEdit = guarded === "insert" ? "metadata || '{\"catalogAdmissionOwnerOrigin\":null}'::jsonb"
          : "metadata - 'catalogAdmissionOwnerOrigin'";
        const receiptEdit = guarded === "insert"
          ? `jsonb_set(response_payload || '{"catalogAdmissionOwnerOrigin":null}'::jsonb,
              '{orderDraft,catalogAdmissionOwnerOrigin}','null')`
          : "response_payload - 'catalogAdmissionOwnerOrigin' #- '{orderDraft,catalogAdmissionOwnerOrigin}'";
        const outboxEdit = guarded === "insert"
          ? `metadata || '{"catalogAdmissionOwnerOrigin":null,"boundary":"catalog_admission_write_governed_draft"}'::jsonb`
          : "metadata - 'catalogAdmissionOwnerOrigin' - 'boundary'";
        expect(await db.query(`UPDATE public.commerce_orders SET metadata=${orderEdit} WHERE id=$1`, [orderId])).toMatchObject({ rowCount: 1 });
        expect(await db.query(`UPDATE public.commerce_order_draft_receipts SET response_payload=${receiptEdit} WHERE order_id=$1`, [orderId]))
          .toMatchObject({ rowCount: 1 });
        expect(await db.query(`UPDATE public.outbox_events SET metadata=${outboxEdit} WHERE id=$1 AND event_type='commerce.order_draft.created'`, [eventId]))
          .toMatchObject({ rowCount: 1 });
        await db.query(`SET CONSTRAINTS ALL IMMEDIATE;
          ALTER TABLE public.commerce_orders ENABLE TRIGGER ${guardOrder};
          ALTER TABLE public.commerce_order_draft_receipts ENABLE TRIGGER ${guardReceipt}`);
        const apply = guarded === "insert"
          ? successor.runnerBefore(afterCutover).apply().then(value => ({ value }), (error: Error) => ({ error }))
          : undefined;
        if (apply) await cutoverWaitingForOrders();
        await db.query("COMMIT");
        return apply;
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    }
    const refused = await editEvidence("insert");
    const faulted = await retainedCutoverState();
    expect(refused).toMatchObject({ error: expect.objectContaining({
      message: expect.stringContaining("catalog_origin_cutover_unproven_rows (orders=1 receipts=1 outbox_events=1)"),
    }) });
    expect(faulted).toMatchObject({ ledger: clean.ledger, triggers: clean.triggers, routines: clean.routines });
    await editEvidence("remove");
    expect(await retainedCutoverState()).toEqual(clean);

    const census = readFileSync(cutover, "utf8").split("$catalog_origin_census$;")[0] + "$catalog_origin_census$;";
    const keyTest = " ? 'catalogAdmissionOwnerOrigin'";
    const scanCases = [
      [`UPDATE public.commerce_orders SET metadata='{"catalogAdmissionOwnerOrigin":null}' WHERE id=$1`,
        orderId, guardOrder, "commerce_orders", "metadata" + keyTest + ";", "false;", "orders=1 receipts=0 outbox_events=0"],
      [`UPDATE public.commerce_order_draft_receipts SET response_payload=response_payload || '{"catalogAdmissionOwnerOrigin":null}' WHERE order_id=$1`,
        orderId, guardReceipt, "commerce_order_draft_receipts", "response_payload" + keyTest, "false", "orders=0 receipts=1 outbox_events=0"],
      [`UPDATE public.commerce_order_draft_receipts SET response_payload=jsonb_set(response_payload,'{orderDraft,catalogAdmissionOwnerOrigin}','null') WHERE order_id=$1`,
        orderId, guardReceipt, "commerce_order_draft_receipts", "(response_payload->'orderDraft')" + keyTest, "false", "orders=0 receipts=1 outbox_events=0"],
      [`UPDATE public.outbox_events SET metadata=metadata || '{"catalogAdmissionOwnerOrigin":null}' WHERE id=$1`,
        eventRows.rows.find(row => row.event_type === "example.order.created")!.id, null, null,
        "AND (metadata" + keyTest, "AND (false", "orders=0 receipts=0 outbox_events=1"],
      [`UPDATE public.outbox_events SET metadata='{"boundary":"catalog_admission_write_governed_draft"}' WHERE id=$1`,
        eventId, null, null, "OR (event_type = 'commerce.order_draft.created' AND metadata->>'boundary' = 'catalog_admission_write_governed_draft')",
        "OR false", "orders=0 receipts=0 outbox_events=1"],
    ] as const;
    for (const [edit, id, guard, relation, predicate, removed, counts] of scanCases) {
      const db = await successor.migration.connect();
      try {
        await db.query("BEGIN");
        if (guard) await db.query(`ALTER TABLE public.${relation} DISABLE TRIGGER ${guard}`);
        expect(await db.query(edit, [id])).toMatchObject({ rowCount: 1 });
        await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        if (guard) await db.query(`ALTER TABLE public.${relation} ENABLE TRIGGER ${guard}`);
        await db.query("SAVEPOINT census_fault");
        await expect(db.query(census)).rejects.toMatchObject({
          code: "55000", message: `catalog_origin_cutover_unproven_rows (${counts})`,
          hint: "Use the documented owner lookup to identify and review the retained rows before retrying.",
        });
        await db.query("ROLLBACK TO census_fault");
        expect(census.split(predicate)).toHaveLength(2);
        await db.query(census.replace(predicate, removed));
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    }
    expect(await retainedCutoverState()).toEqual(clean);
  });

  it("commits stored and derived promotions through the installed guard and deferred helper", async () => {
    expect((await successor.runnerBefore(afterCutover).apply()).applied).toEqual([cutover]);
    const installed = await successor.owner.query(`SELECT t.tgrelid::regclass::text AS relation,t.tgenabled,t.tgtype::int AS type
      FROM pg_trigger t WHERE t.tgfoid='public.catalog_admission_owner_origin_guard()'::regprocedure
      ORDER BY (t.tgrelid::regclass::text) COLLATE "C"`);
    expect(installed.rows).toEqual(["commerce_order_adjustments", "commerce_order_draft_receipts", "commerce_order_items",
      "commerce_orders", "commerce_promotion_claims", "outbox_events"].map(relation => ({ relation, tgenabled: "A", type: 31 })));
    expect((await successor.owner.query(`SELECT proname FROM pg_proc
      WHERE prosrc ILIKE '%catalog_admission_owner_origin_writes%' ORDER BY proname`)).rows)
      .toEqual(["catalog_admission_owner_origin_guard", "catalog_admission_write_governed_draft"].map(proname => ({ proname })));
    const fixture = await seedGovernedDraft(successor.owner, { product: 3 });
    publishedSku = fixture.profile.skuIds[0];
    const checkout = "public.catalog_admission_runtime_checkout(text,text,uuid,jsonb)";
    const darkCheckout = await definition(checkout);
    const runtimeDefiner = darkCheckout.replace("  <<prelock>>", `  IF p_operation='write' THEN
      RETURN public.catalog_admission_write_governed_draft(p_key,p_client,p_payload);
    END IF;
    <<prelock>>`);
    expect(runtimeDefiner).not.toBe(darkCheckout);
    await successor.owner.query(runtimeDefiner);
    async function commitDraft(current: GovernedFixture, derived?: { id: string; digest: string },
      fault?: { phase: "write" | "commit"; refusal: { code: string; message: string; constraint?: string } } | { phase: "rollback" }) {
      const db = await successor.runtime.connect();
      let orderId: string, at: string;
      try {
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        const before = (await db.query(identity)).rows[0];
        expect(before).toMatchObject({ current_user: "service_role", session_user: "lifecycle_r", role: "service_role" });
        await prelockDraft(db, current);
        at = await sampleDraftTime(db);
        const handoff = await draftHandoff(db, current, at);
        const { key, clientId } = current.original;
        for (const line of handoff.quoteSnapshot.quote.lines) {
          expect(line.catalogFacts).toMatchObject(derived ? {
            version: "catalog_facts_v2", policyRevisionId: derived.id, policyDigest: derived.digest,
            baseUnitAmountMinor: 1490, resolvedUnitAmountMinor: 1410, resolvedLineAmountMinor: 2820, atTime: at,
          } : { version: "catalog_facts_v1", resolvedUnitAmountMinor: 1340 });
        }
        const write = db.query(runtimeSql, ["write", key, clientId, handoff]);
        if (fault?.phase === "write") {
          await expect(write).rejects.toMatchObject(fault.refusal);
          return;
        }
        const response = (await write).rows[0]!.result;
        orderId = String(response.orderDraft.orderId).slice(6);
        expect((await db.query(identity)).rows[0]).toEqual(before);
        expect((await db.query(markerAbsent)).rows).toEqual([{ absent: true }]);
        expect((await successor.owner.query("SELECT id FROM public.commerce_orders WHERE id=$1", [orderId])).rowCount).toBe(0);
        if (fault?.phase === "rollback") return;
        if (fault?.phase === "commit") {
          await expect(db.query("COMMIT")).rejects.toMatchObject(fault.refusal);
          return;
        }
        await db.query("COMMIT");
        sealedOrder = orderId;
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
      expect((await successor.owner.query(`SELECT a.amount_minor::integer AS off, c.status, e.event_key,
      a.created_at=$2 AND c.reserved_at=$2 AND e.occurred_at=$2 AND o.created_at=$2 AS same_at
      FROM public.commerce_orders o JOIN public.commerce_order_adjustments a ON a.order_id=o.id
      JOIN public.commerce_promotion_claims c ON c.adjustment_id=a.id AND c.order_id=o.id
      JOIN public.commerce_promotion_claim_events e ON e.claim_id=c.id WHERE o.id=$1`, [orderId, at])).rows)
        .toEqual([{ off: 3, status: "reserved", event_key: `reserved:${orderId}`, same_at: true }]);
    }

    const guard = await definition("public.catalog_admission_owner_origin_guard()");
    const markerFaults = [
      [`GRANT SELECT (order_id) ON TABLE ${marker} TO service_role`,
        "AND NOT EXISTS (SELECT 1 FROM aclexplode(a.attacl) WHERE grantee <> owner_oid)", ""],
      [`UPDATE ${marker} SET order_id = gen_random_uuid()`, "WHERE m.order_id = upcoming", ""],
    ] as const;
    const beforeMarkers = await draftEffectCounts(successor.owner);
    for (const [fault, predicate, removed] of markerFaults) {
      expect(guard.split(predicate)).toHaveLength(2);
      await successor.owner.query(`CREATE FUNCTION public.fixture_change_cutover_marker() RETURNS trigger
        LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
        BEGIN ${fault}; RETURN NEW; END $$;
        CREATE TRIGGER a_fixture_change_cutover_marker BEFORE INSERT ON public.commerce_orders
          FOR EACH ROW EXECUTE FUNCTION public.fixture_change_cutover_marker()`);
      try {
        await commitDraft(fixture, undefined, { phase: "write", refusal: immutable });
        await successor.owner.query(guard.replace(predicate, removed));
        await commitDraft(fixture, undefined, { phase: "rollback" });
      } finally {
        await successor.owner.query(guard);
        await successor.owner.query(`DROP TRIGGER a_fixture_change_cutover_marker ON public.commerce_orders;
          DROP FUNCTION public.fixture_change_cutover_marker()`);
      }
      expect(await draftEffectCounts(successor.owner)).toEqual(beforeMarkers);
    }
    await commitDraft(fixture);
    await successor.owner.query(`UPDATE public.price_entries SET active=false,valid_to=clock_timestamp()
      WHERE price_list_id=$1 AND mode IN ('subscription','any')`, [fixture.profile.priceListId]);
    const derived = (await successor.owner.query<{ id: string; digest: string }>(`WITH policy AS (
      SELECT gen_random_uuid() id, clock_timestamp()-interval '1 minute' starts
    ) INSERT INTO public.subscription_price_policy_revisions
      (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
      SELECT p.id,l.id,l.region_code,l.currency,'D2C',1,500,10,'FLOOR_TO_QUANTUM',p.starts,
        public.catalog_price_setup_policy_digest(p.id,1,l.id,l.region_code,l.currency,'D2C',p.starts,NULL,500,10,'FLOOR_TO_QUANTUM')
      FROM policy p JOIN public.price_lists l ON l.id=$1 RETURNING id,digest`, [fixture.profile.priceListId])).rows[0]!;
    const sameInputs = { ...fixture, original: { ...fixture.original, key: randomUUID() } };
    const before = await draftEffectCounts(successor.owner);
    const core = await definition(governedCore);
    const withoutDerived = core.replace("IF facts->>'version'='catalog_facts_v2' THEN", "IF false THEN");
    expect(withoutDerived).not.toBe(core);
    try {
      await successor.owner.query(withoutDerived);
      await commitDraft(sameInputs, derived, { phase: "write",
        refusal: { code: "22023", message: "commerce_order_draft_catalog_price_changed" } });
    } finally { await successor.owner.query(core); }
    expect(await draftEffectCounts(successor.owner)).toEqual(before);
    const deferred = await definition(purchaseItem);
    try {
      await successor.owner.query(darkDeferred);
      await commitDraft(sameInputs, derived, { phase: "commit", refusal: governedCheckoutClosed });
    } finally { await successor.owner.query(deferred); }
    expect(await draftEffectCounts(successor.owner)).toEqual(before);
    await commitDraft(sameInputs, derived);
    await successor.owner.query(darkCheckout);
    await expect(successor.runtime.query(runtimeSql, ["write", fixture.original.key, fixture.original.clientId, {}]))
      .rejects.toMatchObject(governedCheckoutClosed);
  });

  it.each(["unstamped parent", "stray key", "outside the sealed roster"] as const)(
    "refuses a restricted item at its own deferred authorization for %s", async fault => {
      const owner = successor.owner;
      const guards = [
        ["commerce_orders", "commerce_orders_catalog_owner_origin_guard"],
        ["commerce_order_items", "commerce_order_items_catalog_owner_origin_guard"],
      ] as const;
      const readModes = async () => (await owner.query<{ tgname: string; tgenabled: string }>(
        "SELECT tgname,tgenabled FROM pg_trigger WHERE tgname=ANY($1) ORDER BY tgname",
        [guards.map(([, guard]) => guard)])).rows;
      const modes = await readModes();
      const counts = await draftEffectCounts(owner);
      await owner.query(guards.map(([table, guard]) => `ALTER TABLE public.${table} DISABLE TRIGGER ${guard}`).join(";"));
      const db = await successor.runtime.connect();
      try {
        await db.query("BEGIN");
        const orderId = fault === "outside the sealed roster" ? sealedOrder : (await db.query(
          "INSERT INTO public.commerce_orders(status,total_amount_minor,currency_code,metadata) VALUES('pending_payment',0,'XTS',$1) RETURNING id",
          [fault === "stray key" ? { catalogAdmissionOwnerOrigin: null } : {}])).rows[0]!.id;
        expect(await db.query(`INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
          VALUES($1,$2,91,1,0,0)`, [orderId, publishedSku])).toMatchObject({ rowCount: 1 });
        await expect(db.query("COMMIT")).rejects.toMatchObject({
          ...governedCheckoutClosed, where: expect.stringContaining("catalog_admission_guard_purchase_item"),
        });
      } finally {
        await db.query("ROLLBACK");
        db.release();
        await owner.query(guards.map(([table, guard]) =>
          `ALTER TABLE public.${table} ENABLE ${modes.find(mode => mode.tgname === guard)?.tgenabled === "A" ? "ALWAYS " : ""}TRIGGER ${guard}`).join(";"));
      }
      expect(await readModes()).toEqual(modes);
      expect(await draftEffectCounts(owner)).toEqual(counts);
    });
});

it("retains the native one-time graph through the unchanged owner effect path", async () => {
  const producer = await prepareLifecycleMigrationPrefix("qualified-v2", "one-time");
  try {
    await producer.runnerBefore(afterCutover).apply();
    const catalogue = await seedGovernedOneTimeCatalogue(producer.owner);
    for (const input of [{ signedIn: true, shipping: 0 }, { signedIn: false, shipping: 150 }]) {
      const draft = await writeGovernedOneTimeOwnerOrder(producer.owner, catalogue, input);
      const row = (await producer.owner.query(`SELECT
        o.metadata->'catalogAdmissionOwnerOrigin' AS origin, o.metadata->'catalogAdmissionSubmit' AS submit,
        o.catalog_acceptance->'admission' AS admission, o.money_version AS money_version, r.response_payload AS receipt,
        r.request_fingerprint AS fingerprint, md5((o.metadata->'quoteSnapshot')::text || '|' ||
          (o.metadata->'orderDraftSnapshot')::text || '|' || o.client_id::text) AS computed
        FROM public.commerce_orders o JOIN public.commerce_order_draft_receipts r ON r.order_id=o.id
        WHERE o.id=$1`, [draft.id])).rows[0]!;
      expect(row).toEqual({ origin: { schemaVersion: 1, orderId: draft.id, receiptKey: draft.key,
        nativeFingerprint: row.computed, ownerQuoteDigest: draft.evidence.quoteDigest }, submit: draft.submit,
        admission: draft.evidence, money_version: null, receipt: draft.response, fingerprint: row.computed, computed: row.computed });
    }
  } finally { await producer.close(); }
}, 2 * postgresSetupTimeoutMs);
