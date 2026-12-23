import { createHash } from "node:crypto";
import { quoteIdent } from "./public-ci-managed-services.mjs";
import { sha256Bytes } from "./managed-restore-input.mjs";
import { identified, RestoreFailure } from "./managed-restore-pg.mjs";

export const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";
export const qualified = (schema, name) => quoteIdent(schema) + "." + quoteIdent(name);
const list = (items) => "ARRAY[" + items.map(literal).join(",") + "]::text[]";
const rowJson = (sql) => "SELECT pg_catalog.row_to_json(item)::text FROM (" + sql + ") item;";
export const canonical = (value) => JSON.stringify(value, (_key, item) => {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
  return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
});
export const equal = (left, right) => canonical(left) === canonical(right);
export const sortRows = (rows) => rows.map((row) => [canonical(row), row]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
export const hash = (value) => sha256Bytes(canonical(value));

export const SERIALIZATION_GUCS = [
  "SET LOCAL search_path = '';",
  "SET LOCAL timezone = 'UTC';",
  "SET LOCAL extra_float_digits = 3;",
  "SET LOCAL bytea_output = 'hex';",
  "SET LOCAL datestyle = 'ISO, MDY';",
  "SET LOCAL intervalstyle = 'postgres';",
  "SET LOCAL standard_conforming_strings = on;",
  "SET LOCAL row_security = off;",
].join("\n");

const DATABASE = `
  SELECT d.datname AS name, owner.rolname AS owner,
    pg_catalog.json_build_object('encoding',pg_catalog.pg_encoding_to_char(d.encoding),
      'datlocprovider',d.datlocprovider,'datcollate',d.datcollate,'datctype',d.datctype,
      'datlocale',d.datlocale,'daticurules',d.daticurules,'datcollversion',d.datcollversion,
      'actualcollversion',pg_catalog.pg_database_collation_actual_version(d.oid)) AS properties,
    pg_catalog.shobj_description(d.oid,'pg_database') AS comment,
    d.datacl IS NOT NULL AS explicit,
    (SELECT coalesce(json_agg(json_build_object('grantor',g.rolname,'grantee',e.rolname,
        'privilege',a.privilege_type,'grantOption',a.is_grantable)), '[]')
      FROM pg_catalog.aclexplode(coalesce(d.datacl,pg_catalog.acldefault('d',d.datdba))) a
      JOIN pg_catalog.pg_roles g ON g.oid=a.grantor LEFT JOIN pg_catalog.pg_roles e ON e.oid=a.grantee) AS acl
  FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles owner ON owner.oid=d.datdba
  WHERE d.datname=pg_catalog.current_database()`;

const ROLES = `
  SELECT rolname AS name, oid=10 AS bootstrap, rolsuper AS super, rolinherit AS inherit,
    rolcreaterole AS "createRole", rolcreatedb AS "createDb", rolcanlogin AS login,
    rolreplication AS replication, rolbypassrls AS bypass, rolconnlimit AS "connectionLimit",
    rolvaliduntil::text AS "validUntil", pg_catalog.shobj_description(oid,'pg_authid') AS comment
  FROM pg_catalog.pg_roles WHERE oid=10 OR oid>=16384`;

const MEMBERSHIPS = `
  SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor,
    a.admin_option AS admin,a.inherit_option AS inherit,a.set_option AS set
  FROM pg_catalog.pg_auth_members a JOIN pg_catalog.pg_roles r ON r.oid=a.roleid
    JOIN pg_catalog.pg_roles m ON m.oid=a.member JOIN pg_catalog.pg_roles g ON g.oid=a.grantor
  WHERE a.oid>=16384 OR r.oid>=16384 OR m.oid>=16384`;

const SETTINGS = `
  SELECT (s.setdatabase<>0) AS database, r.rolname AS role,
    pg_catalog.split_part(entry,'=',1) AS name,
    pg_catalog.substr(entry,pg_catalog.strpos(entry,'=')+1) AS value
  FROM pg_catalog.pg_db_role_setting s LEFT JOIN pg_catalog.pg_roles r ON r.oid=s.setrole
  CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) entry
  WHERE s.setdatabase=0 OR s.setdatabase=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())`;

const EXTENSIONS = `
  SELECT e.extname AS name, e.extversion AS version, n.nspname AS schema, r.rolname AS owner,
    e.extconfig IS NOT NULL AS config, e.oid::bigint AS oid, pg_catalog.obj_description(e.oid,'pg_extension') AS comment
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace
    JOIN pg_catalog.pg_roles r ON r.oid=e.extowner`;

const EVENT_TRIGGERS = `
  SELECT t.evtname AS name, r.rolname AS owner, t.evtevent AS event, t.evtenabled AS enabled,
    t.evttags AS tags, format('%I.%I(%s)', n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid)) AS routine,
    e.extname AS extension, pg_catalog.pg_get_functiondef(p.oid) AS "routineDefinition",
    p.prorettype='pg_catalog.event_trigger'::regtype AS "returnsEventTrigger", p.oid::bigint AS "handlerOid"
  FROM pg_catalog.pg_event_trigger t JOIN pg_catalog.pg_roles r ON r.oid=t.evtowner
    JOIN pg_catalog.pg_proc p ON p.oid=t.evtfoid JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    LEFT JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_event_trigger'::regclass
      AND d.objid=t.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e'
    LEFT JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid`;

// Predefined roles: catalogue names below the first user OID, except the bootstrap superuser.
const PREDEFINED_ROLES = "SELECT pg_catalog.to_json(rolname)::text FROM pg_catalog.pg_roles WHERE oid<16384 AND oid<>10 ORDER BY 1;";

// Every direct extension member with its namespace (null for objects without one).
const EXTENSION_MEMBERS = `
  SELECT e.extname AS extension, i.type, i.identity, i.schema
  FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
    CROSS JOIN LATERAL pg_catalog.pg_identify_object(d.classid,d.objid,d.objsubid) i
  WHERE d.refclassid='pg_catalog.pg_extension'::regclass AND d.refobjsubid=0 AND d.deptype='e'
  ORDER BY 1,2,3`;

const selector = (schemas) => `
  WITH selected AS (SELECT * FROM pg_catalog.pg_namespace WHERE nspname=ANY(${list(schemas)})),
  relations AS (SELECT c.*,n.nspname FROM pg_catalog.pg_class c JOIN selected n ON n.oid=c.relnamespace),
  routines AS (SELECT p.*,n.nspname FROM pg_catalog.pg_proc p JOIN selected n ON n.oid=p.pronamespace),
  types AS (SELECT t.*,n.nspname FROM pg_catalog.pg_type t JOIN selected n ON n.oid=t.typnamespace)`;

function objectInventory(schemas, declaredRoots) {
  return `${selector(schemas)}, objects AS (
    SELECT 'pg_catalog.pg_namespace'::regclass AS classid, n.oid, 0 AS subid, 'schema' AS kind,
      n.nspname AS schema, n.nspname AS name, '' AS signature, n.nspowner AS owner, n.nspacl AS acl,
      'n'::"char" AS acltype, NULL::jsonb AS definition FROM selected n
    UNION ALL
    SELECT 'pg_catalog.pg_class'::regclass,c.oid,0,c.relkind::text,c.nspname,c.relname,'',c.relowner,c.relacl,
      CASE WHEN c.relkind='S' THEN 's' ELSE 'r' END::"char",
      jsonb_build_object('rls',c.relrowsecurity,'force',c.relforcerowsecurity,'persistence',c.relpersistence,
        'replicaIdentity',c.relreplident,'options',c.reloptions,'populated',c.relispopulated,
        'am',(SELECT amname FROM pg_catalog.pg_am WHERE oid=c.relam),
        'partition',pg_catalog.pg_get_expr(c.relpartbound,c.oid),
        'partitionKey',pg_catalog.pg_get_partkeydef(c.oid),
        'parent',(SELECT jsonb_build_array(parent.nspname,parent.relname) FROM pg_catalog.pg_inherits i
          JOIN relations parent ON parent.oid=i.inhparent WHERE i.inhrelid=c.oid LIMIT 1),
        'definition',CASE WHEN c.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(c.oid)
          WHEN c.relkind IN ('i','I') THEN pg_catalog.pg_get_indexdef(c.oid) END,
        'sequence',(SELECT jsonb_build_object('type',pg_catalog.format_type(s.seqtypid,NULL),
          'start',s.seqstart::text,'increment',s.seqincrement::text,'min',s.seqmin::text,'max',s.seqmax::text,
          'cache',s.seqcache::text,'cycle',s.seqcycle) FROM pg_catalog.pg_sequence s WHERE s.seqrelid=c.oid),
        'ownedBy',(SELECT jsonb_build_array(parent.nspname,parent.relname,a.attname) FROM pg_catalog.pg_depend x
          JOIN relations parent ON parent.oid=x.refobjid JOIN pg_catalog.pg_attribute a ON a.attrelid=parent.oid
            AND a.attnum=x.refobjsubid
          WHERE c.relkind='S' AND x.classid='pg_catalog.pg_class'::regclass AND x.objid=c.oid
            AND x.refclassid='pg_catalog.pg_class'::regclass AND x.deptype IN ('a','i')),
        'identity',(SELECT jsonb_agg(jsonb_build_array(pg_catalog.pg_describe_object(x.refclassid,x.refobjid,x.refobjsubid),x.deptype)
          ORDER BY x.deptype, pg_catalog.pg_describe_object(x.refclassid,x.refobjid,x.refobjsubid))
          FROM pg_catalog.pg_depend x WHERE c.relkind='S' AND x.classid='pg_catalog.pg_class'::regclass
          AND x.objid=c.oid AND x.refclassid='pg_catalog.pg_class'::regclass AND x.deptype IN ('a','i')))
      FROM relations c
    UNION ALL
    SELECT 'pg_catalog.pg_class'::regclass,c.oid,a.attnum,'column',c.nspname,c.relname,a.attname,c.relowner,a.attacl,'c',
      jsonb_build_object('type',pg_catalog.format_type(a.atttypid,a.atttypmod),
        'position',row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum),'notNull',a.attnotnull,
        'identity',a.attidentity,'generated',a.attgenerated,'storage',a.attstorage,'compression',a.attcompression,
        'collation', CASE WHEN a.attcollation=0 THEN NULL ELSE a.attcollation::regcollation::text END,
        'default',pg_catalog.pg_get_expr(d.adbin,d.adrelid),'statistics',a.attstattarget,
        -- PostgreSQL 17.12 stores a version marker of its own on every column; it differs in each database.
        'options',(SELECT pg_catalog.array_agg(o.opt ORDER BY o.at) FROM pg_catalog.unnest(a.attoptions) WITH ORDINALITY o(opt,at)
          WHERE o.opt !~ '^pg_attver=[0-9]+$'))
        -- pg_dump writes a composite attribute's or table column's COLLATE only where it differs from its type's collation.
        || CASE WHEN c.relkind IN ('c','r','p') THEN jsonb_build_object('typeCollation',(SELECT CASE WHEN t.typcollation<>0
          THEN t.typcollation::regcollation::text END FROM pg_catalog.pg_type t WHERE t.oid=a.atttypid)) ELSE '{}'::jsonb END
      FROM relations c JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE c.relkind IN ('r','p','v','m','c') AND a.attnum>0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'pg_catalog.pg_proc'::regclass,p.oid,0,'routine',p.nspname,p.proname,pg_catalog.oidvectortypes(p.proargtypes),p.proowner,p.proacl,'f',
      jsonb_build_object('kind',p.prokind,'sql',CASE WHEN p.prokind<>'a' THEN pg_catalog.pg_get_functiondef(p.oid) END,
        'language',l.lanname,'settings',p.proconfig,'body',p.prosrc,'parsed',p.prosqlbody IS NOT NULL,
        'identityArguments',pg_catalog.pg_get_function_identity_arguments(p.oid),
        'arguments',pg_catalog.pg_get_function_arguments(p.oid))
      FROM routines p JOIN pg_catalog.pg_language l ON l.oid=p.prolang
    UNION ALL
    SELECT 'pg_catalog.pg_type'::regclass,t.oid,0,'type',t.nspname,t.typname,'',t.typowner,t.typacl,'T',
      jsonb_build_object('kind',t.typtype,'category',t.typcategory,'default',t.typdefault,'notNull',t.typnotnull,
        'base',CASE WHEN t.typbasetype<>0 THEN pg_catalog.format_type(t.typbasetype,t.typtypmod) END,
        'collation',CASE WHEN t.typcollation<>0 THEN t.typcollation::regcollation::text END,
        'labels',(SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid=t.oid))
      FROM types t
    UNION ALL
    SELECT 'pg_catalog.pg_constraint'::regclass,k.oid,0,'constraint',n.nspname,
      coalesce(c.relname,t.typname),k.conname,NULL,NULL,NULL,
      jsonb_build_object('sql',pg_catalog.pg_get_constraintdef(k.oid),'validated',k.convalidated,'type',k.contype)
      FROM pg_catalog.pg_constraint k JOIN selected n ON n.oid=k.connamespace
      LEFT JOIN relations c ON c.oid=k.conrelid LEFT JOIN types t ON t.oid=k.contypid
      WHERE c.oid IS NOT NULL OR t.oid IS NOT NULL
    UNION ALL
    SELECT 'pg_catalog.pg_trigger'::regclass,t.oid,0,'trigger',c.nspname,c.relname,t.tgname,NULL,NULL,NULL,
      jsonb_build_object('sql',pg_catalog.pg_get_triggerdef(t.oid),'enabled',t.tgenabled)
      FROM pg_catalog.pg_trigger t JOIN relations c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'pg_catalog.pg_policy'::regclass,p.oid,0,'policy',c.nspname,c.relname,p.polname,NULL,NULL,NULL,
      jsonb_build_object('command',p.polcmd,'permissive',p.polpermissive,'using',pg_catalog.pg_get_expr(p.polqual,c.oid),
        'check',pg_catalog.pg_get_expr(p.polwithcheck,c.oid))
      FROM pg_catalog.pg_policy p JOIN relations c ON c.oid=p.polrelid
    UNION ALL
    SELECT 'pg_catalog.pg_rewrite'::regclass,w.oid,0,'rule',c.nspname,c.relname,w.rulename,NULL,NULL,NULL,
      jsonb_build_object('sql',pg_catalog.pg_get_ruledef(w.oid),'enabled',w.ev_enabled)
      FROM pg_catalog.pg_rewrite w JOIN relations c ON c.oid=w.ev_class WHERE w.rulename<>'_RETURN'
  )
  SELECT o.classid::oid::bigint AS classid,o.oid::bigint AS oid,o.subid,
    jsonb_build_array(o.kind,o.schema,o.name,o.signature) AS key, r.rolname AS owner, o.definition,
    CASE WHEN o.subid>0 THEN pg_catalog.col_description(o.oid,o.subid)
      ELSE pg_catalog.obj_description(o.oid,o.classid::regclass::text::name) END AS comment,
    o.acl IS NOT NULL AS explicit, init.privtype AS "initialPrivilegeType",
    CASE WHEN o.acltype IS NOT NULL THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('grantor',g.rolname,'grantee',e.rolname,
        'privilege',a.privilege_type,'grantOption',a.is_grantable)), '[]')
      FROM pg_catalog.aclexplode(coalesce(init.initprivs,pg_catalog.acldefault(o.acltype,o.owner))) a
      JOIN pg_catalog.pg_roles g ON g.oid=a.grantor LEFT JOIN pg_catalog.pg_roles e ON e.oid=a.grantee) END AS "initialAcl",
    CASE WHEN o.acltype IS NOT NULL THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('grantor',g.rolname,'grantee',e.rolname,
        'privilege',a.privilege_type,'grantOption',a.is_grantable)), '[]')
      FROM pg_catalog.aclexplode(coalesce(o.acl,pg_catalog.acldefault(o.acltype,o.owner))) a
      JOIN pg_catalog.pg_roles g ON g.oid=a.grantor LEFT JOIN pg_catalog.pg_roles e ON e.oid=a.grantee) END AS acl,
    CASE WHEN o.kind='policy' THEN (SELECT jsonb_agg(pgr.rolname) FROM pg_catalog.pg_policy p
      CROSS JOIN LATERAL pg_catalog.unnest(p.polroles) pr(oid)
      LEFT JOIN pg_catalog.pg_roles pgr ON pgr.oid=pr.oid WHERE p.oid=o.oid) END AS subjects,
    (SELECT e.extname FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
      WHERE d.classid=o.classid AND d.objid=o.oid AND o.subid=0
        AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e') AS extension
  FROM objects o LEFT JOIN pg_catalog.pg_roles r ON r.oid=o.owner
  LEFT JOIN pg_catalog.pg_init_privs init ON init.classoid=o.classid AND init.objoid=o.oid AND init.objsubid=o.subid
  WHERE NOT (o.kind='type' AND o.acl IS NULL AND pg_catalog.obj_description(o.oid,'pg_type') IS NULL
    AND EXISTS (SELECT FROM types base WHERE base.typarray=o.oid AND base.typowner=o.owner
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
        WHERE d.classid='pg_catalog.pg_class'::regclass AND d.objid=base.typrelid
          AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' AND e.extname=ANY(${list(declaredRoots)}))))`;
}

function defaultAcl(schemas) {
  return `SELECT n.nspname AS schema,r.rolname AS owner,d.defaclobjtype AS kind,
    coalesce((SELECT jsonb_agg(jsonb_build_object('grantor',r.rolname,'grantee',e.rolname,
      'privilege',a.privilege_type,'grantOption',a.is_grantable))
      FROM pg_catalog.aclexplode(pg_catalog.acldefault(CASE WHEN d.defaclobjtype='S' THEN 's'::"char" ELSE d.defaclobjtype END,r.oid)) a
      LEFT JOIN pg_catalog.pg_roles e ON e.oid=a.grantee WHERE d.defaclnamespace=0),'[]') AS "initialAcl",
    coalesce((SELECT jsonb_agg(jsonb_build_object('grantor',g.rolname,'grantee',e.rolname,'privilege',a.privilege_type,'grantOption',a.is_grantable))
      FROM pg_catalog.aclexplode(d.defaclacl) a JOIN pg_catalog.pg_roles g ON g.oid=a.grantor
      LEFT JOIN pg_catalog.pg_roles e ON e.oid=a.grantee),'[]') AS acl
    FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_roles r ON r.oid=d.defaclrole
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid=d.defaclnamespace
    WHERE d.defaclnamespace=0 OR n.nspname=ANY(${list(schemas)})`;
}

const TIMEOUT_SETTING = /^(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|idle_session_timeout|transaction_timeout)$/u;
const SIMPLE_SETTING = new Map([
  ["work_mem", /^\d+(?:kB|MB|GB)?$/u],
  ["default_transaction_isolation", /^(?:read committed|repeatable read|serializable|read uncommitted)$/u],
  ["default_transaction_read_only", /^(?:on|off)$/u],
  ["timezone", /^[A-Za-z0-9_+/-]+$/u],
  ["TimeZone", /^[A-Za-z0-9_+/-]+$/u],
  ["search_path", /^(?:(?:[a-z_][a-z0-9_$]*|"\$user")(?:, ?|$))*$/u],
  ["log_statement", /^(?:none|ddl|mod|all)$/u],
  ["row_security", /^(?:on|off)$/u],
]);

// Names a setting row without its value: `role: name`, `role in database: name`
// or `database: name` for a database-wide row.
export const settingIdentity = ({ role, database, name }) =>
  (role === null ? "database" : role + (database ? " in database" : "")) + ": " + name;

// The value grammar of a setting name; unknown names have none.
export const settingValueAllowed = (name, value) => {
  const allowed = TIMEOUT_SETTING.test(name) ? /^\d+(?:ms|s|min|h|d)?$/u : SIMPLE_SETTING.get(name);
  return Boolean(allowed?.test(value)) && !(name === "search_path" && value.endsWith(","));
};

// Only rows that will be written are checked: admitSettings calls this after
// excluded roles' rows are discarded and provider rows are dropped or translated.
export function checkSettings(settings, ordinals = settings.map((_row, index) => index)) {
  for (const [index, entry] of settings.entries()) {
    if (!settingValueAllowed(entry.name, entry.value)) {
      throw new RestoreFailure("catalogue", identified("setting " + (ordinals[index] + 1), settingIdentity(entry)));
    }
  }
}

const KIND_LABELS = new Map([
  ["r", "table"], ["p", "table"], ["v", "view"], ["m", "materialized view"], ["S", "sequence"], ["i", "index"],
  ["I", "index"], ["c", "type"], ["f", "foreign table"], ["routine", "routine"], ["type", "type"],
]);

// A readable object label for refusals; `identified` drops it when a name falls outside the safe charset.
export function objectLabel([kind, schema, name, signature]) {
  if (kind === "schema") return "schema " + name;
  if (kind === "column") return "column " + schema + "." + name + "." + signature;
  if (kind === "routine") return "routine " + schema + "." + name + "(" + signature + ")";
  if (["constraint", "trigger", "policy", "rule"].includes(kind)) return kind + " " + signature + " on " + schema + "." + name;
  return (KIND_LABELS.get(kind) ?? kind) + " " + schema + "." + name;
}

// Operators review comments before capture. Refuse common secret carriers
// even when a value was inadvertently left in a comment. Only the class is
// named; the comment text never reaches a diagnostic.
const COMMENT_CLASSES = [
  ["url", /postgres(?:ql)?:\/\//iu],
  ["bearer", /bearer\s+/iu],
  ["pem", /-----BEGIN [^-]+KEY-----/iu],
  ["keyword", /(?:password|token|secret)\s*[:=]/iu],
];

export function inspectComment(text, reference, identity) {
  if (text === null) return;
  const match = COMMENT_CLASSES.find(([, pattern]) => pattern.test(text));
  if (match) throw new RestoreFailure("catalogue", identified(reference, identity) + " matches " + match[0]);
}

// Both lists are superuser-only. A side that cannot read both reports
// `readable: false`, and every dotted set_config name then refuses.
const LIBRARIES = `SELECT count(*)=2 AS readable, coalesce(pg_catalog.json_agg(setting ORDER BY name),'[]') AS names
  FROM pg_catalog.pg_settings WHERE name IN ('shared_preload_libraries','session_preload_libraries')`;

function preloadLibraries(row) {
  if (row?.readable !== true || !Array.isArray(row.names)) return { readable: false, names: [] };
  const names = row.names.flatMap((value) => String(value).split(","))
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1").split("/").at(-1).toLowerCase()).filter(Boolean);
  return { readable: true, names: [...new Set(names)].sort() };
}

export async function collectCatalogue(session, schemas, declaredRoots = []) {
  const database = await session.value(rowJson(DATABASE), "catalogue", "database");
  const roles = await session.rows(rowJson(ROLES), "catalogue", "roles");
  const memberships = await session.rows(rowJson(MEMBERSHIPS), "catalogue", "memberships");
  const settings = await session.rows(rowJson(SETTINGS), "catalogue", "settings");
  const extensions = await session.rows(rowJson(EXTENSIONS), "catalogue", "extensions");
  const eventTriggers = await session.rows(rowJson(EVENT_TRIGGERS), "catalogue", "event triggers");
  const objects = await session.rows(rowJson(objectInventory(schemas, declaredRoots)), "catalogue", "selected objects");
  const defaults = await session.rows(rowJson(defaultAcl(schemas)), "catalogue", "default ACLs");
  const libraries = preloadLibraries(await session.value(rowJson(LIBRARIES), "catalogue", "libraries"));
  const predefinedRoles = await session.rows(PREDEFINED_ROLES, "catalogue", "predefined roles");
  const extensionMembers = await session.rows(rowJson(EXTENSION_MEMBERS), "catalogue", "extension members");
  inspectComment(database.comment, "database comment");
  extensions.forEach((entry, index) => inspectComment(entry.comment, "extension comment " + (index + 1), entry.name));
  roles.forEach((role, index) => inspectComment(role.comment, "role comment " + (index + 1), role.name));
  objects.forEach((entry, index) => inspectComment(entry.comment, "object comment " + (index + 1), objectLabel(entry.key)));
  database.acl = sortRows(database.acl);
  for (const entry of [...objects, ...defaults]) {
    if (entry.acl) entry.acl = sortRows(entry.acl);
    if (entry.initialAcl && declaredRoots.length) entry.initialAcl = sortRows(entry.initialAcl);
    if (entry.subjects) entry.subjects = sortRows(entry.subjects);
  }
  return { database, roles, memberships, settings, extensions, eventTriggers, objects, defaults, libraries, predefinedRoles, extensionMembers };
}

const address = ({ classid, oid, subid }) => [classid, oid, subid];
const objectId = ({ type, identity }) => canonical([type, identity]);
const addressId = (row) => canonical(address(row));
const namespaceId = (name) => canonical(["schema", name, name, ""]);

export function extensionFailure(side, reference, field) {
  throw new RestoreFailure("extension", side + " " + reference + " " + field);
}

export function checkExtensionRoot(root, observed, side, reference) {
  const refuse = (field) => extensionFailure(side, reference, field);
  if (!observed || observed.name !== root.extname || observed.oid < 16384) refuse("root");
  if (observed.schema !== root.schema) refuse("schema");
  const version = side === "target" && root.versionPair ? root.versionPair.targetExtversion : root.extversion;
  if (observed.version !== version) refuse("version");
  if (observed.config) refuse("configuration relations");
}

export function extensionPairReceipts(declarations) {
  return declarations.targetProvidedExtensions.filter(({ versionPair }) => versionPair)
    .map(({ extname, schema, extversion, versionPair: { targetExtversion, ownerDecisionRef } }) =>
      "restore/extension-pair " + JSON.stringify({ extname, schema, sourceExtversion: extversion, targetExtversion, ownerDecisionRef }));
}

function extensionMembers(names) {
  return `WITH members AS (
    SELECT e.extname AS root,d.classid,d.objid AS oid,d.objsubid AS subid
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
    WHERE d.deptype='e' AND d.refclassid='pg_catalog.pg_extension'::regclass
      AND d.refobjsubid=0 AND e.extname=ANY(${list(names)})
  ), views AS (
    SELECT c.*,m.root FROM members m JOIN pg_catalog.pg_class c ON c.oid=m.oid
    WHERE m.classid='pg_catalog.pg_class'::regclass AND m.subid=0 AND c.relkind='v'
  ), attached AS (
    SELECT v.root,d.classid,d.objid AS oid,d.objsubid AS subid,v.oid AS view,d.deptype,
      d.deptype='i' AND d.refobjsubid=0 AND (w.oid IS NOT NULL OR t.oid IS NOT NULL) AS generated
    FROM views v JOIN pg_catalog.pg_depend d ON d.refobjid=v.oid
      AND d.refclassid='pg_catalog.pg_class'::regclass AND d.deptype IN ('a','i')
    LEFT JOIN pg_catalog.pg_rewrite w ON d.classid='pg_catalog.pg_rewrite'::regclass AND w.oid=d.objid
      AND w.ev_class=v.oid AND w.rulename='_RETURN' AND w.ev_type='1' AND w.ev_enabled='O' AND w.is_instead
    LEFT JOIN pg_catalog.pg_type t ON d.classid='pg_catalog.pg_type'::regclass AND t.oid=d.objid
      AND t.oid=v.reltype AND t.typrelid=v.oid AND t.typtype='c'
    UNION ALL
    SELECT v.root,d.classid,d.objid,d.objsubid,v.oid,d.deptype,
      d.refobjsubid=0 AND d.objid=t.typarray AND a.typelem=t.oid AND a.typtype='b'
    FROM views v JOIN pg_catalog.pg_type t ON t.oid=v.reltype
    JOIN pg_catalog.pg_depend d ON d.refobjid=t.oid AND d.refclassid='pg_catalog.pg_type'::regclass AND d.deptype='i'
    LEFT JOIN pg_catalog.pg_type a ON d.classid='pg_catalog.pg_type'::regclass AND a.oid=d.objid
  ), all_objects AS (
    SELECT m.*,NULL::oid AS view,NULL::"char" AS deptype,true AS generated,true AS "extensionMember" FROM members m
    WHERE NOT EXISTS (SELECT FROM attached a WHERE (a.root,a.classid,a.oid,a.subid)=(m.root,m.classid,m.oid,m.subid))
    UNION ALL
    SELECT a.*,EXISTS (SELECT FROM members m WHERE (m.root,m.classid,m.oid,m.subid)=(a.root,a.classid,a.oid,a.subid)) FROM attached a
  )
  SELECT o.root,o.classid::bigint,o.oid::bigint,o.subid,i.type,i.identity,i.schema,o.deptype AS "dependencyType",o.generated,o."extensionMember",
    EXISTS (SELECT FROM pg_catalog.pg_seclabel s WHERE s.classoid=o.classid AND s.objoid=o.oid) AS "securityLabels",
    CASE WHEN o.view IS NOT NULL THEN jsonb_build_object('type',v.type,'identity',v.identity) END AS "dependsOn",
    CASE WHEN t.oid IS NOT NULL THEN jsonb_build_object('name',t.evtname,'event',t.evtevent,'enabled',t.evtenabled,
      'tags',CASE WHEN t.evttags IS NULL THEN NULL ELSE ARRAY(SELECT tag FROM unnest(t.evttags) tag ORDER BY tag COLLATE "C") END,
      'handler',handler.identity,'handlerOid',t.evtfoid::bigint,'owner',pg_catalog.pg_get_userbyid(t.evtowner)) END AS trigger,
    CASE WHEN w.oid IS NOT NULL THEN pg_catalog.pg_get_ruledef(w.oid,false) END AS "ruleDefinition",
    CASE WHEN w.oid IS NOT NULL OR t.oid IS NOT NULL THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.obj_description(o.oid,o.classid::regclass::text::name),'UTF8')),'hex') END AS "commentSha256",
    p.prorettype='pg_catalog.event_trigger'::regtype AS "returnsEventTrigger",
    CASE WHEN p.oid IS NOT NULL THEN jsonb_build_array(
      p.prosupport::regproc::text,ARRAY(SELECT x::regtype::text FROM unnest(p.protrftypes) x),
      p.prorettype::regtype::text,p.proretset,p.provariadic::regtype::text) END AS "routineAttributes",
    CASE WHEN c.oid IS NOT NULL THEN jsonb_build_array(pg_catalog.pg_get_viewdef(c.oid,false),
      (SELECT jsonb_agg(jsonb_build_array(a.attname,a.atttypid::regtype::text,a.atttypmod,
        CASE WHEN a.attcollation<>0 THEN a.attcollation::regcollation::text END) ORDER BY a.attnum)
        FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0),
      ARRAY(SELECT x FROM unnest(c.reloptions) x ORDER BY x COLLATE "C")) END AS "viewDefinition",
    CASE WHEN c.oid IS NOT NULL THEN c.relpersistence<>'p' OR c.relhastriggers OR
      NOT EXISTS (SELECT FROM attached a WHERE a.view=c.oid AND a.classid='pg_catalog.pg_rewrite'::regclass AND a.generated) OR
      EXISTS (SELECT FROM pg_catalog.pg_attrdef WHERE adrelid=c.oid) OR
      EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid=c.oid AND attnum>0 AND
        (attisdropped OR atthasdef OR attidentity<>'' OR attgenerated<>'')) OR
      EXISTS (SELECT FROM pg_catalog.pg_rewrite WHERE ev_class=c.oid AND rulename<>'_RETURN') END AS "unsupportedView",
    (SELECT jsonb_agg(jsonb_build_array(d.deptype,d.refobjsubid,r.type,r.identity,r.schema)
        ORDER BY d.deptype,d.refobjsubid,r.type COLLATE "C",r.identity COLLATE "C")
      FROM pg_catalog.pg_depend d CROSS JOIN LATERAL pg_catalog.pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) r
      WHERE d.classid=o.classid AND d.objid=o.oid AND d.objsubid=o.subid) AS dependencies
  FROM all_objects o
  CROSS JOIN LATERAL pg_catalog.pg_identify_object(o.classid,o.oid,o.subid) i
  LEFT JOIN LATERAL pg_catalog.pg_identify_object('pg_catalog.pg_class'::regclass,o.view,0) v ON o.view IS NOT NULL
  LEFT JOIN pg_catalog.pg_proc p ON o.classid='pg_catalog.pg_proc'::regclass AND p.oid=o.oid
  LEFT JOIN pg_catalog.pg_event_trigger t ON o.classid='pg_catalog.pg_event_trigger'::regclass AND t.oid=o.oid
  LEFT JOIN pg_catalog.pg_rewrite w ON o.classid='pg_catalog.pg_rewrite'::regclass AND w.oid=o.oid
  LEFT JOIN LATERAL pg_catalog.pg_identify_object('pg_catalog.pg_proc'::regclass,t.evtfoid,0) handler ON t.oid IS NOT NULL
  LEFT JOIN views c ON o.classid='pg_catalog.pg_class'::regclass AND c.oid=o.oid`;
}

export function checkExtensionInventory(root, rows, objects, side, reference) {
  const entries = [];
  const memberAddresses = new Map(rows.filter(({ dependsOn }) => !dependsOn).map((row) => [objectId(row), row]));
  const used = new Set();
  for (const [kind, pins] of [["member", root.members], ["companion", root.companions ?? []]]) {
    for (const [index, pin] of pins.entries()) {
      const ref = reference + " " + kind + " " + (index + 1);
      const refuse = (field) => extensionFailure(side, ref, field);
      const matches = rows.filter((row) => objectId(row) === objectId(pin));
      const row = matches[0];
      if (matches.length !== 1 || row.subid !== 0 || row.oid < 16384 || Boolean(row.dependsOn) !== (kind === "companion")) refuse("identity");
      if (row.schema !== pin.schema) refuse("namespace");
      if (kind === "companion") {
        if (!row.generated || !equal(row.dependsOn, pin.dependsOn) || row.dependencyType !== pin.dependencyType) refuse("dependency");
        if (row.extensionMember !== (pin.extensionMember ?? false)
          || (row.dependencies ?? []).filter(([type]) => type === "e").length !== Number(row.extensionMember)) refuse("membership");
      } else if (!["function", "procedure", "view", "event trigger"].includes(pin.type)) refuse("unsupported member kind");
      // A label provider's access control is outside the catalogue comparison.
      if (row.securityLabels) refuse("security labels");
      if (row.unsupportedView) refuse("attached view structure");
      const object = objects.get(addressId(row));
      if (row.trigger) {
        for (const field of ["name", "event", "enabled", "tags", "handler"]) {
          if (!equal(pin[field], row.trigger[field])) refuse(field);
        }
        const handler = memberAddresses.get(objectId({ type: "function", identity: pin.handler }));
        if (!handler?.returnsEventTrigger || handler.oid !== row.trigger.handlerOid) refuse("handler membership");
      } else if (pin.type !== "rule" && !object) refuse("catalogue projection");
      const owner = row.trigger?.owner ?? object?.owner ?? null;
      if (Boolean(owner) !== Object.hasOwn(pin, "targetOwner") || side === "target" && owner !== (pin.targetOwner ?? null)) refuse("owner");
      if (pin.definitionSha256) {
        const fingerprint = row.viewDefinition ? hash(row.viewDefinition) : sha256Bytes(object.definition.sql);
        if (fingerprint !== pin.definitionSha256) refuse("definition");
      }
      const shape = hash([row.dependencies, row.routineAttributes, row.ruleDefinition, row.commentSha256, object?.definition ?? null]);
      entries.push({ address: address(row), kind, ref, owner, targetOwner: pin.targetOwner ?? null, shape,
        ...(row.trigger ? { triggerName: row.trigger.name } : {}) });
      used.add(addressId(row));
    }
  }
  if (used.size !== rows.length) extensionFailure(side, reference, "extra member or companion");
  return entries;
}

export async function inspectDeclaredExtensions(session, catalogue, declarations, side) {
  const { targetProvidedExtensions: roots, namespaces = [] } = declarations;
  if (!roots.length) return null;
  const addresses = [];
  const keys = new Map();
  const entries = [];
  const objects = new Map(catalogue.objects.map((object) => [addressId(object), object]));
  if (objects.size !== catalogue.objects.length) extensionFailure(side, "declaration", "ambiguous catalogue projection");
  const names = roots.map(({ extname }) => extname);
  const rootsMetadata = await session.rows(rowJson(`SELECT e.extname AS name, e.extrelocatable AS relocatable,
    'pg_catalog.pg_extension'::regclass::oid::bigint AS classid,
    e.extcondition IS NOT NULL AS "configCondition",
    (SELECT jsonb_agg(r.extname ORDER BY r.extname COLLATE "C")
     FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension r ON r.oid=d.refobjid
     WHERE d.classid='pg_catalog.pg_extension'::regclass AND d.objid=e.oid
       AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='n') AS dependencies
    FROM pg_catalog.pg_extension e WHERE e.extname=ANY(${list(names)})`), "extension", side + " root catalogue");
  const rows = await session.rows(rowJson(extensionMembers(names)), "extension", side + " membership catalogue");
  for (const [index, root] of roots.entries()) {
    const ref = "extension " + (index + 1);
    const observed = catalogue.extensions.find(({ name }) => name === root.extname);
    checkExtensionRoot(root, observed, side, ref);
    if (side === "target" && observed.owner !== root.targetOwner) extensionFailure(side, ref, "owner");
    const metadata = rootsMetadata.find(({ name }) => name === root.extname);
    if (!metadata) extensionFailure(side, ref, "catalogue projection");
    if (metadata.configCondition) extensionFailure(side, ref, "configuration relations");
    if (metadata.dependencies?.some((name) => name !== "plpgsql" && !names.includes(name))) extensionFailure(side, ref, "dependency");
    const memberEntries = checkExtensionInventory(root, rows.filter(({ root: name }) => name === root.extname), objects, side, ref);
    entries.push({ address: [metadata.classid, observed.oid, 0], kind: "root", name: root.extname, ref, owner: observed.owner, targetOwner: root.targetOwner,
      shape: hash(metadata) });
    entries.push(...memberEntries);
    for (const entry of memberEntries) {
      const row = objects.get(canonical(entry.address));
      if (row) keys.set(canonical(row.key), entry.ref);
      if (row?.key[0] === "v") {
        for (const { key } of catalogue.objects) {
          if (key[0] === "column" && key[1] === row.key[1] && key[2] === row.key[2]) keys.set(canonical(key), entry.ref);
        }
      }
    }
  }
  for (const [index, pin] of namespaces.entries()) {
    const ref = "namespace " + (index + 1);
    const schema = catalogue.objects.find(({ key }) => canonical(key) === namespaceId(pin.schema));
    if (!schema || schema.oid < 16384 || schema.extension) extensionFailure(side, ref, "identity");
    if (side === "target" && schema.owner !== pin.targetOwner) extensionFailure(side, ref, "owner");
    // A label provider's access control is outside the catalogue comparison.
    if (await session.value(`SELECT pg_catalog.to_json(EXISTS (SELECT FROM pg_catalog.pg_seclabel
      WHERE classoid='pg_catalog.pg_namespace'::regclass AND objoid=${Number(schema.oid)}))::text;`, "extension", side + " namespace labels")) {
      extensionFailure(side, ref, "security labels");
    }
    entries.push({ address: address(schema), kind: "namespace", name: pin.schema, ref, owner: schema.owner, targetOwner: pin.targetOwner });
  }
  for (const entry of entries) addresses.push(entry.address);
  if (new Set(addresses.map(canonical)).size !== addresses.length) extensionFailure(side, "declaration", "ambiguous addresses");
  return { entries, addresses, keys };
}

export async function inspectSelection(session, schemas, extensions, declaredRoots = []) {
  const crossing = await session.value(`SELECT pg_catalog.to_json(EXISTS (
    SELECT FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid=i.inhparent
      JOIN pg_catalog.pg_class c ON c.oid=i.inhrelid JOIN pg_catalog.pg_namespace pn ON pn.oid=p.relnamespace
      JOIN pg_catalog.pg_namespace cn ON cn.oid=c.relnamespace
      WHERE (pn.nspname=ANY(${list(schemas)}) OR cn.nspname=ANY(${list(schemas)}))
        AND (NOT (pn.nspname=ANY(${list(schemas)}) AND cn.nspname=ANY(${list(schemas)}))
          OR NOT c.relispartition OR i.inhdetachpending)
    ))::text;`);
  if (crossing) throw new RestoreFailure("selection", "inheritance");
  const dependency = await session.value(`${selector(schemas)},
    owned AS (
      SELECT 'pg_catalog.pg_namespace'::regclass AS cid,oid FROM selected
      UNION ALL SELECT 'pg_catalog.pg_class'::regclass,oid FROM relations
      UNION ALL SELECT 'pg_catalog.pg_proc'::regclass,oid FROM routines
      UNION ALL SELECT 'pg_catalog.pg_type'::regclass,oid FROM types
      UNION ALL SELECT 'pg_catalog.pg_attrdef'::regclass,d.oid FROM pg_catalog.pg_attrdef d JOIN relations c ON c.oid=d.adrelid
      UNION ALL SELECT 'pg_catalog.pg_constraint'::regclass,k.oid FROM pg_catalog.pg_constraint k JOIN selected n ON n.oid=k.connamespace
      UNION ALL SELECT 'pg_catalog.pg_rewrite'::regclass,w.oid FROM pg_catalog.pg_rewrite w JOIN relations c ON c.oid=w.ev_class
      UNION ALL SELECT 'pg_catalog.pg_trigger'::regclass,t.oid FROM pg_catalog.pg_trigger t JOIN relations c ON c.oid=t.tgrelid
      UNION ALL SELECT 'pg_catalog.pg_policy'::regclass,p.oid FROM pg_catalog.pg_policy p JOIN relations c ON c.oid=p.polrelid
    ), extension_objects AS (
      SELECT d.classid,d.objid,e.extname FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
      WHERE d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e'
    )
    SELECT pg_catalog.to_json(EXISTS (
      SELECT FROM pg_catalog.pg_depend d JOIN owned o ON o.cid=d.classid AND o.oid=d.objid
      LEFT JOIN extension_objects self ON self.classid=o.cid AND self.objid=o.oid
      LEFT JOIN extension_objects dep ON dep.classid=d.refclassid AND dep.objid=d.refobjid
      LEFT JOIN owned other ON other.cid=d.refclassid AND other.oid=d.refobjid
      WHERE (self.extname IS NULL OR self.extname=ANY(${list(declaredRoots)})) AND (
        dep.extname=ANY(${list(extensions)}) OR
        (d.refobjid>=16384 AND other.oid IS NULL AND coalesce(dep.extname,'')<>'pg_trgm'
          AND NOT (d.refclassid='pg_catalog.pg_extension'::regclass AND EXISTS (
            SELECT FROM pg_catalog.pg_extension e WHERE e.oid=d.refobjid AND e.extname=ANY(${list(declaredRoots)}))))
      )
    ))::text;`);
  if (dependency) throw new RestoreFailure("dependency", "catalogue dependency");
}

export function evidence(catalogue) {
  const { database, roles, memberships, settings, objects, defaults, extensions, eventTriggers } = catalogue;
  const authority = {
    database: { owner: database.owner, comment: database.comment, explicit: database.explicit, acl: database.acl },
    roles: sortRows(roles), memberships: sortRows(memberships), settings: sortRows(settings),
    objects: sortRows(objects.map(({ key, owner, explicit, acl, subjects, extension }) => ({ key, owner, explicit, acl, subjects, extension }))),
    defaults: sortRows(defaults.map(({ initialAcl: _initialAcl, ...entry }) => entry)),
  };
  const definitionSha256 = hash({
    objects: sortRows(objects.map(({ key, definition, comment, extension }) => ({ key, definition, comment, extension }))),
    extensions: sortRows(extensions.map(({ oid: _oid, owner: _owner, ...definition }) => definition)),
    // Handler facts classify provider-side routines; they are not definitions.
    eventTriggers: sortRows(eventTriggers.map(({ returnsEventTrigger: _returns, handlerOid: _oid, ...row }) => row)),
  });
  return { authority, definitionSha256 };
}

export async function readCounters(session, schemas) {
  const epoch = await session.value(rowJson(`SELECT pg_catalog.pg_postmaster_start_time()::text AS start,
    (SELECT stats_reset::text FROM pg_catalog.pg_stat_database WHERE datname=current_database()) AS reset,
    pg_catalog.current_setting('track_counts')='on' AS tracking`));
  if (!epoch.tracking) throw new RestoreFailure("stability", "write counter collection");
  const relations = await session.rows(rowJson(`SELECT schemaname AS schema,relname AS name,
    n_tup_ins::text AS inserted,n_tup_upd::text AS updated,n_tup_del::text AS deleted
    FROM pg_catalog.pg_stat_all_tables WHERE schemaname=ANY(${list(schemas)})`));
  return { epoch, relations: sortRows(relations) };
}

export async function readData(session, objects, { asOwner = false, admin } = {}) {
  const tables = [];
  const sequences = [];
  const relations = sortRows(objects.filter(({ key: [kind] }) => ["r", "p", "m", "S"].includes(kind)));
  for (const [ordinal, relation] of relations.entries()) {
    const { key: [kind, schema, name], owner, definition } = relation;
    const ref = qualified(schema, name);
    if (asOwner) {
      await session.command("SAVEPOINT restore_read;", "parity");
      if (owner !== admin) await session.command("SET LOCAL ROLE " + quoteIdent(owner) + ";", "parity");
      if (definition.force) await session.command("ALTER TABLE ONLY " + ref + " NO FORCE ROW LEVEL SECURITY;", "parity");
    }
    const check = asOwner ? "parity" : "stability";
    if (kind === "S") {
      const current = await session.value(rowJson("SELECT last_value::text AS value, is_called AS called FROM " + ref), check);
      sequences.push({ schema, name, ...current });
    } else {
      const digest = createHash("sha256");
      let count = 0n;
      if (definition.populated && kind !== "p") {
        await session.command(`SELECT row_hash FROM (
          SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(ROW(x.*)::text,'UTF8')),'hex') AS row_hash
          FROM ONLY ${ref} x) rows ORDER BY row_hash COLLATE "C";`, check, (line) => {
          if (!/^[a-f0-9]{64}$/u.test(line)) throw new RestoreFailure(check, "relation " + (ordinal + 1));
          digest.update(line, "ascii");
          count += 1n;
        });
      }
      tables.push({ schema, name, kind, populated: definition.populated, count: String(count), sha256: digest.digest("hex") });
    }
    if (asOwner) await session.command("ROLLBACK TO SAVEPOINT restore_read; RELEASE SAVEPOINT restore_read;", "parity");
  }
  return { tables: sortRows(tables), sequences: sortRows(sequences) };
}

const PRIVILEGES_TABLE = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
export const PRIVILEGES = new Map([
  ["database", ["CONNECT", "CREATE", "TEMPORARY"]],
  ["schema", ["CREATE", "USAGE"]],
  ["table", PRIVILEGES_TABLE],
  ["column", ["SELECT", "INSERT", "UPDATE", "REFERENCES"]],
  ["sequence", ["SELECT", "UPDATE", "USAGE"]],
  ["function", ["EXECUTE"]],
  ["type", ["USAGE"]],
]);

function privilegeFamily(kind) {
  if (["r", "p", "m", "v"].includes(kind)) return "table";
  if (kind === "S") return "sequence";
  if (kind === "routine") return "function";
  return PRIVILEGES.has(kind) ? kind : null;
}

// The ACL PostgreSQL's acldefault() gives an object of this catalogue kind,
// in the aclexplode row form the catalogue reads. Column ACLs default to none.
const DEFAULT_GRANTS = new Map([
  ["table", [PRIVILEGES_TABLE, []]], ["sequence", [["SELECT", "UPDATE", "USAGE"], []]],
  ["function", [["EXECUTE"], ["EXECUTE"]]], ["type", [["USAGE"], ["USAGE"]]], ["schema", [["CREATE", "USAGE"], []]],
  ["database", [["CREATE", "TEMPORARY", "CONNECT"], ["TEMPORARY", "CONNECT"]]], ["column", [[], []]],
]);
const DEFAULT_ACL_KINDS = new Map([["r", "table"], ["S", "sequence"], ["f", "function"], ["T", "type"], ["n", "schema"]]);

export function aclDefault(kind, owner) {
  const family = kind === "database" ? kind : DEFAULT_ACL_KINDS.get(kind) ?? privilegeFamily(kind);
  const [own, open] = DEFAULT_GRANTS.get(family) ?? [[], []];
  return sortRows([
    ...own.map((privilege) => ({ grantor: owner, grantee: owner, privilege, grantOption: false })),
    ...open.map((privilege) => ({ grantor: owner, grantee: null, privilege, grantOption: false })),
  ]);
}

// A trigram member owned by the bootstrap role whose ACL is its default plus
// exactly one entry: the database owner's EXECUTE WITH GRANT OPTION, granted
// by the bootstrap role, as the hosted provider installs it (G1C-37).
export function trigramGrantOption({ key, owner, explicit, acl, extension }, { bootstrapRole, databaseOwner }) {
  return extension === "pg_trgm" && key[0] === "routine" && owner === bootstrapRole && explicit === true
    && equal(sortRows(acl ?? []), sortRows([...aclDefault("routine", bootstrapRole),
      { grantor: bootstrapRole, grantee: databaseOwner, privilege: "EXECUTE", grantOption: true }]));
}

export async function effectivePrivileges(session, objects, orderedRoles) {
  return (await effectiveAuthority(session, objects, orderedRoles)).digest;
}

// Translated schema keys (G1C-19) are omitted from the digest; their cells are
// returned per principal (null for PUBLIC) in the same privilege order.
// On Cloud SQL the administrator owns the trigram members (G1C-39) and the
// members of a declared extension bound to it (G1C-36), so a retained role
// mapped to it, or inheriting it, holds owner rights there that the source
// bootstrap held. Their owner and ACL (and a declared member's definition) are
// compared exactly; the effective digest leaves them out at both endpoints (G1C-40).
export function effectiveObjects(objects, cloud, adminExtensions = []) {
  return cloud ? objects.filter(({ extension }) => extension !== "pg_trgm" && !adminExtensions.includes(extension)) : objects;
}

export async function effectiveAuthority(session, objects, orderedRoles, translatedKeys = new Set()) {
  const translatedRows = sortRows(objects.filter(({ key }) => translatedKeys.has(canonical(key))).map(({ key, oid }) => ({ key, oid })));
  const checks = sortRows(objects.filter(({ key }) => !translatedKeys.has(canonical(key))).map(({ key, oid, subid }) => ({ key, oid, subid })))
    .map(({ key, oid, subid }) => ({ family: privilegeFamily(key[0]), oid, subid }))
    .filter(({ family }) => family !== null);
  // Catalogue OIDs are query operands. They are never emitted in the digest,
  // which uses the same semantic object and principal order at each endpoint.
  const digest = createHash("sha256");
  const capture = (line) => {
    if (!/^[01]+$/u.test(line)) throw new RestoreFailure("parity", "effective privilege result");
    digest.update(line + "\n", "ascii");
  };
  if (!orderedRoles.length) throw new RestoreFailure("parity", "effective principal inventory");
  const roles = `roles AS (SELECT r.oid, supplied.ordinality FROM pg_catalog.unnest(${list(orderedRoles)}) WITH ORDINALITY supplied(name,ordinality)
    JOIN pg_catalog.pg_roles r ON r.rolname=supplied.name)`;
  const roleCheck = await session.value(`WITH ${roles} SELECT pg_catalog.to_json(count(*))::text FROM roles;`, "parity", "effective principals");
  if (roleCheck !== orderedRoles.length) throw new RestoreFailure("parity", "effective principal inventory");
  await session.command(`WITH ${roles}
    SELECT pg_catalog.pg_has_role(a.oid,b.oid,'USAGE')::integer::text
      || pg_catalog.pg_has_role(a.oid,b.oid,'SET')::integer::text
    FROM roles a CROSS JOIN roles b ORDER BY a.ordinality,b.ordinality;`, "parity", capture, "effective role paths");
  for (const [family, privileges] of PRIVILEGES) {
    const entries = checks.filter((entry) => entry.family === family);
    if (family !== "database" && !entries.length) continue;
    const variants = privileges.flatMap((name) => [name, name + " WITH GRANT OPTION"]);
    const selected = family === "database" ? "objects AS (SELECT oid,0 AS subid,1 AS ordinal FROM pg_catalog.pg_database WHERE datname=current_database())"
      : "objects(oid,subid,ordinal) AS (VALUES " + entries.map(({ oid, subid }, index) => {
        if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(subid) || subid < 0) throw new RestoreFailure("catalogue", "object ordinal");
        return `(${oid}::oid,${subid}::smallint,${index})`;
      }).join(",") + ")";
    const column = family === "column" ? "o.subid," : "";
    await session.command(`WITH ${roles}, principals AS (SELECT * FROM roles UNION ALL SELECT 0::oid,0), ${selected}, privileges AS (
      SELECT * FROM pg_catalog.unnest(${list(variants)}) WITH ORDINALITY p(name,ord)
    ) SELECT pg_catalog.has_${family}_privilege(r.oid,o.oid,${column}p.name)::integer::text
      FROM principals r CROSS JOIN objects o CROSS JOIN privileges p
      ORDER BY r.ordinality,o.ordinal,p.ord;`, "parity", capture, "effective " + family);
  }
  const translated = [];
  if (translatedRows.length) {
    const variants = PRIVILEGES.get("schema").flatMap((name) => [name, name + " WITH GRANT OPTION"]);
    if (translatedRows.some(({ oid }) => !Number.isInteger(oid) || oid <= 0)) throw new RestoreFailure("catalogue", "object ordinal");
    const rows = [];
    await session.command(`WITH ${roles}, principals AS (SELECT * FROM roles UNION ALL SELECT 0::oid,${orderedRoles.length + 1}),
      objects(oid,ordinal) AS (VALUES ${translatedRows.map(({ oid }, index) => `(${oid}::oid,${index})`).join(",")}),
      privileges AS (SELECT * FROM pg_catalog.unnest(${list(variants)}) WITH ORDINALITY p(name,ord))
      SELECT pg_catalog.string_agg(pg_catalog.has_schema_privilege(r.oid,o.oid,p.name)::integer::text,'' ORDER BY p.ord)
      FROM principals r CROSS JOIN objects o CROSS JOIN privileges p
      GROUP BY o.ordinal,r.ordinality ORDER BY o.ordinal,r.ordinality;`, "parity", (line) => {
      if (!/^[01]+$/u.test(line)) throw new RestoreFailure("parity", "effective privilege result");
      rows.push(line);
    }, "effective translated schema");
    const principals = [...orderedRoles, null];
    if (rows.length !== translatedRows.length * principals.length) throw new RestoreFailure("parity", "effective privilege result");
    translatedRows.forEach(({ key }, index) => translated.push({
      key, cells: principals.map((principal, at) => [principal, rows[index * principals.length + at]]),
    }));
  }
  return { digest: digest.digest("hex"), translated };
}
