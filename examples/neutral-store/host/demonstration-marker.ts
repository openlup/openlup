import type { StoreConfig } from '../shared/config.ts';
import { completeRefusal, storeGuidance, storeRefusal, type StoreRefusalCode } from '../shared/refusals.ts';
import { isConfigurationId } from '../shared/route-table.ts';
import { storeMode } from '../shared/store-mode.ts';

export const demonstrationMarker = 'openlup-neutral-store-demo-v1';
export const isDemonstrationMarker = (value: unknown) => value === demonstrationMarker;
export const demonstrationMarkerQuery = `SELECT pg_catalog.shobj_description(oid, 'pg_database') AS marker
  FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`;

interface MarkerConnection { query(text: string): Promise<{ rows: Record<string, unknown>[] }> }

/** The database comment that belongs to this configuration. Both shipped demos share one database. A store from a brief never shares. */
export function storeMarker(config: StoreConfig): string {
  const { mode } = storeMode(config);
  if (config.soleStore) return `openlup-store-v1:${mode}:${config.id}:${config.soleStore}`;
  return mode === 'demo' ? demonstrationMarker : `openlup-store-v1:${mode}:${config.id}`;
}

export function storeMarkerRefusal(marker: unknown, config: StoreConfig) {
  if (marker === storeMarker(config)) return;
  const found = typeof marker === 'string' ? /^openlup-store-v1:(demo|test_store|live):([^:]+)(?::[a-f0-9]{16})?$/u.exec(marker) : null;
  const foreign = isDemonstrationMarker(marker) ? '`demo`'
    : found && isConfigurationId(found[2]!) ? `\`${found[1]}\` store \`${found[2]}\`` : undefined;
  // Never repeat unknown comment text.
  if (!foreign) return storeRefusal('store_marker_missing', 'database', 'The database has no known store marker.');
  return storeRefusal('store_mode_mismatch', 'database',
    `The configuration is \`${storeMode(config).mode}\` store \`${config.id}\`. The database belongs to ${foreign}${found?.[2] === config.id && found[1] === storeMode(config).mode ? ' with other products, prices, plans or market' : ''}.`);
}

const warned = new Set<string>();
/** A legacy store continues. Tell its operator once per process, on stderr only. */
export function warnLegacyStore(code: Extract<StoreRefusalCode, 'store_marker_missing' | 'payment_test_key_required'>, observed: string): void {
  if (warned.has(code)) return;
  warned.add(code);
  process.stderr.write(`warning: ${code}. Observed: ${observed} Fix: This store is not checked. Keep the current configuration. `
    + "Setting `mode: 'demo'` works only on a database that the local installer created, with no mounted payment adapter. "
    + 'This version has no supported move for other stores. '
    + 'Recheck: Run the same command again and read its error output.\n');
}

/** Compare the database with the configuration before any other statement. Prevents mistakes; it is not a security boundary. */
export async function assertStoreDatabase(connection: MarkerConnection, config: StoreConfig): Promise<void> {
  const { rows } = await connection.query(demonstrationMarkerQuery);
  const refused = storeMarkerRefusal(rows[0]?.marker, config);
  if (!refused) return;
  if (refused.code !== 'store_marker_missing' || !storeMode(config).legacy) throw refused;
  warnLegacyStore('store_marker_missing', refused.observed);
}

/** The same check for an entry that has only the address. */
export async function assertStoreDatabaseUrl(connectionString: string, config: StoreConfig): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    await client.connect();
    await assertStoreDatabase(client, config);
  } finally { await client.end(); }
}

/** Demo-only tools name the configuration that they cannot run. */
export function assertDemoConfiguration(config: StoreConfig, observed: string, fix: string): void {
  if (storeMode(config).mode === 'demo') return;
  throw completeRefusal('store_mode_mismatch', '--configuration', observed, storeGuidance.store_mode_mismatch.cause, fix);
}
