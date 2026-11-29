import type { PoolClient } from "pg";
import {
  PostgresTransferError,
  restoreCompatiblePostgresRows,
  type CompatiblePostgresPacket,
} from "@openlup/platform/portability";
import {
  connectedStoreRowSource,
  requiredPrivacyDeclarationTable,
  type ConnectedNativeStoreCapture,
} from "./connectedStoreCapture.js";
import {
  connectedStoreOutsideProfileRelations,
  connectedStoreRestoreOrder,
  connectedStoreSettingsTables,
} from "./connectedStoreDomains/index.js";
import { tablesForRenewalUpgradeCohort } from "./connectedStoreDomains/subscriptions.js";
import {
  digest,
  quoteRestoreIdentifier as quoted,
  type ConnectedStoreTableName as TableName,
  type ConnectedStoreTableRows as Rows,
} from "./connectedTransferPacket.js";

export const paymentQualificationRelation = "public.payment_capture_time_test_qualification";

const settings = connectedStoreSettingsTables satisfies readonly TableName[];
type SettingsTable = typeof settings[number];

// Explicit owner order, not schema discovery or a general FK/translation engine.
const order = connectedStoreRestoreOrder satisfies readonly TableName[];
const existsCheckBatchSize = 25;

async function findFirstNonEmptyInBatches<Item>(
  client: PoolClient,
  items: readonly Item[],
  fromClause: (item: Item) => string,
): Promise<Item | undefined> {
  for (let start = 0; start < items.length; start += existsCheckBatchSize) {
    const batch = items.slice(start, start + existsCheckBatchSize);
    const probes = batch.map((item, index) => `EXISTS (SELECT 1 FROM ${fromClause(item)} LIMIT 1) AS "e${index}"`).join(",");
    const row = (await client.query<Record<string, boolean>>(`SELECT ${probes}`)).rows[0]!;
    for (let index = 0; index < batch.length; index++) {
      if (row[`e${index}`]) return batch[index];
    }
  }
  return undefined;
}

export async function equalCensus(client: PoolClient, expected: Map<TableName, Rows>): Promise<boolean> {
  const nonEmpty: { sourceSql: string; rows: readonly string[] }[] = [];
  const emptySources: string[] = [];
  for (const [table, data] of expected) {
    const sourceSql = connectedStoreRowSource(table, data.columns);
    if (data.rows.length > 0) nonEmpty.push({ sourceSql, rows: data.rows });
    else emptySources.push(sourceSql);
  }
  for (const entry of nonEmpty) {
    const actual = (await client.query<{ value: string }>(`SELECT pg_catalog.to_jsonb(t)::pg_catalog.text AS value FROM ${entry.sourceSql} t`)).rows.map(row => row.value).sort();
    if (JSON.stringify(actual) !== JSON.stringify([...entry.rows].sort())) return false;
  }
  return await findFirstNonEmptyInBatches(client, emptySources, sourceSql => `${sourceSql} t`) === undefined;
}

export async function assertOutsideEmpty(
  client: PoolClient,
  relations: readonly { schema: string; table: string }[],
  profileTables: readonly TableName[],
  replayed = false,
): Promise<void> {
  const outside = relations.filter(({ schema, table }) => {
    const name = `${schema}.${table}`;
    return !(schema === "public" && (profileTables.includes(table as TableName) || table === requiredPrivacyDeclarationTable))
      && !connectedStoreOutsideProfileRelations.get(name)?.preserveTarget
      && (!replayed || name !== paymentQualificationRelation);
  });
  const nonEmpty = await findFirstNonEmptyInBatches(
    client,
    outside,
    relation => `${quoted(relation.schema)}.${quoted(relation.table)}`,
  );
  if (nonEmpty) fail("unsupported_table", `${nonEmpty.schema}.${nonEmpty.table}`);
}

export async function restoreSettings(client: PoolClient, baseline: Rows, source: Rows): Promise<void> {
  // Closed read-approved factory tables, including installation marking. Each deletion matches one whole
  // verified pristine row, never arbitrary existing data or an inferred diff.
  if (!settings.includes(source.table as SettingsTable) || source.table !== baseline.table) fail("invalid_input");
  for (const row of baseline.rows) {
    if ((await client.query(`DELETE FROM public.${quoted(source.table)} t WHERE pg_catalog.to_jsonb(t)=$1::jsonb RETURNING 1`, [row])).rows.length !== 1) fail("target_conflict", source.table);
  }
  for (const row of source.rows) await insert(client, source, row);
}

export async function replayRetainedTables(input: {
  client: PoolClient;
  packet: ConnectedNativeStoreCapture;
  source: Map<TableName, Rows>;
  manifestCatalogueId: string;
  cohortInstalled: boolean;
  xid: string;
}): Promise<{ neutralized: number; erasedOrders: string[] }> {
  const { client, packet, source, manifestCatalogueId, cohortInstalled, xid } = input;
  const governedProducts = new Set(source.get("catalog_publications")!.rows.map(row => (JSON.parse(row) as { product_id: string }).product_id));
  const erasedOrders = source.get("commerce_order_tax_snapshots")!.rows
    .map(row => JSON.parse(row) as { order_id: string; destination_erased: boolean })
    .filter(row => row.destination_erased).map(row => row.order_id);
  let neutralized = 0;
  for (const table of tablesForRenewalUpgradeCohort(order, cohortInstalled)) {
    const rows = source.get(table)!;
    if (table === "commerce_orders" && erasedOrders.length > 0) {
      await client.query("SELECT public.commerce_order_money_v2_mark_restore_orders($1::uuid[])", [erasedOrders]);
    }
    const copyingPrivacyReceipts = table === "identity_privacy_erasures" && rows.rows.length > 0;
    if (copyingPrivacyReceipts) await client.query("SELECT pg_catalog.set_config('app.tax_historical_receipt_restore',$1,true)", [xid]);
    if (table === "subscription_price_policy_revisions") {
      // Only the policy copy may retain the provenance of a guarded close.
      await client.query("INSERT INTO public.subscription_price_policy_restore_capabilities VALUES (pg_catalog.pg_current_xact_id())");
    }
    const b = packet.compatible.tables.find(value => value.table === table);
    // Keep guarded rows on the locked owner path, including both renewal
    // acceptance triggers admitted by the qualified inventory below.
    if (b && !["clients", "subscriptions", "subscription_events", "subscription_cycles", "subscription_renewal_terms",
      "subscription_renewal_operations", "commerce_orders", "commerce_order_items", "outbox_events"].includes(table)) {
      const { sha256: _old, ...payload } = { ...packet.compatible, catalogueId: manifestCatalogueId,
        tables: [{ ...b, rows: parentOrder(table, b.rows) }] };
      const bounded: CompatiblePostgresPacket = { ...payload, sha256: digest(JSON.stringify(payload)) };
      await restoreCompatiblePostgresRows({ catalogueId: manifestCatalogueId, packet: bounded,
        target: { withTransaction: work => work({ query: (sql, values) => client.query(sql, values ? [...values] : undefined) }) } });
    } else for (const row of parentOrder(table, rows.rows)) {
      if (table === "clients") await client.query(`SELECT public.client_import_retained_row(p.id,p.created_at,p.updated_at,p.email,
        p.first_name,p.last_name,p.phone,p.country,p.lifecycle_stage,p.acquisition_source,p.external_ref,p.metadata,p.principal_id)
        FROM pg_catalog.jsonb_populate_record(NULL::public.clients,$1::jsonb) p`, [row]);
      else if (table === "subscription_cycles") await client.query(`SELECT public.subscription_cycle_import_retained_row(p.id,p.subscription_id,
        p.scheduled_at,p.status,p.created_at,p.updated_at,p.renewal_operation_id,p.renewal_operation_fingerprint)
        FROM pg_catalog.jsonb_populate_record(NULL::public.subscription_cycles,$1::jsonb) p`, [row]);
      else if (table === "payment_provider_states") {
        const staged = (await client.query<{ value: string }>(`SELECT pg_catalog.jsonb_set(
          $1::jsonb,'{active_attempt_id}','null'::jsonb)::pg_catalog.text AS value`, [row])).rows[0]!.value;
        await insert(client, rows, staged);
      }
      else if (table === "payment_simulator_attempts") {
        // Immediate cyclic FKs and the state/pointer CHECK require staging
        // both fields together. No writer can observe this locked transaction.
        const staged = (await client.query<{ value: string }>(`SELECT pg_catalog.jsonb_set(
          pg_catalog.jsonb_set($1::jsonb,'{last_observation_id}','null'::jsonb),
          '{state}','"dispatched"'::jsonb)::pg_catalog.text AS value`, [row])).rows[0]!.value;
        await insert(client, rows, staged);
      }
      else if (table === "catalog_products") {
        // Products reference their SKUs and document revisions, which in
        // turn reference the product. Stage both nullable pointers, then
        // install each captured value after its parents exist.
        const staged = (await client.query<{ value: string }>(`SELECT pg_catalog.jsonb_set(
          pg_catalog.jsonb_set($1::jsonb,'{primary_sku_id}','null'::jsonb),
          '{current_document_revision_id}','null'::jsonb)::pg_catalog.text AS value`, [row])).rows[0]!.value;
        await insert(client, rows, staged);
      }
      else {
        // This owner path must not depend on a trigger's actor exception.
        // Channel evidence has no retained transfer mapping in this profile.
        if (table === "outbox_events" && ["channel.pull-page.v1", "channel.purchase-line.v1", "channel.purchase-source.v1"]
          .includes(String((JSON.parse(row) as Record<string, unknown>).event_type))) fail("unsupported_table", table);
        await insert(client, rows, row);
      }
    }
    if (copyingPrivacyReceipts) await client.query("SELECT pg_catalog.set_config('app.tax_historical_receipt_restore','',true)");
    if (table === "subscription_price_policy_revisions") {
      await client.query("DELETE FROM public.subscription_price_policy_restore_capabilities WHERE transaction_id=pg_catalog.pg_current_xact_id()");
    }
    if (table === "payment_provider_attempts") for (const state of source.get("payment_provider_states")!.rows) {
      const updated = await client.query(`UPDATE public.payment_provider_states s
        SET active_attempt_id=x.active_attempt_id
        FROM pg_catalog.jsonb_populate_record(NULL::public.payment_provider_states,$1::jsonb) x
        WHERE s.id=x.id AND s.active_attempt_id IS NULL
          AND (pg_catalog.to_jsonb(s)-'active_attempt_id')=(pg_catalog.to_jsonb(x)-'active_attempt_id')
        RETURNING s.id`, [state]);
      if (updated.rows.length !== 1) fail("target_conflict", "payment_provider_states");
    }
    if (table === "payment_simulator_observations") for (const attempt of source.get("payment_simulator_attempts")!.rows) {
      const updated = await client.query(`UPDATE public.payment_simulator_attempts a
        SET state=x.state,last_observation_id=x.last_observation_id
        FROM pg_catalog.jsonb_populate_record(NULL::public.payment_simulator_attempts,$1::jsonb) x
        WHERE a.id=x.id AND a.state='dispatched' AND a.last_observation_id IS NULL
          AND (pg_catalog.to_jsonb(a)-'state'-'last_observation_id')=(pg_catalog.to_jsonb(x)-'state'-'last_observation_id')
        RETURNING a.id`, [attempt]);
      if (updated.rows.length !== 1) fail("target_conflict", "payment_simulator_attempts");
    }
    if (table === "catalog_product_document_revisions") for (const product of source.get("catalog_products")!.rows) {
      const value = JSON.parse(product) as { id: string; current_document_revision_id: string | null; publication_facts: unknown };
      if (value.current_document_revision_id === null) continue;
      if (governedProducts.has(value.id) || value.publication_facts !== null) await client.query(`INSERT INTO public.catalog_publication_pointer_capabilities(transaction_id,product_id,revision_id,command_fingerprint)
        SELECT pg_current_xact_id(),x.id,x.current_document_revision_id,$2
        FROM pg_catalog.jsonb_populate_record(NULL::public.catalog_products,$1::jsonb) x`, [product, packet.sha256]);
      const updated = await client.query(`UPDATE public.catalog_products p SET current_document_revision_id=x.current_document_revision_id
        FROM pg_catalog.jsonb_populate_record(NULL::public.catalog_products,
          pg_catalog.jsonb_set($1::jsonb,'{primary_sku_id}','null'::jsonb)) x
        WHERE p.id=x.id AND p.current_document_revision_id IS NULL AND x.current_document_revision_id IS NOT NULL
          AND (pg_catalog.to_jsonb(p)-'current_document_revision_id')=(pg_catalog.to_jsonb(x)-'current_document_revision_id')
        RETURNING p.id`, [product]);
      if (updated.rows.length !== 1) fail("target_conflict", "catalog_products");
    }
    if (table === "catalog_skus") for (const product of source.get("catalog_products")!.rows) {
      const value = JSON.parse(product) as { id: string; primary_sku_id: string | null };
      if (value.primary_sku_id === null) continue;
      const updated = await client.query(`UPDATE public.catalog_products p SET primary_sku_id=x.primary_sku_id
        FROM pg_catalog.jsonb_populate_record(NULL::public.catalog_products,$1::jsonb) x
        WHERE p.id=x.id AND p.primary_sku_id IS NULL AND x.primary_sku_id IS NOT NULL
          AND (pg_catalog.to_jsonb(p)-'primary_sku_id')=(pg_catalog.to_jsonb(x)-'primary_sku_id')
        RETURNING p.id`, [product]);
      if (updated.rows.length !== 1) fail("target_conflict", "catalog_products");
    }
    if (table === "shipment_external_refs") await neutralizeHistoricalNotifications(client, source, xid, table);
    if (table === "commerce_order_holds") neutralized = await neutralizeHistoricalNotifications(client, source, xid, table);
  }
  return { neutralized, erasedOrders };
}

async function insert(client: PoolClient, table: Rows, row: string): Promise<void> {
  const name = `public.${quoted(table.table)}`, columns = table.columns.map(column => quoted(column.name)).join(",");
  const capturedSubject = table.table === "subscription_events" || table.table === "commerce_order_operations";
  const prior = capturedSubject ? (await client.query("SELECT current_setting('app.communication_retained_copy',true) AS value")).rows[0]?.value : undefined;
  if (capturedSubject) await client.query("SELECT set_config('app.communication_retained_copy','on',true)");
  await client.query(`INSERT INTO ${name} (${columns}) SELECT ${columns} FROM pg_catalog.jsonb_populate_record(NULL::${name},$1::jsonb) ON CONFLICT DO NOTHING`, [row]);
  if (capturedSubject) await client.query("SELECT set_config('app.communication_retained_copy',$1,true)", [prior ?? ""]);
  if ((await client.query(`SELECT 1 FROM ${connectedStoreRowSource(table.table, table.columns)} t WHERE pg_catalog.to_jsonb(t)=$1::jsonb`, [row])).rows.length !== 1) fail("target_conflict", table.table);
}

function parentOrder(table: TableName, rows: readonly string[]): string[] {
  const fields = table === "commerce_orders" ? ["recovery_root_order_id", "recreated_from_order_id"]
    : table === "fulfillment_shipments" ? ["replaces_shipment_id"]
      : table === "invoicing_duties" ? ["parent_duty_id"] : [];
  if (!fields.length) return [...rows];
  const pending = new Map<string, { row: string; parents: string[] }>();
  for (const row of rows) {
    // Inspect IDs only. The original PostgreSQL row text remains unchanged.
    const value = JSON.parse(row) as Record<string, unknown>;
    if (typeof value.id !== "string" || fields.some(field => value[field] !== null && typeof value[field] !== "string")
      || pending.has(value.id)) fail("target_conflict", table);
    pending.set(value.id, { row, parents: fields.flatMap(field => value[field] === null ? [] : [value[field] as string]) });
  }
  const ordered: string[] = [], done = new Set<string>(), visiting = new Set<string>();
  for (const id of pending.keys()) {
    const stack = [{ id, complete: false }];
    while (stack.length) {
      const next = stack.pop()!;
      if (done.has(next.id)) continue;
      const held = pending.get(next.id);
      if (!held || !next.complete && visiting.has(next.id)) fail("target_conflict", table);
      if (next.complete) {
        visiting.delete(next.id); done.add(next.id); ordered.push(held.row);
      } else {
        visiting.add(next.id); stack.push({ id: next.id, complete: true });
        for (const parent of [...held.parents].reverse()) stack.push({ id: parent, complete: false });
      }
    }
  }
  return ordered;
}

async function neutralizeHistoricalNotifications(
  client: PoolClient,
  source: Map<TableName, Rows>,
  xid: string,
  table: "commerce_order_holds" | "shipment_external_refs",
): Promise<number> {
  const keys = new Set(source.get("outbox_events")!.rows.map(row => {
    const value = JSON.parse(row) as Record<string, unknown>; return JSON.stringify([value.event_type, value.idempotency_key]);
  }));
  const hold = table === "commerce_order_holds";
  const eventType = hold ? "commerce.shipment.exception" : "commerce.shipment.dispatched";
  const noticeSource = hold ? "fulfillment_emit_shipment_exception_notification" : "fulfillment_emit_shipment_dispatched";
  const matches = hold ? `p.reason='fulfillment_exception' AND p.created_by IS NULL AND p.status='active'
      AND o.aggregate_id=p.order_id
      AND o.payload=pg_catalog.jsonb_build_object('orderUuid',p.order_id,'holdUuid',p.id,'occurredAt',p.created_at)`
    : `p.ref_role='tracking' AND p.external_id IS NOT NULL
      AND s.status IN ('handed_over','in_transit') AND s.delivered_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.fulfillment_operator_status_evidence WHERE shipment_id=s.id AND canonical_status='delivered')
      AND o.aggregate_id=s.order_id
      AND o.payload=pg_catalog.jsonb_build_object('orderUuid',s.order_id,'shipmentUuid',s.id,'occurredAt',s.handed_over_at)`;
  let removed = 0;
  for (const row of source.get(table)!.rows) {
    const value = JSON.parse(row) as Record<string, unknown>;
    if (!hold && (value.ref_role !== "tracking" || value.external_id === null)) continue;
    const key = hold ? `shipment_exception:${String(value.id)}` : `shipment_dispatched:${String(value.shipment_id)}`;
    if (keys.has(JSON.stringify([eventType, key]))) continue;
    const observed = (await client.query<{ id: string; value: string; matches: boolean }>(`SELECT o.id::pg_catalog.text AS id,
      pg_catalog.to_jsonb(o)::pg_catalog.text AS value,
      ${matches} AND o.aggregate_type='commerce_order'
      AND o.metadata=pg_catalog.jsonb_build_object('source',$5::pg_catalog.text)
      AND o.status='pending' AND o.attempts=0 AND o.processed_at IS NULL AND o.error IS NULL
      AND o.created_at=pg_catalog.transaction_timestamp() AND o.available_at=pg_catalog.transaction_timestamp()
      AND o.xmin::pg_catalog.text=pg_catalog.mod($2::pg_catalog.numeric,4294967296)::pg_catalog.int8::pg_catalog.text AS matches
      FROM public.outbox_events o,pg_catalog.jsonb_populate_record(NULL::public.${quoted(table)},$1::jsonb) p
      ${hold ? "" : "JOIN public.fulfillment_shipments s ON s.id=p.shipment_id"}
      WHERE o.event_type=$3 AND o.idempotency_key=$4`, [row, xid, eventType, key, noticeSource])).rows;
    if (!observed.length) continue;
    if (observed.length !== 1 || observed[0]!.matches !== true) fail("target_conflict", "outbox_events");
    const event = observed[0]!;
    const deleted = await client.query(`DELETE FROM public.outbox_events o WHERE o.id=$1::uuid
      AND o.event_type=$5 AND o.idempotency_key=$2
      AND pg_catalog.to_jsonb(o)=$3::jsonb
      AND o.xmin::pg_catalog.text=pg_catalog.mod($4::pg_catalog.numeric,4294967296)::pg_catalog.int8::pg_catalog.text RETURNING o.id`,
    [event.id, key, event.value, xid, eventType]);
    if (deleted.rows.length !== 1) fail("target_conflict", "outbox_events");
    removed++;
  }
  return removed;
}

function fail(
  code: "invalid_input" | "schema_conflict" | "target_conflict" | "unsupported_table" | "limit_exceeded" | "insert_trigger_requires_owner",
  table?: string,
): never {
  throw new PostgresTransferError(code, table);
}
