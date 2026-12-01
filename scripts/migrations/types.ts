import { createHash } from "node:crypto";

export const REVIEWED_FORWARD_PATH = "config/reviewed-platform-forwards.json";
export const MANAGED_BASELINE = "supabase/migrations/00000000000000_platform_schema_baseline.sql";
export type PortableCreationBinding = { path: string; sha256: string };
export const cataloguePublicationAuthorityPath = "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql";
export type FunctionBinding = { signature: string; beforeSha256: string | null; afterSha256: string };
export type PolicyBinding = { table: string; name: string; beforeSha256: string };
export type RuntimeForwardBinding = ForwardBinding & { privileges: string[]; retiredPolicies?: PolicyBinding[] };
export type ForwardBinding = { path: string; sha256: string; functions: FunctionBinding[] };
export type BatchedForwardBinding = ForwardBinding & { statements: { sha256: string; sql?: string }[] };
export type ManagedCommerceForwardBinding = BatchedForwardBinding & { constraints?: { table: string; name: string; beforeSha256: string; beforeSql: string }[] };
export type SupportAuthorityForwardBinding = ManagedCommerceForwardBinding;
export type NativeStoreFunction = { signature: string; beforeSha256: string | null; searchPath: string | null; qualifiedSecurityDefiner?: true };
export type NativeStoreFunctionSetting = { signature: string; searchPath: string };
export type NativeStoreGrantOnly = { signature: string; grantTo: string[]; revokeFrom: string[]; revokePublic?: true };
export type NativeStoreCheck = { table: string; constraint: string; column: string } & (
  { values: string[] } | { range: { lower: number; upper: number }; beforeSha256: string }
);
export type NativeStoreCheckToFunctionGuard = { table: string; name: string; column: string; beforeSha256: string; afterSha256: string; guardFunctions: string[] };
export type NativeStoreUnique = { table: string; constraint: string; columns: string[]; nullsNotDistinct: boolean };
export const deferredEvents = ["INSERT", "UPDATE", "DELETE"] as const;
// Native catalogue pin: test-postgres 16 in config/ci-images.json. All PostgreSQL 16 keywords from https://github.com/postgres/postgres/blob/REL_16_STABLE/src/include/parser/kwlist.h
export const deferredKeyword = new Set(`
  abort absent absolute access action add admin after aggregate all also alter always analyse analyze and any
  array as asc asensitive assertion assignment asymmetric at atomic attach attribute authorization backward
  before begin between bigint binary bit boolean both breadth by cache call called cascade cascaded case cast
  catalog chain char character characteristics check checkpoint class close cluster coalesce collate collation
  column columns comment comments commit committed compression concurrently configuration conflict connection
  constraint constraints content continue conversion copy cost create cross csv cube current current_catalog
  current_date current_role current_schema current_time current_timestamp current_user cursor cycle data
  database day deallocate dec decimal declare default defaults deferrable deferred definer delete delimiter
  delimiters depends depth desc detach dictionary disable discard distinct do document domain double drop each
  else enable encoding encrypted end enum escape event except exclude excluding exclusive execute exists
  explain expression extension external extract false family fetch filter finalize first float following for
  force foreign format forward freeze from full function functions generated global grant granted greatest
  group grouping groups handler having header hold hour identity if ilike immediate immutable implicit import
  in include including increment indent index indexes inherit inherits initially inline inner inout input
  insensitive insert instead int integer intersect interval into invoker is isnull isolation join json
  json_array json_arrayagg json_object json_objectagg key keys label language large last lateral leading
  leakproof least left level like limit listen load local localtime localtimestamp location lock locked logged
  mapping match matched materialized maxvalue merge method minute minvalue mode month move name names national
  natural nchar new next nfc nfd nfkc nfkd no none normalize normalized not nothing notify notnull nowait null
  nullif nulls numeric object of off offset oids old on only operator option options or order ordinality
  others out outer over overlaps overlay overriding owned owner parallel parameter parser partial partition
  passing password placing plans policy position preceding precision prepare prepared preserve primary prior
  privileges procedural procedure procedures program publication quote range read real reassign recheck
  recursive ref references referencing refresh reindex relative release rename repeatable replace replica
  reset restart restrict return returning returns revoke right role rollback rollup routine routines row rows
  rule savepoint scalar schema schemas scroll search second security select sequence sequences serializable
  server session session_user set setof sets share show similar simple skip smallint snapshot some sql stable
  standalone start statement statistics stdin stdout storage stored strict strip subscription substring
  support symmetric sysid system system_user table tables tablesample tablespace temp template temporary text
  then ties time timestamp to trailing transaction transform treat trigger trim true truncate trusted type
  types uescape unbounded uncommitted unencrypted union unique unknown unlisten unlogged until update user
  using vacuum valid validate validator value values varchar variadic varying verbose version view views
  volatile when where whitespace window with within without work wrapper write xml xmlattributes xmlconcat
  xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable year yes zone
`.trim().split(/\s+/u));
export type NativeDeferredTrigger = { name: string; relation: string; events: (typeof deferredEvents)[number][]; function: string; deferred: true; sha256: string };
export type NativeCreatedTrigger = { name: string; table: string; sha256: string; deferred?: never } | NativeDeferredTrigger;
export type NativeStoreSlot = { row: string; path: string; replacedFunctions: NativeStoreFunction[]; createdFunctions: { signature: string; searchPath: string | null }[]; grantOnlyFunctions: NativeStoreGrantOnly[]; dataStatements: string[]; settingsOnlyFunctions?: NativeStoreFunctionSetting[]; qualifiedCatalogueStorageSelect?: true; qualifiedPriceListBasisSelect?: true; qualifiedPriceSetupExecute?: true; ownerWindowRole?: string; insertSelectTables?: string[]; absorptionCensusTables?: string[]; existingTableStatements?: string[]; checkSupersets?: NativeStoreCheck[]; checkToFunctionGuard?: NativeStoreCheckToFunctionGuard[]; uniqueSupersets?: NativeStoreUnique[]; droppedIndexes?: { table: string; name: string; beforeSha256: string }[]; createdViews?: { name: string; sha256: string }[]; createdTriggers?: NativeCreatedTrigger[]; purposeCheck?: { beforeSha256: string; values: string[] }; previewNoopAcceptance?: true };
export type NativeStoreForwardClass = { sealed: boolean; slots: NativeStoreSlot[] };
export type ManagedExactForward = { path: string; sha256: string; prefixSha256: string };
export type ReviewedForwardRegistry = { managedExactForwards?: ManagedExactForward[]; nativeStoreForwardClass?: NativeStoreForwardClass; nativeStoreForwards?: ForwardBinding[]; qualifiedInstallations?: (PortableCreationBinding | ForwardBinding)[]; channelIngestForwards?: BatchedForwardBinding[]; supportAuthorityForwards?: SupportAuthorityForwardBinding[]; managedCommerceForwards?: ManagedCommerceForwardBinding[]; batchedForwards?: BatchedForwardBinding[]; schemaVersion: 1; baselineSha256: string; replacementForwards: ForwardBinding[]; creationForwards: ForwardBinding[]; runtimeForwards?: RuntimeForwardBinding[]; portableReplacementForwards?: ForwardBinding[]; portableCreationForwards?: PortableCreationBinding[]; managedInvoicingForwards?: ForwardBinding[] };
export const sqlSha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
export type PlatformSqlToken = { kind: "word" | "quoted" | "string" | "number" | "symbol"; value: string; start: number; end: number };
export const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const keysAre = (value: object, keys: string) => Object.keys(value).sort().join(",") === keys;
export const FORWARD_LISTS = ["replacementForwards", "creationForwards", "runtimeForwards", "portableReplacementForwards", "portableCreationForwards", "managedInvoicingForwards", "batchedForwards", "managedCommerceForwards", "supportAuthorityForwards", "qualifiedInstallations", "channelIngestForwards", "nativeStoreForwards", "managedExactForwards"] as const;
export const CLOSED_HISTORICAL_FORWARD_LISTS = ["replacementForwards", "creationForwards", "runtimeForwards", "portableReplacementForwards", "portableCreationForwards", "managedInvoicingForwards", "batchedForwards", "managedCommerceForwards", "supportAuthorityForwards", "qualifiedInstallations", "channelIngestForwards"] as const;
export const closedHistoricalForwardPaths = (registry: ReviewedForwardRegistry): Set<string> => new Set(CLOSED_HISTORICAL_FORWARD_LISTS.flatMap(list => (registry[list] ?? []).map(entry => entry.path)));
export const UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST: ReadonlySet<string> = new Set([
  "db/platform/migrations/20261129160002_order_money_v2_child_guards.sql",
  "db/platform/migrations/20261129160003_order_draft_receipts_v2.sql",
  "db/platform/migrations/20261129160004_order_draft_receipt_privacy_v2.sql",
  "db/platform/migrations/20261129160005_order_draft_payment_entry_fence.sql",
  "db/platform/migrations/20261129160008_native_renewal_occurrence_producer.sql",
  "db/platform/migrations/20261129160010_native_renewal_occurrence_writer.sql",
  "db/platform/migrations/20261129160014_native_renewal_occurrence_privacy.sql",
  "db/platform/migrations/20261129160021_catalog_governed_draft_origin_marker.sql",
  "db/platform/migrations/20261129160022_tax_ledger_storage.sql",
]);
export const UNPUBLISHED_POST_1_4_SLOT_REMOVAL_ALLOWLIST: ReadonlySet<string> = new Set([
  ...UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST,
  "db/platform/migrations/20261129170000_catalog_governed_draft_origin_cutover.sql",
]);
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
