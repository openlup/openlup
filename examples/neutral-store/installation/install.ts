import { readStarterDiagnostic, starterDiagnostic } from '../shared/refusals.ts';
import { CheckoutRecoveryScheduleChangeBlockedError, installCheckoutRecoveryReminderSchedule, readCheckoutRecoveryReminderObservation } from '@openlup/platform/commerce/server';
import { FulfillmentStockReplayConflictError } from '@openlup/platform/fulfillment';
import { manualFulfillmentPort } from '../shared/fulfillment-port.ts';
import { installRenewalStockProtectionPolicy, readRenewalStockProtectionOverride } from '@openlup/platform/inventory';
import { assertConfig, resolvePolicyAuthority, storeMode, type StoreConfig } from '../shared/config.ts';
import { acquisitionAddresses } from '../owned/acquisition-addresses.ts';
import type { FulfillmentStockSyncPort } from '@openlup/platform/fulfillment/contracts';
import * as ownedCatalogue from '../owned/catalogue.ts';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { CatalogDefinitionInstallError, catalogPackInstallIssues, catalogPackIssues, catalogProductTypeIssues, createCatalogProductTypeRegistry,
  installCatalogDefinitions, withCatalogPublicationRules, type CatalogPackInput, type CatalogProductTypeInput } from '@openlup/platform/catalog';
import { constants, readFileSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { readQuoteAcceptanceKeyring } from '../host/quote-secret.ts';
import { mountedRuntimeLine, runtimeMounted } from '../host/runtime-database.ts';
import { demonstrationMarker, demonstrationMarkerQuery, isDemonstrationMarker, storeMarker, storeMarkerRefusal } from '../host/demonstration-marker.ts';
import { otherInstalledStore } from '../host/job-admission.ts';
import type { buildDemoSeed } from '../owned/demo-seed.ts';
import { buildRefusal, installationFailure, isInstallationRefusal, packBuildFilename, refusal, rulesRecheck, up } from './refusals.ts';

export { demonstrationMarker };

/** One dedicated install session, never a runtime pool or HTTP binding. */
export interface InstallConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Container-local material; never provision a customer installation. Without a configuration, only a demo database passes. */
export async function prepareDemonstrationQuoteKey(connection: InstallConnection, directory: string, config?: StoreConfig): Promise<string> {
  const marker = (await connection.query(demonstrationMarkerQuery)).rows[0]?.marker;
  const refused = config && storeMarkerRefusal(marker, config);
  if (refused && (refused.code === 'store_mode_mismatch' || !storeMode(config).legacy)) throw refused;
  if (refused || (!config && !isDemonstrationMarker(marker))) throw new Error('starter_seed_demonstration_database_required');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await lstat(directory);
  if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700
    || parent.uid !== process.getuid?.()) throw new Error('starter_quote_acceptance_key_invalid');
  const path = resolve(directory, 'quote-acceptance-keyring.json');
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(JSON.stringify({ current: randomBytes(32).toString('base64url') }) + '\n');
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally { await handle?.close(); }
  const file = await lstat(path);
  if (!file.isFile() || (file.mode & 0o777) !== 0o600
    || file.uid !== process.getuid?.()) throw new Error('starter_quote_acceptance_key_invalid');
  await readQuoteAcceptanceKeyring(path);
  return path;
}

/** Called by the installer on its private connection, after the qualified forward. */
export async function provisionDemonstrationPublicationPassword(connection: InstallConnection, path: string): Promise<string> {
  const temporary = await mkdtemp(resolve(dirname(path), '.publication-'));
  const source = resolve(temporary, 'password');
  try {
    await writeFile(source, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
    try { await link(source, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { await rm(temporary, { recursive: true, force: true }); }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let password: string;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600 || file.size !== 65)
      throw new Error('starter_catalogue_publication_password_invalid');
    password = (await handle.readFile('utf8')).trim();
    if (!/^[a-f0-9]{64}$/u.test(password)) throw new Error('starter_catalogue_publication_password_invalid');
  } finally { await handle.close(); }
  await connection.query(`ALTER ROLE openlup_catalog_publication PASSWORD '${scramVerifier(password, randomBytes(16))}'`);
  return password;
}

export function scramVerifier(password: string, salt: Buffer) {
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest('base64');
  const serverKey = createHmac('sha256', salted).update('Server Key').digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${storedKey}:${serverKey}`;
}

async function provisionRuntimeVerifier(connection: InstallConnection, password: string) {
  const { rows: [roles] } = await connection.query(`SELECT
    (SELECT CASE WHEN length(rolpassword) = 133 THEN rolpassword END FROM pg_authid WHERE rolname = 'starter_runtime') AS verifier,
    (SELECT rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'postgres') AS bootstrap_password`);
  const current = typeof roles?.verifier === 'string' ? roles.verifier : '';
  const salt = /^SCRAM-SHA-256\$4096:([A-Za-z0-9+/]{22}==)\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/u.exec(current)?.[1];
  const matches = salt && scramVerifier(password, Buffer.from(salt, 'base64')) === current;
  if (matches && !roles?.bootstrap_password) return;
  await connection.query('BEGIN');
  try {
    await connection.query(`SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '4s';
      SET LOCAL log_statement = 'none'; SET LOCAL log_duration = off; SET LOCAL log_min_duration_statement = -1;
      SET LOCAL log_min_duration_sample = -1; SET LOCAL log_transaction_sample_rate = 0; SET LOCAL log_min_error_statement = panic`);
    if (!matches) await connection.query(`ALTER ROLE starter_runtime PASSWORD '${scramVerifier(password, randomBytes(16))}'`);
    if (roles?.bootstrap_password) await connection.query('ALTER ROLE postgres PASSWORD NULL');
    await connection.query('COMMIT');
  } catch {
    await connection.query('ROLLBACK').catch(() => {});
    throw new Error('starter_installation_failed');
  }
}

export interface DemonstrationInstallation {
  connection: InstallConnection;
  /** Another writer, on its own connection. Without one the installer writes on `connection`, where it can lock out a stock count. */
  stock?: Pick<FulfillmentStockSyncPort,'recordProviderStockCurrent'>;
  catalogueRules?: Uint8Array;
  catalogueBuildDirectory?: string;
  installRole: string;
  runtimeRole: string;
  close(): Promise<void>;
}

export type InstallationBootstrap = (config: StoreConfig, progress?: NodeJS.WritableStream) => Promise<DemonstrationInstallation>;

const rulesFile = 'owned/catalogue-rules.cjs';
function installerRoleRequired() {
  return refusal('starter_seed_install_role_required', '', 'The seed connection did not have the configured installer identity.',
    'The login and effective role must both be the demo installer and must differ from the runtime role.',
    "Restore the starter's isolated Compose installation service and its installer binding.");
}

function demonstrationDatabaseRequired() {
  return refusal('starter_seed_demonstration_database_required', '', 'The target database lacks the starter\'s demonstration marker.',
    'The demo seed is allowed only on a database created and marked for this Compose project.',
    'Use the intended marked demo database. For an abandoned, disposable local demo only, follow “Reset an interrupted first install” in the installed starter guide.',
    'Run `./lifecycle up` in that demo project.');
}

/** The installer never warns: a legacy store needs its marker here too. */
function assertInstallTarget(marker: unknown, config: StoreConfig) {
  const refused = storeMarkerRefusal(marker, config);
  if (!refused) return;
  throw refused.code === 'store_marker_missing' && storeMode(config).mode === 'demo' ? demonstrationDatabaseRequired() : refused;
}

function packInvalid(path: string, finding: string) {
  if (finding === 'starter_catalogue_conformance_missing')
    return refusal('starter_catalogue_pack_invalid', path, 'The owned catalogue module does not export catalogueConformance.',
      'The installer requires catalogueConformance.packs to read adopter pack declarations.',
      "Add the catalogueConformance export to owned/catalogue.ts as the upgrade guide's owned-module step describes, keeping your existing validator and drafts.",
      'Run `npm run catalogue:check:source`, then `./lifecycle up`.');
  if (finding === 'starter_pack_identity_reserved')
    return refusal('starter_catalogue_pack_invalid', path, `The adopter pack uses a reserved starter identity at ${path}.`,
      'The starter reserves the namespace `starter` and IDs beginning with `starter`.',
      'Use an application-owned pack ID and namespace, and update affected type keys and owned fixture references to match.',
      'Run `./lifecycle up`. The source check alone does not enforce this reservation.');
  return refusal('starter_catalogue_pack_invalid', path, `The adopter pack has finding ${finding} at ${path}.`,
    'The declaration fails an offline catalogue definition check or an installation requirement identified by the finding.',
    'Correct the declaration at the reported path. Use the source check for its definition findings, then run the installer to verify installation requirements.',
    'Run `npm run catalogue:check:source`, then `./lifecycle up`.');
}

const starterCodes = {
  catalog_definition_install_conflict: 'starter_catalogue_pack_version_conflict',
  catalog_type_install_refuses_redefinition: 'starter_catalogue_type_redefinition',
  catalog_profile_install_refuses_redefinition: 'starter_catalogue_profile_redefinition',
  definition_unknown_profile_ref: 'starter_catalogue_profile_ref_missing',
  catalog_definition_rules_binding_failed: 'starter_catalogue_rules_invalid',
} satisfies Record<CatalogDefinitionInstallError['code'], string>;

function installRefusal(error: unknown, path?: string) {
  if (!(error instanceof CatalogDefinitionInstallError)) return installationFailure(error);
  const legacy = path === undefined;
  const rules = error.code === 'catalog_definition_rules_binding_failed';
  return refusal(starterCodes[error.code], legacy ? rules ? rulesFile : 'owned/catalogue.ts' : path + error.path,
    error.observed, error.causeText, legacy
      ? 'Restore the original starter fixture and rules inputs. For a disposable demo, follow “Reset an interrupted first install” in the installed starter guide.'
      : error.fix,
    rules ? rulesRecheck : up);
}

function plainRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(input));
}

function snapshotData(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(snapshotData);
  if (plainRecord(input)) return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, snapshotData(value)]));
  return input;
}

function readRules() {
  try { return readFileSync(new URL('../owned/catalogue-rules.cjs', import.meta.url)); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

function admitPacks(rulesFor: () => Uint8Array | undefined) {
  if (!Object.hasOwn(ownedCatalogue, 'catalogueConformance'))
    throw packInvalid('owned/catalogue.ts#catalogueConformance', 'starter_catalogue_conformance_missing');
  const source: unknown = ownedCatalogue.catalogueConformance?.packs;
  if (!Array.isArray(source)) throw packInvalid('/packs', 'conformance_subject_invalid');
  const entries = Array.from(source, (entry: unknown, index) => {
    if (!plainRecord(entry) || !Object.hasOwn(entry, 'pack') || !Array.isArray(entry.drafts)
      || Object.keys(entry).length !== 2) throw packInvalid(`/packs/${index}`, 'conformance_subject_invalid');
    return { pack: snapshotData(entry.pack), path: `/packs/${index}/pack` };
  });
  const fixtures = entries.filter(({ pack }) => plainRecord(pack) && pack.id === 'starter');
  const adopters = entries.filter(({ pack }) => !plainRecord(pack) || pack.id !== 'starter');
  let bytes: Uint8Array | undefined;
  try { bytes = rulesFor(); } catch (error) { throw installationFailure(error, rulesFile); }
  if (!bytes && adopters.length) throw refusal('starter_catalogue_rules_required', rulesFile,
    `The rules file is absent for ${adopters.length} adopter packs.`, 'Installing an adopter pack requires a publication rules bundle.',
    "Add the rules module at `owned/catalogue-rules.cjs` using the starter's rules skeleton, then rebuild the demonstration image through the lifecycle command.");
  const artifact = bytes && Buffer.from(bytes);
  const types: CatalogProductTypeInput[] = [];
  const typePaths: string[] = [];
  const packs: { pack: CatalogPackInput; path: string }[] = [];
  let failure: { error: unknown } | undefined;
  try {
    for (const { pack, path } of adopters) {
      const field = plainRecord(pack) && (pack.namespace === 'starter' ? 'namespace'
        : typeof pack.id === 'string' && pack.id.startsWith('starter') ? 'id' : undefined);
      if (field) throw packInvalid(`${path}/${field}`, 'starter_pack_identity_reserved');
      const [finding] = catalogPackIssues(pack);
      if (finding) throw packInvalid(path + finding.path, finding.code);
      const declaration = pack as CatalogPackInput;
      if (!packBuildFilename(declaration.id, declaration.version)) throw buildRefusal('starter_catalogue_pack_invalid',
        `${path}/id`, 'The adopter pack ID cannot form the required build filename.');
      declaration.types.forEach((type, index) => {
        types.push(type);
        typePaths.push(`${path}/types/${index}`);
      });
      let bound;
      try { bound = withCatalogPublicationRules(declaration, () => artifact); }
      catch (error) { throw installRefusal(error, path); }
      const [installFinding] = catalogPackInstallIssues(bound);
      if (installFinding) throw packInvalid(path + installFinding.path, installFinding.code);
      packs.push({ pack: bound, path });
    }
  } catch (error) { failure = { error }; }
  // The prefix ends before a reservation or source finding, and includes the failing entry for binding or install findings.
  const duplicate = types.length && catalogProductTypeIssues(types).find(issue => issue.code === 'definition_duplicate_identity');
  if (duplicate) {
    const [, index, field] = duplicate.path.split('/');
    throw packInvalid(`${typePaths[Number(index)]}/${field}`, duplicate.code);
  }
  if (failure) throw failure.error;
  return { artifact, fixtures, packs };
}

async function withInstallationCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<unknown>): Promise<T> {
  let result: T;
  try { result = await work(); }
  catch (error) {
    try { await cleanup(); }
    catch { /* Cleanup cannot replace the installation failure. */ }
    throw error;
  }
  try { await cleanup(); }
  catch (error) { throw installationFailure(error); }
  return result;
}

async function installExplicitPriceList(connection: InstallConnection, list: ReturnType<typeof buildDemoSeed>['priceLists'][number]) {
  const created = await connection.query(`INSERT INTO public.price_lists
    (id, name, region_code, currency, status, valid_from, amount_basis) VALUES ($1,$2,$3,$4,$5,$6,'tax_inclusive')
    ON CONFLICT (id) DO NOTHING RETURNING id`,
  [list.id, list.name, list.region_code, list.currency, list.status, list.valid_from]);
  const { rows } = await connection.query(`SELECT id, amount_basis FROM public.price_lists
    WHERE region_code=$1 AND currency=$2 AND status='active'
      AND valid_from<=statement_timestamp() AND (valid_to IS NULL OR valid_to>statement_timestamp())
    FOR UPDATE`, [list.region_code, list.currency]);
  if (rows.length !== 1 || rows[0]!.id !== list.id || rows[0]!.amount_basis !== 'tax_inclusive') {
    throw starterDiagnostic('starter_price_seed_conflict');
  }
  return created.rows.length === 1;
}

/**
 * An operator's price change closes the seeded row and leaves a receipt that names both rows. Follow the receipts to the
 * price in effect. Every fact that a receipt records about the two rows (ID, amount and start) must still hold. A row that was closed or changed in another way has no matching receipt and is refused, and so is a
 * replaced row that somebody opened again.
 */
async function requireCurrentPrice(connection: InstallConnection, seeded: string) {
  for (let id = seeded; ;) {
    const row = (await connection.query(`SELECT active, valid_to IS NULL AS open, EXISTS (SELECT 1
      FROM public.catalog_price_setup_receipts r WHERE r.scope='catalog.price_setup.base' AND r.status='completed'
        AND r.response_payload #>> '{receipt,previous,entryId}' = $1::uuid::text) AS replaced
      FROM public.price_entries WHERE id=$1::uuid`, [id])).rows[0];
    if (row?.active === true && row.open === true && row.replaced === false) return;
    // Each replacement starts when its predecessor ends, so this walk cannot return to an earlier row.
    const next = row?.active === false ? (await connection.query(`SELECT n.id FROM public.price_entries p
      JOIN public.catalog_price_setup_receipts r ON r.scope='catalog.price_setup.base' AND r.status='completed'
        AND r.response_payload #>> '{receipt,previous,entryId}' = p.id::text
      JOIN public.price_entries n ON n.id::text = r.response_payload #>> '{receipt,current,entryId}'
      WHERE p.id=$1 AND p.valid_to=p.updated_at AND p.valid_to>p.valid_from AND n.valid_from=p.valid_to
        AND (n.price_list_id,n.variant_id,n.mode,n.min_qty,n.amount_kind)=(p.price_list_id,p.variant_id,p.mode,p.min_qty,p.amount_kind)
        AND (r.response_payload #>> '{receipt,previous,unitPriceMinor}')::bigint=p.unit_price_minor
        AND (r.response_payload #>> '{receipt,previous,validFrom}')::timestamptz=p.valid_from
        AND (r.response_payload #>> '{receipt,current,unitPriceMinor}')::bigint=n.unit_price_minor
        AND (r.response_payload #>> '{receipt,current,validFrom}')::timestamptz=n.valid_from
      FOR SHARE OF p,n`, [id])).rows : [];
    if (next.length !== 1) throw starterDiagnostic('starter_price_seed_conflict');
    id = String(next[0]!.id);
  }
}

async function obsoleteDemoPrices(connection: InstallConnection, seed: ReturnType<typeof buildDemoSeed>, explicit: boolean) {
  const list = seed.priceLists[0]!;
  for (const id of seed.skus.map(sku => sku.id).sort()) {
    await connection.query('SELECT public.catalog_price_setup_lock_context($1,$2)', [list.id, id]);
  }
  if (explicit) return [];
  const predecessors = new Map(seed.prices.filter(row => row.mode === 'subscription').map(row => [row.id, row]));
  const { rows } = await connection.query(`SELECT id,price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,
      valid_from=$3::timestamptz AS seed_start, valid_to IS NULL AS open,
      (isfinite(valid_to) AND valid_to > valid_from AND valid_to <= statement_timestamp()
        AND valid_to=updated_at) AS closed
    FROM public.price_entries
    WHERE id=ANY($2::uuid[]) OR (price_list_id=$1 AND mode='subscription'
      AND (active OR valid_to IS NULL OR valid_to>statement_timestamp() OR valid_from>statement_timestamp()))
    ORDER BY id FOR UPDATE`, [list.id, [...predecessors.keys()], list.valid_from]);
  const close: string[] = [];
  for (const row of rows) {
    const prior = predecessors.get(String(row.id));
    if (!prior || row.price_list_id !== prior.price_list_id || row.variant_id !== prior.variant_id
      || row.mode !== prior.mode || row.min_qty !== prior.min_qty || row.unit_price_minor !== prior.unit_price_minor
      || row.amount_kind !== prior.amount_kind || row.seed_start !== true) throw starterDiagnostic('starter_price_seed_conflict');
    if (row.active === true && row.open === true) close.push(prior.id);
    else if (row.active !== false || row.closed !== true) throw starterDiagnostic('starter_price_seed_conflict');
  }
  return close;
}

async function provisionCatalogueWatchdog(connection: InstallConnection, principal: string) {
  try {
    await connection.query('BEGIN');
    await connection.query("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '4s'");
    await connection.query('LOCK TABLE public.platform_human_principals IN SHARE MODE');
    await connection.query(`INSERT INTO public.platform_control_operators(principal_id,active)
      SELECT $1,true WHERE NOT EXISTS (SELECT 1 FROM public.platform_human_principals WHERE principal_id=$1)
      ON CONFLICT (principal_id) DO NOTHING`, [principal]);
    await connection.query('COMMIT');
  } catch {
    try { await connection.query('ROLLBACK'); } catch { /* The ordinary seed already committed. */ }
  }
}

/** Called only by lifecycle up, once per installation invocation, before the HTTP host starts. */
export async function installDemonstration(config: StoreConfig, bootstrap: InstallationBootstrap, progress?: NodeJS.WritableStream,
  rulesFor = bootstrap === bootstrapDemonstration ? readRules : undefined) {
  config = structuredClone(config);
  assertConfig(config);
  let installation;
  try { installation = await bootstrap(config, progress); }
  catch (error) { throw readStarterDiagnostic(error) ? error : installationFailure(error); }
  return withInstallationCleanup(
    () => applyDemoSeed(config, installation, rulesFor),
    () => installation.close());
}

/** Idempotent demo composition; stock uses its native writer. No schema, clients or subscription truth. */
export async function applyDemoSeed(config: StoreConfig, installation: DemonstrationInstallation,
  rulesFor = () => installation.catalogueRules) {
  config = structuredClone(config);
  assertConfig(config);
  let admitted;
  try { admitted = admitPacks(rulesFor); }
  catch (error) {
    throw installationFailure(error);
  }
  const { artifact, fixtures, packs } = admitted;
  const [{ demoIdentifier, editorProducts, stagePackBuild, stageStarterCatalogueBuild, starterCataloguePack, starterCatalogueType }, { buildDemoSeed }, { seedQuoteAuthority, usesExplicitBundlePrices }] =
    await Promise.all([import('../host/editor-catalogue.ts'), import('../owned/demo-seed.ts'), import('./quote-seed.ts')])
      .catch(error => { throw installationFailure(error); });
  const { installRole, runtimeRole } = installation;
  const connection: InstallConnection = { async query(text, values) {
    try { return await installation.connection.query(text, values); }
    catch (error) { throw installationFailure(error); }
  } };
  if (!installRole || !runtimeRole || installRole === runtimeRole) throw installerRoleRequired();
  const seed = buildDemoSeed(config);
  await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  let stagedBuild: ReturnType<typeof stageStarterCatalogueBuild>;
  const adopterBuilds: { stage: NonNullable<typeof stagedBuild>; path: string }[] = [];
  const outcomes: { id: string; version: number; outcome: 'installed' | 'unchanged';
    types: { key: string; version: number }[]; taxClasses: string[] }[] = [];
  const atPack = (error: unknown, path: string) => isInstallationRefusal(error)
    ? refusal(error.code, path, error.observed, error.causeText, error.fix, error.recheck) : error;
  function discardAdopterBuilds() {
    let failure: { error: unknown } | undefined;
    for (const { stage } of adopterBuilds) {
      try { stage.discard(); } catch (error) { failure ??= { error }; }
    }
    if (failure) throw failure.error;
  }
  try {
    const { rows } = await connection.query(`SELECT session_user AS login, current_user AS role,
      pg_catalog.shobj_description(oid, 'pg_database') AS marker,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS is_superuser
      FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`);
    const target = rows[0];
    // Check both identities: SET ROLE must not turn a runtime login into an installer.
    if (target?.login === runtimeRole || target?.role === runtimeRole) {
      throw refusal('starter_seed_runtime_role_forbidden', '', 'The seed connection used the configured runtime login or effective role.',
        'Runtime connections cannot install catalogue definitions.',
        'Start the demo through its installation service with the installer login. Keep the runtime grants restricted.');
    }
    if (target?.login !== installRole || target?.role !== installRole) {
      throw installerRoleRequired();
    }
    assertInstallTarget(target.marker, config);
    const legacyDefinition = createCatalogProductTypeRegistry(fixtures.flatMap(({ pack }) =>
      (pack as CatalogPackInput).types)).resolve(starterCatalogueType);
    let legacyPack;
    try { legacyPack = artifact && starterCataloguePack(artifact, () => legacyDefinition); }
    catch (error) {
      if (error instanceof CatalogDefinitionInstallError) throw installRefusal(error);
      throw error;
    }
    const catalogueReceipt = legacyPack
      ? await installCatalogDefinitions(installation.connection, legacyPack).catch(error => { throw installRefusal(error); }) : undefined;
    for (const { pack, path } of packs) {
      const { id, version, types, taxClasses } = pack;
      // The legacy install holds the owner's transaction lock before this read.
      const retained = await connection.query('SELECT 1 FROM public.catalog_definition_installs WHERE pack_id=$1 AND pack_version=$2', [id, version]);
      const receipt = await installCatalogDefinitions(installation.connection, pack).catch(error => { throw installRefusal(error, path); });
      try {
        const stage = stagePackBuild(pack, receipt, artifact!, installation.catalogueBuildDirectory);
        if (stage) adopterBuilds.push({ stage, path });
      } catch (error) { throw installationFailure(atPack(error, path), path); }
      outcomes.push({ id, version, outcome: retained.rows.length ? 'unchanged' : 'installed',
        types: types.map(({ key, version }) => ({ key, version })), taxClasses: taxClasses.map(({ key }) => key) });
    }
    // An owner may list a product here after publishing it. The publication keeps its own IDs, facts, price and stock.
    const { rows: published } = await connection.query(`SELECT s.sku FROM public.catalog_skus s
      JOIN unnest($1::text[],$2::uuid[]) AS seeded(sku,id) ON seeded.sku=s.sku AND seeded.id<>s.id
      WHERE s.publication_facts IS NOT NULL`, [seed.skus.map(row => row.sku), seed.skus.map(row => row.id)]);
    const publishedProducts = new Set(seed.skus.filter(row => published.some(({ sku }) => sku === row.sku)).map(row => row.product_id));
    const seeds = (row: { product_id: string }) => !publishedProducts.has(row.product_id);
    const catalogue = editorProducts(config).filter(({ sku }) => !seed.skus.some(row => row.sku === sku && !seeds(row)));
    seed.skus = seed.skus.filter(seeds);
    seed.prices = seed.prices.filter(row => seed.skus.some(sku => sku.id === row.variant_id));
    seed.products = seed.products.filter(row => !publishedProducts.has(row.id));
    seed.documents = seed.documents.filter(row => !publishedProducts.has(row.productId));
    for (const row of seed.products) await connection.query(`INSERT INTO public.catalog_products
      (id, slug, status, name, description) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (id) DO UPDATE SET slug=EXCLUDED.slug, status=EXCLUDED.status,
        name=EXCLUDED.name, description=EXCLUDED.description`,
    [row.id, row.slug, row.status, row.name, row.description]);
    for (const row of seed.skus) await connection.query(`INSERT INTO public.catalog_skus
      (id, product_id, sku, title, status, min_order_qty, is_addon, sellable_standalone, sellable_in_subscription,net_weight_g)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO UPDATE SET
        product_id=EXCLUDED.product_id, sku=EXCLUDED.sku, title=EXCLUDED.title, status=EXCLUDED.status,
        min_order_qty=EXCLUDED.min_order_qty, is_addon=EXCLUDED.is_addon,
        sellable_standalone=EXCLUDED.sellable_standalone, sellable_in_subscription=EXCLUDED.sellable_in_subscription,net_weight_g=EXCLUDED.net_weight_g`,
    [row.id, row.product_id, row.sku, row.title, row.status, row.min_order_qty,
      row.is_addon, row.sellable_standalone, row.sellable_in_subscription,row.net_weight_g]);
    const databasePolicyAuthority = resolvePolicyAuthority(config) === 'database';
    if (!databasePolicyAuthority || (await readRenewalStockProtectionOverride(connection)) === undefined) {
      await installRenewalStockProtectionPolicy(connection, config.inventory.renewalProtection);
    }
    if (!databasePolicyAuthority || !(await readCheckoutRecoveryReminderObservation(installation.connection)).present) {
      try { await installCheckoutRecoveryReminderSchedule(installation.connection, config.checkoutRecoveryReminders); }
      catch (error) {
        if (error instanceof CheckoutRecoveryScheduleChangeBlockedError)
          throw refusal('checkout_recovery_schedule_change_blocked_open_episodes', 'checkoutRecoveryReminders',
            `checkoutRecoveryReminders has ${error.blockingOrders} blocking orders.`,
            'The installed schedule still governs open reminder episodes.',
            'Keep the current schedule in effect. Retry after the blocking orders are paid or cancelled. For abandoned carts, retry once the blocking draft receipts are invalidated or the orders have a settlement intent.');
        throw error;
      }
    }
    const settlement = seed.priceLists[0]!;
    const settings = [...seed.settings, { key: 'settlement_region', value: settlement.region_code },
      { key: 'settlement_currency', value: settlement.currency }];
    const databaseManagedSettings = new Set([
      'subscription_minimum_base_units',
      'subscription_sized_intro_phase',
      'subscription_reschedule_timezone',
      'subscription_retry_schedule',
      'commerce_return_reasons',
    ]);
    for (const row of settings) await connection.query(`INSERT INTO public.commerce_settings(key,value_text)
      VALUES($1,$2) ON CONFLICT(key) DO ${databasePolicyAuthority && databaseManagedSettings.has(row.key) ? 'NOTHING' : 'UPDATE SET value_text=EXCLUDED.value_text'}`, [row.key,row.value]);
    const explicit = usesExplicitBundlePrices(config);
    const seedPrices = !explicit || await installExplicitPriceList(connection, settlement);
    if (!explicit) for (const row of seed.priceLists) await connection.query(`INSERT INTO public.price_lists
      (id, name, region_code, currency, status, valid_from) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, region_code=EXCLUDED.region_code,
        currency=EXCLUDED.currency, status=EXCLUDED.status, valid_from=EXCLUDED.valid_from`,
    [row.id, row.name, row.region_code, row.currency, row.status, row.valid_from]);
    if (config.purchase.taxBasis === 'tax_exclusive') {
      for (const row of seed.priceLists) {
        await connection.query("UPDATE public.price_lists SET amount_basis='tax_exclusive' WHERE id=$1", [row.id]);
      }
    }
    const obsolete = await obsoleteDemoPrices(connection, seed, explicit);
    const baseAmountKind = config.purchase.taxBasis === 'tax_exclusive' ? 'net' : 'gross';
    const bases = seed.prices
      .filter(row => row.mode === 'one_time')
      .map(row => row.amount_kind === baseAmountKind ? row : { ...row, amount_kind: baseAmountKind });
    const priced = new Set(bases.map(row => row.variant_id));
    for (const [index, sku] of seed.skus.entries()) {
      if (priced.has(sku.id)) continue;
      const amount = catalogue[index]!.unitPrice.amountMinor;
      if (!Number.isInteger(amount) || amount < 1 || amount > 2_147_483_647) throw starterDiagnostic('starter_price_seed_conflict');
      bases.push({ id: demoIdentifier(config, 'price', `${sku.sku}:one_time`), price_list_id: settlement.id,
        variant_id: sku.id, mode: 'one_time', min_qty: 1, unit_price_minor: amount,
        amount_kind: baseAmountKind, active: true, valid_from: settlement.valid_from });
    }
    if (explicit) {
      // Distinct IDs keep these entries out of the default installer's legacy retirement set.
      for (const row of seed.prices) if (row.mode === 'subscription') {
        bases.push({ ...row, id: demoIdentifier(config, 'explicit-price', row.id) });
      }
    }
    // A repeat installation must not reinstate withdrawn prices or change a merchant's active version.
    if (seedPrices) for (const row of bases) {
      await connection.query(`INSERT INTO public.price_entries
        (id, price_list_id, variant_id, mode, min_qty, unit_price_minor, amount_kind, active, valid_from)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
      [row.id, row.price_list_id, row.variant_id, row.mode, row.min_qty, row.unit_price_minor,
        row.amount_kind, row.active, row.valid_from]);
      const existing = (await connection.query(`SELECT id, price_list_id, variant_id, mode, min_qty,
        unit_price_minor, amount_kind, active, valid_from FROM public.price_entries WHERE id=$1 FOR SHARE`, [row.id])).rows[0];
      if (!existing || Object.entries(row).some(([key, value]) => key === 'valid_from'
        ? new Date(String(existing[key])).getTime() !== Date.parse(value as string)
        : key !== 'active' && existing[key] !== value)) throw starterDiagnostic('starter_price_seed_conflict');
      await requireCurrentPrice(connection, row.id);
    }
    await seedQuoteAuthority(config, seed, connection);
    if (config.purchase.taxBasis === 'tax_exclusive' && config.purchase.taxExclusive) {
      const cfg = config.purchase.taxExclusive;
      const [{ inspectCommerceMoneyLimitsV2, installCommerceMoneyLimitsV2 }, { applyTaxCoverageRevision }] =
        await Promise.all([import('@openlup/platform/commerce/server'), import('@openlup/platform/tax')]);
      const limitsTuple = {
        installationRef: cfg.installationRef,
        channelKey: cfg.channelKey,
        methodKey: 'card',
        providerKey: cfg.providerKey,
        accountRef: cfg.paymentAccountRef,
        mode: cfg.mode,
        currency: config.market.currency,
      };
      const existingLimits = await inspectCommerceMoneyLimitsV2(installation.connection, limitsTuple);
      if (!existingLimits.present) {
        const installedLimits = await installCommerceMoneyLimitsV2(installation.connection, {
          expectedRevision: null,
          value: {
            schemaVersion: 2,
            ...limitsTuple,
            profileRef: 'standard',
            minMinor: 50,
            maxMinor: 99_999_999,
            active: true,
          },
        });
        if (installedLimits.kind === 'refused') throw starterDiagnostic('starter_price_seed_conflict');
      }
      const recordedAt = '2026-01-01T00:00:00.000Z';
      const declarations = cfg.registeredSubdivisions.map(raw => {
        const clean = raw.trim().toUpperCase();
        const jurisdiction = clean.startsWith('US-') ? clean : `US-${clean}`;
        return {
          jurisdiction,
          taxKind: 'sales_tax',
          status: 'registered' as const,
          effective: { from: '2020-01-01T00:00:00.000Z' },
          actorRef: 'starter-installer',
          recordedAt,
        };
      });
      const coverageResult = await applyTaxCoverageRevision(installation.connection, {
        expectedHead: null,
        document: {
          installationRef: cfg.installationRef,
          accountRef: cfg.accountRef,
          actorRef: 'starter-installer',
          coverage: {
            schemaVersion: 1,
            accountRef: cfg.accountRef,
            revision: 'us-ny-ca-v1',
            declarations,
          },
        },
      });
      if ('kind' in coverageResult && coverageResult.kind === 'refused') {
        throw starterDiagnostic('starter_price_seed_conflict');
      }
    }
    if (obsolete.length) {
      const { rows } = await connection.query(`UPDATE public.price_entries
        SET active=false,valid_to=statement_timestamp(),updated_at=statement_timestamp()
        WHERE id=ANY($1::uuid[]) AND isfinite(statement_timestamp()) AND statement_timestamp()>valid_from
        RETURNING id`, [obsolete]);
      if (rows.length !== obsolete.length) throw starterDiagnostic('starter_price_seed_conflict');
    }
    // The demonstration can attest the empty installed cohort for native price checks.
    if (catalogueReceipt) await connection.query(`SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()
      WHERE EXISTS (SELECT 1 FROM public.commerce_offer_policy_cohort_marking WHERE marked_count=0)
        AND NOT EXISTS (SELECT 1 FROM public.subscriptions
          WHERE offer_policy_assignment_state='legacy_frozen' AND NOT is_test_fixture)`);
    // The address list is fictional, so only a demo receives it.
    const demoAddresses = storeMode(config).mode === 'demo' ? acquisitionAddresses : [];
    const temporaryAcquisitionAccess = demoAddresses.length > 0 && target?.is_superuser === false;
    const roleIdent = temporaryAcquisitionAccess ? (await import('pg')).default.escapeIdentifier(installRole) : '';
    if (temporaryAcquisitionAccess) {
      await connection.query(`GRANT platform_acquisition_owner TO ${roleIdent} WITH ADMIN FALSE, INHERIT TRUE, SET FALSE GRANTED BY ${roleIdent}`);
    }
    for (const { addressReference: row } of demoAddresses) {
      await connection.query(`INSERT INTO acquisition_private.address_references
        (source, reference, revision, provenance, active) VALUES ($1,$2,$3,$4,true)
        ON CONFLICT (source, reference, revision) DO NOTHING`,
      [row.source, row.reference, row.revision, row.provenance]);
      // Never overwrite or silently accept an existing tuple with different meaning.
      const existing = await connection.query(`SELECT provenance, active
        FROM acquisition_private.address_references
        WHERE source=$1 AND reference=$2 AND revision=$3 FOR SHARE`,
      [row.source, row.reference, row.revision]);
      if (existing.rows.length !== 1 || existing.rows[0]?.provenance !== row.provenance
        || existing.rows[0]?.active !== true) throw starterDiagnostic('starter_acquisition_seed_conflict');
    }
    if (temporaryAcquisitionAccess) {
      await connection.query(`REVOKE platform_acquisition_owner FROM ${roleIdent} GRANTED BY ${roleIdent}`);
    }
    if (catalogueReceipt && artifact && legacyPack)
      stagedBuild = stageStarterCatalogueBuild(artifact, catalogueReceipt, installation.catalogueBuildDirectory, legacyPack.types[0]!);
    // The last step, because a stock count waits from its lock until COMMIT.
    await installConfiguredStock(config, catalogue, installation, connection);
    await connection.query('COMMIT');
  } catch (error) {
    try {
      try { try { discardAdopterBuilds(); } finally { stagedBuild?.discard(); } }
      finally { await connection.query('ROLLBACK'); }
    } catch { /* Cleanup cannot replace the installation failure. */ }
    throw error;
  }
  await provisionCatalogueWatchdog(connection, demoIdentifier(config, 'control-plane-operator', 'platform-watchdog'));
  try {
    try { stagedBuild?.publish(); }
    finally { stagedBuild?.discard(); }
  } catch {
    // The definition is committed. Replaying this install can finish publishing its build.
    process.stderr.write('Catalogue rules committed. Run ./lifecycle up again to make the build available.\n');
  }
  return withInstallationCleanup(async () => {
    for (const { stage, path } of adopterBuilds) {
      try { stage.publish(); }
      catch (error) { throw installationFailure(atPack(error, path), '/packs', 'publish'); }
    }
    return outcomes;
  }, async () => {
    try { discardAdopterBuilds(); }
    catch (error) { throw installationFailure(error, '/packs', 'publish'); }
  });
}

/** Records the configured quantity of every product without a stock row. A row that a count wrote stays as it is. */
async function installConfiguredStock(config: StoreConfig, catalogue: readonly { sku: string; stockQuantity: number }[],
  installation: DemonstrationInstallation, connection: InstallConnection) {
  const sourceKey = `starter-demo:${config.id}`, { stock: policy } = config.purchase;
  const stock = installation.stock ?? (await import('@openlup/platform/fulfillment').catch(error => { throw installationFailure(error); }))
    .createPostgresFulfillmentStockSyncPort(installation.connection, { sourceKey, readLocalInventoryStock: async () => [] });
  const seeds = new Map(catalogue.map(product => [product.sku, product.stockQuantity]));
  const quantities = new Map([...seeds, ...Object.entries(policy.quantities).filter(([sku]) => !seeds.has(sku))]);
  // Whether each stock row began with a request of an installer or a checkout, or with a count.
  const readRows = async () => new Map((await connection.query(`SELECT stock.sku, EXISTS (SELECT 1 FROM public.fulfillment_stock_operations
    WHERE idempotency_key='starter-stock:'||stock.sku) AS configured FROM public.fulfillment_stock_current stock WHERE stock.source_key=$1`,
  [sourceKey])).rows.map(row => [row.sku, row.configured]));
  let rows = await readRows();
  const missing = [...quantities.keys()].filter(sku => !rows.has(sku));
  if (missing.length && !installation.stock) {
    // A first checkout takes the lock of its request before it writes the row. The same order here cannot block it.
    await connection.query(`SELECT pg_advisory_xact_lock(hashtextextended('starter-stock:'||sku,0)) FROM unnest($1::text[]) AS sku`, [missing]);
    await connection.query('LOCK TABLE public.fulfillment_stock_current IN SHARE ROW EXCLUSIVE MODE');
    rows = await readRows();
  }
  for (const [sku, quantity] of quantities) {
    // Only a seeded product repeats its request, which refuses a changed configuration.
    if (rows.has(sku) && !(seeds.has(sku) && rows.get(sku))) continue;
    try {
      await stock.recordProviderStockCurrent({ requestKey: `starter-stock:${sku}`,snapshot: {
        providerRef: policy.providerRef,collectedAt: policy.collectedAt,sourceRevision: null,revisionSource: 'collection',quantityKind: 'snapshot',
        skuRef: sku,totalQuantity: quantity,forSaleQuantity: quantity,reservedOrUnavailableQuantity: 0,syncRunId: policy.syncRunId },
        inventoryClass: 'sellable',lastSyncedAt: policy.collectedAt,staleAfter: policy.staleAfter });
    } catch (error) {
      if (error instanceof FulfillmentStockReplayConflictError)
        throw refusal('fulfillment_stock_current_idempotency_conflict', 'owned/store.config.ts',
          `The stock inputs for SKU ${sku} in owned/store.config.ts conflict with its installed request.`,
          'An earlier request for this SKU recorded different stock inputs.',
          'Restore the original stock inputs for this SKU, then rerun the demo installer.');
      throw error;
    }
  }
}

/** Lets an operator prepare parcels by hand. A port that an operator changed stays as it is. */
export async function installManualFulfillmentPort(config: StoreConfig, createClient: () => import('pg').Client, progress: NodeJS.WritableStream) {
  const client = createClient();
  await withInstallationCleanup(async () => {
    await client.connect();
    const marker = await client.query(demonstrationMarkerQuery);
    assertInstallTarget(marker.rows[0]?.marker, config);
    await client.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES($1,'manual') ON CONFLICT (port_key) DO NOTHING", [manualFulfillmentPort]);
    const { rows } = await client.query('SELECT provider_type,routable FROM public.fulfillment_ports WHERE port_key=$1', [manualFulfillmentPort]);
    const routable = rows[0]?.provider_type === 'manual' && rows[0]?.routable === true;
    progress.write(JSON.stringify({ manualFulfillmentPort: routable ? 'routable' : 'unavailable', fix: routable ? undefined
      : `Ask the database operator to review ${manualFulfillmentPort} in public.fulfillment_ports. Until it is routable, operators cannot prepare parcels.` }) + '\n');
  }, () => client.end());
}

/** Called under the bootstrap lock after migration. Creation authority expires with this invocation. */
export async function installDemonstrationAlignment(config: StoreConfig, created: boolean,
  createClient: () => import('pg').Client, progress: NodeJS.WritableStream) {
  if (config.purchase.deliveryAlignment !== 'auto_align') return;
  const client = createClient();
  await withInstallationCleanup(async () => {
    await client.connect();
    const marker = await client.query(demonstrationMarkerQuery);
    assertInstallTarget(marker.rows[0]?.marker, config);
    if (created) {
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '4s'");
        const locked = await client.query('SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton FOR UPDATE');
        if (locked.rows[0]?.mode === 'off')
          await client.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
    // A waiting operator can change the mode immediately after COMMIT.
    const { rows } = await client.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode');
    const mode = rows[0]?.mode;
    if (mode !== null && mode !== 'auto_align' && mode !== 'off' && mode !== 'protect' && mode !== 'shadow')
      throw new Error('starter_installation_incomplete');
    const fix = mode === 'auto_align' ? undefined
      : 'Ask the database operator to check SELECT public.subscription_delivery_alignment_get_mode() on this demo database. '
        + 'Verify renewal admission and review paid history and outstanding deliveries before selecting auto_align. Request a fresh quote.';
    progress.write(JSON.stringify({ deliveryAlignment: mode, fix }) + '\n');
  }, () => client.end());
}

/** One installer at a time works on the store data. The lock ends with the connection. */
export async function admitInstallation(connection: InstallConnection, config: StoreConfig) {
  await connection.query("SELECT pg_advisory_lock(hashtext('neutral-store-seed'))");
  const installed = await otherInstalledStore(connection, config);
  if (installed) throw refusal('starter_other_store_installed', '--configuration',
    `The configuration is \`${config.id}\`. This database already has the store \`${installed}\`. Its data was not changed.`,
    'One database serves one demo. The jobs of a second one would act on the orders of the first.',
    `Run \`./lifecycle up --configuration ${installed}\` to continue with the installed store. To add \`${config.id}\`, use a separate application directory with its own COMPOSE_PROJECT_NAME and OPENLUP_STARTER_PORT.`
      + ' If you did not expect that store, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`.');
}

/** Local demo only. Socket access is the install capability; the application never mounts it. */
type CreateRunner = typeof import('@openlup/platform/migrations').createPlatformPostgresMigrationRunner;
const demonstrationRunner = (createRunner: CreateRunner, database: string) => createRunner({
  connectionString: `postgresql://starter_install@localhost/${database}?host=/var/run/postgresql`,
}, { installation: { generation: 'qualified-v2', roleMode: 'installer-managed', migrationLogin: 'starter_install',
  bootstrapLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } });

/** Run the installer of `up` on a loaded backup before the store uses it. A refusal there leaves the running store as it is. */
export const installRestoredStore = (config: StoreConfig, progress: NodeJS.WritableStream) => installDemonstration(config,
  (own, output) => bootstrapDemonstration(own, output, true), progress, readRules);

/** `restored` works on the loaded backup and its builds. The passwords belong to the running store, so it leaves them alone. */
export async function bootstrapDemonstration(config: StoreConfig, progress: NodeJS.WritableStream = process.stdout, restored = false): Promise<DemonstrationInstallation> {
  const runtimePassword = runtimeMounted() && !restored ? mountedRuntimeLine().slice(0, -1) : undefined;
  const migrations = await import('@openlup/platform/migrations');
  if (typeof migrations.createPlatformPostgresMigrationRunner !== 'function')
    throw refusal('starter_installation_binding_required', 'installation/install.ts',
      'The installed @openlup/platform package does not provide the migration composition the demo installer needs.',
      'The demo installer requires the qualified platform migration runner from the pinned package.',
      "Install the exact @openlup/platform version pinned in the starter's package.json, then rebuild the demonstration image through the lifecycle command.");
  const createRunner = migrations.createPlatformPostgresMigrationRunner;
  const { default: pg } = await import('pg');
  const socket = '/var/run/postgresql';
  const database = restored ? 'neutral_store_incoming' : 'neutral_store';
  const installRole = 'starter_install';
  const runtimeRole = 'starter_runtime';
  const starterDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const builds = resolve(basename(starterDir) === '_managed' ? dirname(starterDir) : starterDir, '.context/catalogue-builds');
  const bootstrap = new pg.Client({ host: socket, database: 'postgres', user: 'postgres' });
  const connection = new pg.Client({ host: socket, database, user: installRole });
  const prepare = () => withInstallationCleanup(async () => {
    await bootstrap.connect();
    // Serialize database creation and marker admission across concurrent startup invocations.
    await bootstrap.query("SELECT pg_advisory_lock(hashtext('neutral-store-bootstrap'))");
    const existing = await bootstrap.query(`SELECT pg_catalog.shobj_description(oid, 'pg_database') AS marker
      FROM pg_catalog.pg_database WHERE datname = $1`, [database]);
    if (existing.rows.length) {
      assertInstallTarget(existing.rows[0]?.marker, config);
      // Before the migrations, so a refusal leaves the database as it is.
      const target = new pg.Client({ host: socket, database, user: installRole });
      await withInstallationCleanup(async () => {
        await target.connect();
        await admitInstallation(target, config);
      }, () => target.end());
    }
    if (!existing.rows.length && !restored) {
      await bootstrap.query(`CREATE ROLE starter_install LOGIN INHERIT SUPERUSER NOCREATEROLE
        NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      await bootstrap.query(`CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE
        NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      await bootstrap.query(`CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE
        NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      await bootstrap.query('CREATE DATABASE neutral_store OWNER starter_install');
      // This branch is reachable only after THIS invocation successfully created the database.
      await bootstrap.query(`COMMENT ON DATABASE neutral_store IS ${pg.escapeLiteral(storeMarker(config))}`);
    }
    const runner = demonstrationRunner(createRunner, database);
    const applied = await runner.apply();
    const status = await runner.status();
    if (status.pending.length) throw new Error('starter_installation_incomplete');
    // From here to the end of the seed, so that the next installer finds the products of this one.
    await connection.connect();
    await admitInstallation(connection, config);
    await installDemonstrationAlignment(config, existing.rows.length === 0,
      () => new pg.Client({ host: socket, database, user: installRole }), progress);
    await installManualFulfillmentPort(config, () => new pg.Client({ host: socket, database, user: installRole }), progress);
    if (runtimePassword) await provisionRuntimeVerifier(bootstrap, runtimePassword);
    if (!restored) await provisionDemonstrationPublicationPassword(bootstrap, resolve(builds, '.publication-password'));
    progress.write(JSON.stringify({ migrations: status.applied.length, newlyApplied: applied.applied.length }) + '\n');
  }, () => bootstrap.end());
  try {
    await prepare();
    return { connection, installRole, runtimeRole, ...(restored ? { catalogueBuildDirectory: resolve(builds, '.incoming') } : {}), close: () => connection.end() };
  } catch (error) {
    return withInstallationCleanup(async () => { throw error; }, () => connection.end());
  }
}

export interface ExternalPostgresInstallOptions {
  databaseUrl: string;
  roleMode?: 'installer-managed' | 'operator-provisioned';
  target?: 'rds' | 'render';
  bootstrapLogin?: string;
  runtimeLogin: string;
  restoreLogin: string;
  operatorLogin?: string;
  trustedControlPlane?: { roleNames: readonly string[] };
  dataDir?: string;
  progress?: NodeJS.WritableStream;
}

/** Validate a PostgreSQL connection URL while preserving TLS query parameters and refusing startup options. */
export function assertPostgresConnectionUrl(raw: string): string {
  const url = raw.trim(), parsed = URL.parse(url);
  if (!url || (parsed?.protocol !== 'postgresql:' && parsed?.protocol !== 'postgres:')
    || [...parsed.searchParams.keys()].some(key => key.toLowerCase() === 'options'))
    throw refusal('starter_external_database_url_invalid', '--database-url',
      'The supplied database connection string is not a valid PostgreSQL URL or includes an options parameter.',
      'External installation requires a postgresql:// or postgres:// URL without a startup options parameter.',
      'Supply a valid PostgreSQL URL without `?options=...` via --database-url, OPENLUP_INSTALL_DATABASE_URL, or DATABASE_URL.', 'Repeat `./lifecycle install`.');
  return url;
}

/** Bootstrap and migrate an empty external PostgreSQL 16 database under the qualified-admin profile. */
export async function bootstrapExternalPostgres(config: StoreConfig, options: ExternalPostgresInstallOptions): Promise<DemonstrationInstallation> {
  const databaseUrl = assertPostgresConnectionUrl(options.databaseUrl);
  const roleMode = options.roleMode ?? 'installer-managed';
  const target = options.target;
  if (target !== undefined && target !== 'rds' && target !== 'render')
    throw refusal('starter_external_install_target_invalid', '--target', `Unsupported external PostgreSQL target: ${String(target)}.`,
      'External installation supports only the default qualified-admin profile, rds, or render.',
      'Pass --target rds or --target render (or set OPENLUP_INSTALL_TARGET), or omit it for standard PostgreSQL 16.', 'Repeat `./lifecycle install`.');
  const runtimeLogin = options.runtimeLogin?.trim() ?? '', restoreLogin = options.restoreLogin?.trim() ?? '';
  const operatorLogin = options.operatorLogin?.trim() || undefined, bootstrapOverride = options.bootstrapLogin?.trim() || undefined;
  if ((roleMode !== 'installer-managed' && roleMode !== 'operator-provisioned') || !runtimeLogin || !restoreLogin || runtimeLogin === restoreLogin
    || (roleMode === 'operator-provisioned' && (!operatorLogin || operatorLogin === runtimeLogin || operatorLogin === restoreLogin))
    || (roleMode === 'installer-managed' && operatorLogin !== undefined))
    throw refusal('starter_external_install_roles_required', '/arguments', 'External qualified-admin installation requires distinct runtime and restore logins.',
      'The qualified-admin profile binds explicit non-superuser database roles.',
      'Pass --runtime-login <role> --restore-login <role> (and --operator-login <role> only with --role-mode operator-provisioned).', 'Repeat `./lifecycle install`.');
  if (target === 'render' && (!bootstrapOverride || bootstrapOverride === 'postgres'))
    throw refusal('starter_external_install_roles_required', '--bootstrap-login',
      'Render managed PostgreSQL installation requires --bootstrap-login or OPENLUP_BOOTSTRAP_ROLE to name the Render-provisioned database owner role (distinct from postgres).',
      'On Render managed PostgreSQL 16, postgres is a trusted control-plane role and cannot also be the bootstrap login.',
      'Set OPENLUP_BOOTSTRAP_ROLE (or pass --bootstrap-login <role>) to the Render-provisioned owner role that created the OpenLup roles.', 'Repeat `./lifecycle install`.');
  if (target === 'rds' && (!bootstrapOverride || bootstrapOverride === 'rdsadmin'))
    throw refusal('starter_external_install_roles_required', '--bootstrap-login',
      'RDS PostgreSQL installation requires --bootstrap-login or OPENLUP_BOOTSTRAP_ROLE to name the RDS master role (distinct from rdsadmin).',
      'On RDS PostgreSQL 16, rdsadmin is a trusted control-plane role and cannot also be the bootstrap login.',
      'Set OPENLUP_BOOTSTRAP_ROLE (or pass --bootstrap-login <role>) to the RDS bootstrap role that created the OpenLup roles.', 'Repeat `./lifecycle install`.');
  const migrations = await import('@openlup/platform/migrations');
  if (typeof migrations.createPlatformPostgresMigrationRunner !== 'function'
    || (target === 'render' && !Array.isArray(migrations.renderControlRoles))
    || (target === 'rds' && !Array.isArray(migrations.rdsControlRoles)))
    throw refusal('starter_installation_binding_required', 'installation/install.ts',
      target === 'render'
        ? 'The installed @openlup/platform package lacks Render managed PostgreSQL 16 migration support.'
        : target === 'rds'
          ? 'The installed @openlup/platform package lacks RDS PostgreSQL 16 control-plane role support.'
          : 'The installed @openlup/platform package lacks the qualified migration runner.',
      'External installation requires the pinned @openlup/platform/migrations contract.', 'Install the pinned @openlup/platform version, then retry.');
  const { default: pg } = await import('pg'), progress = options.progress ?? process.stdout;
  const starterDir = resolve(fileURLToPath(new URL('..', import.meta.url))), configuredDataDir = options.dataDir?.trim() || env.OPENLUP_DATA_DIR?.trim();
  const builds = resolve(configuredDataDir ? resolve(configuredDataDir) : resolve(basename(starterDir) === '_managed' ? dirname(starterDir) : starterDir, '.context'), 'catalogue-builds');
  let migrationLogin = '', resolvedBootstrapLogin = '', databaseName = '', created = false, needsMarker = false;
  const preflight = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  await withInstallationCleanup(async () => {
    await preflight.connect();
    const { rows: [facts] } = await preflight.query<{
      database_name: string; login: string; role: string; server_version_num: number;
      bootstrap_login: string | null; marker: string | null; ledger_exists: boolean; foreign_objects: number;
    }>(`SELECT current_database() AS database_name, session_user::text AS login, current_user::text AS role,
      pg_catalog.current_setting('server_version_num')::int4 AS server_version_num,
      (SELECT rolname::text FROM pg_catalog.pg_roles WHERE oid = 10) AS bootstrap_login,
      pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
      pg_catalog.to_regclass('public.platform_schema_migrations') IS NOT NULL AS ledger_exists,
      ((SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p','f','m','v','S') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%')
        + (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg_%')
        + (SELECT count(*)::int FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%')
        + (SELECT count(*)::int FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
            AND t.typtype IN ('c','d','e','r','m') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid AND c.relkind IN ('r','p','v','m','f')))
        + (SELECT count(*)::int FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')) AS foreign_objects
      FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`);
    if (!facts || Math.trunc(Number(facts.server_version_num) / 10_000) !== 16)
      throw refusal('starter_external_postgres_version_unsupported', 'database', 'The target PostgreSQL server does not run major version 16.',
        'The qualified-admin platform schema requires PostgreSQL 16.', 'Provision a PostgreSQL 16 database and point the installer at it.', 'Repeat `./lifecycle install`.');
    migrationLogin = String(facts.login ?? '');
    if (!migrationLogin || migrationLogin !== facts.role || migrationLogin === runtimeLogin || migrationLogin === restoreLogin || migrationLogin === operatorLogin) throw installerRoleRequired();
    resolvedBootstrapLogin = bootstrapOverride ?? String(facts.bootstrap_login ?? '');
    databaseName = String(facts.database_name);
    if (!facts.ledger_exists) {
      const notEmpty = (observed: string) => refusal('starter_external_database_not_empty', 'database', observed,
        'A fresh installation writes only to an empty unmarked database or one already marked for this store.',
        'Point the installer at a fresh empty PostgreSQL 16 database.', 'Repeat `./lifecycle install` against an empty database.');
      if (Number(facts.foreign_objects) !== 0) throw notEmpty('The target database already contains user objects without a platform migration ledger.');
      if (facts.marker !== null && facts.marker !== '' && facts.marker !== storeMarker(config)) {
        const markerRefusal = storeMarkerRefusal(facts.marker, config);
        throw markerRefusal?.code === 'store_mode_mismatch' ? markerRefusal : notEmpty('The target database carries an unrecognized database comment.');
      }
      created = true;
      needsMarker = facts.marker !== storeMarker(config);
    } else { assertInstallTarget(facts.marker, config); await admitInstallation(preflight, config); }
  }, () => preflight.end());
  const trustedControlPlane = options.trustedControlPlane
    ?? (target === 'render' ? { roleNames: migrations.renderControlRoles }
      : target === 'rds' ? { roleNames: migrations.rdsControlRoles } : undefined);
  const shared = {
    generation: 'qualified-admin' as const,
    ...(target === 'render' ? { target: 'render' as const, layout: 'managed-pg16' as const }
      : target === 'rds' ? { target: 'rds' as const, layout: 'serial-cluster' as const } : {}),
    migrationLogin, bootstrapLogin: resolvedBootstrapLogin, runtimeLogin, restoreLogin,
    ...(trustedControlPlane ? { trustedControlPlane } : {}),
  };
  const installation = roleMode === 'operator-provisioned' ? { ...shared, roleMode: 'operator-provisioned' as const, operatorLogin: operatorLogin! } : { ...shared, roleMode: 'installer-managed' as const };
  const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: databaseUrl }, { installation });
  const applied = await runner.apply(), status = await runner.status();
  if (status.pending.length) throw new Error('starter_installation_incomplete');
  const connection = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  try {
    await connection.connect();
    await admitInstallation(connection, config);
    if (needsMarker) {
      const { rows: [db] } = await connection.query<{ marker: string | null }>(`SELECT pg_catalog.shobj_description(oid, 'pg_database') AS marker FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`);
      if (db?.marker && db.marker !== storeMarker(config)) assertInstallTarget(db.marker, config);
      if (db?.marker !== storeMarker(config)) await connection.query(`COMMENT ON DATABASE ${pg.escapeIdentifier(databaseName)} IS ${pg.escapeLiteral(storeMarker(config))}`);
    }
    await installDemonstrationAlignment(config, created, () => new pg.Client({ connectionString: databaseUrl }), progress);
    await installManualFulfillmentPort(config, () => new pg.Client({ connectionString: databaseUrl }), progress);
    progress.write(JSON.stringify({ migrations: status.applied.length, newlyApplied: applied.applied.length }) + '\n');
    return { connection, installRole: migrationLogin, runtimeRole: runtimeLogin, catalogueBuildDirectory: builds, close: () => connection.end() };
  } catch (error) { return withInstallationCleanup(async () => { throw error; }, () => connection.end()); }
}

/** Migrate and seed an empty external PostgreSQL 16 database using the qualified-admin profile. */
export async function installExternalPostgres(config: StoreConfig, options: ExternalPostgresInstallOptions, rulesFor = readRules) {
  return installDemonstration(config, (own, output) => bootstrapExternalPostgres(own, { ...options, ...(output ? { progress: output } : {}) }), options.progress, rulesFor);
}
