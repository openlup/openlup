import type { PoolClient } from "pg";
import { PostgresTransferError } from "@openlup/platform/portability";
import {
  evaluatePlatformMigrationManifest,
  readPlatformMigrationManifest,
  readPlatformMigrations,
  selectPlatformMigrationManifest,
  type PlatformMigrationManifest,
} from "../../../scripts/platform-migration-manifest.js";
import {
  qualifiedAdminPostgresCatalogPayload,
  qualifiedPostgresCatalogPayload,
  type QualifiedAdminPostgresInstallation,
  type QualifiedPostgresInstallation,
} from "./qualifiedInstall.js";
import { connectedNativeStoreTables } from "./connectedStoreCapture.js";
import { connectedStoreAllowedInsertTriggers } from "./connectedStoreDomains/index.js";
import {
  refuseSourceSchema,
  type ConnectedStoreTableName as TableName,
  type ConnectedStoreTableRows as Rows,
} from "./connectedTransferPacket.js";

export const migrationLock = "openlup:public-platform-migrations:v1";

export type RestoreInstallation = QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation;

export function expectedManifest(installation: RestoreInstallation) {
  const root = process.cwd(), raw = readPlatformMigrationManifest(root), catalog = readPlatformMigrations(root);
  if (!raw || catalog.errors.length || evaluatePlatformMigrationManifest({ manifest: raw, migrations: catalog.migrations }).length) {
    fail("schema_conflict");
  }
  return installation.generation === "qualified-admin"
    ? selectPlatformMigrationManifest(raw as PlatformMigrationManifest, "qualified-admin", { roleMode: installation.roleMode })
    : selectPlatformMigrationManifest(raw as PlatformMigrationManifest, "qualified-v2", {
      migrationIsBootstrap: installation.migrationLogin === installation.bootstrapLogin,
      hasRestore: installation.restoreLogin !== undefined,
    });
}

export function catalogPayload(client: PoolClient, installation: RestoreInstallation): Promise<string> {
  return installation.generation === "qualified-admin"
    ? qualifiedAdminPostgresCatalogPayload(client, installation, migrationLock)
    : qualifiedPostgresCatalogPayload(client, installation, migrationLock);
}

export async function openRestrictedOwnerWindow(
  client: PoolClient,
  installation: QualifiedAdminPostgresInstallation,
): Promise<void> {
  const migrator = JSON.stringify(installation.migrationLogin);
  await client.query(`GRANT platform_acquisition_owner TO ${migrator}
    WITH ADMIN FALSE, INHERIT TRUE, SET FALSE GRANTED BY ${migrator}`);
  await client.query(`GRANT openlup_retained_import_owner TO ${migrator}
    WITH ADMIN FALSE, INHERIT TRUE, SET FALSE GRANTED BY ${migrator}`);
}

export async function closeRestrictedOwnerWindow(
  client: PoolClient,
  installation: QualifiedAdminPostgresInstallation,
): Promise<void> {
  const migrator = JSON.stringify(installation.migrationLogin);
  await client.query(`REVOKE openlup_retained_import_owner FROM ${migrator} GRANTED BY ${migrator}`);
  await client.query(`REVOKE platform_acquisition_owner FROM ${migrator} GRANTED BY ${migrator}`);
}

export async function assertActualColumnsMatchSource(
  client: PoolClient,
  profileTables: readonly TableName[],
  source: Map<TableName, Rows>,
): Promise<void> {
  const actualColumnsByTable = new Map<string, { name: string; type: string }[]>();
  const { rows: attributeRows } = await client.query<{ table: string; name: string; type: string }>(`SELECT c.relname AS table,
      a.attname AS name,pg_catalog.format_type(a.atttypid,a.atttypmod) AS type
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::pg_catalog.text[]) AND c.relkind='r'
      AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated='' AND a.attidentity=''
      ORDER BY c.relname,a.attnum`, [[...profileTables]]);
  for (const row of attributeRows) {
    const list = actualColumnsByTable.get(row.table);
    if (list) list.push({ name: row.name, type: row.type });
    else actualColumnsByTable.set(row.table, [{ name: row.name, type: row.type }]);
  }
  for (const table of profileTables) {
    const actual = actualColumnsByTable.get(table) ?? [];
    const columns = source.get(table)!.columns.map(({ name, type }) => ({ name, type }));
    if (JSON.stringify(actual) !== JSON.stringify(columns)) refuseSourceSchema(table);
  }
}

export async function assertInsertTriggers(client: PoolClient): Promise<void> {
  const allowed = connectedStoreAllowedInsertTriggers;
  const actual = (await client.query<{ table: string; name: string }>(`SELECT c.relname AS table,t.tgname AS name FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal AND (t.tgtype & 4)<>0 AND t.tgenabled IN ('O','A')`)).rows;
  for (const trigger of actual) {
    if (connectedNativeStoreTables.includes(trigger.table as TableName) && !allowed[trigger.table]?.includes(trigger.name)) {
      fail("insert_trigger_requires_owner", trigger.table);
    }
  }
  // Full definitions/functions/roles are independently pinned by the existing
  // qualified inventory. A known name alone never attests harmless behavior.
}

export async function assertPostRestoreInvariants(input: {
  client: PoolClient;
  installation: RestoreInstallation;
  keyIdentityRows: readonly unknown[];
  lockedInventory: string;
  ledgerBefore: readonly { value: string }[];
}): Promise<void> {
  const { client, installation, keyIdentityRows, lockedInventory, ledgerBefore } = input;
  if (JSON.stringify((await client.query("SELECT tableoid::pg_catalog.text,ctid::pg_catalog.text,xmin::pg_catalog.text FROM acquisition_private.installation_key")).rows) !== JSON.stringify(keyIdentityRows)) {
    fail("target_conflict", "acquisition_private.installation_key");
  }
  if (installation.generation === "qualified-admin") await closeRestrictedOwnerWindow(client, installation);
  if (await catalogPayload(client, installation) !== lockedInventory) fail("schema_conflict");
  if (JSON.stringify((await client.query<{ value: string }>("SELECT pg_catalog.to_jsonb(m)::pg_catalog.text AS value FROM public.platform_schema_migrations m ORDER BY position")).rows) !== JSON.stringify(ledgerBefore)) {
    fail("schema_conflict");
  }
}

function fail(
  code: "invalid_input" | "schema_conflict" | "target_conflict" | "unsupported_table" | "limit_exceeded" | "insert_trigger_requires_owner",
  table?: string,
): never {
  throw new PostgresTransferError(code, table);
}
