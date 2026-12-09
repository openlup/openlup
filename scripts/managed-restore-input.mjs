import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseStrictJson } from "./oss-strict-json.mts";
import { parseCollationVersionDelta } from "./public-ci-managed-services.mjs";

const PHASES = new Map([
  ["--preflight-only", "preflight"],
  ["--pre-fence-capture", "pre-fence"],
  ["--capture-fence-baseline", "baseline"],
  ["--verify-only", "verify"],
]);
const VALUE_OPTIONS = new Map([
  ["--schema", "schemas"],
  ["--adopter-roles", "adopterRoles"],
  ["--provider-profile", "targetProfile"],
  ["--source-profile", "sourceProfile"],
  ["--capture-dir", "captureDir"],
  ["--role-map", "roleMapPath"],
  ["--temporary-source-grants", "deltaPath"],
  ["--collation-version-delta", "collationVersionDelta"],
  ["--target-extension-declarations", "extensionDeclarationsPath"],
]);
const RECORD_NAMES = ["f0.json", "f5.json", "restored.json"];
const PHASE_RECORD_COUNTS = new Map([
  ["preflight", [0, 1, 2]],
  ["pre-fence", [0]],
  ["baseline", [1]],
  ["apply", [2]],
  ["verify", [3]],
]);
const REMEDIES = {
  arguments: "Use the documented restore flags for this phase.",
  document: "Supply a version 1 UTF-8 JSON file with unique keys and entries.",
  directory: "Supply a private capture directory with the records required for this phase.",
  lineage: "Use the original bound inputs and records, or capture a new baseline.",
  source_connection: "Supply the required SOURCE_PG fields and one credential transport.",
  target_connection: "Supply the required TARGET_PG fields and one credential transport.",
  separation: "Use a target on a separate PostgreSQL instance.",
  publication: "Keep the capture directory private and use a fresh directory for a replacement record.",
};

export class RestoreInputError extends Error {
  constructor(check, reference) {
    super(`restore/input/${check} (${reference}). ${REMEDIES[check]}`);
    this.name = "RestoreInputError";
  }
}

export const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hasControlCharacters = (value) => [...value].some((character) => {
  const code = character.codePointAt(0);
  return code < 32 || code === 127;
});
const identifier = (value) => typeof value === "string" && value.length > 0
  && value.isWellFormed() && Buffer.byteLength(value) <= 63 && !hasControlCharacters(value);
const roleListIdentifier = /^[a-z_][a-z0-9_$-]{0,62}$/u;
const literalPath = (value) => typeof value === "string" && value.length > 0 && value !== "-"
  && !/^\s*[\[{]/u.test(value) && !hasControlCharacters(value) && !basename(value).startsWith(".env");

export function parseRestoreArgs(argv) {
  const invalid = () => { throw new RestoreInputError("arguments", "cli"); };
  const options = { schemas: [], phase: "apply" };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag !== "--schema" && seen.has(flag)) invalid();
    seen.add(flag);
    if (flag === "--restore" || PHASES.has(flag)) {
      if (equals >= 0) invalid();
      if (flag === "--restore") continue;
      if (options.phase !== "apply") invalid();
      options.phase = PHASES.get(flag);
      continue;
    }
    const field = VALUE_OPTIONS.get(flag);
    if (!field) invalid();
    const value = equals < 0 ? argv[++index] : arg.slice(equals + 1);
    if (!value || (equals < 0 && value.startsWith("--"))) invalid();
    if (field === "schemas") {
      if (!identifier(value) || options.schemas.includes(value)) invalid();
      options.schemas.push(value);
    } else {
      options[field] = value;
    }
  }
  if (!seen.has("--restore") || options.sourceProfile !== "hosted-supabase-v1") invalid();
  if (!literalPath(options.captureDir) || !literalPath(options.roleMapPath)) invalid();
  options.targetProfile ??= "stock";
  if (!["stock", "cloudsql"].includes(options.targetProfile)) invalid();
  const roles = options.adopterRoles === undefined ? [] : options.adopterRoles.split(",").map((role) => role.trim());
  if (!roles.every((role) => roleListIdentifier.test(role)) || new Set(roles).size !== roles.length) invalid();
  options.adopterRoles = roles.sort();
  options.schemas.sort();
  if (options.deltaPath !== undefined && !literalPath(options.deltaPath)) invalid();
  // The A7 declaration only qualifies the two-sided target admission; source-only phases refuse it.
  if (options.collationVersionDelta !== undefined && ["pre-fence", "baseline"].includes(options.phase)) invalid();
  try {
    parseCollationVersionDelta(options.collationVersionDelta);
  } catch {
    throw new RestoreInputError("arguments", "collation-version-delta");
  }
  options.collationVersionDelta ??= null;
  if (options.extensionDeclarationsPath !== undefined && !literalPath(options.extensionDeclarationsPath)) invalid();
  if (options.phase !== "preflight") {
    const needsDelta = options.phase !== "pre-fence";
    if (Boolean(options.deltaPath) !== needsDelta) invalid();
  }
  return options;
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exactFields = (value, fields) => object(value) && Object.keys(value).length === fields.length
  && fields.every((field) => Object.hasOwn(value, field));

export function readDocument(path, validate, check, reference, { privateRecord = false } = {}) {
  try {
    // O_NONBLOCK prevents waiting on a pipe masquerading as a JSON file.
    const mode = constants.O_RDONLY | constants.O_NONBLOCK | (privateRecord ? constants.O_NOFOLLOW : 0);
    const fd = openSync(path, mode);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (privateRecord && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) {
        throw new Error("invalid file");
      }
      const bytes = readFileSync(fd);
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const value = parseStrictJson(source, reference);
      if (!validate(value)) throw new Error("invalid shape");
      return { value, sha256: sha256Bytes(bytes) };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new RestoreInputError(check, reference);
  }
}

function uniqueEntries(rows, verify, key) {
  if (!Array.isArray(rows)) return false;
  const keys = new Set();
  for (const row of rows) {
    if (!verify(row)) return false;
    const identity = JSON.stringify(key(row));
    if (keys.has(identity)) return false;
    keys.add(identity);
  }
  return true;
}

function roleMapping(row) {
  if (!object(row) || !identifier(row.source)) return false;
  if (row.action === "map") return exactFields(row, ["source", "action", "target"]) && identifier(row.target);
  return ["preserve", "exclude"].includes(row.action) && exactFields(row, ["source", "action"]);
}

const optionRecord = (value, fields) => exactFields(value, fields) && fields.every((key) => typeof value[key] === "boolean");
function changedOptions({ before, after }, fields) {
  if (before !== null && !optionRecord(before, fields)) return false;
  if (after !== null && !optionRecord(after, fields)) return false;
  return fields.some((key) => before?.[key] !== after?.[key]);
}

function membershipEdit(row) {
  return exactFields(row, ["role", "member", "grantor", "before", "after"])
    && [row.role, row.member, row.grantor].every(identifier) && changedOptions(row, ["admin", "inherit", "set"]);
}

function databaseAclEdit(row) {
  return exactFields(row, ["database", "grantor", "grantee", "privilege", "before", "after"])
    && identifier(row.database) && identifier(row.grantor) && (row.grantee === null || identifier(row.grantee))
    && row.privilege === "CONNECT" && changedOptions(row, ["grantOption"]);
}

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/u;
const ROUTINE_WAIVERS = ["EXECUTE", "set_config", "unpinned-search-path"];
// A deferred setting is withheld from the restore and applied by the operator after verify.
const deferredSetting = (row) => exactFields(row, ["role", "database", "name", "value"]) && identifier(row.role)
  && typeof row.database === "boolean" && typeof row.name === "string" && SETTING_NAME.test(row.name)
  && typeof row.value === "string" && row.value.isWellFormed() && Buffer.byteLength(row.value) <= 4096 && !hasControlCharacters(row.value);
// A reviewed routine waives only its listed rules, for its exact key and pg_get_functiondef digest.
const routineException = (row) => exactFields(row, ["key", "definitionSha256", "waive", "reviewRef"])
  && Array.isArray(row.key) && row.key.length === 4 && row.key[0] === "routine"
  && row.key.slice(1).every((part, index) => typeof part === "string" && (index === 2 || part.length > 0)
    && part.isWellFormed() && Buffer.byteLength(part) <= 2048 && !hasControlCharacters(part))
  && typeof row.definitionSha256 === "string" && /^[a-f0-9]{64}$/u.test(row.definitionSha256)
  && Array.isArray(row.waive) && row.waive.length > 0 && new Set(row.waive).size === row.waive.length
  && row.waive.every((rule) => ROUTINE_WAIVERS.includes(rule))
  && typeof row.reviewRef === "string" && /^[A-Za-z0-9._-]{1,80}$/u.test(row.reviewRef);
export const roleMapShape = (value) => object(value) && value.version === 1
  && Object.keys(value).every((key) => ["version", "roles", "deferredSettings", "routineExceptions"].includes(key))
  && uniqueEntries(value.roles, roleMapping, (row) => row.source)
  && (!Object.hasOwn(value, "deferredSettings") || uniqueEntries(value.deferredSettings, deferredSetting, (row) => [row.role, row.database, row.name]))
  && (!Object.hasOwn(value, "routineExceptions") || uniqueEntries(value.routineExceptions, routineException, (row) => row.key));
const deltaShape = (value) => exactFields(value, ["version", "memberships", "databaseAcl"]) && value.version === 1
  && uniqueEntries(value.memberships, membershipEdit, (row) => [row.role, row.member, row.grantor])
  && uniqueEntries(value.databaseAcl, databaseAclEdit, (row) => [row.database, row.grantor, row.grantee, row.privilege]);

const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fields = (value, required, optional = []) => object(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const textPin = (value, limit) => typeof value === "string" && value.length > 0
  && value.isWellFormed() && Buffer.byteLength(value) <= limit && !hasControlCharacters(value);
const objectPin = (pin) => textPin(pin.type, 80) && textPin(pin.identity, 2048)
  && (pin.schema === null || identifier(pin.schema));
const pinKey = (pin) => [pin.type, pin.identity];
const namespacePin = (pin) => exactFields(pin, ["schema", "targetOwner"]) && identifier(pin.schema) && identifier(pin.targetOwner)
  && pin.schema !== "public" && pin.schema !== "information_schema" && !pin.schema.startsWith("pg_");

function memberPin(pin) {
  const keys = ["type", "identity", "schema", "targetOwner"];
  if (!object(pin) || !objectPin(pin) || !identifier(pin.targetOwner)) return false;
  if (pin.type === "event trigger") {
    return exactFields(pin, [...keys, "name", "event", "enabled", "tags", "handler"])
      && pin.schema === null && identifier(pin.name) && textPin(pin.handler, 2048)
      && ["ddl_command_start", "ddl_command_end", "sql_drop", "table_rewrite", "login"].includes(pin.event)
      && ["O", "D", "R", "A"].includes(pin.enabled)
      && (pin.tags === null || Array.isArray(pin.tags) && pin.tags.every((tag, index) =>
        typeof tag === "string" && /^[A-Z ]{1,80}$/u.test(tag) && (index === 0 || pin.tags[index - 1] < tag)));
  }
  if (["function", "procedure", "view"].includes(pin.type)) {
    return exactFields(pin, [...keys, "definitionSha256"]) && pin.schema !== null && digest(pin.definitionSha256);
  }
  // Let catalogue admission name the unsupported kind, including empty tables.
  return exactFields(pin, keys);
}

function companionPin(pin) {
  return fields(pin, ["type", "identity", "schema", "dependsOn", "dependencyType"], ["targetOwner", "extensionMember"])
    && objectPin(pin) && (!Object.hasOwn(pin, "targetOwner") || identifier(pin.targetOwner))
    && (!Object.hasOwn(pin, "extensionMember") || pin.extensionMember === true)
    && exactFields(pin.dependsOn, ["type", "identity"]) && textPin(pin.dependsOn.type, 80) && textPin(pin.dependsOn.identity, 2048)
    && ["i", "a"].includes(pin.dependencyType);
}

function extensionPin(pin) {
  return fields(pin, ["extname", "schema", "extversion", "targetOwner", "members"], ["versionPair", "companions"])
    && identifier(pin.extname) && !["pg_trgm", "plpgsql"].includes(pin.extname)
    && identifier(pin.schema) && textPin(pin.extversion, 128) && identifier(pin.targetOwner)
    && uniqueEntries(pin.members, memberPin, pinKey)
    && (!Object.hasOwn(pin, "companions") || uniqueEntries(pin.companions, companionPin, pinKey))
    && (!Object.hasOwn(pin, "versionPair") || exactFields(pin.versionPair, ["targetExtversion", "ownerDecisionRef"])
      && textPin(pin.versionPair.targetExtversion, 128) && pin.versionPair.targetExtversion !== pin.extversion
      && typeof pin.versionPair.ownerDecisionRef === "string" && /^[A-Za-z0-9._-]{1,80}$/u.test(pin.versionPair.ownerDecisionRef));
}

export function extensionDeclarationShape(value) {
  if (!fields(value, ["version", "targetProvidedExtensions"], ["namespaces"]) || value.version !== 1
    || !uniqueEntries(value.targetProvidedExtensions, extensionPin, (root) => root.extname)
    || Object.hasOwn(value, "namespaces") && !uniqueEntries(value.namespaces, namespacePin, (pin) => pin.schema)) return false;
  const { targetProvidedExtensions: roots, namespaces = [] } = value;
  const pins = roots.flatMap(({ members, companions = [] }) => [...members, ...companions]);
  const referenced = new Set([...roots, ...pins].map(({ schema }) => schema).filter((schema) => schema !== null && schema !== "public"));
  return roots.filter(({ versionPair }) => versionPair).length <= 1
    && uniqueEntries(pins, () => true, pinKey)
    && referenced.size === namespaces.length && namespaces.every(({ schema }) => referenced.has(schema))
    && roots.every(({ members, companions = [] }) => companions.every(({ dependsOn }) =>
      members.some((member) => JSON.stringify(pinKey(member)) === JSON.stringify(pinKey(dependsOn)))));
}

const noExtensions = { sha256: null, value: { version: 1, targetProvidedExtensions: [] } };
export const isRestoreIdentity = (value) => exactFields(value, ["systemIdentifier", "databaseOid", "databaseName"])
  && typeof value.systemIdentifier === "string" && /^[0-9]+$/u.test(value.systemIdentifier)
  && Number.isInteger(value.databaseOid) && value.databaseOid > 0 && value.databaseOid < 2 ** 32
  && identifier(value.databaseName);
const versionOne = (value, fields) => exactFields(value, ["version", ...fields]) && value.version === 1;

const RECORD_SHAPES = [
  (value) => versionOne(value, ["source", "plan", "definitionSha256", "databaseProperties", "authority", "globals"])
    && isRestoreIdentity(value.source) && object(value.plan) && digest(value.definitionSha256) && object(value.databaseProperties)
    && object(value.authority) && Array.isArray(value.globals) && value.globals.every((entry) => typeof entry === "string"),
  (value) => versionOne(value, ["captureId", "f0Sha256", "deltaSha256", "stability"])
    && typeof value.captureId === "string" && /^[a-f0-9-]{36}$/u.test(value.captureId)
    && digest(value.f0Sha256) && digest(value.deltaSha256) && object(value.stability),
  (value) => versionOne(value, ["f5Sha256", "target", "expected"])
    && digest(value.f5Sha256) && isRestoreIdentity(value.target) && object(value.expected),
];

function captureRecordCount({ captureDir, phase, deltaPath }) {
  let names;
  try {
    const stat = lstatSync(captureDir);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) throw new Error("private directory required");
    names = readdirSync(captureDir);
  } catch {
    throw new RestoreInputError("directory", "capture-dir");
  }
  if (!PHASE_RECORD_COUNTS.get(phase).includes(names.length) || !RECORD_NAMES.slice(0, names.length).every((name) => names.includes(name))) {
    throw new RestoreInputError("directory", "capture-dir");
  }
  if (phase === "preflight" && Boolean(deltaPath) !== (names.length === 2)) {
    throw new RestoreInputError("arguments", "temporary-source-grants");
  }
  return names.length;
}

export function readRestoreInputs(options) {
  const count = captureRecordCount(options);
  const roleMap = readDocument(options.roleMapPath, roleMapShape, "document", "role-map");
  const declarations = options.extensionDeclarationsPath
    ? readDocument(options.extensionDeclarationsPath, extensionDeclarationShape, "document", "target-extension-declarations")
    : noExtensions;
  const delta = options.deltaPath && readDocument(options.deltaPath, deltaShape, "document", "temporary-source-grants");
  const [f0, f5, restored] = RECORD_NAMES.slice(0, count).map((name, index) =>
    readDocument(join(options.captureDir, name), RECORD_SHAPES[index], "lineage", name, { privateRecord: true }));
  if (f5 && (f5.value.f0Sha256 !== f0.sha256 || f5.value.deltaSha256 !== delta?.sha256)) throw new RestoreInputError("lineage", "f5.json");
  if (restored && restored.value.f5Sha256 !== f5.sha256) throw new RestoreInputError("lineage", "restored.json");
  if (f0 && (f0.value.plan.extensionDeclarationsSha256 ?? null) !== declarations.sha256
    || restored && (restored.value.expected.extensionDeclarationsSha256 ?? null) !== declarations.sha256) {
    throw new RestoreInputError("lineage", "target-extension-declarations");
  }
  return { roleMap, delta, f0, f5, restored, declarations };
}

export function publishRestoreRecord(directory, name, value) {
  const pending = join(directory, `.pending-${randomUUID()}`);
  try {
    writeFileSync(pending, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600, flush: true });
    try {
      // link is atomic and refuses an existing completed record.
      linkSync(pending, join(directory, name));
    } finally {
      unlinkSync(pending);
    }
  } catch {
    throw new RestoreInputError("publication", name);
  }
}

const TLS_MODES = new Set(["disable", "require", "verify-ca", "verify-full"]);
const CONNECTION_FIELDS = ["PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PGSSLMODE"];

export function archiveEnvironment(environment) {
  return { PATH: environment.PATH ?? "/usr/bin:/bin", LC_ALL: "C" };
}

export function restoreConnectionEnvironment(environment, endpoint, { readOnly = true } = {}) {
  const prefix = endpoint === "source" ? "SOURCE" : "TARGET";
  const invalid = (field) => { throw new RestoreInputError(`${endpoint}_connection`, `${prefix}_${field}`); };
  const scoped = {};
  for (const field of CONNECTION_FIELDS) {
    const value = environment[`${prefix}_${field}`];
    if (typeof value !== "string" || !value || hasControlCharacters(value)) invalid(field);
    scoped[field] = value;
  }
  if (/[=,]|:\/\//u.test(scoped.PGHOST)) invalid("PGHOST");
  if (!/^\d{1,5}$/u.test(scoped.PGPORT) || Number(scoped.PGPORT) < 1 || Number(scoped.PGPORT) > 65535) invalid("PGPORT");
  if (/[=]|:\/\//u.test(scoped.PGDATABASE) || !identifier(scoped.PGDATABASE)) invalid("PGDATABASE");
  if (!identifier(scoped.PGUSER)) invalid("PGUSER");
  if (!TLS_MODES.has(scoped.PGSSLMODE)) invalid("PGSSLMODE");

  const password = environment[`${prefix}_PGPASSWORD`];
  const passfile = environment[`${prefix}_PGPASSFILE`];
  if ((password !== undefined) === (passfile !== undefined)) invalid("PGPASSWORD/PGPASSFILE");
  if (passfile !== undefined) {
    if (!literalPath(passfile)) invalid("PGPASSFILE");
    scoped.PGPASSFILE = passfile;
  } else {
    if (!password || password.includes(String.fromCharCode(0))) invalid("PGPASSWORD");
    scoped.PGPASSWORD = password;
  }
  const ca = environment[`${prefix}_PGSSLROOTCERT`];
  if (ca !== undefined) {
    if (!literalPath(ca)) invalid("PGSSLROOTCERT");
    scoped.PGSSLROOTCERT = ca;
  }
  if (scoped.PGSSLMODE.startsWith("verify-") && ca === undefined) invalid("PGSSLROOTCERT");
  const enforceReadOnly = endpoint === "source" || readOnly;
  return {
    ...archiveEnvironment(environment),
    ...scoped,
    PGGSSENCMODE: "disable",
    PGCLIENTENCODING: "UTF8",
    PGCONNECT_TIMEOUT: "10",
    PGTZ: "UTC",
    PGOPTIONS: `-c default_transaction_read_only=${enforceReadOnly ? "on" : "off"} -c row_security=off`,
  };
}

export const IDENTITY_SQL = `SELECT pg_catalog.json_build_object(
  'systemIdentifier', (SELECT system_identifier::text FROM pg_catalog.pg_control_system()),
  'databaseOid', d.oid::bigint,
  'databaseName', d.datname,
  'pgMajor', pg_catalog.current_setting('server_version_num')::integer / 10000,
  'readOnly', pg_catalog.current_setting('transaction_read_only') = 'on'
) FROM pg_catalog.pg_database AS d WHERE d.datname = pg_catalog.current_database();`;

export function assertDistinctRestoreClusters(source, target) {
  if (source.systemIdentifier === target.systemIdentifier) {
    throw new RestoreInputError("separation", "source and target");
  }
}
