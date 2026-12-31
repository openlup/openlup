import { installationFinding, isInstallationRefusal, refusal, up } from '../shared/refusals.ts';
export { briefGuidance, buildGuidance, buildRefusal, installationFinding, isInstallationRefusal, packBuildFilename, refusal,
  rulesRecheck, up } from '../shared/refusals.ts';

const upJson = 'Run `./lifecycle up --json`';
const prerequisite = ' after correcting the failed prerequisite.';
export const infrastructure = {
  cause: 'The starter did not receive a verified result from the installation boundary.',
  fix: "Check image dependencies, rules-file access, database reachability, TLS and driver initialization, installer login and grants, and the complete qualified migration set. Use the starter's default transaction isolation. For a receipt integrity failure, verify the installed package and schema pair before replaying the same declaration.",
  recheck: upJson + prerequisite,
};

// The migration runner's final check. Its message carries no database content.
const inventoryMismatch = /\bobject inventory SHA-256 mismatch\b/u;
// Strict allowlist for safe snake_case qualified-admin admission codes (never echoes raw text or URLs).
const qualifiedRefusal = /^qualified(?:-admin)? PostgreSQL(?: installation)? refused: ([a-z0-9_]+)(?::|\.|$)/u;
const profileRefusalCodes = new Set([
  'bootstrap_login_not_superuser', 'unexpected_control_plane_roles',
  'invalid_control_plane_declaration', 'unexpected_role_memberships',
  'control_plane_root_undeclared', 'control_plane_role_missing',
  'control_plane_bootstrap_flags_differ', 'control_plane_grantor_undeclared',
  'control_plane_membership_missing', 'protected_membership_graph_differs',
  'canonical_default_privileges_required', 'outside_role_has_host_authority',
]);
const roleRefusalPrefixes = ['restore_login_', 'checkout_owner_', 'migration_login_', 'runtime_login_'] as const;
const roleRefusalCodes = new Set([
  'admin_role_flags_differ', 'role_flags_differ_from_qualified_profile',
  'required_role_missing', 'principal_alias_not_permitted', 'actual_login_or_owner_mismatch',
]);
const tlsErrorCodes = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const reachabilityErrorCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT']);
const authErrorCodes = new Set(['28P01', '28000']);

function readErrorCode(error: unknown): string | undefined {
  for (const candidate of [error, error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined]) {
    if (candidate && typeof candidate === 'object' && 'code' in candidate && typeof candidate.code === 'string') return candidate.code;
  }
  return undefined;
}

function qualifiedAdmissionFix(code: string): string {
  if (code === 'public_schema_owner_required') {
    return 'Transfer SCHEMA public ownership to pg_database_owner as the provider database owner before transferring database ownership (ALTER SCHEMA public OWNER TO pg_database_owner; then ALTER DATABASE <database_name> OWNER TO <migration_login>;), as shown in deploy/render/README.md, so the migration login has CREATE on SCHEMA public.';
  }
  if (profileRefusalCodes.has(code)) {
    return 'Pass --target render (or set OPENLUP_INSTALL_TARGET=render) for Render Managed PostgreSQL 16, set --bootstrap-login / OPENLUP_BOOTSTRAP_ROLE to the provider-provisioned database owner role, or declare provider control-plane roles with --trusted-control-plane / OPENLUP_TRUSTED_CONTROL_PLANE.';
  }
  if (roleRefusalCodes.has(code) || roleRefusalPrefixes.some(prefix => code.startsWith(prefix))) {
    return 'Verify the flags, ownership, and memberships for the corresponding database role against the deployment guide before retrying.';
  }
  return 'Verify the qualified-admin role flags, memberships, and target profile against the deployment guide before retrying.';
}

export function installationFailure(error: unknown, path = '', phase?: 'publish' | 'launch') {
  if (isInstallationRefusal(error)) return error;
  if (error instanceof Error && inventoryMismatch.test(error.message)) return refusal('starter_installation_failed', path || '/database',
    'The database objects or permissions do not match the installed @openlup/platform migrations.',
    'An object, owner or permission was changed outside the migrations, or the database was restored from a dump by a different login.',
    'If you restored this database, follow “Back up and restore the database” in node_modules/@openlup/core/docs/guide/upgrade/database-migrations.md. Otherwise undo the change. Your data was not changed by this check.',
    up.slice(0, -1) + ' after correcting the database.', error);
  const qualifiedCode = error instanceof Error ? qualifiedRefusal.exec(error.message)?.[1] : undefined;
  if (qualifiedCode) return refusal('starter_installation_failed', path || '/database',
    `The external PostgreSQL database failed qualified installation admission (${qualifiedCode}).`,
    'The qualified-admin migration runner refused the database roles, privileges, or cluster profile before applying migrations.',
    qualifiedAdmissionFix(qualifiedCode),
    'Repeat `./lifecycle install` after correcting the database configuration.', error);
  const pgCode = readErrorCode(error);
  if (pgCode && tlsErrorCodes.has(pgCode)) return refusal('starter_installation_failed', path || '/database',
    `The PostgreSQL TLS certificate could not be verified (${pgCode}).`,
    'PostgreSQL TLS verification failed before installation could continue.',
    'Verify the database CA certificate or configure the host TLS query parameters (for example ?uselibpqcompat=true&sslmode=require on Render internal PostgreSQL).',
    'Repeat `./lifecycle install` after updating the database URL.', error);
  if (pgCode && reachabilityErrorCodes.has(pgCode)) return refusal('starter_installation_failed', path || '/database',
    `The PostgreSQL server could not be reached (${pgCode}).`,
    'The installer could not connect to the configured PostgreSQL host.',
    'Verify the host, port, private-network reachability, and that PostgreSQL 16 is running.',
    'Repeat `./lifecycle install` after restoring connectivity.', error);
  if (pgCode && authErrorCodes.has(pgCode)) return refusal('starter_installation_failed', path || '/database',
    `PostgreSQL rejected the installer credentials (${pgCode}).`,
    'PostgreSQL authentication failed for the configured installer connection string.',
    'Verify the username, password, and pg_hba/TLS parameters in OPENLUP_INSTALL_DATABASE_URL or --database-url.',
    'Repeat `./lifecycle install` after fixing credentials.', error);
  if (pgCode === '3D000') return refusal('starter_installation_failed', path || '/database',
    'The target PostgreSQL database does not exist (3D000).',
    'The database named in the installer connection string was not found on the PostgreSQL server.',
    'Create the target PostgreSQL 16 database or correct the database name in OPENLUP_INSTALL_DATABASE_URL or --database-url.',
    'Repeat `./lifecycle install`.', error);
  if (pgCode === '42501') return refusal('starter_installation_failed', path || '/database',
    'The installer login lacked required PostgreSQL privileges (42501).',
    'PostgreSQL refused a required installation statement due to insufficient privileges.',
    'Verify the installer role owns the target database and has required role grants.',
    'Repeat `./lifecycle install`.', error);
  const guidance = phase === 'publish' ? ' Correct volume access and replay the same declaration to publish pending builds.'
    : phase === 'launch' ? ' Check Compose availability, the image build, application health and build-volume access.' : '';
  return refusal('starter_installation_failed', path, 'The demonstration installation did not complete.',
    infrastructure.cause, infrastructure.fix + guidance, phase ? infrastructure.recheck : up.slice(0, -1) + prerequisite, error);
}

export function installationReport(error: unknown): string | undefined {
  const finding = installationFinding(error);
  if (!finding) return;
  const { code, observed, cause: causeText, fix, recheck } = finding;
  const safe = observed.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => {
    const escaped = JSON.stringify(char).slice(1, -1);
    return escaped === char ? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}` : escaped;
  });
  return `${code}\nObserved: ${safe}\nCause: ${causeText}\nFix: ${fix}\nRecheck: ${recheck}\n`;
}
