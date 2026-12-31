/** Cold installed-artifact proof. Never repack or use workspace resolution. */
import { env as processEnvironment } from "node:process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkPlatformMigrationProjection } from "./platform-migration-projection.ts";
import { MARKET_PACK_CONSUMER_PROOF } from "./market-pack-consumer-proof.ts";
import { MARKET_DESCRIPTOR_CONSUMER_PROOF } from "./market-descriptor-consumer-proof.ts";
import { REFERENCE_DELEGATION_CONSUMER_PROOF } from "./reference-delegation-consumer-proof.ts";
import { assertInstalledPackages, isolatedConsumerEnv, readCurrentPackManifest } from "./pack-manifest-input.ts";
import { proveDistributionCliConsumer } from "./distribution-cli-proof.ts";
import { OPTIONAL_PEERS, assertConsumerIsolation, assertExportInventoryWithAdapters, command, consumerNode, consumerNodeAsync, killProcessGroup, platformConsumerInstallArgs, root, runNeutralStarterColdConsumer, spawnNeutralStarterConsumer } from "./cold-consumer/harness.ts";
import { compileConsumerWithTax, compileGcsConsumerAsync, compileMarketingAnalyticsConsumer, compileOperationsConsumer, compileTypeFilesBatchAsync, writeConsumerSources, writeMarketingAnalyticsConsumerSource, writeOperationsConsumerSource, writeReferenceDelegationTypesSource, writeS3LoaderConsumerSources } from "./cold-consumer/compiler.ts";
import { ACCOUNT_SUPPORT_COMPOSITION_PROOFS, ACCOUNT_SUPPORT_READ_SCENARIOS, type AccountSupportReadScenarioResult, proveAccountSupportCompositionConsumer, proveAccountSupportConsumer, proveAccountSupportReadsConsumer, proveSavedAddressFormatsConsumer, proveSelfServiceConsumer, writeAccountSupportCompositionSource } from "./cold-consumer/account-support.ts";
import { catalogMigrationExpectations, proveCatalogCompositionConsumer, proveCatalogConformanceConsumer, proveCatalogPricingPromotionsConsumer } from "./cold-consumer/catalog.ts";
import { NATIVE_DESTINATION_RUNTIME_SOURCE, proveCommerceConsumer, proveCommerceServerConsumer, proveInvoicingConsumer, proveTaxAdapterConsumer, proveTaxLocalRateTableConsumer, writeNativeDestinationConsumerSources } from "./cold-consumer/commerce.ts";
import { proveFulfillmentConsumer, proveFulfillmentPostgresWithEntry, proveG10FulfillmentConsumer, proveWarehouseAdapterConsumerWithEntry } from "./cold-consumer/fulfillment.ts";
import { provePaymentAdapterConsumerWithEntries, provePaymentsConsumer, proveSubscriptionsConsumer } from "./cold-consumer/payments-subscriptions.ts";
import { installA1HostBinding, installPartnerAcquisitionHostBinding, proveA1ReferenceBindingConsumer, proveMarketingConsumer, proveMarketingServerConsumer, provePartnerAcquisitionBindingConsumer } from "./cold-consumer/marketing-bindings.ts";
import { proveCommunicationsConsumer, proveCommunicationsPostgres, proveMarketingSyncConsumer, proveNativeCommunicationsOperations, proveResendConsumerWithImport } from "./cold-consumer/communications.ts";
import { RISK_WORKFLOW_PROOFS, proveLifecycleConsumer, proveOperationsConsumer, proveOperationsPostgres, provePortabilityConsumer, provePortabilityPostgres, proveRiskConsumer, proveRiskWorkflowConsumer, writeRiskWorkflowConsumerSource } from "./cold-consumer/operations-lifecycle.ts";
import { PLATFORM_MIGRATION_CONSUMER_PROOF, proveAdapterRefusalsWithLane, proveDockerPostgres, proveInstalledAdaptersWithLane, proveOidcRefusals, provePackagedPlatformMigrations, provePostgresOperationsWithLane } from "./cold-consumer/adapters-postgres.ts";
import { proveHeavyManagedConsumer } from "./cold-consumer/heavy-managed.ts";

export { proveNeutralStarterConsumer, starterDependencyMatchesPlatform } from "./exact-set-qualification.mjs";
export {
  OPTIONAL_PEERS, assertConsumerIsolation, consumerNode, platformConsumerInstallArgs, runNeutralStarterColdConsumer,
  compileMarketingAnalyticsConsumer, compileOperationsConsumer,
  ACCOUNT_SUPPORT_COMPOSITION_PROOFS, ACCOUNT_SUPPORT_READ_SCENARIOS, type AccountSupportReadScenarioResult,
  proveAccountSupportCompositionConsumer, proveAccountSupportConsumer, proveAccountSupportReadsConsumer,
  proveSavedAddressFormatsConsumer, proveSelfServiceConsumer,
  catalogMigrationExpectations, proveCatalogCompositionConsumer, proveCatalogConformanceConsumer,
  proveCommerceConsumer, proveCommerceServerConsumer, proveInvoicingConsumer,
  proveFulfillmentConsumer, proveG10FulfillmentConsumer,
  provePaymentsConsumer, proveSubscriptionsConsumer,
  installA1HostBinding, installPartnerAcquisitionHostBinding, proveA1ReferenceBindingConsumer,
  proveMarketingConsumer, proveMarketingServerConsumer, provePartnerAcquisitionBindingConsumer,
  proveCommunicationsConsumer, proveCommunicationsPostgres, proveMarketingSyncConsumer, proveNativeCommunicationsOperations,
  RISK_WORKFLOW_PROOFS, proveLifecycleConsumer, proveOperationsConsumer, proveOperationsPostgres,
  provePortabilityConsumer, provePortabilityPostgres, proveRiskConsumer, proveRiskWorkflowConsumer,
  PLATFORM_MIGRATION_CONSUMER_PROOF, proveOidcRefusals, provePackagedPlatformMigrations, proveHeavyManagedConsumer,
};

export const NON_ADAPTER_ENTRIES = [
  "account-support/read-contracts",
  "channels",
  "channels/contracts",
  "channels/server",
  "company-identity",
  "company-identity/contracts",
  "company-identity/server",
  "market-packs",
  "tax",
  "tax/contracts",
  "lifecycle",
  "lifecycle/contracts",
  "portability",
  "operations",
  "operations/contracts",
  "risk",
  "risk/contracts",
  "account-support",
  "account-support/contracts",
  "marketing",
  "marketing/contracts",
  "marketing/read-contracts",
  "marketing/server",
  "commerce",
  "commerce/contracts",
  "commerce/checkout-contracts",
  "commerce/read-contracts",
  "commerce/server",
  "commerce/server/destinations",
  "commerce/server/native-checkout",
  "invoicing",
  "invoicing/contracts",
  "invoicing/postgres",
  "subscriptions",
  "subscriptions/contracts",
  "subscriptions/read-contracts",
  "subscriptions/retention",
  "fulfillment",
  "fulfillment/contracts",
  "fulfillment/testing",
  "payments",
  "payments/contracts",
  "payments/read-contracts",
  "payments/testing",
  "shipping/testing",
  "bff",
  "blob/gcs",
  "catalog/contracts",
  "catalog/read-contracts",
  "communications/contracts",
  "communications/testing",
  "composition",
  "http",
  "adapter-kit",
  "recipe-guardrails",
  "accounting",
  "accounting/contracts",
  "accounting/testing",
  "observability",
  "observability/contracts",
  "observability/testing",
  "channels/testing",
  "marketing/testing",
  "identity/contracts",
  "inventory",
  "inventory/contracts",
  "kernel",
  "pricing",
  "pricing/browser",
  "pricing/contracts",
  "pricing/read-contracts",
  "promotions/contracts",
  "scheduler",
  "shipping",
  "shipping/contracts",
  "storefront",
  "storefront/testing",
] as const;

// identity, communications, promotions and catalog are adapter entries: their declarations reach data/pg types.
// Its cold runtime import/refusal is below; declarations compile after selecting peers.
export const ADAPTER_ENTRIES = [
  "account-support/postgres",
  "commerce/server/postgres",
  "fulfillment/native",
  "operations/server",
  "risk/server",
  "marketing/server/postgres",
  "blob",
  "catalog",
  "catalog/testing",
  "communications",
  "communications/klaviyo",
  "communications/resend",
  "tax/stripe",
  "payments/stripe",
  "payments/tpay",
  "fulfillment/omnipack",
  "data",
  "identity",
  "job-ledger",
  "migrations",
  "promotions",
] as const;

const TAX_ADAPTER_ENTRY = "tax/stripe";
const PRIMARY_PAYMENT_ADAPTER_ENTRY = "payments/stripe";
const SECONDARY_PAYMENT_ADAPTER_ENTRY = "payments/tpay";
const WAREHOUSE_ADAPTER_ENTRY = "fulfillment/omnipack";
const ROLE_FREE_TRANSACTION_LANE = "createPostgresRoleFreeTransactionLane";
const PG_ISREADY_COMMAND = "for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -U postgres -t 1 && exit 0; sleep 1; done; exit 1";

export const assertExportInventory = (consumer: string): readonly string[] => assertExportInventoryWithAdapters(consumer, NON_ADAPTER_ENTRIES, ADAPTER_ENTRIES);
export const compileConsumer = (consumer: string, entries: readonly string[], compiler: string): void => compileConsumerWithTax(consumer, entries, compiler, TAX_ADAPTER_ENTRY);
export const proveAdapterRefusals = (consumer: string): void => proveAdapterRefusalsWithLane(consumer, ROLE_FREE_TRANSACTION_LANE);
export const proveInstalledAdapters = (consumer: string): void => proveInstalledAdaptersWithLane(consumer, ROLE_FREE_TRANSACTION_LANE);
export const provePostgresOperations = (consumer: string, connectionString: string): void => provePostgresOperationsWithLane(consumer, connectionString, ROLE_FREE_TRANSACTION_LANE);
export const provePaymentAdapterConsumer = (consumer: string): void => provePaymentAdapterConsumerWithEntries(consumer, PRIMARY_PAYMENT_ADAPTER_ENTRY, SECONDARY_PAYMENT_ADAPTER_ENTRY);
export const proveFulfillmentPostgres = (consumer: string, connectionString: string): void => proveFulfillmentPostgresWithEntry(consumer, connectionString, WAREHOUSE_ADAPTER_ENTRY);
export const proveWarehouseAdapterConsumer = (consumer: string): void => proveWarehouseAdapterConsumerWithEntry(consumer, WAREHOUSE_ADAPTER_ENTRY);
export function proveResendConsumer(consumer: string): void {
  proveResendConsumerWithImport(consumer, `
const adapter = await import("@openlup/platform/communications/resend");
`);
}

async function runBounded(tasks: readonly (() => Promise<void>)[], limit: number): Promise<void> {
  const queue = [...tasks];
  let firstError: unknown;
  const workerCount = Math.min(limit, queue.length);
  await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    for (let task = queue.shift(); task && firstError === undefined; task = queue.shift()) {
      try {
        await task();
      } catch (error) {
        firstError ??= error;
      }
    }
  }));
  if (firstError !== undefined) throw firstError;
}

async function settleAll(promises: readonly Promise<void>[]): Promise<void> {
  const outcomes = await Promise.allSettled(promises);
  const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (rejected) throw rejected.reason;
}

export function runPlatformColdConsumer(checkout = root, environment = processEnvironment): Promise<void> {
  const manifest = environment.OPENLUP_PACK_MANIFEST, commit = environment.OPENLUP_PACK_COMMIT;
  if (!manifest || !commit || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Missing or malformed OPENLUP_PACK_MANIFEST / OPENLUP_PACK_COMMIT");
  const resolvedManifest = resolve(manifest);
  const packs = readCurrentPackManifest(checkout, resolvedManifest, commit); // Refuse before install or service startup.
  const skipStarter = environment.OPENLUP_SKIP_STARTER_CONSUMER === "1";
  command(process.execPath, ["scripts/settings-catalogue.ts"], checkout, isolatedConsumerEnv());
  const projectionErrors = checkPlatformMigrationProjection(checkout);
  if (projectionErrors.length) throw new Error(projectionErrors.join("\n"));
  const inputs = ["@openlup/core", "@openlup/platform"].map(name => {
    const pack = packs.get(name);
    if (!pack) throw new Error(`Verified manifest has no ${name} tarball (platform must be publishable in the package inventory)`);
    return pack;
  });
  return (async () => {
    const consumer = mkdtempSync(join(tmpdir(), "openlup-platform-consumer-"));
    const starterTmp = skipStarter ? null : mkdtempSync(join(tmpdir(), "openlup-starter-tmp-"));
    const starter = starterTmp ? spawnNeutralStarterConsumer(checkout, resolvedManifest, commit, starterTmp) : null;
    let starterSettled = !starter;
    const starterDone = starter
      ? starter.done.then(output => ({ ok: true as const, ...output }), error => ({ ok: false as const, error })).finally(() => { starterSettled = true; })
      : null;
    let shuttingDownBySignal = false;
    const stopStarter = async (signal: NodeJS.Signals) => {
      if (starter && starterDone && !starterSettled) {
        killProcessGroup(starter.child, signal);
        const killTimer = setTimeout(() => { killProcessGroup(starter.child, "SIGKILL"); }, 5_000);
        killTimer.unref();
        try { await starterDone; } finally { clearTimeout(killTimer); }
      }
    };
    const removeTempRoots = () => {
      rmSync(consumer, { recursive: true, force: true, maxRetries: 3 });
      if (starterTmp) rmSync(starterTmp, { recursive: true, force: true, maxRetries: 3 });
    };
    const onSignal = (signal: NodeJS.Signals) => {
      if (shuttingDownBySignal) return;
      shuttingDownBySignal = true;
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      void stopStarter(signal).finally(() => { removeTempRoots(); process.exit(signal === "SIGINT" ? 130 : 143); });
    };
    const onSigterm = () => onSignal("SIGTERM");
    const onSigint = () => onSignal("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8"));
      const locked = (name: string): string => {
        const version = lock.packages?.[`node_modules/${name}`]?.version;
        if (typeof version !== "string") throw new Error(`Missing locked consumer input: ${name}`);
        return `${name}@${version}`;
      };
      const artifacts = join(consumer, "packs"); mkdirSync(artifacts);
      const tarballs = inputs.map(pack => {
        const bytes = readFileSync(pack.path);
        if (createHash("sha256").update(bytes).digest("hex") !== pack.sha256 || `sha512-${createHash("sha512").update(bytes).digest("base64")}` !== pack.integrity) throw new Error(`Verified artifact changed before use: ${pack.name}`);
        const target = join(artifacts, `${pack.name.split("/")[1]}.tgz`); writeFileSync(target, bytes); return target;
      });
      writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "platform-cold-consumer", private: true, type: "module" }));
      const install = (packages: string[], sdkPresent = false) => process.stdout.write(command("npm", platformConsumerInstallArgs(packages, sdkPresent), consumer, isolatedConsumerEnv()));
      const packInstalled = (name: string): string => {
        const directory = join(checkout, "node_modules", name);
        if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error(`Consumer input ${name} must be an ordinary installed directory`);
        const version = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version;
        if (`${name}@${version}` !== locked(name)) throw new Error(`Consumer input ${name} differs from the lockfile`);
        const [info] = JSON.parse(command("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], directory, isolatedConsumerEnv()));
        return join(artifacts, info.filename);
      };
      install([...tarballs, ...["zod", "@types/node", "undici-types"].map(packInstalled)]);
      assertConsumerIsolation(consumer, checkout);
      const entries = assertExportInventory(consumer);
      const compiler = join(checkout, "node_modules/typescript/bin/tsc");
      const communicationsEntries = ADAPTER_ENTRIES.filter((entry) => entry.startsWith("communications/"));
      // Bounded Stage A: pre-peer typecheck batch (NodeNext + Bundler) + GCS tsc & emitted runtime check.
      await settleAll([
        compileTypeFilesBatchAsync(consumer, compiler, "pre-peers", [
          writeConsumerSources(consumer, entries, TAX_ADAPTER_ENTRY),
          ...writeNativeDestinationConsumerSources(consumer),
          ...writeS3LoaderConsumerSources(consumer),
          writeReferenceDelegationTypesSource(consumer),
          writeMarketingAnalyticsConsumerSource(consumer),
          writeAccountSupportCompositionSource(consumer),
          ...communicationsEntries.map((entry, index) => writeConsumerSources(consumer, [entry], TAX_ADAPTER_ENTRY, `consumer-comm-${index}.ts`)),
        ], { skipLibCheck: false }),
        compileGcsConsumerAsync(consumer, compiler)
          .then(() => consumerNodeAsync(consumer, 'await import("./gcs-proof.js");'))
          .then(() => { console.log("GCS cold consumer: signed PUT and stable blob export boundary passed"); }),
      ]);
      // Bounded Stage B: risk-workflow tsc batch + up to 3 concurrent read-only runtime node proofs.
      await settleAll([
        compileTypeFilesBatchAsync(consumer, compiler, "risk-workflow", [
          writeRiskWorkflowConsumerSource(consumer),
        ], { skipLibCheck: true }),
        runBounded([
          () => consumerNodeAsync(consumer, `for (const entry of ${JSON.stringify(entries)}) { await import(\`@openlup/platform/\${entry}\`); }`).then(() => undefined),
          () => consumerNodeAsync(consumer, NATIVE_DESTINATION_RUNTIME_SOURCE).then((output) => { if (output.trim()) console.log(output.trim()); }),
          () => consumerNodeAsync(consumer, MARKET_PACK_CONSUMER_PROOF).then(() => undefined),
          () => consumerNodeAsync(consumer, MARKET_DESCRIPTOR_CONSUMER_PROOF).then(() => undefined),
          () => consumerNodeAsync(consumer, REFERENCE_DELEGATION_CONSUMER_PROOF).then(() => undefined),
          () => consumerNodeAsync(consumer, readFileSync(join(root, "docs/platform/communications-conformance.mjs"), "utf8")).then(() => undefined),
        ], 3),
      ]);
      assertConsumerIsolation(consumer, checkout); // Compilation must not have supplied a peer.
      proveCatalogPricingPromotionsConsumer(consumer);
      for (const proof of RISK_WORKFLOW_PROOFS) {
        if (proof !== "NodeNext" && proof !== "Bundler") proveRiskWorkflowConsumer(consumer, compiler, proof);
      }
      proveTaxLocalRateTableConsumer(consumer);
      proveMarketingConsumer(consumer);
      proveMarketingServerConsumer(consumer);
      proveRiskConsumer(consumer);
      proveCommerceConsumer(consumer);
      proveCommerceServerConsumer(consumer);
      proveOperationsConsumer(consumer);
      provePortabilityConsumer(consumer);
      proveLifecycleConsumer(consumer);
      proveDistributionCliConsumer(consumer);
      proveCatalogCompositionConsumer(consumer);
      proveCatalogConformanceConsumer(consumer);
      proveAdapterRefusals(consumer);
      proveOidcRefusals(consumer);
      proveCommunicationsConsumer(consumer);
      proveResendConsumer(consumer);
      provePaymentAdapterConsumer(consumer);
      proveTaxAdapterConsumer(consumer, TAX_ADAPTER_ENTRY);
      proveWarehouseAdapterConsumer(consumer);
      proveMarketingSyncConsumer(consumer);
      proveInvoicingConsumer(consumer);
      proveSubscriptionsConsumer(consumer);
      proveAccountSupportConsumer(consumer);
      proveAccountSupportReadsConsumer(consumer);
      for (const proof of ACCOUNT_SUPPORT_COMPOSITION_PROOFS) {
        if (proof !== "NodeNext" && proof !== "Bundler") proveAccountSupportCompositionConsumer(consumer, compiler, proof);
      }
      proveSelfServiceConsumer(consumer);
      proveSavedAddressFormatsConsumer(consumer);
      provePaymentsConsumer(consumer);
      proveFulfillmentConsumer(consumer);
      proveG10FulfillmentConsumer(consumer);
      installPartnerAcquisitionHostBinding(consumer, checkout);
      provePartnerAcquisitionBindingConsumer(consumer);
      installA1HostBinding(consumer, checkout);
      proveA1ReferenceBindingConsumer(consumer, "imports");
      proveA1ReferenceBindingConsumer(consumer, "selection");
      install(OPTIONAL_PEERS.map(locked), true);
      assertInstalledPackages(consumer, OPTIONAL_PEERS);
      assertConsumerIsolation(consumer, checkout, false);
      await compileTypeFilesBatchAsync(consumer, compiler, "post-peers", [
        writeConsumerSources(consumer, [...entries, ...ADAPTER_ENTRIES], TAX_ADAPTER_ENTRY, "consumer-post-peers.ts"),
        writeOperationsConsumerSource(consumer),
      ], { skipLibCheck: false, env: isolatedConsumerEnv() });
      proveInstalledAdapters(consumer);
      const outboxPack = packs.get("@openlup/outbox");
      if (!outboxPack) throw new Error("Verified manifest has no @openlup/outbox tarball");
      const outboxBytes = readFileSync(outboxPack.path);
      if (createHash("sha256").update(outboxBytes).digest("hex") !== outboxPack.sha256 || `sha512-${createHash("sha512").update(outboxBytes).digest("base64")}` !== outboxPack.integrity) throw new Error("Verified artifact changed before use: @openlup/outbox");
      const outboxTarball = join(artifacts, "outbox.tgz");
      writeFileSync(outboxTarball, outboxBytes);
      install([outboxTarball]);
      assertInstalledPackages(consumer, ["@openlup/outbox"]);
      proveHeavyManagedConsumer(consumer);
      proveDockerPostgres(consumer, environment, PG_ISREADY_COMMAND, ROLE_FREE_TRANSACTION_LANE, WAREHOUSE_ADAPTER_ENTRY);
      if (starterDone) {
        const starterOutcome = await starterDone;
        if (shuttingDownBySignal) return;
        if (starterOutcome.ok) {
          if (starterOutcome.stdout) process.stdout.write(starterOutcome.stdout);
          if (starterOutcome.stderr) process.stderr.write(starterOutcome.stderr);
        } else {
          const failure = starterOutcome.error as Error & { stdout?: string; stderr?: string };
          if (failure.stdout) process.stdout.write(failure.stdout);
          if (failure.stderr) process.stderr.write(failure.stderr);
          throw failure;
        }
      }
      console.log(skipStarter
        ? "Platform cold consumer PASS; verified tarballs, isolated optional peers, no live provider (starter proof delegated)"
        : "Platform cold consumer PASS; verified tarballs, isolated optional peers, no live provider");
    } finally {
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      if (!shuttingDownBySignal) {
        await stopStarter("SIGTERM");
        removeTempRoots();
      }
    }
  })();
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length === 1 && cliArgs[0] === "--starter-only") {
    await runNeutralStarterColdConsumer();
  } else if (cliArgs.length === 0) {
    await runPlatformColdConsumer();
  } else {
    throw new Error("Use platform-cold-consumer.ts with no arguments or --starter-only");
  }
}
