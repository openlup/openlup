import { nativeCatalogPublication } from "@openlup/platform/catalog";
import type { Pool } from "pg";
import { PostgresTransferError } from "@openlup/platform/portability";
import {
  assertQualifiedAdminPostgresSelection,
  type QualifiedAdminPostgresInstallation,
  type QualifiedPostgresInstallation,
} from "./qualifiedInstall.js";
import {
  assertConnectedCatalogPublications,
  connectedNativeStoreTables,
  connectedStoreClusterIdentitySql,
  readPrivacyDeclarationCensus,
  requiredPrivacyDeclarationTable,
  type ConnectedNativeStoreCapture,
} from "./connectedStoreCapture.js";
import { connectedStoreSettingsTables } from "./connectedStoreDomains/index.js";
import { paymentsDomain } from "./connectedStoreDomains/payments.js";
import { purchaseGroups, renewalUpgradeCohort, tablesForRenewalUpgradeCohort } from "./connectedStoreDomains/subscriptions.js";
import { orderRefundRequests } from "./connectedStoreDomains/payments.js";
import { tablesForUsCommerceE2eFoundation, usCommerceE2eFoundationTables } from "./connectedStoreDomains/taxAndMoney.js";
import {
  captureTables as tables,
  copyCapture,
  digest,
  listUserRelations,
  quoteRestoreIdentifier as quoted,
  type ConnectedStoreSourceShape as SourceShape,
  type ConnectedStoreTableName as TableName,
} from "./connectedTransferPacket.js";
import {
  assertActualColumnsMatchSource,
  assertInsertTriggers,
  assertPostRestoreInvariants,
  catalogPayload,
  expectedManifest,
  migrationLock,
  openRestrictedOwnerWindow,
} from "./connectedStoreRestoreValidation.js";
import {
  assertOutsideEmpty,
  equalCensus,
  paymentQualificationRelation,
  replayRetainedTables,
  restoreSettings,
} from "./connectedStoreRestoreReplay.js";

export {
  mapManagedIdentityForConnectedRestore,
  type ManagedIdentityMappingResult,
  type ManagedIdentityMappingSource,
} from "./connectedManagedIdentity.js";

const { catalogPublicationAdmissionRefusal, decodePublicationPacket, requireDecodedPublication } = nativeCatalogPublication;

const paymentTables = ["commerce_settlement_intents", ...Object.values(paymentsDomain.restore).flat()] as const;

export function connectedStoreSourceShape(
  _profile: "bootstrap" | "separate" | QualifiedAdminPostgresInstallation["roleMode"],
  catalogueId: string | undefined, currentCatalogueId: string,
): SourceShape {
  return catalogueId === currentCatalogueId ? "current" : "unsupported";
}

const settings = connectedStoreSettingsTables satisfies readonly TableName[];
type SettingsTable = typeof settings[number];

/**
 * One finite native-profile owner transaction. The host must actually own a
 * newly installed target, its pristine capture and exclusion of every target
 * writer/dispatcher. A supplied capture binds expected data; it does not certify
 * that host prerequisite. No user route, role grant or target activation exists.
 * Source and target must use the same current qualified inventory.
 */
export async function restoreConnectedNativeStore(input: {
  owner: Pool;
  installation: QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation;
  packet: ConnectedNativeStoreCapture;
  freshTarget: ConnectedNativeStoreCapture;
}): Promise<{ captureSha256: string; replayed: boolean; neutralizedHistoricalHoldNotifications: number }> {
  const installation = structuredClone(input.installation);
  if (installation?.generation !== "qualified-admin"
    && (installation?.generation !== "qualified-v2" || !installation.restoreLogin)) fail("invalid_input");
  if (installation.generation === "qualified-admin") assertQualifiedAdminPostgresSelection(installation);
  const profile = installation.generation === "qualified-admin" ? installation.roleMode
    : installation.migrationLogin === installation.bootstrapLogin ? "bootstrap" : "separate";
  const manifest = expectedManifest(installation);
  const groupsInstalled = manifest.forward.some(unit => purchaseGroups.forward.test(unit.file));
  const refundsInstalled = manifest.forward.some(unit => orderRefundRequests.forward.test(unit.file));
  const cohortInstalled = manifest.forward.some(unit => renewalUpgradeCohort.forward.test(unit.file));
  const usE2eFoundationInstalled = manifest.forward.some(unit => usCommerceE2eFoundationTables.forward.test(unit.file));
  const profileTables = tablesForUsCommerceE2eFoundation(
    tablesForRenewalUpgradeCohort(connectedNativeStoreTables, cohortInstalled),
    usE2eFoundationInstalled,
  ).filter(table => (refundsInstalled || table !== orderRefundRequests.table) && (groupsInstalled || table !== purchaseGroups.table));
  const shape = connectedStoreSourceShape(profile, input.packet?.compatible?.catalogueId, manifest.objectInventorySha256);
  const packet = copyCapture(input.packet, shape, profileTables);
  const fresh = copyCapture(input.freshTarget, "current", profileTables);
  if (packet.observation.cluster === fresh.observation.cluster
    && packet.observation.database === fresh.observation.database) fail("invalid_input");
  const source = tables(packet), baseline = tables(fresh);
  for (const capture of [source, baseline]) {
    for (const table of ["commerce_orders", "outbox_events"] as const) {
      const stamped = capture.get(table)!.rows.some(row => {
        const { metadata } = JSON.parse(row) as { metadata?: { boundary?: unknown } | null };
        return hasOwnerOriginKey(metadata)
          || (table === "outbox_events" && metadata?.boundary === "catalog_admission_write_governed_draft");
      });
      if (stamped) refuseStampedRestore(table);
    }
    const receipts = "commerce_order_draft_receipts";
    if (capture.get(receipts)!.rows.some(row => {
      const { response_payload } = JSON.parse(row) as { response_payload?: { orderDraft?: unknown } | null };
      return hasOwnerOriginKey(response_payload) || hasOwnerOriginKey(response_payload?.orderDraft);
    })) refuseStampedRestore(receipts);
  }
  try {
    requireDecodedPublication(decodePublicationPacket({
      publications: source.get("catalog_publications")!.rows, skuRevisions: source.get("catalog_sku_revisions")!.rows,
    }));
  } catch (error) {
    const refusal = catalogPublicationAdmissionRefusal(error);
    if (!refusal) throw error;
    throw Object.assign(new PostgresTransferError("target_conflict"), { cause: refusal });
  }
  const client = await input.owner.connect().catch(() => { throw new PostgresTransferError("database_unavailable"); });
  let locked = false, unlockFailed = false;
  let result: { captureSha256: string; replayed: boolean; neutralizedHistoricalHoldNotifications: number } | undefined;
  try {
    await client.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1,0))", [migrationLock]);
    locked = true;
    await client.query("BEGIN");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    const facts = (await client.query<{ cluster: string; database: string; login: string; xid: string; mode: string }>(`SELECT
      ${connectedStoreClusterIdentitySql} AS cluster,
      pg_catalog.current_database() AS database,session_user::pg_catalog.text AS login,
      pg_catalog.pg_current_xact_id()::pg_catalog.text AS xid,pg_catalog.current_setting('session_replication_role') AS mode`)).rows[0]!;
    if (facts.mode !== "origin" || facts.cluster !== fresh.observation.cluster || facts.database !== fresh.observation.database
      || facts.login !== fresh.observation.login || facts.login !== installation.migrationLogin) fail("invalid_input");
    const expectedLedger = [manifest.baseline, ...manifest.forward];
    if (fresh.compatible.catalogueId !== manifest.objectInventorySha256) fail("schema_conflict");
    const ledger = await client.query<{ catalog_path: string; sha256: string; position: number }>(
      "SELECT catalog_path,sha256,position FROM public.platform_schema_migrations ORDER BY position");
    if (ledger.rows.length !== expectedLedger.length
      || JSON.stringify(ledger.rows) !== JSON.stringify(expectedLedger.map((unit, position) => ({ catalog_path: unit.file, sha256: unit.sha256, position })))) fail("schema_conflict");
    const ledgerBefore = (await client.query<{ value: string }>("SELECT pg_catalog.to_jsonb(m)::pg_catalog.text AS value FROM public.platform_schema_migrations m ORDER BY position")).rows;
    // The restricted migrator has ADMIN but no inherited owner access at rest.
    // Observe its sealed graph first, then open only the already-admitted
    // acquisition owner privilege inside this transaction for census/locks.
    const inventory = installation.generation === "qualified-admin" ? await catalogPayload(client, installation) : undefined;
    if (inventory !== undefined && digest(inventory) !== manifest.objectInventorySha256) fail("schema_conflict");
    if (installation.generation === "qualified-admin") await openRestrictedOwnerWindow(client, installation);
    const keyIdentity = await client.query("SELECT tableoid::pg_catalog.text,ctid::pg_catalog.text,xmin::pg_catalog.text FROM acquisition_private.installation_key");
    // Lock the whole public/app census, including excluded tables. Unknown data
    // cannot appear during import, and no observer sees intermediate rows.
    const relations = await listUserRelations(client);
    if (relations.length > 0) {
      const lockedRelations = relations.map(relation => `${quoted(relation.schema)}.${quoted(relation.table)}`).join(",");
      await client.query(`LOCK TABLE ${lockedRelations} IN SHARE ROW EXCLUSIVE MODE`);
    }
    // Inspect definitions after table locks, before any retained-data mutation.
    const lockedInventory = inventory ?? await catalogPayload(client, installation);
    if (digest(lockedInventory) !== manifest.objectInventorySha256) fail("schema_conflict");
    const declared = JSON.stringify(packet.requiredPrivacyContributorIds);
    const assertPrivacyDeclaration = async () => {
      const live = await readPrivacyDeclarationCensus({ query: (sql, values) => client.query(sql, values ? [...values] : undefined) });
      if (declared !== JSON.stringify(live)) fail("target_conflict", requiredPrivacyDeclarationTable);
    };
    if (declared !== JSON.stringify(fresh.requiredPrivacyContributorIds)) fail("target_conflict", requiredPrivacyDeclarationTable);
    await assertPrivacyDeclaration();
    await assertActualColumnsMatchSource(client, profileTables, source);
    await assertInsertTriggers(client);
    const replayed = await equalCensus(client, source);
    if (!replayed && paymentTables.some(table => (source.get(table)?.rows.length ?? 0) > 0)) {
      await client.query(`DELETE FROM ${paymentQualificationRelation}`);
    }
    await assertOutsideEmpty(client, relations, profileTables, replayed);
    // Sized bindings cannot be replayed as final rows through the insert guard.
    // Refuse before restoring settings or inserting any retained source data.
    if (source.get("subscriptions")!.rows.some(row =>
      (JSON.parse(row) as Record<string, unknown>).configured_offer_version !== "classic")) fail("unsupported_table", "subscriptions");
    if (replayed) {
      await assertConnectedCatalogPublications(client);
      await assertPostRestoreInvariants({
        client,
        installation,
        keyIdentityRows: keyIdentity.rows,
        lockedInventory,
        ledgerBefore,
      });
      await client.query("COMMIT");
      result = { captureSha256: packet.sha256, replayed: true, neutralizedHistoricalHoldNotifications: 0 };
    } else {
      // This is an equality check against actual pristine installation data, not
      // caller fresh=true. The host's real creation/qualification remains required.
      for (const table of profileTables) {
        if (!settings.includes(table as SettingsTable) && baseline.get(table)!.rows.length) fail("target_conflict", table);
      }
      if (!await equalCensus(client, baseline)) fail("target_conflict");
      const control = await client.query("SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton=true");
      if (control.rows.length !== 1 || control.rows[0].mode !== "off") fail("target_conflict", "subscription_delivery_alignment_control");
      for (const table of settings) if (table !== "subscription_delivery_alignment_control") {
        await restoreSettings(client, baseline.get(table)!, source.get(table)!);
      }
      const { neutralized } = await replayRetainedTables({
        client,
        packet,
        source,
        manifestCatalogueId: manifest.objectInventorySha256,
        profileTables,
        xid: facts.xid,
      });
      // No alignment case or source policy is activated while shipment/hold INSERT
      // triggers replay. Preserve the captured policy only after all retained data.
      await restoreSettings(client, baseline.get("subscription_delivery_alignment_control")!, source.get("subscription_delivery_alignment_control")!);
      await nativeCatalogPublication.assertPublishedSkuIdentity(client);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await assertOutsideEmpty(client, relations, profileTables);
      if (!await equalCensus(client, source)) fail("target_conflict");
      await assertPostRestoreInvariants({
        client,
        installation,
        keyIdentityRows: keyIdentity.rows,
        lockedInventory,
        ledgerBefore,
      });
      if ((await client.query("SELECT pg_catalog.pg_current_xact_id()::pg_catalog.text AS xid")).rows[0].xid !== facts.xid) fail("invalid_input");
      await assertPrivacyDeclaration();
      await client.query("COMMIT");
      result = { captureSha256: packet.sha256, replayed: false, neutralizedHistoricalHoldNotifications: neutralized };
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof PostgresTransferError) throw error;
    const refusal = catalogPublicationAdmissionRefusal(error);
    if (refusal) throw Object.assign(new PostgresTransferError("target_conflict"), { cause: refusal });
    if (typeof (error as { code?: unknown })?.code === "string" && /^23/.test((error as { code: string }).code)) fail("target_conflict");
    throw new PostgresTransferError("database_unavailable");
  } finally {
    try {
      if (locked && (await client.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1,0)) AS unlocked", [migrationLock])).rows[0]?.unlocked !== true) {
        unlockFailed = true;
      }
    } catch { unlockFailed = true; }
    finally { client.release(unlockFailed); }
  }
  if (unlockFailed || !result) throw new PostgresTransferError("database_unavailable");
  return result;
}

function hasOwnerOriginKey(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.hasOwn(value, "catalogAdmissionOwnerOrigin");
}

function refuseStampedRestore(table: TableName): never {
  throw Object.assign(new PostgresTransferError("unsupported_table", table), {
    remedy: "This version cannot restore stamped governed drafts. Keep the capture for a version that supports their restore.",
  });
}

function fail(code: "invalid_input" | "schema_conflict" | "target_conflict" | "unsupported_table" | "limit_exceeded" | "insert_trigger_requires_owner", table?: string): never {
  throw new PostgresTransferError(code, table);
}
