import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { buildIdentityReferenceRuntime } from "../identity/acceptance.conformance.js";
import type { AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { allocate } from "./nativeRenewalOccurrence.fixture.js";
import {
  applyMeasuredOccurrencePrefix,
  args,
  installMeasuredAccountPrefix,
  occurrence,
  occurrenceCatalogue,
  rootFixture,
  sliceOccurrencePlan,
  writer,
} from "./nativeRenewalOccurrenceWriter.fixture.js";
import { transaction } from "./orderMoneyV2Storage.fixture.js";
import { call, type Db } from "./subscriptionNativeFixture.js";
import {
  registerMountedPrivacyHooks,
  cancelOccurrence,
  checkProjection,
  codeAt,
  contact,
  erasedRenewal,
  eraseThrough,
  expectOccurrenceScope,
  inputFor,
  mounts,
  occurrenceHelper,
  persistRoot,
  privacyActor,
  privacyForward,
  privacyPlan,
  readExport,
  receiptRetention,
  refusal,
  scratch,
  state,
  unavailableCode,
  verifyCancellation,
  type Runtime,
  type Seed,
} from "./privacyRequiredContributorsMounted.fixture.js";

registerMountedPrivacyHooks();

const beforePrivacy = sliceOccurrencePlan(occurrenceCatalogue, privacyForward, false);

let incumbentRuntime: Promise<Runtime> | undefined;
function loadIncumbentRuntime() {
  return incumbentRuntime ??= (async () => {
    // Build the application and its workspace packages from the privacy predecessor's source revision.
    const predecessor = beforePrivacy.forward.at(-1);
    if (!predecessor) throw new Error("The privacy predecessor has no forward migration");
    const revision = execFileSync("git", ["log", "--ignore-missing", "-1", "--format=%H", "HEAD", "MERGE_HEAD", "--", predecessor.file],
      { encoding: "utf8" }).trim();
    if (!revision) throw new Error(`Git history is missing the privacy predecessor ${predecessor.file}`);
    const directory = join(scratch, "incumbent");
    const archive = execFileSync("git", ["archive", "--format=tar.gz", revision],
      { maxBuffer: 128 * 1024 * 1024 });
    mkdirSync(directory);
    execFileSync("tar", ["-xzf", "-", "-C", directory], { input: archive, timeout: 60_000 });
    execFileSync("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: directory, timeout: 120_000 });
    execFileSync(process.execPath, ["scripts/build-packages-incremental.mjs"], { cwd: directory, timeout: 120_000 });
    const entry = join(directory, "mounted.ts"), output = join(directory, "privacy-test");
    writeFileSync(entry, [
      'export * from "./server/runtime/auth/referenceIdentity.ts";',
      'export * from "./server/runtime/auth/referenceIdentityPolicy.ts";',
      'export { createReferenceBffDispatcher } from "./server/runtime/bffDispatch.ts";',
      'export { composeNativePrivacy } from "./server/runtime/auth/privacyBinding.ts";',
      'export { createPostgresPrivacyUnitOfWork, createPostgresPrivacyStore, createPrivacyExportHandler, createPrivacyEraseHandler } from "@openlup/platform/identity";',
    ].join("\n"));
    await buildIdentityReferenceRuntime(entry, output, directory);
    return await import(pathToFileURL(join(output, "runtime.mjs")).href) as Runtime;
  })();
}

async function incumbentMount(db: AccountMutationsStore, actor: Seed["actor"]) {
  const host = await loadIncumbentRuntime();
  const unitOfWork = host.createPostgresPrivacyUnitOfWork({ connectionString: "postgresql://unused.invalid/fixture" },
    { poolFactory: () => db.runtime });
  return mounts(db, actor, host.composeNativePrivacy({ store: host.createPostgresPrivacyStore(), unitOfWork }).operations, host);
}

const beforeCarrier = sliceOccurrencePlan(occurrenceCatalogue, "db/platform/migrations/20261129130001_native_renewal_v3_storage.sql", false);
// The order-draft receipt contributor's forwards follow the carrier in the catalogue, so only the
// pre-carrier control lacks its entries. Each later arm must carry exactly these entries at exactly
// these positions; the comparison removes only those verified entries and compares everything else.
const laterContributor = "order-draft-receipts";
const laterObligations = [
  { owner: laterContributor, resource: "commerce.order-draft-receipt-owner-references", disposition: "erase",
    reasonCode: "RECEIPT_OWNER_REFERENCES_CLEARED", remote: false },
  { owner: laterContributor, resource: "commerce.order-draft-receipt-retained-facts", disposition: "retain",
    reasonCode: "ORDER_REFERENCE_AND_DERIVED_REPLAY_KEY_RETAINED", remote: false },
];
const laterDocument = { contributorId: laterContributor, version: "commerce.order-draft-receipts.v1",
  data: { receiptChunks: [] },
  coverage: { complete: true,
    included: ["Verified receipt coordinates and order facts", "Retained order reference remains linked through the order owner"],
    unavailable: ["Derived replay key and command digest withheld. The key can link to a known original owner scope and request key."] },
  obligations: laterObligations };
const laterDisposition = { contributorId: laterContributor, version: "commerce.order-draft-receipts.v1", obligations: laterObligations };
type ErasureEffects = Array<{ retained_obligations: unknown[]; dispositions: unknown[] } & Record<string, unknown>>;
function expectNoLaterContributor(value: unknown) {
  expect(JSON.stringify(value)).not.toContain(`"${laterContributor}"`);
}
function withoutLaterObligations<T extends { obligations: readonly unknown[] }>(value: T): T {
  const copy = structuredClone(value) as T & { obligations: unknown[] };
  expect(copy.obligations.splice(0, laterObligations.length)).toStrictEqual(laterObligations);
  return copy;
}
function withoutLaterEffects(rows: ErasureEffects): ErasureEffects {
  const copy = structuredClone(rows);
  expect(copy).toHaveLength(1);
  expect(copy[0].retained_obligations.splice(0, laterObligations.length)).toStrictEqual(laterObligations);
  expect(copy[0].dispositions.splice(0, 1)).toStrictEqual([laterDisposition]);
  return copy;
}
function withoutLaterDocument(documents: readonly unknown[], controlLength: number): unknown[] {
  const copy = structuredClone([...documents]);
  expect(copy).toHaveLength(controlLength + 1);
  expect(copy.splice(controlLength, 1)).toStrictEqual([laterDocument]);
  return copy;
}

async function persistedErasureEffects(db: Db, erasureId: string) {
  const { rows } = await db.query(`SELECT c.email LIKE 'erased+%@identity.invalid' AS redacted, c.first_name,
    r.retained_obligations, r.dispositions FROM public.identity_privacy_erasures r JOIN public.clients c ON c.id=r.client_id
    WHERE r.erasure_id=$1`, [erasureId]);
  expect(rows).toMatchObject([{ redacted: true, first_name: null }]);
  return rows;
}

it("preserves pinned incumbent export and erase-only effects on every empty catalogue boundary", async () => {
  const results: unknown[] = [];
  for (const plan of [beforeCarrier, beforePrivacy, privacyPlan]) {
    const db = await installMeasuredAccountPrefix(plan, "bootstrap", "privacy-incumbent");
    try {
      const actor = await privacyActor(db.owner), subject = await contact(db.owner);
      const id = subject.subject.kind === "contact" ? subject.subject.contactId : null;
      await db.owner.query("UPDATE public.clients SET first_name='Fixture',created_at='2050-01-01Z',updated_at='2050-01-01Z' WHERE id=$1", [id]);
      const mounted = await incumbentMount(db, actor);
      const { documents } = await readExport(mounted, subject);
      expect(documents.find(d => d.contributorId === "subscriptions")).not.toHaveProperty("renewalOccurrences");
      await db.owner.query("REVOKE EXECUTE ON FUNCTION public.customer_preferences_export(uuid) FROM service_role");
      expect((await db.runtime.query(`SELECT row_security_active('public.clients') AS rls,
        has_function_privilege('public.customer_preferences_export(uuid)','EXECUTE') AS exports`)).rows).toEqual([{ rls: true, exports: false }]);
      const { version, outcome, obligations, erasureId } = await eraseThrough(mounted, "public", subject);
      const effects = await persistedErasureEffects(db.owner, erasureId);
      results.push({ documents: JSON.parse(JSON.stringify(documents).replaceAll(id!, "<contact>")) as unknown, version, outcome,
        obligations, effects });
    } finally { await db.close(); }
  }
  expect(results[2]).toEqual(results[1]);
  const [control, later] = results as Array<{ documents: unknown[]; obligations: unknown[]; effects: ErasureEffects }>;
  expectNoLaterContributor(control);
  const remainder = { ...withoutLaterObligations(later), documents: withoutLaterDocument(later.documents, control.documents.length),
    effects: withoutLaterEffects(later.effects) };
  expect(remainder).toStrictEqual(control);
}, postgresSetupTimeoutMs);

async function checkPrivacyAcl(db: AccountMutationsStore) {
  const { rows: [acl] } = await db.owner.query(`SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
    p.proconfig AS settings, p.proowner=c.relowner AS owns_carrier, to_regrole('service_role') IS NOT NULL AS service,
    ARRAY(SELECT oid::regclass::text FROM pg_class WHERE relforcerowsecurity AND oid IN (
      'public.clients'::regclass, 'public.platform_human_principals'::regclass, 'public.identity_privacy_erasures'::regclass,
      'public.subscriptions'::regclass, c.oid)) AS forced_rls,
    ARRAY(SELECT coalesce(r.rolname::text,'PUBLIC') FROM aclexplode(p.proacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee
      WHERE a.privilege_type='EXECUTE' ORDER BY 1) AS roles,
    coalesce((SELECT bool_or(a.is_grantable) FROM aclexplode(p.proacl) a
      WHERE a.grantee=to_regrole('service_role') AND a.privilege_type='EXECUTE'), false) AS service_grantable,
    ARRAY(SELECT r.rolname::text FROM pg_roles r WHERE r.rolname IN ('anon','authenticated')
      AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS forbidden
    FROM pg_proc p, pg_class c WHERE p.oid=$1::regprocedure AND c.oid='public.subscription_cycle_occurrences'::regclass`, [occurrenceHelper]);
  expect(acl).toMatchObject({ definer: true, owns_carrier: true, settings: ["search_path=pg_catalog, pg_temp"], forced_rls: [], forbidden: [], service_grantable: false });
  expect(acl.roles).toEqual([acl.owner, ...(acl.service ? ["service_role"] : [])].sort());
  expect((await db.runtime.query("SELECT has_function_privilege(current_user,$1,'EXECUTE') AS helper", [occurrenceHelper])).rows[0].helper).toBe(true);
  if (db.installation.generation !== "legacy") await transaction(db.runtime, async lane => {
    await lane.query("SET LOCAL ROLE service_role");
    expect((await lane.query("SELECT has_function_privilege(current_user,$1,'EXECUTE') AS helper", [occurrenceHelper])).rows[0].helper).toBe(true);
  });
}

it.each(["legacy", "legacy-with-service", "bootstrap", "separate", "admin-managed", "admin-operator"] as const)(
  "upgrades the measured privacy predecessor and retains scoped occurrence evidence on %s", async variant => {
    const db = await installMeasuredAccountPrefix(beforePrivacy, variant, "privacy-upgrade");
    try {
      const actor = await privacyActor(db.owner);
      const empty = await contact(db.owner, null, "Fixture");
      const f = await rootFixture(db.migrator);
      const subject = inputFor(f.clientId);
      const mounted = mounts(db, actor);
      await persistRoot(db.migrator, f);
      await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
      const before = await state(db.owner);
      for (const input of [empty, subject]) for (const operation of ["export", "erase"] as const) {
        refusal(await mounted.mounted("public", operation, input), unavailableCode);
      }
      expect(await state(db.owner)).toEqual(before);

      if (variant === "legacy-with-service") {
        await db.migrator.query("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO service_role WITH GRANT OPTION");
      }
      await applyMeasuredOccurrencePrefix(privacyPlan, db.migrator, db.installation,
        variant === "legacy-with-service" ? "legacy" : variant, [privacyForward]);
      await checkPrivacyAcl(db);
      if (variant === "admin-managed") {
        const carrier = `public.${occurrence}`;
        const { rows } = await db.migrator.query(`SELECT r.rolname=current_user AS owner, r.rolsuper, r.rolbypassrls, c.relrowsecurity
          FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_class c ON c.relowner=r.oid
          WHERE p.oid=$1::regprocedure AND c.oid=$2::regclass`, [occurrenceHelper, carrier]);
        expect(rows).toEqual([{ owner: true, rolsuper: false, rolbypassrls: false, relrowsecurity: true }]);
        const read = "SELECT public.subscriptions__read_renewal_occurrences_for_privacy($1,NULL)";
        await db.owner.query(`ALTER TABLE ${carrier} FORCE ROW LEVEL SECURITY`);
        try {
          await transaction(db.migrator, async lane => {
            await lane.query("SET LOCAL row_security = off");
            await expect(lane.query(`SELECT client_id FROM ${carrier}`)).rejects.toMatchObject({ code: "42501", routine: "check_enable_rls" });
          }, "ROLLBACK");
          await expect(db.runtime.query(read, [f.clientId])).rejects.toMatchObject({ code: "P0001", message: "occurrence_privacy_scope_unavailable" });
          for (const operation of ["export", "erase"] as const) {
            expectOccurrenceScope(await mounted.mounted("public", operation, subject), f.clientId, f.subscriptionId);
          }
          expect(await state(db.owner)).toEqual(before);
        } finally { await db.owner.query(`ALTER TABLE ${carrier} NO FORCE ROW LEVEL SECURITY`); }
        await db.migrator.query(`REVOKE SELECT ON ${carrier} FROM CURRENT_USER`);
        try {
          await expect(db.runtime.query(read, [f.clientId])).rejects.toMatchObject({ code: "42501", routine: "aclcheck_error" });
          for (const operation of ["export", "erase"] as const) {
            expectOccurrenceScope(await mounted.mounted("public", operation, subject), f.clientId, f.subscriptionId);
          }
          expect(await state(db.owner)).toEqual(before);
        } finally { await db.migrator.query(`GRANT SELECT ON ${carrier} TO CURRENT_USER`); }
      }
      const exported = await readExport(mounted, subject);
      checkProjection(exported, f);
      expect(exported.documents.find(d => d.contributorId === "subscriptions")?.data).toEqual([{ id: f.subscriptionId, status: "cancelled" }]);
      const scopedEmpty = await readExport(mounted, empty);
      expect(scopedEmpty.documents.find(d => d.contributorId === "subscriptions")).toMatchObject({ data: [],
        coverage: { complete: false, included: ["subscription IDs and statuses"] } });
      expect(scopedEmpty.documents.find(d => d.contributorId === "subscriptions")).not.toHaveProperty("renewalOccurrences");
      const profile = variant === "legacy-with-service" ? "legacy" : variant;
      if (profile !== "legacy") await db.owner.query("REVOKE EXECUTE ON FUNCTION public.customer_preferences_export(uuid) FROM service_role");
      const candidateEmpty = await eraseThrough(mounted, "public", empty);
      await receiptRetention(db.owner, candidateEmpty, []);
      if (profile !== "legacy") for (const [plan, label] of [[beforeCarrier, "privacy-before-occurrences"],
        [beforePrivacy, "privacy-before-reader"]] as const) {
        const baseline = await installMeasuredAccountPrefix(plan, profile, label);
        try {
          await baseline.owner.query("REVOKE EXECUTE ON FUNCTION public.customer_preferences_export(uuid) FROM service_role");
          const baselineEmpty = await eraseThrough(await incumbentMount(baseline, await privacyActor(baseline.owner)), "public",
            await contact(baseline.owner, null, "Fixture"));
          const exact = plan === beforePrivacy;
          if (!exact) expectNoLaterContributor(baselineEmpty);
          const candidate = exact ? candidateEmpty : withoutLaterObligations(candidateEmpty);
          expect(candidate).toEqual({ ...baselineEmpty, erasureId: candidate.erasureId, completedAt: candidate.completedAt });
          await receiptRetention(baseline.owner, baselineEmpty, []);
          const candidateEffects = await persistedErasureEffects(db.owner, candidateEmpty.erasureId) as ErasureEffects;
          const baselineEffects = await persistedErasureEffects(baseline.owner, baselineEmpty.erasureId);
          if (!exact) expectNoLaterContributor(baselineEffects);
          expect(exact ? candidateEffects : withoutLaterEffects(candidateEffects)).toEqual(baselineEffects);
        } finally { await baseline.close(); }
      }
      const receipt = await eraseThrough(mounted, "public", subject);
      await receiptRetention(db.owner, receipt);
      const other = variant === "bootstrap" ? await contact(db.owner) : undefined;
      const stored = await state(db.owner);
      if (other) {
        await db.owner.query(`REVOKE EXECUTE ON FUNCTION ${occurrenceHelper} FROM service_role`);
        refusal(await mounted.mounted("public", "erase", other), unavailableCode);
        codeAt(await mounted.mounted("public", "erase", { ...other, idempotencyKey: subject.idempotencyKey }),
          "PRIVACY_IDEMPOTENCY_CONFLICT");
      }
      expect(await eraseThrough(mounted, "public", subject)).toEqual({ ...receipt, outcome: "ALREADY_ERASED" });
      expect(await state(db.owner)).toEqual(stored);
      if (other) await db.owner.query(`GRANT EXECUTE ON FUNCTION ${occurrenceHelper} TO service_role`);
      await expect(call(db.migrator, writer, args(f))).rejects.toMatchObject(erasedRenewal);
      await expect(call(db.migrator, writer, args(f, { altered: true }))).rejects.toMatchObject(erasedRenewal);
      if (variant === "admin-managed") {
        await db.owner.query("ALTER TABLE public.identity_privacy_erasures FORCE ROW LEVEL SECURITY");
        try {
          const unavailable = { ...erasedRenewal, detail: "/cycleKey privacy_evidence_unavailable" };
          await expect(call(db.migrator, writer, args(f))).rejects.toMatchObject(unavailable);
          await expect(allocate(db.migrator, f)).rejects.toMatchObject(unavailable);
        } finally { await db.owner.query("ALTER TABLE public.identity_privacy_erasures NO FORCE ROW LEVEL SECURITY"); }
      }
    } finally { await db.close(); }
  }, postgresSetupTimeoutMs);
