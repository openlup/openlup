/** Cold-consumer CLI, upgrade-pair, and PostgreSQL diagnosis proofs. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { catalogueUpgradeFixture } from "../../../examples/neutral-store/test/catalogue-upgrade-fixture.ts";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { starterUpgradeSnapshot } from "../starter-snapshot.ts";
import { preparePublishedReleases, publishedReleases } from "./published-releases.ts";
import {
  assertCompleteStarter,
  assertUpgradeConflict,
  attemptLimitEffect,
  checkoutQuotaJourney,
  checkoutQuotaWitness,
  managedPauseSettingsTarget,
  addStarterBriefFiles,
  migrateStarterOwned,
  migrateStarterPhysical,
  proveStarterDisposableProofOptions,
  proveStarterFixtureCommands,
  proveStarterFixtureRefusals,
  proveStarterMountCollision,
  proveStarterPortRefusals,
  reconcileCheckoutQuotaCopy,
  reconcileDisplayCustomization,
  reconcileDocumentCustomization,
  reconcileEditorCustomization,
  reconcileLifecycleCustomization,
  reconcileManagedCustomization,
  reconcileRenewalEnablement,
  targetRenewalEnablementEntry,
  reconcileReminderInstallationTest,
  reconcileStarterAgentGuide,
  reconcileStarterLocalPort,
  reconcileSubscriptionOfferCustomization,
  reminderInstallationTest,
  starterAgentGuide,
  starterCheckoutCopy,
  starterCheckoutFiles,
  starterClientBoundaryFiles,
  reconcileClientBoundaryCustomization,
  starterClientImportFiles,
  starterCompose,
  starterDisplayFiles,
  starterDocumentFiles,
  starterEditorPorts,
  starterFixtureQuoteFiles,
  starterFixtureCheckoutFiles,
  starterLifecycle,
  starterPaymentElement,
  starterPaymentRail,
  starterSettingsHost,
  starterStoreConfig,
  starterSubscriptionOffer,
  type CliReport,
} from "./starter-reconcile.ts";
import {
  assertStarterCatalogueAdmission,
  captureBriefUpgrade,
  careAccount,
  careCopy,
  careSettings,
  type CatalogueBrowser,
  convertStarterCatalogue130,
  mergeStarterCareFile,
  needsStarterCareUpgrade,
  proveInstalledCatalogueUpgrade,
  proveStarterCatalogueWrappers,
  readStarterScripts,
  retiredCatalogueFile,
  retiresStarterCatalogue,
  starterCatalogueFile,
} from "./catalogue-upgrade.ts";

const retainedVerdictSlotTest = "verification displays a judge refusal as failed for the affected proof slot only";
export const retainedVerdictSlotArgs = [
  "--test", "--test-reporter=tap", `--test-name-pattern=^${retainedVerdictSlotTest}$`, "test/storefront-proof-kit.test.ts",
];
export const retainedVerdictSlotPass = /^ok 1 - verification displays a judge refusal as failed for the affected proof slot only$/mu;

export type UpgradePair = {
  from: string; to: string; fromVersion: string; toVersion: string; pristine?: boolean; browser?: CatalogueBrowser;
  evidence: {
    planSha256?: string; customizations?: Record<string, string>;
    managedConflict?: { path: string; action: "create" | "replace" }; phases: { name: string; result: string }[];
  };
};

function proveStarterPair(consumer: string, pair: UpgradePair): () => void {
  const app = pair.from, from = starterUpgradeSnapshot(app, pair.fromVersion), to = starterUpgradeSnapshot(pair.to, pair.toVersion);
  const sourceManifest = from.files["package.json"]
    ?? (existsSync(join(app, "package.json")) ? readFileSync(join(app, "package.json"), "utf8") : undefined);
  const targetManifest = to.files["package.json"] ?? readFileSync(join(pair.to, "package.json"), "utf8");
  const ownership = JSON.parse(readFileSync(join(app, "ownership.json"), "utf8"));
  const careUpgrade = needsStarterCareUpgrade(app, pair.to);
  const catalogueUpgrade = !pair.pristine && !Object.hasOwn(from.files, "lifecycle-refusals.mjs")
    && Object.hasOwn(to.files, "lifecycle-refusals.mjs");
  const localPortUpgrade = /127\.0\.0\.1:4319:4319/u.test(from.files[starterCompose] ?? "")
    && to.files[starterCompose]?.includes("${OPENLUP_STARTER_PORT:-4319}");
  const phase = (name: string, action: () => void) => { const entry = { name, result: "FAIL" }; pair.evidence.phases.push(entry); action(); entry.result = "PASS"; };
  const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const owned: Record<string, Buffer> = {};
  const recordCustomization = (local: { path: string; bytes: Buffer }) => {
    owned[local.path] = local.bytes;
    pair.evidence.customizations![local.path] = hash(local.bytes);
  };
  const briefUpgrade = captureBriefUpgrade(app, pair.fromVersion, pair.toVersion);
  for (const { path, previous } of briefUpgrade?.baseline ?? []) {
    assert(ownership.owned.includes(path) && !Object.hasOwn(from.files, path) && !Object.hasOwn(to.files, path));
    owned[path] = previous;
  }
  const retireCatalogue = retiresStarterCatalogue(from.files["package.json"], targetManifest);
  if (retireCatalogue) {
    assert(ownership.owned.includes(retiredCatalogueFile));
    assert(!existsSync(join(pair.to, retiredCatalogueFile)));
    assert(!Object.hasOwn(from.files, retiredCatalogueFile) && !Object.hasOwn(to.files, retiredCatalogueFile));
    owned[retiredCatalogueFile] = readFileSync(join(app, retiredCatalogueFile));
  }
  const catalogue130 = pair.fromVersion === "1.3.0" && retireCatalogue &&
    !readFileSync(join(app, starterCatalogueFile), "utf8").includes("export const catalogueConformance");
  if (catalogue130) owned[starterCatalogueFile] = readFileSync(join(app, starterCatalogueFile));
  const convertCatalogue = () => phase("starter-1.3.0-owned-catalogue-conversion", () => {
    owned[starterCatalogueFile] = convertStarterCatalogue130(app, pair.to);
  });
  let adopterHashes: Record<string, string> | undefined;
  const settingsHost = join(app, starterSettingsHost);
  if (existsSync(settingsHost)) owned[starterSettingsHost] = readFileSync(settingsHost);
  const targetSettings = join(pair.to, starterSettingsHost);
  const previousEffect = attemptLimitEffect.exec(owned[starterSettingsHost]?.toString("utf8") ?? "")?.[2];
  const nextEffect = existsSync(targetSettings) ? attemptLimitEffect.exec(readFileSync(targetSettings, "utf8"))?.[2] : undefined;
  const nextQuotaJourney = to.files[checkoutQuotaJourney];
  const reconcileQuotaCopy = pair.fromVersion === "1.3.0" && nextQuotaJourney?.includes(checkoutQuotaWitness)
    && !from.files[checkoutQuotaJourney]?.includes(checkoutQuotaWitness);
  const copyPath = join(app, starterCheckoutCopy);
  const previousQuotaCopy = reconcileQuotaCopy ? readFileSync(copyPath, "utf8") : undefined;
  const pauseSettingsBefore = owned[starterSettingsHost];
  const pauseSettingsAfter = !careUpgrade && pauseSettingsBefore && existsSync(targetSettings)
    ? managedPauseSettingsTarget(pauseSettingsBefore.toString("utf8"), undefined, pair.to)
    : undefined;
  const predecessorSettings = careUpgrade ? owned[starterSettingsHost] : undefined;
  const predecessorCopy = careUpgrade ? readFileSync(join(app, careCopy)) : undefined;
  const deferredOwned = new Map<string, string>();
  phase("migrate-owned-contracts", () => {
    migrateStarterOwned(app, pair.to, from, to, pair.pristine, (path, content, previous) => {
      if (!pair.pristine && (path === starterAgentGuide || path === starterSettingsHost)) {
        deferredOwned.set(path, content);
        return;
      }
      const file = join(app, path);
      writeFileSync(file, content, { flag: previous === undefined ? "wx" : "w" });
      owned[path] = Buffer.from(content);
    });
  });
  if (!pair.pristine && Object.hasOwn(to.files, starterPaymentElement) && !Object.hasOwn(to.files, starterPaymentRail)
    && existsSync(join(app, starterPaymentRail))) {
    owned[starterPaymentRail] = readFileSync(join(app, starterPaymentRail));
  }
  const physicalUpgrade = !Object.hasOwn(from.files, "shared/seed-physical.ts") && Object.hasOwn(to.files, "shared/seed-physical.ts")
    && /\bnetWeightG:/u.test(readFileSync(join(app, starterStoreConfig), "utf8"));
  if (!pair.pristine) phase("customize-owned", () => {
    for (const [path, before, after] of [
      ["owned/store.config.ts", "#3d6657", "#663d57"],
      ["owned/fragments.ts", "offer-intro", "adopter-offer-intro"],
    ] as const) {
      assert(ownership.owned.includes(path) && !Object.hasOwn(from.files, path) && !Object.hasOwn(to.files, path));
      const original = readFileSync(join(app, path), "utf8"); assert(original.includes(before));
      writeFileSync(join(app, path), original.replaceAll(before, after)); owned[path] = readFileSync(join(app, path));
    }
    if (physicalUpgrade) {
      const local = owned[starterStoreConfig]!.toString().replace("netWeightG: 250, unitGtin: '0000000000017', issuer: 'demo'",
        "netWeightG: 275, unitGtin: '0000000000109', issuer: 'example:local'");
      assert.notEqual(local, owned[starterStoreConfig]!.toString());
      writeFileSync(join(app, starterStoreConfig), owned[starterStoreConfig] = Buffer.from(local));
    }
    if (previousQuotaCopy !== undefined || predecessorCopy) {
      assert(ownership.owned.includes(starterCheckoutCopy));
      assert(!Object.hasOwn(from.files, starterCheckoutCopy) && !Object.hasOwn(to.files, starterCheckoutCopy));
      const original = previousQuotaCopy ?? predecessorCopy!.toString("utf8");
      const local = original.replace('    cart: "Cart",', '    cart: "Your local basket",');
      assert.notEqual(local, original);
      owned[starterCheckoutCopy] = Buffer.from(local);
      writeFileSync(copyPath, owned[starterCheckoutCopy]);
    }
    if (careUpgrade) {
      const path = join(app, careSettings), previous = readFileSync(path, "utf8");
      const local = previous.replace("defaultOffer: 'pause'", "defaultOffer: 'skip'");
      assert.notEqual(local, previous);
      owned[careSettings] = Buffer.from(local);
      writeFileSync(path, owned[careSettings]);
    }
    if (pauseSettingsAfter && pauseSettingsBefore) {
      owned[starterSettingsHost] = Buffer.concat([pauseSettingsBefore, Buffer.from("\n// Local settings composition.\n")]);
      writeFileSync(settingsHost, owned[starterSettingsHost]);
    }
    if (retireCatalogue) {
      owned[retiredCatalogueFile] = Buffer.concat([owned[retiredCatalogueFile]!, Buffer.from("\n")]);
      writeFileSync(join(app, retiredCatalogueFile), owned[retiredCatalogueFile]!);
    }
    if (catalogueUpgrade) {
      if (catalogue130) convertCatalogue();
      const skeleton = join(pair.to, "node_modules/@openlup/core/docs/guide/how-to/extend/catalogue-pack-skeleton");
      adopterHashes = catalogueUpgradeFixture(app, skeleton);
      for (const path of Object.keys(adopterHashes)) {
        assert(!Object.hasOwn(from.files, path) && !Object.hasOwn(to.files, path), "Adopter pack files must stay owned");
        owned[path] = readFileSync(join(app, path));
      }
    }
    pair.evidence.customizations = Object.fromEntries(Object.entries(owned).map(([path, bytes]) => [path, hash(bytes)]));
    assertCompleteStarter(app, from, sourceManifest);
  });
  const workspace = mkdtempSync(join(consumer, "distribution-cli-proof-"));
  const executable = join(consumer, "node_modules/.bin/openlup");
  const writeSnapshots = () => {
    for (const [name, snapshot] of [["from", from], ["to", to]] as const)
      writeFileSync(join(workspace, `${name}.json`), JSON.stringify(snapshot));
  };
  writeSnapshots();
  const options = ["--root", app, "--from", join(workspace, "from.json"), "--to", join(workspace, "to.json"), "--schema-version", "0", "--json"];
  const run = (command: string, expected = 0) => {
    const result = spawnSync(executable, ["upgrade", command, ...options], { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8" });
    assert.ifError(result.error); assert.equal(result.status, expected, result.stderr || result.stdout); assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout); assert.equal(report.exitCode, expected);
    if (Object.hasOwn(report, "conflicts")) {
      assert(Array.isArray(report.conflicts));
      if (report.plan) assert(!Object.hasOwn(report.plan, "conflicts"));
    } else if (report.plan) {
      // Released targets predating UG-140 put plan conflicts inside the projection.
      assert(Array.isArray(report.plan.conflicts));
    }
    return report;
  };
  const paths = new Set<string>([...Object.keys(from.files), ...Object.keys(to.files), ...ownership.owned, ...Object.keys(adopterHashes ?? {})]);
  const readFiles = () => [...paths].map(path => existsSync(join(app, path)) ? readFileSync(join(app, path)) : null);
  let plan: ReturnType<typeof run>;
  phase("plan", () => {
    const before = readFiles();
    plan = run("plan");
    pair.evidence.planSha256 = hash(JSON.stringify(plan));
    assert.deepEqual(readFiles(), before, "planning wrote application files");
  });
  let changed = plan.files.filter((file: { action: string }) => ["replace", "create"].includes(file.action));
  assert(changed.length > 0, "upgrade_pair_has_no_replacements");
  const reminderTestReplaced = changed.some((file: { path: string; action: string }) =>
    file.path === reminderInstallationTest && file.action === "replace");
  const editorReplacement = changed.find((file: { path: string; action: string }) =>
    file.path === starterEditorPorts && file.action === "replace");
  const lifecycleReplaced = changed.some((file: { path: string; action: string }) =>
    file.path === starterLifecycle && file.action === "replace");
  const displayReplacements = starterDisplayFiles.filter(path =>
    !(careUpgrade && !pair.pristine && path === careAccount) &&
    changed.some((file: { path: string; action: string }) => file.path === path && file.action === "replace"));
  const documentReplacements = starterDocumentFiles.filter(path =>
    changed.some((file: { path: string; action: string }) => file.path === path && file.action === "replace"));
  const fixtureHostReplacement = Object.hasOwn(to.files, "host/fixture-mode.ts") && changed.some(
    (file: { path: string; action: string }) => file.path === "host/server.ts" && file.action === "replace");
  const checkoutChanges = starterCheckoutFiles.filter(path =>
    changed.some((file: { path: string }) => file.path === path));
  const checkoutHostReplacement = checkoutChanges.find(path => path.startsWith("host/") && Object.hasOwn(from.files, path));
  const fixtureQuoteChanges = starterFixtureQuoteFiles.filter(path => changed.some((file: { path: string }) => file.path === path));
  const fixtureQuoteReplacement = fixtureQuoteChanges.find(path => Object.hasOwn(from.files, path));
  const fixtureCheckoutReplacement = starterFixtureCheckoutFiles.find(path => Object.hasOwn(from.files, path)
    && changed.some((file: { path: string }) => file.path === path));
  const clientBoundaryChanges = starterClientBoundaryFiles.filter(path =>
    changed.some((file: { path: string }) => file.path === path));
  const clientImportReplacement = starterClientImportFiles.find(path => clientBoundaryChanges.includes(path) && Object.hasOwn(from.files, path));
  const clientBoundaryReplacements = clientBoundaryChanges.filter(path =>
    !starterClientImportFiles.some(importPath => importPath === path) && Object.hasOwn(from.files, path));
  const readinessChanges = ["verification-input.ts", "browser/storefront-proof-kit.ts", "browser/storefront-runner.spec.ts",
    "shared/selling-conditions.ts", "test/storefront-proof-kit.test.ts"].filter(path =>
    changed.some((file: { path: string }) => file.path === path));
  const proofFile = "owned/storefront-proof.json";
  if (readinessChanges.length && existsSync(join(app, proofFile))) owned[proofFile] = readFileSync(join(app, proofFile));
  const offerReplaced = changed.some((file: { path: string; action: string }) =>
    file.path === starterSubscriptionOffer && file.action === "replace");
  const { path: conflict, action } = editorReplacement ?? changed.findLast((file: { action: string }) => file.action === "create") ?? changed.at(-1);
  const applyRefused = () => {
    const before = readFiles();
    const report = run("apply", 1);
    assert.deepEqual(readFiles(), before, "conflict wrote application files");
    return report;
  };
  const recordPlanReconciliation = (local: { path: string; bytes: Buffer }) => {
    recordCustomization(local);
    assert.deepEqual(run("plan"), plan);
  };
  if (!pair.pristine) phase("managed-conflict", () => {
    pair.evidence.managedConflict = { path: conflict, action };
    if (editorReplacement) {
      recordPlanReconciliation(reconcileEditorCustomization(app, from.files[starterEditorPorts]!, applyRefused));
      return;
    }
    const original = existsSync(join(app, conflict)) ? readFileSync(join(app, conflict)) : null;
    mkdirSync(dirname(join(app, conflict)), { recursive: true });
    writeFileSync(join(app, conflict), "adopter-managed-divergence");
    assertUpgradeConflict(applyRefused(), conflict);
    if (original) writeFileSync(join(app, conflict), original); else rmSync(join(app, conflict));
  });
  if (!pair.pristine && fixtureHostReplacement) phase("fixture-host-reconciliation", () => {
    recordCustomization(reconcileManagedCustomization(app, from.files["host/server.ts"]!, applyRefused,
      "host/server.ts", "owned/upgrade-notes/host-startup.ts", "\n// Local host startup composition.\n"));
  });
  if (!pair.pristine && fixtureQuoteReplacement) phase("fixture-quote-reconciliation", () => {
    recordPlanReconciliation(reconcileManagedCustomization(app, from.files[fixtureQuoteReplacement]!, applyRefused,
      fixtureQuoteReplacement, "owned/upgrade-notes/fixture-quote.ts", "\n// Local quote customization.\n"));
  });
  if (!pair.pristine && fixtureCheckoutReplacement) phase("fixture-checkout-reconciliation", () => {
    recordPlanReconciliation(reconcileManagedCustomization(app, from.files[fixtureCheckoutReplacement]!, applyRefused,
      fixtureCheckoutReplacement, "owned/upgrade-notes/fixture-checkout.ts", "\n// Local fixture checkout customization.\n"));
  });
  if (!pair.pristine && clientImportReplacement) phase("owned-client-import-reconciliation", () => {
    recordPlanReconciliation(reconcileManagedCustomization(app, from.files[clientImportReplacement]!, applyRefused,
      clientImportReplacement, "owned/upgrade-notes/client-imports.ts", "\n// Local import check customization.\n"));
  });
  if (!pair.pristine && clientBoundaryReplacements.length) phase("owned-client-boundary-reconciliation", () => {
    for (const path of clientBoundaryReplacements) {
      recordPlanReconciliation(reconcileClientBoundaryCustomization(app, from.files[path]!, applyRefused, path));
    }
  });
  for (const path of pair.pristine ? [] : readinessChanges.filter(path => Object.hasOwn(from.files, path))) {
    phase(`storefront-readiness-reconciliation:${path}`, () => {
      recordPlanReconciliation(reconcileManagedCustomization(app, from.files[path]!, applyRefused,
        path, `owned/upgrade-notes/${path.split("/").at(-1)}`, "\n// Local storefront verification notes.\n"));
    });
  }
  let migratedPort: string | undefined;
  if (localPortUpgrade && !pair.pristine) phase("local-port-reconciliation", () => {
    migratedPort = reconcileStarterLocalPort(app, from.files, applyRefused);
  });
  if (!pair.pristine && lifecycleReplaced) phase("lifecycle-reconciliation", () => {
    recordPlanReconciliation(reconcileLifecycleCustomization(app, from.files[starterLifecycle]!, applyRefused));
  });
  for (const path of pair.pristine ? [] : displayReplacements) phase(`display-reconciliation:${path}`, () => {
    recordPlanReconciliation(reconcileDisplayCustomization(app, from.files[path]!, applyRefused, path));
  });
  for (const path of pair.pristine ? [] : documentReplacements) phase(`document-reconciliation:${path}`, () => {
    recordPlanReconciliation(reconcileDocumentCustomization(app, from.files[path]!, applyRefused, path));
  });
  if (!pair.pristine && checkoutHostReplacement) phase("checkout-host-reconciliation", () => {
    recordPlanReconciliation(reconcileManagedCustomization(app, from.files[checkoutHostReplacement]!, applyRefused,
      checkoutHostReplacement, "owned/upgrade-notes/checkout.ts", "\n// Adopter checkout policy.\n"));
  });
  if (!pair.pristine && offerReplaced) phase("subscription-offer-reconciliation", () => {
    recordPlanReconciliation(reconcileSubscriptionOfferCustomization(app, from.files[starterSubscriptionOffer]!, applyRefused));
  });
  if (!pair.pristine && reminderTestReplaced) phase("reminder-test-reconciliation", () => {
    const local = reconcileReminderInstallationTest(app, from.files[reminderInstallationTest]!, () => {
      const before = starterUpgradeSnapshot(app, pair.fromVersion);
      const report = run("apply", 1);
      assert.deepEqual(starterUpgradeSnapshot(app, pair.fromVersion), before, "conflict wrote managed files");
      return report;
    });
    recordCustomization({ path: local.path, bytes: Buffer.from(local.bytes) });
  });
  const agentGuide = deferredOwned.get(starterAgentGuide);
  if (agentGuide !== undefined) phase("agent-guide-reconciliation", () => {
    recordCustomization(reconcileStarterAgentGuide(app, agentGuide));
  });
  const requiredSettings = deferredOwned.get(starterSettingsHost);
  if (requiredSettings !== undefined) phase("settings-host-reconciliation", () => {
    const local = Buffer.from(requiredSettings + "\n// Adopter settings bindings.\n");
    writeFileSync(join(app, starterSettingsHost), local, { flag: "wx" });
    recordCustomization({ path: starterSettingsHost, bytes: local });
  });
  if (!pair.pristine && careUpgrade) phase("care-account-reconciliation", () => {
    const path = join(app, careAccount), before = Buffer.from(from.files[careAccount]!);
    const local = Buffer.from(before.toString().replace("context.t('subscriptions'))", "context.t('subscriptions')), el('p', { id: 'adopter-care' }, 'Local care portal')"));
    assert.notDeepEqual(local, before);
    writeFileSync(path, local); assertUpgradeConflict(applyRefused(), careAccount);
    const merged = mergeStarterCareFile(workspace, before, local, Buffer.from(to.files[careAccount]!));
    writeFileSync(path, merged);
    recordCustomization({ path: careAccount, bytes: merged });
    for (const snapshot of [from, to]) {
      delete snapshot.files[careAccount];
      const inventory = JSON.parse(snapshot.files["ownership.json"]!);
      inventory.managed = inventory.managed.filter((file: string) => file !== careAccount);
      inventory.owned.push(careAccount);
      snapshot.files["ownership.json"] = JSON.stringify(inventory, null, 2) + "\n";
    }
    writeFileSync(join(app, "ownership.json"), from.files["ownership.json"]!);
    writeSnapshots();
    plan = run("plan");
    changed = plan.files.filter((file: { action: string }) => ["replace", "create"].includes(file.action));
    pair.evidence.planSha256 = hash(JSON.stringify(plan));
  });
  const catalogueOwned = () => ({
    ...Object.fromEntries((ownership.owned as string[])
      .filter(path => !Object.hasOwn(from.files, path) && !Object.hasOwn(to.files, path) && existsSync(join(app, path)))
      .map(path => [path, hash(readFileSync(join(app, path)))])),
    ...catalogueUpgradeFixture(app),
  });
  const beforeCatalogueApply = catalogueUpgrade ? catalogueOwned() : undefined;
  phase("interrupt-and-refuse", () => {
    const preload = join(workspace, "interrupt.mjs");
    writeFileSync(preload, 'import { promises as fs } from "node:fs"; const rename = fs.rename.bind(fs); fs.rename = async (...args) => { await rename(...args); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };');
    const killed = spawnSync(process.execPath, ["--import", preload, executable, "upgrade", "apply", ...options], { cwd: app, env: isolatedConsumerEnv() });
    assert.ifError(killed.error); assert.equal(killed.signal, "SIGKILL");
    assert.equal(readFileSync(join(app, changed[0].path), "utf8"), to.files[changed[0].path]);
    assert.throws(() => assertCompleteStarter(app, to, targetManifest), /incomplete_application_upgrade/);
  });
  const checkUpgradeFiles = () => {
    for (const [path, bytes] of Object.entries(owned))
      assert.deepEqual(readFileSync(join(app, path)), bytes, `owned customization changed: ${path}`);
    if (reminderTestReplaced)
      assert.equal(readFileSync(join(app, reminderInstallationTest), "utf8"), to.files[reminderInstallationTest]);
    if (editorReplacement)
      assert.equal(readFileSync(join(app, starterEditorPorts), "utf8"), to.files[starterEditorPorts]);
    if (lifecycleReplaced)
      assert.equal(readFileSync(join(app, starterLifecycle), "utf8"), to.files[starterLifecycle]);
    if (localPortUpgrade) assert.equal(readFileSync(join(app, starterCompose), "utf8"), to.files[starterCompose]);
    if (offerReplaced)
      assert.equal(readFileSync(join(app, starterSubscriptionOffer), "utf8"), to.files[starterSubscriptionOffer]);
    for (const path of displayReplacements)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
    for (const path of checkoutChanges)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
    for (const path of fixtureQuoteChanges)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
    for (const path of clientBoundaryChanges)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
    for (const path of readinessChanges)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
    for (const path of documentReplacements)
      assert.equal(readFileSync(join(app, path), "utf8"), to.files[path]);
  };
  phase("resume", () => {
    const resumed = run("apply");
    assert(resumed.files.some((file: { action: string }) => file.action === "already-applied"));
    if (careUpgrade) assert(resumed.applied.length > 0, "care upgrade resume must write remaining files");
    checkUpgradeFiles();
  });
  phase("replay", () => {
    assert.deepEqual(run("apply").applied, []); checkUpgradeFiles();
    if (beforeCatalogueApply) assert.deepEqual(catalogueOwned(), beforeCatalogueApply, "Managed apply changed owned bytes");
  });
  if (!pair.pristine && previousEffect && nextEffect && previousEffect !== nextEffect) phase("checkout-attempt-effect-reconciliation", () => {
    const current = readFileSync(settingsHost, "utf8");
    assert.equal(attemptLimitEffect.exec(current)?.[2], previousEffect);
    const reconciled = Buffer.from(current.replace(attemptLimitEffect, (_, prefix) => prefix + nextEffect));
    writeFileSync(settingsHost, reconciled);
    recordCustomization({ path: starterSettingsHost, bytes: reconciled });
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (previousQuotaCopy !== undefined && nextQuotaJourney && !pair.pristine) phase("checkout-attempt-copy-reconciliation", () => {
    const current = readFileSync(copyPath, "utf8");
    const target = readFileSync(join(pair.to, starterCheckoutCopy), "utf8");
    const reconciled = reconcileCheckoutQuotaCopy(current, previousQuotaCopy, target, nextQuotaJourney);
    writeFileSync(copyPath, reconciled);
    recordCustomization({ path: starterCheckoutCopy, bytes: reconciled });
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (predecessorCopy) phase("care-owned-reconciliation", () => {
    const target = readFileSync(join(pair.to, careCopy));
    const copy = pair.pristine ? target : mergeStarterCareFile(workspace, predecessorCopy, readFileSync(copyPath), target);
    assert.doesNotMatch(copy.toString(), /\b(?:careGuidance|confirmCancel):/u);
    writeFileSync(copyPath, copy); owned[careCopy] = copy;
    addStarterBriefFiles(app, pair.to);
    if (predecessorSettings) {
      const target = readFileSync(targetSettings);
      const merged = pair.pristine ? target : mergeStarterCareFile(workspace, predecessorSettings, readFileSync(settingsHost), target);
      writeFileSync(settingsHost, merged); owned[starterSettingsHost] = merged;
    }
    // Apply the adopter rename from packages/core/changes/starter-settings-stage1-fixes.md.
    for (const path of ["owned/store.config.ts", starterSettingsHost]) {
      const installed = join(app, path), before = readFileSync(installed, "utf8");
      const after = before.replace(/(['"])damaged_item\1/gu, "$1damaged$1");
      if (after === before) continue;
      writeFileSync(installed, after); owned[path] = Buffer.from(after);
      if (pair.evidence.customizations?.[path]) pair.evidence.customizations[path] = hash(after);
    }
    if (!pair.pristine) pair.evidence.customizations![careCopy] = hash(copy);
    assert.deepEqual(run("apply").applied, []); checkUpgradeFiles();
  });
  if (pauseSettingsAfter && pauseSettingsBefore) phase("pause-settings-reconciliation", () => {
    const target = Buffer.from(pauseSettingsAfter);
    const bytes = pair.pristine ? target : mergeStarterCareFile(workspace, pauseSettingsBefore, readFileSync(settingsHost), target);
    writeFileSync(settingsHost, bytes);
    if (pair.pristine) owned[starterSettingsHost] = bytes;
    else recordCustomization({ path: starterSettingsHost, bytes });
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  const targetGuide = join(pair.to, "node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md");
  const targetRegistry = existsSync(targetSettings) ? readFileSync(targetSettings, "utf8") : undefined;
  const guideText = existsSync(targetGuide) ? readFileSync(targetGuide, "utf8") : undefined;
  const renewalEntry = targetRenewalEnablementEntry(targetRegistry, guideText);
  const saleEntry = targetRenewalEnablementEntry(targetRegistry, guideText, "usSaleRetry");
  if (renewalEntry) phase("renewal-enabled-settings-reconciliation", () => {
    const current = readFileSync(settingsHost, "utf8");
    // Upgrades keep owned files. Apply just the missing declarations.
    const enabled = reconcileRenewalEnablement(current, renewalEntry);
    const updated = saleEntry ? reconcileRenewalEnablement(enabled, saleEntry) : enabled;
    if (updated !== current) {
      const reconciled = Buffer.from(updated);
      writeFileSync(settingsHost, reconciled);
      if (pair.pristine) owned[starterSettingsHost] = reconciled;
      else recordCustomization({ path: starterSettingsHost, bytes: reconciled });
    }
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (physicalUpgrade) phase("starter-owned-physical-reconciliation", () => {
    owned[starterStoreConfig] = migrateStarterPhysical(app, pair.to, pair.pristine === true);
    if (!pair.pristine) pair.evidence.customizations![starterStoreConfig] = hash(owned[starterStoreConfig]);
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (briefUpgrade) phase("brief-owned-reconciliation", () => {
    for (const change of briefUpgrade.reconcile(workspace, pair.to)) {
      if (pair.pristine) owned[change.path] = change.bytes;
      else recordCustomization(change);
    }
    if (!pair.pristine) {
      assert(readFileSync(join(app, starterStoreConfig), "utf8").includes("#663d57"));
      assert(readFileSync(join(app, "owned/fragments.ts"), "utf8").includes("adopter-offer-intro"));
    }
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (sourceManifest !== undefined && !Object.hasOwn(to.files, "package.json")) phase("owned-manifest-reconciliation", () => {
    const manifestPath = join(app, "package.json");
    assert.equal(readFileSync(manifestPath, "utf8"), sourceManifest);
    if (!pair.pristine) {
      const customized = JSON.parse(sourceManifest);
      customized.scripts = { ...customized.scripts, "local:check": "node --version" };
      const localBytes = Buffer.from(JSON.stringify(customized, null, 2) + "\n");
      writeFileSync(manifestPath, localBytes);
      assert.deepEqual(run("apply").applied, []);
      assert.deepEqual(readFileSync(manifestPath), localBytes);
      mkdirSync(join(app, "owned/upgrade-notes"), { recursive: true });
      writeFileSync(join(app, "owned/upgrade-notes/client-package.json.txt"), localBytes);
      recordCustomization({ path: "owned/upgrade-notes/client-package.json.txt", bytes: localBytes });
    }
    const targetBytes = Buffer.from(targetManifest);
    writeFileSync(manifestPath, targetBytes);
    owned["package.json"] = targetBytes;
    assert.deepEqual(run("apply").applied, []);
    checkUpgradeFiles();
  });
  if (catalogue130) {
    checkUpgradeFiles();
    if (!catalogueUpgrade) convertCatalogue();
  }
  rmSync(workspace, { recursive: true, force: true });
  return () => phase("installed-application-and-owned-bytes", () => {
    assertCompleteStarter(app, to, targetManifest); checkUpgradeFiles();
    if (renewalEntry) phase("installed-renewal-enable-setting", () => {
      const output = execFileSync(join(app, "node_modules/.bin/openlup"),
        ["settings", "--app", "./owned/settings-host.ts", "show", "renewal.enabled", "--json"],
        { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
      const { setting, observation } = JSON.parse(output);
      assert.equal(setting.key, "renewal.enabled");
      assert.deepEqual(setting.change, { file: "owned/renewal.config.ts", symbol: "enabled" });
      assert.equal(observation.state, "file");
      assert.equal(typeof observation.value, "boolean");
      if (saleEntry) {
        const { setting: sale, observation: value } = JSON.parse(execFileSync(join(app, "node_modules/.bin/openlup"),
          ["settings", "--app", "./owned/settings-host.ts", "show", "renewal.usSaleRetry", "--json"],
          { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 }));
        assert.deepEqual(sale.change, { file: "owned/renewal.config.ts", symbol: "usSaleRetry" });
        assert.equal(value.state, "file");
        assert.equal(value.value, false);
      }
    });
    if (Object.hasOwn(to.files, "verification-input.ts")) phase("installed-storefront-readiness", () => {
      const result = spawnSync(process.execPath, [starterLifecycle, "verify", "--json"],
        { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
      assert.ifError(result.error);
      const verification = JSON.parse(result.stdout);
      const expectedExit = Array.isArray(verification.items)
        && verification.items.some((item: { kind?: string; passed?: unknown }) => item.kind !== "composition" && item.passed === false)
        ? 1 : 2;
      assert.equal(result.status, expectedExit, result.stderr || result.stdout);
      assert.equal(verification.formatVersion, 1);
      assert.equal(verification.storefront.flows[0].id, "purchase_continuation");
      assert.equal(verification.storefront.flows[0].bound.state, "unmet");
      const flow = verification.storefront.flows[0];
      assert.equal(flow.proven.state, "not_run");
      assert(flow.proven.gaps.some((gap: { cause: string }) => gap.cause.includes("activation_pending")));
      const retained = spawnSync(process.execPath, retainedVerdictSlotArgs,
        { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
      assert.ifError(retained.error);
      assert.equal(retained.status, 0, retained.stderr || retained.stdout);
      assert.match(retained.stdout, retainedVerdictSlotPass);
      const summary = verification.storefront.sellStatus.summary;
      assert.match(summary, /^Sell status: [^\n]+$/u);
      process.stdout.write(summary + "\n");
    });
    if (Object.hasOwn(to.files, "host/server.ts") && Object.hasOwn(to.files, starterLifecycle)
      && to.files["shared/config.ts"]?.includes("const fetchBlockedPorts"))
      proveStarterPortRefusals(app, to.files["host/server.ts"].includes("hostPortFix"));
    if (Object.hasOwn(to.files, "host/fixture-mode.ts")) proveStarterFixtureRefusals(app);
    if (clientBoundaryChanges.includes("tsconfig.client-types.json") && clientBoundaryChanges.includes("host/store-operations.ts")) {
      phase("installed-starter-mount-guidance", () => proveStarterMountCollision(app));
      checkUpgradeFiles();
    }
    if (targetManifest.includes('"proof:fixture"')) proveStarterFixtureCommands(app);
    if (to.files[starterLifecycle]?.includes("function markDisposable("))
      phase("starter-disposable-proof-options", () => proveStarterDisposableProofOptions(app));
    if (catalogue130) phase("starter-1.3.0-installer-admission", () => {
      // Target packages are installed here. The role refusal witnesses a completed catalogue admission.
      assertStarterCatalogueAdmission(app, "starter_seed_runtime_role_forbidden", 3, catalogueUpgrade);
    });
    if (targetManifest.includes('"catalogue:check:source"'))
      proveStarterCatalogueWrappers(app, dirname(app), targetManifest);
    if (readStarterScripts(targetManifest)["catalogue:apply"]) {
      const result = spawnSync(process.execPath, [starterLifecycle, "catalogue", "apply", "--approve", "--json"],
        { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 2);
      const report = JSON.parse(result.stdout);
      assert.equal(report.command, "catalogue apply");
      assert.equal(report.findings[0].code, "starter_argument_unknown");
      assert.deepEqual(report.receipts, []);
    }
    if (Object.hasOwn(to.files, "lifecycle-refusals.mjs")) {
      assert(!Object.keys(to.files).some(path => path.startsWith(".context/catalogue-builds/")));
      const table = JSON.parse(execFileSync(process.execPath, [starterLifecycle, "refusals", "--json"],
        { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8" }));
      assert.equal(typeof table.starter_catalogue_build_missing?.fix, "string");
    }
    if (retireCatalogue) phase("starter-catalogue-guided-consolidation", () => {
      if (!pair.pristine) renameSync(join(app, retiredCatalogueFile), join(app, "owned/catalogue-archive.json"));
      else rmSync(join(app, retiredCatalogueFile));
      assert(!existsSync(join(app, retiredCatalogueFile)));
      if (!pair.pristine) assert.deepEqual(readFileSync(join(app, "owned/catalogue-archive.json")), owned[retiredCatalogueFile]);
    });
    if (catalogueUpgrade) phase("installed-catalogue-build-replay", () => {
      assert(adopterHashes && beforeCatalogueApply);
      const before = catalogueOwned();
      const expected = Object.fromEntries(Object.keys(adopterHashes).map(path => [path, beforeCatalogueApply[path]!]));
      proveInstalledCatalogueUpgrade(app, expected, pair.browser, undefined, migratedPort);
      assert.deepEqual(catalogueOwned(), before, "Catalogue replay changed upgraded owned bytes");
    });
  });
}

export function proveDistributionCliConsumer(consumer: string, pair?: UpgradePair): void | (() => void) {
  if (pair) return proveStarterPair(consumer, pair);
  const executable = join(consumer, "node_modules/.bin/openlup");
  const root = join(consumer, "distribution-cli-proof");
  mkdirSync(root);
  function run(args: string[], expected: number) {
    const result = spawnSync(executable, args, {
      cwd: root, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr || result.stdout);
    assert.equal(result.stderr, "");
    return result.stdout;
  }
  function json(args: string[], expected: number) {
    const report: CliReport = JSON.parse(run([...args, "--json"], expected));
    assert.equal(report.formatVersion, 1);
    assert.equal(report.exitCode, expected);
    return report;
  }
  try {
    assert.match(run(["--help"], 0), /No SQL, package installation or hooks/);
    const noApp = json(["verify"], 2);
    assert.equal(noApp.state, "unknown");
    assert.equal(Object.hasOwn(noApp, "storefront"), false);
    assert.equal(json(["verify", "--unexpected"], 64).state, "refused");
    assert.equal(json(["verify", "--app", ""], 64).state, "refused");
    assert.equal(json(["verify", "--app", "missing.mjs"], 74).state, "failed");
    assert.equal(json(["verify", "--app", "missing.mjs"], 74).findings?.[0]?.observed, "The --app module could not be loaded; raw application errors are withheld.");

    writeFileSync(join(root, "state.json"), JSON.stringify({ binder: false, schema: "previous", schedule: false }));
    writeFileSync(join(root, "app.mjs"), `
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(new URL("./state.json", import.meta.url), "utf8"));
const run = () => { throw Error("An effect must never be invoked by diagnosis"); };
export function createVerificationInput() {
 const schema = {version:"current",migration:"app-migrations/current.sql",objects:[{kind:"table",name:"public.orders"}]};
 return {
  candidate:{artifact:"app-1",configuration:"configuration-1",environment:"local",database:"local-db",schema:"current"},
  inventoryComplete:true,
  loadedPackages:[{name:"@openlup/core",version:"0.36.0",kind:"kernel"},{name:"@openlup/platform",version:"0.36.0",kind:"rail",modules:["commerce"]}],
  contributions:[{manifest:{name:"@openlup/platform",version:"0.36.0",kind:"rail",module:{id:"commerce",kind:"capability",provides:["./commerce"],dependsOn:[]},emits:[],handles:[],env:[],routes:["orders"],requiredPorts:["orders"],schedules:[{id:"order-expiry",cadenceSeconds:60}],requiredSchema:schema},handlers:[],routes:[{id:"orders",handle:run}],schedules:[{id:"order-expiry",cadenceSeconds:60,run}]}],
  vocabulary:[],exemptions:[],bindings:{ports:state.binder?{"@openlup/platform/commerce:orders":{read:run}}:{},triggers:state.schedule?{"@openlup/platform/commerce:order-expiry":run}:{},routes:{"@openlup/platform/commerce:orders":run},env:{}},
  schemaProbe:{observe:async requirement=>({database:"local-db",version:state.schema,objects:requirement.objects.map(object=>({object,present:true}))})},
 };
}
`);
    const filesBefore = readdirSync(root).sort();
    const report = json(["verify", "--app", "./app.mjs"], 1);
    assert.equal(Object.hasOwn(report, "storefront"), false);
    assert.deepEqual(readdirSync(root).sort(), filesBefore, "diagnosis created a file");
    assert(report.findings);
    assert.deepEqual(report.findings.map(item => item.code).sort(), ["OPENLUP_E_PORT_MISSING", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_SCHEMA_BEHIND"]);
    for (const finding of report.findings) {
      for (const field of ["observed", "cause", "fix", "recheck"] as const) assert.equal(typeof finding[field], "string");
      assert.deepEqual(Object.keys(finding.evidence), ["declared", "bound", "checked", "unknown"]);
      assert.equal(finding.recheck, "openlup verify --app './app.mjs' --json");
    }
    const text = run(["verify", "--app", "./app.mjs"], 1);
    for (const finding of report.findings) assert(text.includes(finding.fix));
    // Repairs use the exact binding keys and migration identity named by the report.
    assert(report.findings.find(item => item.code === "OPENLUP_E_PORT_MISSING")?.fix.includes('bindings.ports["@openlup/platform/commerce:orders"]'));
    assert(report.findings.find(item => item.code === "OPENLUP_E_SCHEDULE_UNBOUND")?.fix.includes('bindings.triggers["@openlup/platform/commerce:order-expiry"]'));
    assert(report.findings.find(item => item.code === "OPENLUP_E_SCHEMA_BEHIND")?.fix.includes("app-migrations/current.sql"));
    writeFileSync(join(root, "state.json"), JSON.stringify({ binder: true, schema: "current", schedule: true }));
    assert.equal(json(["verify", "--app", "./app.mjs"], 0).state, "ready");
    writeFileSync(join(root, "state.json"), JSON.stringify({ binder: true, schema: null, schedule: true }));
    const unknown = json(["verify", "--app", "./app.mjs"], 2);
    assert.equal(unknown.state, "unknown");
    assert(unknown.findings?.find(item => item.code === "OPENLUP_E_SCHEMA_BEHIND")?.evidence.checked.includes("Unknown"));
    writeFileSync(join(root, "bad-app.mjs"), 'throw Error("synthetic-private-detail");');
    assert(!run(["verify", "--app", "./bad-app.mjs", "--json"], 74).includes("synthetic-private-detail"));
    for (const [source, expectedObserved, expectedFix] of [
      ["export const = 1;", "The --app module could not be loaded; raw application errors are withheld.", "resolves its imports and evaluates without top-level errors"],
      ['throw new TypeError("synthetic-private-detail");', "The --app module could not be loaded; raw application errors are withheld.", "resolves its imports and evaluates without top-level errors"],
      ['export const createVerificationInput = "synthetic-private-detail";', "The loaded --app module does not export a createVerificationInput() function.", "Export a createVerificationInput() function"],
      ['export function createVerificationInput() { throw new SyntaxError("synthetic-private-detail"); }', "createVerificationInput() failed while assembling observations; raw application errors are withheld.", "assembles read-only ReadinessInput observations"],
      ['export async function createVerificationInput() { throw new TypeError("synthetic-private-detail"); }', "createVerificationInput() failed while assembling observations; raw application errors are withheld.", "assembles read-only ReadinessInput observations"],
    ] as const) {
      writeFileSync(join(root, "bad-app.mjs"), source);
      const failure = run(["verify", "--app", "./bad-app.mjs", "--json"], 74);
      const parsed: CliReport = JSON.parse(failure);
      assert.equal(parsed.formatVersion, 1);
      assert.equal(parsed.state, "failed");
      assert.equal(parsed.exitCode, 74);
      const finding = parsed.findings?.[0];
      assert(finding);
      assert.equal(finding.code, "OPENLUP_E_CLI_FAILURE");
      assert.equal(finding.observed, expectedObserved);
      assert(finding.fix.includes(expectedFix));
      assert(!failure.includes("synthetic-private-detail"));
      const failureText = run(["verify", "--app", "./bad-app.mjs"], 74);
      assert(failureText.includes(expectedObserved));
      assert(failureText.includes(expectedFix));
      assert(!failureText.includes("synthetic-private-detail"));
    }

    // The harness prepares real published packages before invoking the CLI.
    // Upgrade never extracts/installs packages; it changes only explicit app files.
    preparePublishedReleases(root);
    const app = join(root, "application");
    mkdirSync(app);
    const snapshot = (version: string) => ({ version, schema: { min: 1, max: 1 }, files: {
      "a.mjs": `
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
const version = ${JSON.stringify(version)};
const release = new URL("../releases/"+version+"/", import.meta.url);
const installed = JSON.parse(readFileSync(new URL("node_modules/@openlup/platform/package.json",release),"utf8"));
const core = JSON.parse(readFileSync(new URL("node_modules/@openlup/core/package.json",release),"utf8"));
const application = JSON.parse(readFileSync(new URL("./b.json",import.meta.url),"utf8"));
if (installed.version !== version || core.version !== version || application.dependencies["@openlup/platform"] !== version || application.dependencies["@openlup/core"] !== version) throw Error("incomplete_application_upgrade");
const require = createRequire(new URL("package.json",release));
const {planAppUpgrade} = await import(pathToFileURL(require.resolve("@openlup/platform/lifecycle")).href);
const snapshot = {version:installed.version,schema:{min:1,max:1},files:{}};
const plan = await planAppUpgrade({root:fileURLToPath(new URL("./",import.meta.url)).replace(/\\/$/,""),from:snapshot,to:snapshot,schemaVersion:1});
console.log(JSON.stringify({installedVersion:installed.version,coreVersion:core.version,executedVersion:plan.fromVersion}));
`,
      "b.json": JSON.stringify({ private: true, type: "module", dependencies: { "@openlup/core": version, "@openlup/platform": version } }),
      "theme.css": "original",
    } });
    const from = snapshot(publishedReleases[0].version), to = snapshot(publishedReleases[1].version);
    const executeApp = () => JSON.parse(execFileSync(process.execPath, [join(app, "a.mjs")], { cwd: root, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }));
    for (const [file, content] of Object.entries(from.files)) writeFileSync(join(app, file), content);
    writeFileSync(join(app, "theme.css"), "local-theme");
    writeFileSync(join(app, "owned.txt"), "local-policy");
    assert.deepEqual(executeApp(), { installedVersion: "0.35.0", coreVersion: "0.35.0", executedVersion: "0.35.0" });
    writeFileSync(join(root, "from.json"), JSON.stringify(from));
    writeFileSync(join(root, "to.json"), JSON.stringify(to));
    const options = ["--root", app, "--from", "from.json", "--to", "to.json", "--schema-version", "1"];
    writeFileSync(join(root, "malformed.json"), "{");
    const malformed = json(["upgrade", "plan", ...options.map(value => value === "from.json" ? "malformed.json" : value)], 64);
    assert.equal(malformed.state, "refused");
    assert.deepEqual(malformed.conflicts, []);
    const before = () => Object.fromEntries(readdirSync(app).sort().map(name => [name, readFileSync(join(app, name), "utf8")]));
    const original = before();
    const plan = json(["upgrade", "plan", ...options], 0);
    assert.deepEqual(before(), original);
    assert.deepEqual(plan.conflicts, []);
    assert(plan.plan && !Object.hasOwn(plan.plan, "conflicts"));
    assert.equal(plan.files?.find(item => item.path === "theme.css")?.ownership, "locally-customizable");
    assert.equal(plan.ownership?.unlisted, "application-owned");
    writeFileSync(join(app, "b.json"), "divergent");
    const divergent = before();
    const refused = json(["upgrade", "apply", ...options], 1);
    assertUpgradeConflict(refused, "b.json");
    assert(!Object.hasOwn(refused, "plan"));
    assert.deepEqual(before(), divergent, "a later sorted conflict must prevent the earlier write");
    writeFileSync(join(app, "b.json"), from.files["b.json"]);
    const preload = join(root, "interrupt.mjs");
    writeFileSync(preload, 'import { promises as fs } from "node:fs"; const rename = fs.rename.bind(fs); fs.rename = async (...args) => { await rename(...args); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };');
    const killed = spawnSync(process.execPath, ["--import", preload, executable, "upgrade", "apply", ...options, "--json"], { cwd: root, env: isolatedConsumerEnv(), timeout: 60_000 });
    assert.ifError(killed.error);
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(readFileSync(join(app, "a.mjs"), "utf8"), to.files["a.mjs"]);
    assert.throws(executeApp, /incomplete_application_upgrade/);
    const resumed = json(["upgrade", "apply", ...options], 0);
    assert.deepEqual(resumed.applied, ["b.json"]);
    const replay = json(["upgrade", "apply", ...options], 0);
    for (const completed of [resumed, replay]) {
      assert.deepEqual(completed.conflicts, []);
      assert(completed.plan && !Object.hasOwn(completed.plan, "conflicts"));
    }
    assert.deepEqual(replay.applied, []);
    assert.equal(readFileSync(join(app, "theme.css"), "utf8"), "local-theme");
    assert.equal(readFileSync(join(app, "owned.txt"), "utf8"), "local-policy");
    assert.deepEqual(executeApp(), { installedVersion: "0.36.0", coreVersion: "0.36.0", executedVersion: "0.36.0" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Uses the cold consumer's existing owned database; SQL repair is harness work. */
export function proveDistributionCliPostgres(consumer: string, connectionString: string): void {
  const root = join(consumer, "distribution-diagnosis-postgres");
  mkdirSync(root);
  const executeSql = (sql: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import pg from "pg";
    const client = new pg.Client({connectionString:${JSON.stringify(connectionString)}});
    await client.connect();
    try { await client.query(${JSON.stringify(sql)}); } finally { await client.end(); }
  `], { cwd: consumer, env: isolatedConsumerEnv(), timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  let created = false;
  try {
    executeSql("CREATE SCHEMA distribution_diagnosis; CREATE TABLE distribution_diagnosis.schema_version(version text NOT NULL); INSERT INTO distribution_diagnosis.schema_version VALUES ('previous');");
    created = true;
    writeFileSync(join(root, "state.json"), JSON.stringify({ repaired: false }));
    mkdirSync(join(root, "migrations"));
    writeFileSync(join(root, "migrations/current.sql"), "CREATE TABLE distribution_diagnosis.orders(id text PRIMARY KEY); UPDATE distribution_diagnosis.schema_version SET version='current';");
    writeFileSync(join(root, "app.mjs"), `
import pg from "pg";
import { readFileSync } from "node:fs";
import { createSchemaProbe } from "@openlup/core/readiness";
const repaired = JSON.parse(readFileSync(new URL("./state.json",import.meta.url),"utf8")).repaired;
const run = () => { throw Error("diagnosis_executed_effect"); };
export function createVerificationInput() {
 return {
  candidate:{artifact:"local",configuration:"local",environment:"local",database:${JSON.stringify(new URL(connectionString).pathname.slice(1))},schema:"current"},inventoryComplete:true,
  loadedPackages:[{name:"@openlup/core",version:"0.36.0",kind:"kernel"},{name:"@openlup/platform",version:"0.36.0",kind:"rail",modules:["commerce"]}],
  contributions:[{manifest:{name:"@openlup/platform",version:"0.36.0",kind:"rail",module:{id:"commerce",kind:"capability",provides:["./commerce"],dependsOn:[]},emits:[],handles:[],env:[],routes:[],requiredPorts:["orders"],schedules:[{id:"order-expiry",cadenceSeconds:60}],requiredSchema:{version:"current",migration:"distribution-diagnosis-postgres/migrations/current.sql",objects:[{kind:"table",name:"distribution_diagnosis.orders"}]}},handlers:[],routes:[],schedules:[{id:"order-expiry",cadenceSeconds:60,run}]}],
  vocabulary:[],exemptions:[],bindings:{ports:repaired?{"@openlup/platform/commerce:orders":{read:run}}:{},triggers:repaired?{"@openlup/platform/commerce:order-expiry":run}:{},routes:{},env:{}},
  schemaProbe:{async observe(requirement) {
   const client = new pg.Client({connectionString:${JSON.stringify(connectionString)}}); await client.connect();
   try {
    await client.query("BEGIN READ ONLY");
    return await createSchemaProbe(client,async()=>{const result=await client.query("SELECT current_database() AS database, max(version) AS version FROM distribution_diagnosis.schema_version");return result.rows[0];}).observe(requirement);
   } finally { try { await client.query("ROLLBACK"); } finally { await client.end(); } }
  }},
 };
}
`);
    const executable = join(consumer, "node_modules/.bin/openlup");
    const args = ["verify", "--app", join(root, "app.mjs")];
    const run = (expected: number, json = true) => {
      const result = spawnSync(executable, [...args, ...(json ? ["--json"] : [])], { cwd: consumer, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 60_000 });
      assert.ifError(result.error);
      assert.equal(result.status, expected, result.stderr || result.stdout);
      assert.equal(result.stderr, "");
      return result.stdout;
    };
    const report: CliReport = JSON.parse(run(1));
    assert(report.findings);
    assert(report.findings.some(item => item.code === "OPENLUP_E_PORT_MISSING"));
    assert(report.findings.some(item => item.code === "OPENLUP_E_SCHEDULE_UNBOUND"));
    assert(report.findings.some(item => item.code === "OPENLUP_E_SCHEMA_BEHIND" && item.observed.includes('"previous"')));
    assert(report.findings.some(item => item.code === "OPENLUP_E_SCHEMA_BEHIND" && item.observed === "object_absent"));
    const text = run(1, false);
    for (const finding of report.findings) assert(text.includes(finding.fix));
    const schemaFinding = report.findings.find(item => item.code === "OPENLUP_E_SCHEMA_BEHIND" && item.fix.startsWith("Apply "));
    assert(schemaFinding);
    const migration = /^Apply ([a-zA-Z0-9_./-]+) /u.exec(schemaFinding.fix)?.[1];
    assert.equal(migration, "distribution-diagnosis-postgres/migrations/current.sql");
    executeSql(readFileSync(join(consumer, migration!), "utf8"));
    writeFileSync(join(root, "state.json"), JSON.stringify({ repaired: true }));
    assert.equal(JSON.parse(run(0)).state, "ready");
  } finally {
    if (created) executeSql("DROP SCHEMA distribution_diagnosis CASCADE;");
    rmSync(root, { recursive: true, force: true });
  }
}
