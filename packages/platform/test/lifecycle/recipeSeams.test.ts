import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SCAFFOLD_DOMAINS } from "../../src/lifecycle/recipe-cli/constants.mjs";
import { discoverTier2PlatformProviders } from "../../src/recipe-guardrails/index.js";
import { runRecipeCommand } from "../../src/lifecycle/recipeCli.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STARTER = resolve(HERE, "../../../../examples/neutral-store");
const FIXTURE_CATALOG = resolve(HERE, "fixtures/recipe-catalog");
const FACTORY = "createFixtureShipAdapter";

// One synthetic recipe per kind of wiring that the public catalogue holds.
const recipes = {
  "payments/works": ["owned/payment-rail.ts", "createOwnedPaymentRail"],
  "shipping/works": ["owned/quote-shipping.ts", "createQuoteShipping"],
  "tax/misnamed": ["owned/tax-adapter.ts", "createOwnedTaxAdapter"],
  "communications/mail": ["owned/email-transport.ts", "createOwnedEmailTransport"],
  "communications/other-name": ["owned/email-transport.ts", "createOwnedMailer"],
  "communications/test-mail": ["owned/email-transport.ts", "createOwnedTestEmailTransport"],
  "fulfillment/warehouse": ["owned/fulfillment-adapter.ts", "createOwnedFulfillmentRegistry"],
  "invoicing/invoices": ["owned/invoice-provider.ts", "createOwnedInvoiceProvider"],
  "accounting/books": ["owned/accounting-exporter.ts", "createOwnedAccountingExporter"],
  "support/mounted": ["owned/host-mount.ts", "createOwnedHelpdesk"],
} as const;
type RecipeId = keyof typeof recipes;

interface Support {
  status: string;
  code: string | null;
  message: string | null;
  seam?: { file: string; symbol: string } | null;
  refused?: { code: string } | null;
  alternative?: { file: string; symbol: string } | null;
  otherUse?: string;
}
interface Report {
  state: string;
  exitCode: number;
  warnings: { code: string; recipeId: string; message: string }[];
  findings: { code: string; cause: string; fix: string }[];
  starterSeams: { recipeId: string; starterSeam: string; starterMountSymbol: string; seamSupport: Support }[];
  recipes: { recipeId: string; seamSupport: Support }[];
  seamSupport: Support;
}

const roots: string[] = [];
let catalog: string;
async function temp(name: string) {
  return fs.realpath(await fs.mkdtemp(join(tmpdir(), name)));
}
async function put(root: string, path: string, content: string) {
  await fs.mkdir(dirname(join(root, path)), { recursive: true });
  await fs.writeFile(join(root, path), content);
}

beforeAll(async () => {
  catalog = await temp("openlup-seam-catalog-");
  const source = JSON.parse(await fs.readFile(join(FIXTURE_CATALOG, "index.json"), "utf8")) as { recipes: { id: string }[] };
  const entry = source.recipes.find((item) => item.id === "shipping/fixture-ship")!;
  const entries = [];
  for (const [id, [starterSeam, starterMountSymbol]] of Object.entries(recipes)) {
    const [domain, provider] = id.split("/") as [string, string];
    await fs.cp(join(FIXTURE_CATALOG, "shipping/fixture-ship"), join(catalog, id), { recursive: true });
    const manifest = JSON.parse(await fs.readFile(join(catalog, id, "recipe.json"), "utf8")) as Record<string, object>;
    const providerKind = provider.replaceAll("-", "_");
    await put(catalog, `${id}/recipe.json`, JSON.stringify({ ...manifest, id, domain, providerKind,
      credentials: [], wiring: { ...manifest.wiring, starterSeam, starterMountSymbol } }));
    entries.push({ ...entry, id, domain, providerKind, manifestPath: `${id}/recipe.json` });
  }
  await put(catalog, "index.json", JSON.stringify({ ...source, recipes: entries }));
  return () => fs.rm(catalog, { recursive: true, force: true });
});
afterEach(async () => {
  for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** The starter's own inventory, host and owned files, or an extracted skeleton. */
async function store(layout: "full" | "skeleton" = "full") {
  const root = await temp("openlup-seam-store-");
  roots.push(root);
  if (layout === "full") {
    for (const path of ["ownership.json", "host", "owned"]) await fs.cp(join(STARTER, path), join(root, path), { recursive: true });
    return root;
  }
  execFileSync(process.execPath, [join(STARTER, "extract.mjs"), root, "--skeleton"], { stdio: "pipe" });
  return root;
}
async function run(cwd: string, args: string[]) {
  let report = {} as Report;
  let text = "";
  await runRecipeCommand(args, {
    cwd,
    setJson: () => undefined,
    renderFinding: (finding: { code: string }) => finding.code,
    emit: (value: Report, rendered: string) => { report = value; text = rendered; },
    refuse: (exitCode: number, code: string, observed: string) => { throw new Error(`${exitCode} ${code} ${observed}`); },
  });
  return { exitCode: report.exitCode, report, text };
}
const plan = (cwd: string, ...ids: RecipeId[]) => run(cwd, ["plan", ...ids, "--catalog", catalog]);
async function install(root: string, id: RecipeId) {
  const result = await run(root, ["add", id, "--catalog", catalog]);
  expect(result.exitCode).toBe(0);
  return result.report;
}
const load = (id: RecipeId, from = "./adapters") => `import { ${FACTORY} } from '${from}/${id}/server/index.ts';\n`;
async function edit(root: string, path: string, change: (text: string) => string) {
  const before = await fs.readFile(join(root, path), "utf8");
  const after = change(before);
  expect(after).not.toBe(before);
  await fs.writeFile(join(root, path), after);
}
const doctor = (root: string) => run(root, ["doctor"]);
const codes = (items: { code: string }[]) => items.map((item) => item.code).filter((code) => code !== "OPENLUP_W_RECIPE_STAGE4_OFFLINE_ONLY");

describe("recipe seams of the store in front of the command", () => {
  it("plans a working seam as before and names the real symbol for a misnamed one", async () => {
    const root = await store();
    const { exitCode, report } = await plan(root, "payments/works", "shipping/works", "tax/misnamed");
    expect(exitCode).toBe(0);
    expect(report.state).toBe("complete");
    expect(report.warnings.map((w) => [w.recipeId, w.code])).toEqual([["tax/misnamed", "OPENLUP_W_RECIPE_SEAM_RENAMED"]]);
    expect(report.starterSeams.map((s) => [s.recipeId, s.starterSeam, s.starterMountSymbol, s.seamSupport.status])).toEqual([
      ["payments/works", "owned/payment-rail.ts", "createOwnedPaymentRail", "called"],
      ["shipping/works", "owned/quote-shipping.ts", "createQuoteShipping", "called"],
      ["tax/misnamed", "owned/tax-adapter.ts", "createOwnedTaxQuoteAdapter", "called"],
    ]);
  });

  it("plans and adds state that a refused or absent seam is not called, with the working seam and other use", async () => {
    const root = await store();
    const { exitCode, report } = await plan(root, "communications/mail", "fulfillment/warehouse", "invoicing/invoices", "accounting/books");
    expect(exitCode).toBe(0);
    expect(new Set(codes(report.warnings))).toEqual(new Set(["OPENLUP_W_RECIPE_SEAM_NOT_CALLED"]));
    expect(report.warnings).toHaveLength(4);
    const support = Object.fromEntries(report.starterSeams.map((s) => [s.recipeId, s.seamSupport]));
    expect(support["communications/mail"]).toMatchObject({ status: "not-called", refused: { code: "starter_email_provider_unused" },
      alternative: { file: "owned/email-transport.ts", symbol: "createOwnedTestEmailTransport" } });
    expect(support["fulfillment/warehouse"]).toMatchObject({ refused: { code: "starter_fulfillment_provider_unused" }, alternative: null });
    expect(support["invoicing/invoices"]).toMatchObject({ refused: { code: "starter_invoice_provider_unused" } });
    expect(support["accounting/books"]).toMatchObject({ status: "not-called", refused: null });
    for (const item of Object.values(support)) expect(item.otherUse).toMatch(/storeOperations or storeJobs.*host that you compose/u);

    const human = (await run(root, ["plan", "shipping/works", "fulfillment/warehouse", "--catalog", catalog])).text;
    expect(human).toContain("WARN OPENLUP_W_RECIPE_SEAM_NOT_CALLED (fulfillment/warehouse)");
    expect(human).toContain("call it from your own storeOperations");
    expect(human).toContain("Starter seams: owned/quote-shipping.ts#createQuoteShipping <- shipping/works");
    expect(human).not.toContain("createOwnedFulfillmentRegistry <-");

    const added = await install(root, "accounting/books");
    expect(added.state).toBe("installed");
    expect(codes(added.warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_NOT_CALLED"]);
  });

  it("reports the limit of the test mail seam", async () => {
    const { report } = await plan(await store(), "communications/test-mail");
    expect(report.starterSeams[0]!.seamSupport.status).toBe("called");
    expect(report.warnings[0]).toMatchObject({ code: "OPENLUP_W_RECIPE_SEAM_LIMITED", message: expect.stringContaining("one approved test recipient") });
  });

  it("does not guess between two seams in one file", async () => {
    const { report } = await plan(await store(), "communications/other-name");
    expect(report.starterSeams[0]!.seamSupport.status).toBe("unknown");
    expect(report.warnings).toEqual([]);
  });

  it("uses the skeleton's own files", async () => {
    const root = await store("skeleton");
    const { report } = await plan(root, "shipping/works", "tax/misnamed", "communications/mail", "fulfillment/warehouse");
    const seams = Object.fromEntries(report.starterSeams.map((s) => [s.recipeId, s]));
    expect(seams["shipping/works"]).toMatchObject({ starterSeam: "owned/policies.ts", seamSupport: { status: "called", code: null } });
    expect(seams["tax/misnamed"]).toMatchObject({ starterSeam: "owned/adapters.ts", starterMountSymbol: "createOwnedTaxQuoteAdapter" });
    expect(seams["communications/mail"]!.seamSupport).toMatchObject({ status: "not-called", alternative: { file: "owned/adapters.ts" } });
    await install(root, "fulfillment/warehouse");
    await edit(root, "owned/adapters.ts", (text) => load("fulfillment/warehouse") +
      text.replace("options.adapters ?? []", `options.adapters ?? [${FACTORY}()]`));
    await edit(root, "owned/host-mount.ts", (text) => `import { quoteCarrierParcel } from './adapters.ts';\n${text}`);
    expect(codes((await doctor(root)).report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);
  });

  it.each([
    ["fulfillment/warehouse", "owned/fulfillment-adapter.ts", "options.adapters ?? []", `options.adapters ?? [${FACTORY}()]`],
    ["communications/mail", "owned/email-transport.ts", "transport: captured,\n", `transport: ${FACTORY}(),\n`],
    ["invoicing/invoices", "owned/invoice-provider.ts", "provider: null,\n", `provider: ${FACTORY}(),\n`],
  ] as const)("doctor fails when %s is connected at the refused factory", async (id, file, from, to) => {
    const root = await store();
    await install(root, id);
    await edit(root, file, (text) => load(id) + text.replace(from, to));
    const { exitCode, report } = await doctor(root);
    expect(exitCode).toBe(1);
    expect(codes(report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);
    expect(report.findings[0]!.cause).toContain("refuses to start");
  });

  it("doctor fails for a refused binding, a dead seam file, a test import and no import", async () => {
    const bound = await store();
    await install(bound, "fulfillment/warehouse");
    await put(bound, "owned/host-mount.ts", `${load("fulfillment/warehouse")}const carrier = ${FACTORY}();
export const storeOperations = [];
export const providerBindings = { savedCartPool: undefined, fulfillmentAdapters: [carrier] };
`);
    expect(codes((await doctor(bound)).report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);

    const dead = await store();
    await install(dead, "accounting/books");
    expect(codes((await doctor(dead)).report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);
    await put(dead, "owned/accounting-exporter.test.ts", load("accounting/books"));
    expect((await doctor(dead)).exitCode).toBe(1);
    await put(dead, "owned/accounting-exporter.ts", `${load("accounting/books")}export const createOwnedAccountingExporter = () => ${FACTORY}();\n`);
    const { exitCode, report } = await doctor(dead);
    expect(exitCode).toBe(1);
    expect(codes(report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);
  });

  it("doctor does not fail when the store's own code uses the recipe", async () => {
    const jobs = await store();
    await install(jobs, "accounting/books");
    await put(jobs, "owned/accounting-exporter.ts", `${load("accounting/books")}export const exporter = ${FACTORY}();\n`);
    await edit(jobs, "owned/host-mount.ts", (text) => `import { exporter } from './accounting-exporter.ts';\n${text}`);
    const own = await doctor(jobs);
    expect(own.exitCode).toBe(0);
    expect(codes(own.report.warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_UNVERIFIED"]);

    const operations = await store();
    await install(operations, "fulfillment/warehouse");
    await install(operations, "support/mounted");
    await put(operations, "owned/host-mount.ts", `import { ${FACTORY} } from './adapters/fulfillment/warehouse/server/index.ts';
import { ${FACTORY} as helpdesk } from './adapters/support/mounted/server/index.ts';
const adapter = ${FACTORY}();
export const storeOperations = [{ name: 'store.ship', handler: () => [adapter, helpdesk()] }];
export const providerBindings = { fulfillmentAdapters: [] };
`);
    const mounted = await doctor(operations);
    expect(mounted.exitCode).toBe(0);
    expect(codes(mounted.report.warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_UNVERIFIED"]);
    // The host loads host-mount.ts, so a recipe that names that file is never called dead.
    expect(mounted.report.recipes.map((r) => [r.recipeId, r.seamSupport.status])).toEqual([
      ["fulfillment/warehouse", "not-called"], ["support/mounted", "unknown"]]);
  });

  // The refused factory stays untouched, and a name of its own must not match the recipe elsewhere in the file.
  const sender = `{ providerKind: 'mail', sendTest: ${FACTORY}() }`;
  it.each([
    ["the sender default", "communications/mail", "sender: TestEmailSender | null = null", `sender: TestEmailSender | null = ${sender}`, ""],
    ["the test factory body", "communications/mail", "  if (!sender) return null;\n", `  const captured = ${sender};\n  if (!sender) return captured;\n`, ""],
    ["a top-level sender", "communications/mail", "sender: TestEmailSender | null = null", "sender: TestEmailSender | null = captured", `const captured = ${sender};\n`],
    ["a helper below the factory", "fulfillment/warehouse", "// Keep a versioned", `export function ship() {\n  const adapters = [${FACTORY}()];\n  return adapters;\n}\n// Keep a versioned`, ""],
    ["a top-level name that the factory declares too", "fulfillment/warehouse", "// Keep a versioned", `export const ship = () => adapters;\n// Keep a versioned`, `const adapters = [${FACTORY}()];\n`],
    ["a top-level name of a factory parameter", "fulfillment/warehouse", "// Keep a versioned", `export const ship = () => options;\n// Keep a versioned`, `const options = ${FACTORY}();\n`],
  ] as const)("doctor does not fail for %s", async (_name, id, from, to, top) => {
    const root = await store();
    await install(root, id);
    await edit(root, recipes[id][0], (text) => load(id) + top + text.replace(from, () => to));
    const { exitCode, report } = await doctor(root);
    expect(codes(report.findings)).toEqual([]);
    expect(exitCode).toBe(0);
    expect(codes(report.warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_UNVERIFIED"]);
  });

  it.each([
    ["a local constant", "options.adapters ?? []", `[${FACTORY}()]`],
    ["a top-level constant", "options.adapters ?? []", "options.adapters ?? carriers"],
    ["a conditional", "options.adapters ?? []", "options.adapters ? carriers : []"],
    ["a parameter default", "OwnedFulfillmentOptions = {}", "OwnedFulfillmentOptions = { adapters: carriers }"],
  ])("doctor still fails for the recipe in the refused factory through %s", async (_name, from, to) => {
    const root = await store();
    await install(root, "fulfillment/warehouse");
    await edit(root, "owned/fulfillment-adapter.ts", (text) =>
      `${load("fulfillment/warehouse")}const carriers = [${FACTORY}()];\n${text.replace(from, to)}`);
    const { exitCode, report } = await doctor(root);
    expect(exitCode).toBe(1);
    expect(codes(report.findings)).toEqual(["OPENLUP_E_RECIPE_SEAM_NOT_CALLED"]);
  });

  it("doctor counts a re-export from the refused file as own use", async () => {
    const root = await store();
    await install(root, "fulfillment/warehouse");
    await edit(root, "owned/fulfillment-adapter.ts", (text) => text + load("fulfillment/warehouse").replace("import", "export"));
    await edit(root, "owned/host-mount.ts", (text) =>
      `import { ${FACTORY} } from './fulfillment-adapter.ts';\nexport const ship = () => ${FACTORY}();\n${text}`);
    const { exitCode, report } = await doctor(root);
    expect(exitCode).toBe(0);
    expect(codes(report.warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_UNVERIFIED"]);
  });

  it.each([
    ["payments/works", "host/native-composition.ts", "createOwnedPaymentRail"],
    ["shipping/works", "host/quote-composition.ts", "createQuoteShipping"],
    ["tax/misnamed", "host/native-composition.ts", "createOwnedTaxQuoteAdapter"],
    ["communications/test-mail", "host/native-composition.ts", "createOwnedTestEmailTransport"],
  ] as const)("cannot know for %s when the host lost its call", async (id, host, symbol) => {
    const root = await store();
    const expectUnknown = async () => {
      const { exitCode, report } = await plan(root, id);
      expect([exitCode, report.state, report.warnings]).toEqual([0, "complete", []]);
      expect(report.starterSeams[0]!.seamSupport).toMatchObject({ status: "unknown", message: expect.stringContaining(host) });
    };
    // Imports, type members, help text and a bare test for the factory stay behind.
    await edit(root, host, (text) => `${text.replace(new RegExp(`\\b${symbol}(?=<Request>\\(|\\(|\\?\\.\\(| : )`, "gu"), "other")}
type Kept = { ${symbol}(input: string): void; also: typeof kept.${symbol} };
const help = 'Call ${symbol}() here'; // ${symbol}()
if (kept.${symbol}) other();\n`);
    await expectUnknown();
    await fs.rm(join(root, host));
    await expectUnknown();
  });

  it("skips files and folders that it cannot read", async () => {
    const root = await store();
    await put(root, "data/private/run.ts", "");
    await put(root, "worker/fulfillment-adapter.ts", "");
    await fs.chmod(join(root, "data/private"), 0);
    await fs.chmod(join(root, "worker/fulfillment-adapter.ts"), 0);
    try {
      const planned = await plan(root, "fulfillment/warehouse");
      expect([planned.exitCode, codes(planned.report.warnings)]).toEqual([0, ["OPENLUP_W_RECIPE_SEAM_NOT_CALLED"]]);
      expect(codes((await install(root, "fulfillment/warehouse")).warnings)).toEqual(["OPENLUP_W_RECIPE_SEAM_NOT_CALLED"]);
      expect((await doctor(root)).exitCode).toBe(1);
    } finally {
      await fs.chmod(join(root, "data/private"), 0o700);
    }
  });

  it("doctor counts a worker outside owned/, but not for a recipe at the refused factory", async () => {
    const root = await store();
    await install(root, "fulfillment/warehouse");
    await put(root, "worker/run.ts", "import '../owned/adapters/fulfillment/warehouse/server/index.ts';\n");
    const worker = await doctor(root);
    expect(worker.exitCode).toBe(0);
    expect(worker.report.warnings.find((w) => w.code === "OPENLUP_W_RECIPE_SEAM_UNVERIFIED")?.message).toContain("worker/run.ts");
    await edit(root, "owned/fulfillment-adapter.ts", (text) => load("fulfillment/warehouse") +
      text.replace("options.adapters ?? []", `options.adapters ?? [${FACTORY}()]`));
    expect((await doctor(root)).exitCode).toBe(1);
  });

  it("doctor accepts a misnamed recipe at the real seam and names that seam when it is unwired", async () => {
    const root = await store();
    await install(root, "tax/misnamed");
    const unwired = await doctor(root);
    expect(codes(unwired.report.findings)).toEqual(["OPENLUP_E_RECIPE_UNWIRED"]);
    expect(unwired.report.findings[0]!.fix).toContain("createOwnedTaxQuoteAdapter");
    await edit(root, "owned/tax-adapter.ts", (text) => load("tax/misnamed") +
      text.replace("TaxCalculationPortV1 | undefined = undefined", `TaxCalculationPortV1 | undefined = ${FACTORY}()`));
    const wired = await doctor(root);
    expect(wired.exitCode).toBe(0);
    expect(codes(wired.report.warnings)).toEqual([]);
  });

  it.each([
    ["an older starter", async (root: string) => edit(root, "ownership.json", (text) => {
      const { providerSeams: _, ...older } = JSON.parse(text) as Record<string, unknown>;
      return JSON.stringify(older);
    })],
    ["no inventory", async (root: string) => fs.rm(join(root, "ownership.json"))],
    ["an unrelated inventory", async (root: string) => put(root, "ownership.json", '{"team":"shop"}')],
    ["an unreadable inventory", async (root: string) => put(root, "ownership.json", "{")],
    ["a malformed record", async (root: string) => edit(root, "ownership.json", (text) =>
      JSON.stringify({ ...(JSON.parse(text) as object), providerSeams: { host: "x", called: [{}], refused: [] } }))],
    ["a host that calls the seam", async (root: string) => edit(root, "host/native-composition.ts", (text) =>
      text.replace(/fulfillment: Boolean\(options\?\.fulfillmentAdapters[^\n]+\n/u, ""))],
    ["a removed host", async (root: string) => fs.rm(join(root, "host/native-composition.ts"))],
    ["a custom entry point", async (root: string) => put(root, "src/server.ts", "import '../owned/fulfillment-adapter.ts';\n")],
  ])("cannot know for %s: says so and does not fail", async (_name, change) => {
    const root = await store();
    await install(root, "fulfillment/warehouse");
    await edit(root, "owned/fulfillment-adapter.ts", (text) => load("fulfillment/warehouse") +
      text.replace("options.adapters ?? []", `options.adapters ?? [${FACTORY}()]`));
    await change(root);
    const { exitCode, report } = await doctor(root);
    expect(exitCode).toBe(0);
    expect(codes(report.warnings)).toEqual([]);
    expect(report.recipes[0]!.seamSupport).toMatchObject({ status: "unknown", code: "OPENLUP_W_RECIPE_SEAM_UNKNOWN" });
    expect((await run(root, ["doctor"])).text).toContain("NOTE OPENLUP_W_RECIPE_SEAM_UNKNOWN: Cannot tell");
    const planned = await plan(root, "fulfillment/warehouse");
    expect([planned.exitCode, planned.report.state, planned.report.warnings]).toEqual([0, "complete", []]);
    expect(planned.report.starterSeams[0]).toMatchObject({ starterMountSymbol: "createOwnedFulfillmentRegistry", seamSupport: { status: "unknown" } });
  });

  it("keeps the names that the commands suggest equal to the starter's record", async () => {
    const { providerSeams } = JSON.parse(await fs.readFile(join(STARTER, "ownership.json"), "utf8")) as {
      providerSeams: Record<"called" | "refused", { file: string; symbol: string }[]>;
    };
    const known = [...providerSeams.called, ...providerSeams.refused].map((seam) => `${seam.file}#${seam.symbol}`);
    const withoutStarterSeam = Object.entries(SCAFFOLD_DOMAINS as Record<string, { starterSeam: string; starterMountSymbol: string }>)
      .filter(([, item]) => !known.includes(`${item.starterSeam}#${item.starterMountSymbol}`)).map(([domain]) => domain);
    expect(withoutStarterSeam).toEqual(["accounting", "observability", "channels"]);
    const builtIn = discoverTier2PlatformProviders(Object.fromEntries(
      ["payments", "tax", "fulfillment", "communications"].map((domain) => [`./${domain}/example`, {}])));
    expect(builtIn).toHaveLength(4);
    for (const { wiring } of builtIn) expect(known).toContain(`${wiring!.starterSeam}#${wiring!.starterMountSymbol}`);
  });
});
