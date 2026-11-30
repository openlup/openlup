import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { buildCatalogReleaseDraftV3, catalogInternalGtin, createPostgresCatalogDraftStoreV4,
  createPostgresCatalogPublicationCommands, type CatalogHeadRef } from "@openlup/platform/catalog";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog/contracts";
import { createPostgresFulfillmentStockSyncPort } from "@openlup/platform/fulfillment";
import { createPostgresOperatorIdentityStore } from "@openlup/platform/identity";
import { applyDemoSeed, demonstrationMarker } from "../../examples/neutral-store/installation/install.ts";
import { readStarterCatalogueRules, starterCatalogue } from "../../examples/neutral-store/host/editor-catalogue.ts";
import { selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import { prepareLifecycleMigrationPrefix } from "./subscriptionLifecycleClosureFixture.js";
import { hash, transaction } from "./catalogPublicationFixture.js";

type Store = Awaited<ReturnType<typeof prepareLifecycleMigrationPrefix>>;
const config = selectConfiguration("coffee");
const email = "operator@example.invalid";
const root = resolve("examples/neutral-store");
const mailbox = join(".context", "captured-messages", "identity.jsonl");

export async function serveGovernedOrderStarter(store: Store) {
  const state = await mkdtemp(join(tmpdir(), "governed-order-starter-"));
  const lifecycle = join(state, "lifecycle.mjs");
  const runtimeUrl = store.runtime.options.connectionString!;
  const publicationPassword = randomBytes(32).toString("hex");
  let host: ReturnType<typeof spawn> | undefined;
  async function close() {
    try {
      if (host && host.exitCode === null && host.signalCode === null) {
        const exited = once(host, "exit");
        host.kill("SIGTERM");
        await exited;
      }
    } finally { await rm(state, { recursive: true, force: true }); }
  }
  try {
    await cp(root, state, { recursive: true, filter: source => !["dist", ".context", "node_modules"].some(name => source === join(root, name)) });
    await symlink(resolve("node_modules"), join(state, "node_modules"), "dir");
    await store.owner.query(`COMMENT ON DATABASE postgres IS '${demonstrationMarker}'`);
    await store.owner.query(`ALTER ROLE openlup_catalog_publication PASSWORD '${publicationPassword}'`);
    const stock = createPostgresFulfillmentStockSyncPort(store.runtime, {
      sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [],
    });
    const connection = await store.owner.connect();
    try {
      await applyDemoSeed(config, { connection, installRole: "postgres", runtimeRole: "starter_runtime",
        stock, catalogueRules: readStarterCatalogueRules(), catalogueBuildDirectory: join(state, ".context/catalogue-builds"), close: async () => {} });
    } finally { connection.release(); }
    const identity = createPostgresOperatorIdentityStore({ connectionString: runtimeUrl });
    let operatorId: string;
    try { operatorId = (await identity.bootstrapFirstAdministrator({ email })).principalId; }
    finally { await identity.close(); }
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address() as { port: number };
    await new Promise<void>(done => socket.close(() => done()));
    const origin = `http://127.0.0.1:${port}`;
    const program = `
      import { createApplication } from './host/server.ts';
      import { composeNativeBindings } from './host/native-composition.ts';
      import { createOriginPolicy } from './host/origin-policy.ts';
      import { catalogueWatchdogPrincipalId, startCatalogueReadinessJobs } from './host/catalogue-readiness-jobs.ts';
      import { selectConfiguration } from './owned/store.config.ts';
      process.chdir(${JSON.stringify(state)});
      const config = selectConfiguration(${JSON.stringify(config.id)});
      const bindings = await composeNativeBindings(${JSON.stringify(runtimeUrl)}, createOriginPolicy(config,${port}), config,
        undefined,${JSON.stringify(publicationPassword)},{readinessJobs:true});
      const jobs = startCatalogueReadinessJobs(${JSON.stringify(runtimeUrl)},catalogueWatchdogPrincipalId(config));
      const server = createApplication(bindings).listen(${port}, '127.0.0.1');
      process.once('SIGTERM', () => { server.close(() => void Promise.all([bindings.close(), jobs()])); server.closeIdleConnections(); });
    `;
    host = spawn(process.execPath, ["--input-type=module", "-", "--configuration", config.id, "--port", String(port)],
      { cwd: state, stdio: ["pipe", "ignore", "ignore"] });
    host.stdin!.end(program);
    await expect.poll(async () => (await fetch(origin + "/api/config").catch(() => undefined))?.status, { timeout: 12_000 }).toBe(200);

    const grams = { dimension: "mass", unit: "openlup:g", unscaled: "100", scale: 0 } as const;
    const type = starterCatalogue().current!;
    const declaration = {
      draftId: randomUUID(),
      product: { namespace: "fixture", type: { key: type.key, version: type.version },
        slug: "governed-price-article", name: "Governed price article", presentation: { title: "Governed price article" },
        skus: [{ code: "GOVERNED-PRICE-ARTICLE", title: "Governed price article", options: {}, netContent: grams,
          grossMass: { ...grams, unscaled: "120" }, logisticsRef: "fixture:article",
          identifiers: [{ scheme: "gs1:gtin" as const, issuer: "fixture", value: catalogInternalGtin(512), packagingLevel: "unit" as const }],
          sell: { oneTime: true, subscription: true } }],
      },
      basePrices: { "GOVERNED-PRICE-ARTICLE": 3400 },
      copyPresentation: { title: "Revised governed article" },
    };
    const { release } = buildCatalogReleaseDraftV3(declaration.product);
    const sku = release.payload.skus[0]!;
    await appendFile(join(state, "owned/catalogue.ts"),
      `\nexport const catalogueProduct = ${JSON.stringify(declaration)};\n`);
    const childPrelude = `
      import { syncBuiltinESMExports } from 'node:module';
      import { readFile } from 'node:fs/promises';
      import readline from 'node:readline/promises';
      Object.defineProperty(process.stdin,'isTTY',{value:true});
      Object.defineProperty(process.stderr,'isTTY',{value:true});
      let lineCount = 0;
      readline.createInterface = () => ({on(){},close(){},async question(prompt) {
        if (prompt.startsWith('Email for the active administrator')) {
          try { lineCount = (await readFile(${JSON.stringify(join(state, mailbox))},'utf8')).trim().split('\\n').length; }
          catch {}
          return ${JSON.stringify(email)};
        }
        if (prompt) return 'approve';
        for (let attempt=0;attempt<100;attempt++) {
          const content = await readFile(${JSON.stringify(join(state, mailbox))},'utf8').catch(()=> '');
          const next = content.trim().split('\\n').slice(lineCount).filter(Boolean).map(JSON.parse).find(row=>row.email===${JSON.stringify(email)});
          if (next?.token) return next.token;
          await new Promise(resolve=>setTimeout(resolve,30));
        }
        throw new Error('Operator challenge was not delivered');
      }});
      syncBuiltinESMExports();
    `;
    const preload = "data:text/javascript;base64," + Buffer.from(childPrelude).toString("base64");
    async function apply(copy: boolean) {
      // Move only consumed fixture challenges outside the rate-limit window.
      // Every CLI invocation still requests and redeems a fresh challenge.
      await store.owner.query(`UPDATE public.operator_identity_challenges c
        SET created_at=c.created_at-interval '61 seconds',expires_at=c.expires_at-interval '61 seconds'
        FROM public.platform_human_principals p
        WHERE c.principal_id=p.principal_id AND p.email=$1 AND c.used_at IS NOT NULL
          AND c.created_at>clock_timestamp()-interval '60 seconds'`, [email]);
      const subprocess = spawn(process.execPath, ["--import", preload, lifecycle, "catalogue", "apply",
        ...(copy ? ["--copy"] : []), "--configuration", config.id, "--json"],
      { cwd: state, env: { OPENLUP_STARTER_PORT: String(port) }, stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      subprocess.stdout!.setEncoding("utf8").on("data", chunk => { output += chunk; });
      const timeout = setTimeout(() => subprocess.kill("SIGTERM"), 30_000);
      try {
        const [exitCode] = await once(subprocess, "close");
        return { exitCode, report: JSON.parse(output.trim()) };
      } finally { clearTimeout(timeout); }
    }

    async function prepareReadinessPublish(priceList: string) {
      const { release, activation } = buildCatalogReleaseDraftV3({
        ...declaration.product, slug: "governed-activation-article",
        skus: [{ ...declaration.product.skus[0]!, code: "GOVERNED-ACTIVATION-ARTICLE",
          identifiers: [{ scheme: "gs1:gtin", issuer: "fixture", value: catalogInternalGtin(513), packagingLevel: "unit" }] }],
      });
      const registry = starterCatalogue(join(state, ".context/catalogue-builds")).registry;
      const commands = createPostgresCatalogPublicationCommands({
        catalogPublicationOwner: { run: work => transaction(store.owner, work) }, registry,
        authorizeHuman: async () => ({ ok: true, userId: operatorId, role: "admin", isMachineActor: false }),
      });
      const human = (await commands.authorize(null))!;
      const draftId = randomUUID(), productId = release.payload.product.id;
      async function prepare(payload: typeof release.payload, revision: number, expectedHead: CatalogHeadRef | null) {
        const canonicalCommand = canonicalCatalogDraftJson({ schemaVersion: payload.schemaVersion,
          action: revision === 1 ? "create" : "revise", draftId, commandKey: randomUUID(), expectedRevision: revision - 1, payload });
        expect((await createPostgresCatalogDraftStoreV4(store.owner).apply({
          canonicalCommand, fingerprint: hash(canonicalCommand), actorId: operatorId,
        })).outcome).toBe("committed");
        const candidate = await commands.prepareCandidate({ draftId, draftRevision: revision, expectedHead }, human);
        if (!("candidateRef" in candidate) || !candidate.preparation?.postStateDigest)
          throw new Error("The starter fixture could not prepare a publication");
        const target = { productId, candidateRef: candidate.candidateRef, candidateDigest: candidate.candidateDigest };
        expect((await commands.execute({ ...target, action: "approve", commandKey: randomUUID(),
          postStateDigest: candidate.preparation.postStateDigest }, human)).outcome).toBe("committed");
        return { ...target, action: "publish" as const, expectedHead, changes: [], commandKey: randomUUID() };
      }
      const issued = await commands.execute(await prepare(release.payload, 1, null), human);
      if (issued.outcome !== "committed" || !("head" in issued.receipt)) throw new Error("The fixture release did not commit");
      await store.owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
        VALUES($1,$2,'one_time',3400,clock_timestamp())`, [priceList, release.payload.skus[0]!.id]);
      const candidate = await prepare(activation.payload, 2, issued.receipt.head);
      const head = async () => (await store.owner.query("SELECT publication_id,revision FROM public.catalog_publication_heads WHERE product_id=$1",
        [productId])).rows[0]!;
      return { head, publish: () => commands.execute(candidate, human) };
    }

    return { apply, close, prepareReadinessPublish, productId: release.payload.product.id, skuId: sku.id };
  } catch (error) {
    await close();
    throw error;
  }
}
