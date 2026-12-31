import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { checkoutOwnerDefinitionPath, checkoutOwnerGrantDigest, checkoutOwnerGrantPath, checkoutOwnerLogin, checkoutOwnerRoutines } from "../catalog.js";
import { readQualifiedCatalogWithCheckoutAccess } from "../selectedCatalogProjection.js";
import {
  assertFlags,
  attributes,
  checkoutAclMismatch,
  checkoutLoginUnready,
  fail,
  type Applied,
  type CatalogRow,
  type CheckoutObservation,
  type QualifiedAdminPostgresInstallation,
  type QualifiedPostgresInstallation,
} from "./shared.js";

const checkoutRoutines = new Set<string>(checkoutOwnerRoutines);
export type CheckoutState = "absent" | "dormant" | "granted";
const checkoutRoutineIdentity = (row: CatalogRow, args: readonly string[]) => `${row.schema}.${row.name}(${args.join(",")})`;

// PostgreSQL 16 pg_get_functiondef output for the three issued definitions, in grant order.
const checkoutDefinitions = [
  "989d996f6a73f76d927713f22f6d72f844fd17c2d4ae4a8e6c4945e8cbdb5baf",
  "4a073da35fc20740ac14ac5ce6ba3d63b174cd363f2a069f97765ff2b5131fd1",
  "d25b8925293e57aba6e44d4ee18883c66334e5abf7dd9701751752304088a4f6",
];
const checkoutBodyDigest = (definition: string) => createHash("sha256").update(definition).digest("hex");
const checkoutPredecessorUnverified = () => fail("checkout_owner_predecessor_unverified. Restore the approved checkout definition and verify the installation.");

export async function observeCheckoutCatalog(client: PoolClient, selection: QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation) {
  return readQualifiedCatalogWithCheckoutAccess(client, [
    selection.migrationLogin, selection.runtimeLogin, ...(selection.restoreLogin ? [selection.restoreLogin] : []),
  ]);
}

export function checkCheckoutOwner(
  { catalog: rows, checkout: facts, checkoutPaths }: CheckoutObservation,
  applied: readonly Applied[],
  migrationLogin: string,
  ignoredExtensionRoutines?: ReadonlySet<string>,
) {
  const grants = applied.filter(row => checkoutOwnerGrantPath.test(row.file));
  const definitions = applied.filter(row => checkoutOwnerDefinitionPath.test(row.file));
  const [grant] = grants, [definition] = definitions;
  if (definitions.length > 1) checkoutPredecessorUnverified();
  if (grant && (grants.length > 1 || !definition || definition.position <= 0 || definition.position >= grant.position
    || grant.sha256 !== checkoutOwnerGrantDigest(definition.file, definition.sha256))) checkoutAclMismatch(grant.file);
  // Later approved replacements are attested by the complete inventory pin.
  // Before and during the grant unit the immutable issued definitions are required.
  const requireIssuedBody = !grant || applied.at(-1)!.position === grant.position;

  const login = rows.find(row => row.kind === "role" && row.name === checkoutOwnerLogin);
  const found = new Set<string>(), ownerAcls = new Set<string>(), granted = new Set<string>();
  const omitted = new Set<CatalogRow>(login ? [login] : []);
  for (const row of rows) {
    if (row.kind === "role") continue;
    const a = attributes(row);
    if (row.kind === "role-membership" && [a.grantedRole, a.memberRole, a.grantorRole].includes(checkoutOwnerLogin)) {
      checkoutLoginUnready("Remove all membership and grantor edges for the checkout login.",
        `Membership of ${String(a.memberRole)} in ${String(a.grantedRole)} issued by ${String(a.grantorRole)}.`);
    }
    if (row.kind === "function") {
      const signature = checkoutRoutineIdentity(row, row.arguments);
      if (checkoutRoutines.has(signature)) {
        const expected = checkoutDefinitions[checkoutOwnerRoutines.findIndex(routine => routine === signature)];
        if (!definition || a.kind !== "f" || a.owner !== migrationLogin || a.securityDefiner !== true
          || !checkoutPaths.includes(signature) || row.definition === null
          || requireIssuedBody && checkoutBodyDigest(row.definition) !== expected) checkoutPredecessorUnverified();
        if (a.aclStored !== true) checkoutAclMismatch(signature);
        found.add(signature);
      }
    }
    if (row.kind === "acl-grant" && a.targetClass === "routine") {
      const signature = checkoutRoutineIdentity(row, row.arguments.slice(1, -5));
      if (checkoutRoutines.has(signature)) {
        if (a.grantor !== migrationLogin || a.aclOrigin !== "stored" || a.privilege !== "execute"
          || a.isGrantable !== false) checkoutAclMismatch(signature);
        if (a.grantee === migrationLogin && !ownerAcls.has(signature)) {
          ownerAcls.add(signature);
        } else if (login && grant && a.grantee === checkoutOwnerLogin && !granted.has(signature)) {
          granted.add(signature);
          omitted.add(row);
        } else checkoutAclMismatch(signature);
        continue;
      }
    }
    if ([a.owner, a.ownerRole, a.grantor, a.grantee].includes(checkoutOwnerLogin)
      || row.kind === "policy" && Array.isArray(a.roles) && a.roles.includes(checkoutOwnerLogin)) {
      const [kind, args] = row.kind === "acl-grant"
        ? [String(a.targetClass), row.arguments.slice(1, -5)] : [row.kind, row.arguments];
      const name = row.schema === null ? row.name : `${row.schema}.${row.name}`;
      checkoutLoginUnready("Remove additional catalog access for the checkout login.",
        `Additional catalog access on ${kind} ${name}${args.length ? `(${args.join(", ")})` : ""}.`);
    }
  }
  if (definition && found.size !== checkoutRoutines.size) checkoutPredecessorUnverified();
  if (found.size !== ownerAcls.size || granted.size !== 0 && granted.size !== checkoutRoutines.size) checkoutAclMismatch("checkout routines");
  if (login) {
    try { assertFlags(login, { login: true, inherit: false, superuser: false, elevated: false }); }
    catch { checkoutLoginUnready("Correct the login flags and verify the handoff."); }
    if (!facts || facts.owns_objects !== false) checkoutLoginUnready("Transfer every object owned by the login across the cluster.");
    if (facts.has_defaults !== false) checkoutLoginUnready("Reset role and per-database startup defaults for the login.");
    if (facts.can_connect !== true) checkoutLoginUnready("Restore effective CONNECT without grant option and public schema USAGE.");
    if (facts.has_ddl !== false) checkoutLoginUnready("Remove effective database TEMP or CREATE, schema CREATE, and other protected schema access.");
    if (facts.missing_supported_temp !== false) checkoutLoginUnready("Preserve effective TEMP for the installation roles that use it.");
    if (facts.has_data !== false || facts.has_parameter_access !== false) checkoutLoginUnready("Revoke effective data and privileged parameter access, including PUBLIC grants.");
  }
  const observedRoutines = facts?.routines.filter(
    signature => checkoutRoutines.has(signature) || !ignoredExtensionRoutines?.has(signature),
  ) ?? [];
  if (observedRoutines.some(signature => !checkoutRoutines.has(signature))) {
    checkoutLoginUnready("Remove effective EXECUTE on other definer or explicitly granted routines.");
  }
  if (observedRoutines.length !== granted.size || observedRoutines.some(signature => !granted.has(signature))) {
    checkoutAclMismatch("checkout routines");
  }
  const state: CheckoutState = granted.size > 0 ? "granted" : login ? "dormant" : "absent";
  return { state, omitted };
}

export type CheckedCatalog = {
  checkout: ReturnType<typeof checkCheckoutOwner>;
  rows: readonly CatalogRow[];
  protectedNames: ReadonlySet<string>;
};
