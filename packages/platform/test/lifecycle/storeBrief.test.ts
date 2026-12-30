import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readInput } from "../../src/lifecycle/brief/files.js";
import { readImageFacts } from "../../src/lifecycle/brief/image.js";
import { briefSchema, describeField } from "../../src/lifecycle/brief/schema.js";
import { checkStoreBrief, storeBriefJsonSchema, type StoreBrief } from "../../src/lifecycle/index.js";
import encoded from "./fixtures/brief-images.json" with { type: "json" };

// The real functions, with their calls counted.
vi.mock("../../src/lifecycle/brief/files.js", { spy: true });
vi.mock("../../src/lifecycle/brief/image.js", { spy: true });

const storeSchema = z.fromJSONSchema(storeBriefJsonSchema as z.core.JSONSchema.JSONSchema);
const recheck = "run the check again";
const folders: string[] = [];
afterEach(async () => { vi.clearAllMocks(); await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true }))); });

function png(width: number, height: number) {
  const bytes = Buffer.alloc(40);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const jpeg = Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000ffc0001108012c019003", "hex"), Buffer.alloc(20)]);
// A Huffman table (C4) whose first bytes would read as 0 by 0 pixels stands before the frame header.
const jpegWithTable = Buffer.concat([jpeg.subarray(0, 20), Buffer.from("ffc4000900000000000000", "hex"), jpeg.subarray(20)]);
const webpOf = (kind: string, ...body: number[]) => Buffer.concat([Buffer.from(`RIFF\x20\0\0\0WEBP${kind}\x0a\0\0\0`, "latin1"), Buffer.from(body), Buffer.alloc(16)]);
const vp8 = (width: number) => webpOf("VP8 ", 0, 0, 0, 0x9d, 1, 0x2a, width & 255, width >> 8, 0x2c, 1);
const vp8l = (width: number) => webpOf("VP8L", 0x2f, (width - 1) & 255, ((width - 1) >> 8) | 0xc0, 0x4a, 0);
const webp = Buffer.concat([Buffer.from("RIFF\x20\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0", "latin1"), Buffer.from([0x8f, 1, 0, 0x2b, 1, 0]), Buffer.alloc(8)]);
const box = (name: string, ...content: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + Buffer.concat(content).length, 0); head.write(name, 4, "latin1");
  return Buffer.concat([head, ...content]);
};
function avif(...sizes: [number, number][]) {
  const declared = sizes.map(([width, height]) => { const size = Buffer.alloc(12); size.writeUInt32BE(width, 4); size.writeUInt32BE(height, 8); return box("ispe", size); });
  return Buffer.concat([box("ftyp", Buffer.from("avif\0\0\0\0mif1", "latin1")), box("meta", Buffer.alloc(4), box("iprp", box("ipco", ...declared)))]);
}

const product = (index = 1): Record<string, unknown> => ({
  slug: `product-${index}`, sku: `P-${index}`, name: "Magnesium", description: "Magnesium glycinate", details: "Take two with food",
  contents: "60 capsules", price: "29.00", subscribable: true, stock: 120, netWeightG: 90,
});
const brief = (): any => ({ // eslint-disable-line @typescript-eslint/no-explicit-any -- cases break single fields of plain JSON
  format: "openlup.brief/v1",
  store: { id: "northleaf", mode: "test_store" },
  brand: {
    name: "Northleaf", strapline: "Daily supplements, delivered", description: "Simple daily supplements.", supportEmail: "help@northleaf.example",
    colors: { ink: "#14231b", paper: "#fbfaf6", accent: "#1f6b45", accentInk: "#ffffff", border: "#d9ddd3" },
    hero: { image: "images/hero.png", alt: "Three bottles", title: "Feel steady", body: "Pick a routine." },
  },
  market: { country: "US", currency: "USD", locale: "en", timezone: "America/New_York" },
  products: [product(1), product(2)],
  plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: "10" },
  shipping: { flat: "5.00", freeFrom: "50" },
  tax: { mode: "not_calculated_test_only" },
  providers: { payments: "simulator", email: "capture", tax: "none", shipping: "manual" },
  target: { kind: "local" },
});
const header = "slug,sku,name,description,details,contents,price,subscribable,stock,net_weight_g,gtin,image,image_alt,warning";
const line = (values: Partial<Record<string, string>> = {}) => header.split(",").map(name => values[name]
  ?? ({ slug: "magnesium", sku: "MAG-60", name: "Magnesium", description: "Text", details: "Text", contents: "60", price: "29.00", subscribable: "true", stock: "120", net_weight_g: "90" } as Record<string, string>)[name] ?? "").join(",");

async function check(input: unknown, files: Record<string, string | Buffer> = {}, prepare?: (folder: string) => Promise<unknown>) {
  const folder = await mkdtemp(join(tmpdir(), "store-brief-"));
  folders.push(folder);
  const all = { "images/hero.png": png(1200, 600), "brief.json": typeof input === "string" || Buffer.isBuffer(input) ? input : JSON.stringify(input), ...files };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), content);
  }
  await prepare?.(folder);
  return checkStoreBrief({ briefPath: join(folder, "brief.json"), recheck });
}
const withCsv = (text: string | Buffer, files = {}) => check({ ...brief(), products: { file: "products.csv" } }, { "products.csv": text, ...files });
const spots = (report: Awaited<ReturnType<typeof check>>) => report.findings.map(({ code, location }) =>
  [code, location.file, location.row, location.column, location.pointer]);

it("accepts the complete example in the guide", async () => {
  const guide = await readFile(new URL("../../../core/docs/guide/start/store-from-a-brief.md", import.meta.url), "utf8");
  const example = /```json\n(\{\n {2}"format": "openlup\.brief\/v1"[\s\S]*?)```/u.exec(guide)?.[1];
  const folder = await mkdtemp(join(tmpdir(), "brief-"));
  folders.push(folder);
  await writeFile(join(folder, "brief.json"), String(example));
  expect(await checkStoreBrief({ briefPath: join(folder, "brief.json"), recheck })).toMatchObject({ status: "valid", findings: [] });
});

describe("checkStoreBrief accepts", () => {
  it("returns the same normal form for inline, JSON and CSV products", async () => {
    const rows = [
      { ...product(1), gtin: "4006381333931", image: "images/hero.png", imageAlt: "Bottle, front", warning: "Contains \"soy\"" },
      { ...product(2), subscribable: false },
    ];
    const csv = `\ufeff${header}\r\n${line({ slug: "product-1", sku: "P-1", description: "Magnesium glycinate", details: "Take two with food", contents: "60 capsules",
      gtin: "4006381333931", image: "images/hero.png", image_alt: '"Bottle, front"', warning: '"Contains ""soy"""' })}\r\n${line({
      slug: "product-2", sku: "P-2", description: "Magnesium glycinate", details: "Take two with food", contents: "60 capsules", subscribable: "FALSE" })}\r\n`;
    const inline = await check({ ...brief(), products: rows });
    const json = await check({ ...brief(), products: { file: "data/products.json" } }, { "data/products.json": JSON.stringify(rows) });
    expect(inline.findings).toEqual([]);
    expect(json).toEqual(inline);
    expect(await withCsv(csv)).toEqual(inline);
    expect(inline.brief).toMatchObject({
      products: [
        { sku: "P-1", priceMinor: 2900, subscribable: true, oneTime: true, permittedPurchaseModes: ["one_time", "subscription"], warning: 'Contains "soy"' },
        { sku: "P-2", subscribable: false, oneTime: true, permittedPurchaseModes: ["one_time"] },
      ],
      plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountBps: 1000 },
      offer: { profile: "one_time_with_subscriptions", leadingMode: "one_time", permittedPurchaseModes: ["one_time", "subscription"] },
      shipping: { flatMinor: 500, freeFromMinor: 5000 },
    });
    expect(inline.brief?.products[0]).not.toHaveProperty("price");
    expect(inline.brief?.products[1]).not.toHaveProperty("gtin");
  });

  it("supports all three commercial profiles, per-SKU oneTime eligibility (JSON and CSV), returns, US exclusive test tax table, and optional operator", async () => {
    const oneTimeOnly = brief();
    delete oneTimeOnly.plans;
    oneTimeOnly.products = [{ ...product(1), subscribable: false }];
    const oneTimeReport = await check(oneTimeOnly);
    expect(oneTimeReport.status).toBe("valid");
    expect(oneTimeReport.brief?.offer).toEqual({ profile: "one_time_only", leadingMode: "one_time", permittedPurchaseModes: ["one_time"] });
    expect(oneTimeReport.brief?.products[0]).toMatchObject({ subscribable: false, oneTime: true, permittedPurchaseModes: ["one_time"] });

    const subFirstMixed = {
      ...brief(),
      offer: { leadingMode: "subscription" },
      products: [
        { ...product(1), subscribable: true, oneTime: false },
        { ...product(2), subscribable: true, oneTime: true },
        { ...product(3), subscribable: false, oneTime: true },
      ],
      returns: { days: 30, reasons: [{ code: "changed_mind", label: "Changed my mind" }, { code: "damaged", label: "Damaged item" }] },
      tax: { mode: "us_exclusive_test_table" },
      providers: { payments: "simulator", email: "capture", tax: "local-test-table", shipping: "manual" },
      operator: { email: "owner@northleaf.example" },
    };
    const subFirstReport = await check(subFirstMixed);
    expect(subFirstReport.findings).toEqual([]);
    expect(subFirstReport.brief?.offer).toEqual({ profile: "subscription_first", leadingMode: "subscription", permittedPurchaseModes: ["one_time", "subscription"] });
    expect(subFirstReport.brief?.products.map(({ sku, oneTime, permittedPurchaseModes }) => ({ sku, oneTime, permittedPurchaseModes }))).toEqual([
      { sku: "P-1", oneTime: false, permittedPurchaseModes: ["subscription"] },
      { sku: "P-2", oneTime: true, permittedPurchaseModes: ["one_time", "subscription"] },
      { sku: "P-3", oneTime: true, permittedPurchaseModes: ["one_time"] },
    ]);
    expect(subFirstReport.brief?.returns).toEqual({ days: 30, reasons: [{ code: "changed_mind", label: "Changed my mind" }, { code: "damaged", label: "Damaged item" }] });
    expect(subFirstReport.brief?.tax).toEqual({ mode: "us_exclusive_test_table" });
    expect(subFirstReport.brief?.operator).toEqual({ email: "owner@northleaf.example" });

    // Subscription-only store (all SKUs oneTime: false) works both with explicit subscription leadingMode and when offer is omitted.
    const subOnlyInput = { ...brief(), products: [{ ...product(1), subscribable: true, oneTime: false }] };
    const subOnlyReport = await check(subOnlyInput);
    expect(subOnlyReport.findings).toEqual([]);
    expect(subOnlyReport.brief?.offer).toEqual({ profile: "subscription_first", leadingMode: "subscription", permittedPurchaseModes: ["subscription"] });
    expect(subOnlyReport.brief?.products[0]?.permittedPurchaseModes).toEqual(["subscription"]);

    // Omitting offer.leadingMode with a mix of subscription-only and dual-mode products derives subscription_first cleanly.
    const mixedOmittedLead = {
      ...brief(),
      products: [
        { ...product(1), subscribable: true, oneTime: false },
        { ...product(2), subscribable: true, oneTime: true },
      ],
    };
    const mixedOmittedReport = await check(mixedOmittedLead);
    expect(mixedOmittedReport.findings).toEqual([]);
    expect(mixedOmittedReport.brief?.offer).toEqual({ profile: "subscription_first", leadingMode: "subscription", permittedPurchaseModes: ["one_time", "subscription"] });

    // CSV one_time column produces the exact same normalized form as inline JSON (including derived subscription_first).
    const csvHeader = `${header},one_time`;
    const csvRows = [
      csvHeader,
      `${line({ slug: "product-1", sku: "P-1", description: "Magnesium glycinate", details: "Take two with food", contents: "60 capsules", subscribable: "true" })},FALSE`,
      `${line({ slug: "product-2", sku: "P-2", description: "Magnesium glycinate", details: "Take two with food", contents: "60 capsules", subscribable: "true" })},`,
    ].join("\n");
    const csvReport = await withCsv(csvRows);
    expect(csvReport.findings).toEqual([]);
    expect(csvReport.brief?.offer).toEqual({ profile: "subscription_first", leadingMode: "subscription", permittedPurchaseModes: ["one_time", "subscription"] });
    expect(csvReport.brief?.products.map(({ sku, oneTime, permittedPurchaseModes }) => ({ sku, oneTime, permittedPurchaseModes }))).toEqual([
      { sku: "P-1", oneTime: false, permittedPurchaseModes: ["subscription"] },
      { sku: "P-2", oneTime: true, permittedPurchaseModes: ["one_time", "subscription"] },
    ]);

    // External tax provider names remain valid when tax.mode is not_calculated_test_only so startup/readiness reports them as unbound.
    const externalTax = { ...brief(), providers: { ...brief().providers, tax: "acme-tax" } };
    expect((await check(externalTax)).findings).toEqual([]);
  });

  it("fills in the store mode and allows a brief without plans, images or free shipping", async () => {
    const input = brief();
    delete input.store.mode; delete input.plans; delete input.brand.hero.image; delete input.shipping.freeFrom;
    input.products = [{ ...product(), subscribable: false }];
    input.target = { kind: "server", publicOrigin: "https://shop.example" };
    const report = await check(input);
    expect(report.findings).toEqual([]);
    expect(report.brief?.store.mode).toBe("test_store");
    expect(report.brief?.shipping).toEqual({ flatMinor: 500 });
  });

  // Complete pictures of 96 by 64 pixels, written by the named programs and compressed.
  it.each(Object.entries(encoded))("reads a real %s", async (_, content) => {
    expect((await check(brief(), { "images/hero.png": gunzipSync(Buffer.from(content, "base64")) })).findings).toEqual([]);
  });

  it.each([["JPEG", jpeg], ["JPEG with a table first", jpegWithTable], ["WebP", webp], ["lossy WebP", vp8(400)], ["lossless WebP", vp8l(400)], ["AVIF", avif([160, 90], [1600, 900])]])("reads a %s image whatever its name", async (_, bytes) => {
    expect((await check(brief(), { "images/hero.png": bytes })).findings).toEqual([]);
  });
});

it("reports each image file once with the digest of the bytes that it checked", async () => {
  const bytes = png(1200, 600), input = { ...brief(), products: [{ ...product(1), image: "images/hero.png", imageAlt: "Bottle" }, { ...product(2), image: "copy.jpg", imageAlt: "Bottle" }] };
  const report = await check(input, { "copy.jpg": webp });
  expect(report.status === "valid" && report.images).toEqual(Object.fromEntries([["images/hero.png", bytes, "png"], ["copy.jpg", webp, "webp"]]
    .map(([name, content, format]) => [name, { sha256: createHash("sha256").update(content!).digest("hex"), bytes: content!.length, format }])));
});

describe("checkStoreBrief at the limits", () => {
  it("accepts values at the store's own limits", async () => {
    const input = brief();
    input.brand.supportEmail = `${"a".repeat(241)}@shop.example`;
    input.brand.colors = { ink: "#14231B", paper: "#FFFFFF", accent: "#767676", accentInk: "#FFFFFF", border: "#D9ddd3" };
    Object.assign(input.products[0], { slug: "a".repeat(80), sku: "A".repeat(80), stock: 0, netWeightG: 1, price: "21474836.47" });
    Object.assign(input.products[1], { stock: 2_147_483_647, netWeightG: 2_147_483_647 });
    const report = await check(input);
    expect(report.findings).toEqual([]);
    expect(storeSchema.safeParse(input).success).toBe(true);
  });

  it.each(["UTC", "America/New_York", "America/Toronto", "Etc/GMT", "America/Kentucky/Louisville"])("accepts the time zone %s", async timezone => {
    expect((await check({ ...brief(), market: { ...brief().market, timezone } })).findings).toEqual([]);
  });

  it.each([
    ["an emoji made with a zero-width joiner", "For the \u{1f468}\u200d\u{1f469}\u200d\u{1f467}"], ["a zero-width non-joiner", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"],
    ["a line feed", "One\nTwo"], ["a no-break space and a soft hyphen", "10\u00a0g mag\u00adnesium"], ["right-to-left letters", "\u05e9\u05dc\u05d5\u05dd"],
  ])("accepts text with %s", async (_, text) => {
    const input = brief();
    input.brand.name = text; input.products[0].name = text;
    expect((await check(input)).findings).toEqual([]);
  });

  it("treats a CSV row of empty cells as blank and still counts it", async () => {
    const commas = ",".repeat(header.split(",").length - 1);
    expect((await withCsv(`${header}\n${line()}\n${commas}\n`)).status).toBe("valid");
    expect(spots(await withCsv(`${header}\n${commas}\n${line({ name: "" })}`))).toEqual([["brief_field_required", "products.csv", 3, "name", "/products/0/name"]]);
  });
});

type Case = [name: string, change: (input: any) => void, ...expected: [code: string, pointer: string][]]; // eslint-disable-line @typescript-eslint/no-explicit-any -- as above
const inlineCases: Case[] = [
  ["another format", input => { input.format = "openlup.brief/v2"; input.store = 1; }, ["brief_format_unsupported", "/format"]],
  ["no format", input => { delete input.format; }, ["brief_field_required", "/format"]],
  ["an unknown field", input => { input.brand.supportEmial = "x"; }, ["brief_field_unknown", "/brand"]],
  ["an unknown field with a slash", input => { input["a/b~c"] = 1; }, ["brief_field_unknown", ""]],
  ["a missing section", input => { delete input.shipping; }, ["brief_field_required", "/shipping"]],
  ["a section of the wrong type", input => { input.brand = "Northleaf"; }, ["brief_type_invalid", "/brand"]],
  ["a store id with a capital", input => { input.store.id = "Northleaf"; }, ["brief_store_id_invalid", "/store/id"]],
  ["a store id that the starter refuses", input => { input.store.id = "north--leaf"; }, ["brief_store_id_invalid", "/store/id"]],
  ["live mode", input => { input.store.mode = "live"; }, ["brief_unsupported", "/store/mode"]],
  ["an unknown mode", input => { input.store.mode = "prod"; }, ["brief_value_invalid", "/store/mode"]],
  ["HTML in text", input => { input.brand.name = "<b>North</b>"; }, ["brief_text_invalid", "/brand/name"]],
  ["blank text", input => { input.brand.hero.alt = " "; }, ["brief_text_invalid", "/brand/hero/alt"]],
  ["two addresses", input => { input.brand.supportEmail = "a@b.example,c@d.example"; }, ["brief_email_invalid", "/brand/supportEmail"]],
  ["a short color", input => { input.brand.colors.border = "#ddd"; }, ["brief_color_invalid", "/brand/colors/border"]],
  ["low contrast", input => { input.brand.colors.accentInk = "#2f7b55"; }, ["brief_contrast_low", "/brand/colors/accentInk"]],
  ["contrast just below the limit", input => { input.brand.colors.paper = "#ffffff"; input.brand.colors.accent = "#777777"; input.brand.colors.accentInk = "#000000"; }, ["brief_contrast_low", "/brand/colors/accent"]],
  ["pale links", input => { input.brand.colors.accent = "#c0d8c8"; input.brand.colors.accentInk = "#000000"; }, ["brief_contrast_low", "/brand/colors/accent"]],
  ["another country", input => { input.market.country = "CA"; }, ["brief_unsupported", "/market/country"]],
  ["another currency", input => { input.market.currency = "EUR"; }, ["brief_unsupported", "/market/currency"]],
  ["another language", input => { input.market.locale = "pl"; }, ["brief_unsupported", "/market/locale"]],
  ["a country name", input => { input.market.country = "Canada"; }, ["brief_value_invalid", "/market/country"]],
  ["an unknown time zone", input => { input.market.timezone = "EST5"; }, ["brief_time_zone_invalid", "/market/timezone"]],
  ...["US/EASTERN", "AMERICA/Toronto", "america/new_york"].map((timezone): Case =>
    [`the time zone spelling ${timezone}`, input => { input.market.timezone = timezone; }, ["brief_time_zone_invalid", "/market/timezone"]]),
  ["a long address", input => { input.brand.supportEmail = `${"a".repeat(242)}@shop.example`; }, ["brief_email_invalid", "/brand/supportEmail"]],
  ["a long SKU", input => { input.products[0].sku = "A".repeat(81); }, ["brief_sku_invalid", "/products/0/sku"]],
  ["a lower-case SKU", input => { input.products[0].sku = "mag-60"; }, ["brief_sku_invalid", "/products/0/sku"]],
  ["a long slug", input => { input.products[0].slug = "a".repeat(81); }, ["brief_slug_invalid", "/products/0/slug"]],
  ["a slug with a capital", input => { input.products[0].slug = "Magnesium"; }, ["brief_slug_invalid", "/products/0/slug"]],
  ["too much stock", input => { input.products[0].stock = 2_147_483_648; }, ["brief_number_invalid", "/products/0/stock"]],
  ["a weight of zero", input => { input.products[0].netWeightG = 0; }, ["brief_number_invalid", "/products/0/netWeightG"]],
  ["too much weight", input => { input.products[0].netWeightG = 2_147_483_648; }, ["brief_number_invalid", "/products/0/netWeightG"]],
  ["an interval as text, without a second finding for the default", input => { input.plans = { cadencesDays: ["30"], defaultCadenceDays: 30, discountPercent: "10" }; }, ["brief_plan_invalid", "/plans/cadencesDays/0"]],
  ["a wildcard origin", input => { input.target = { kind: "server", publicOrigin: "https://*.shop.example" }; }, ["brief_origin_invalid", "/target/publicOrigin"]],
  ...["./images/hero.png", "images//hero.png", "/images/hero.png", "images/hero.png/"].map((image): Case =>
    [`the path ${image}`, input => { input.brand.hero.image = image; }, ["brief_path_invalid", "/brand/hero/image"]]),
  ["no products", input => { input.products = []; }, ["brief_products_invalid", "/products"]],
  ["too many products", input => { input.products = Array.from({ length: 501 }, (_, index) => product(index)); }, ["brief_products_invalid", "/products"]],
  ["a price as a number", input => { input.products[1].price = 29; }, ["brief_price_invalid", "/products/1/price"]],
  ["a free product", input => { input.products[1].price = "0.00"; }, ["brief_price_invalid", "/products/1/price"]],
  ["a price above the store's limit", input => { input.products[1].price = "21474836.48"; }, ["brief_price_invalid", "/products/1/price"]],
  ["a price that the discount removes", input => { input.products[1].price = "0.01"; }, ["brief_price_invalid", "/products/1/price"]],
  ["a negative stock", input => { input.products[0].stock = -1; }, ["brief_number_invalid", "/products/0/stock"]],
  ["no weight", input => { delete input.products[0].netWeightG; }, ["brief_field_required", "/products/0/netWeightG"]],
  ["a repeated SKU and slug", input => { input.products[1] = product(1); }, ["brief_duplicate", "/products/1/slug"], ["brief_duplicate", "/products/1/sku"]],
  ["a wrong check digit", input => { input.products[0].gtin = "4006381333932"; }, ["brief_gtin_invalid", "/products/0/gtin"]],
  ["an internal GTIN", input => { input.products[0].gtin = "0400000000008"; }, ["brief_gtin_internal", "/products/0/gtin"]],
  ["one GTIN in two lengths", input => { input.products[0].gtin = "4006381333931"; input.products[1].gtin = "04006381333931"; }, ["brief_duplicate", "/products/1/gtin"]],
  ["an image without alternative text", input => { input.products[0].image = "images/hero.png"; }, ["brief_field_required", "/products/0/imageAlt"]],
  ["a repeated interval", input => { input.plans.cadencesDays = [30, 30]; }, ["brief_plan_invalid", "/plans/cadencesDays"]],
  ["an interval that is too long", input => { input.plans.cadencesDays = [30, 3661]; }, ["brief_plan_invalid", "/plans/cadencesDays/1"]],
  ["a default outside the intervals", input => { input.plans.defaultCadenceDays = 45; }, ["brief_plan_invalid", "/plans/defaultCadenceDays"]],
  ["a full discount", input => { input.plans.discountPercent = "100"; }, ["brief_plan_invalid", "/plans/discountPercent"]],
  ["plans without a subscription", input => { for (const row of input.products) row.subscribable = false; }, ["brief_plan_invalid", "/plans"]],
  ["a subscription without plans", input => { delete input.plans; input.products.pop(); }, ["brief_plan_invalid", "/products/0/subscribable"]],
  ["calculated tax", input => { input.tax.mode = "calculated"; }, ["brief_unsupported", "/tax/mode"]],
  ["product with no purchase mode", input => { input.products[0].subscribable = false; input.products[0].oneTime = false; }, ["brief_offer_invalid", "/products/0/oneTime"]],
  ["subscription-leading without plans", input => { delete input.plans; input.offer = { leadingMode: "subscription" }; for (const row of input.products) row.subscribable = false; }, ["brief_offer_invalid", "/offer/leadingMode"]],
  ["subscription-leading without subscribable products", input => { input.offer = { leadingMode: "subscription" }; for (const row of input.products) row.subscribable = false; }, ["brief_plan_invalid", "/plans"], ["brief_offer_invalid", "/offer/leadingMode"]],
  ["one-time-leading without one-time products", input => { input.offer = { leadingMode: "one_time" }; for (const row of input.products) row.oneTime = false; }, ["brief_offer_invalid", "/offer/leadingMode"]],
  ["one-time-leading with a subscription-only product alongside a dual-mode product", input => { input.offer = { leadingMode: "one_time" }; input.products[0].oneTime = false; input.products[1].oneTime = true; }, ["brief_offer_invalid", "/offer/leadingMode"]],
  ["return days above limit", input => { input.returns = { days: 366 }; }, ["brief_returns_invalid", "/returns/days"]],
  ["negative return days", input => { input.returns = { days: -1 }; }, ["brief_returns_invalid", "/returns/days"]],
  ["empty return reasons", input => { input.returns = { reasons: [] }; }, ["brief_returns_invalid", "/returns/reasons"]],
  ["bad return reason code", input => { input.returns = { reasons: [{ code: "Bad-Code", label: "Broken" }] }; }, ["brief_returns_invalid", "/returns/reasons/0/code"]],
  ["duplicate return reason codes", input => { input.returns = { reasons: [{ code: "damaged", label: "Damaged" }, { code: "damaged", label: "Broken" }] }; }, ["brief_duplicate", "/returns/reasons/1/code"]],
  ["us tax table with none provider", input => { input.tax.mode = "us_exclusive_test_table"; input.providers.tax = "none"; }, ["brief_tax_invalid", "/providers/tax"]],
  ["us tax table with external tax provider", input => { input.tax.mode = "us_exclusive_test_table"; input.providers.tax = "acme"; }, ["brief_tax_invalid", "/providers/tax"]],
  ["us tax table with hyphenated external tax provider", input => { input.tax.mode = "us_exclusive_test_table"; input.providers.tax = "acme-tax"; }, ["brief_tax_invalid", "/providers/tax"]],
  ["local-test-table provider with disabled tax", input => { input.tax.mode = "not_calculated_test_only"; input.providers.tax = "local-test-table"; }, ["brief_tax_invalid", "/providers/tax"]],
  ["invalid operator email", input => { input.operator = { email: "not-an-email" }; }, ["brief_email_invalid", "/operator/email"]],
  ["a server without an origin", input => { input.target.kind = "server"; }, ["brief_field_required", "/target/publicOrigin"]],
  ["an HTTP origin", input => { input.target = { kind: "server", publicOrigin: "http://shop.example" }; }, ["brief_origin_invalid", "/target/publicOrigin"]],
  ["a local store with an origin", input => { input.target.publicOrigin = "https://shop.example"; }, ["brief_origin_invalid", "/target/publicOrigin"]],
  ["an image link", input => { input.brand.hero.image = "https://cdn.example/a.png"; }, ["brief_path_invalid", "/brand/hero/image"]],
  ["an image outside the folder", input => { input.brand.hero.image = "../a.png"; }, ["brief_path_invalid", "/brand/hero/image"]],
  ["a missing image", input => { input.brand.hero.image = "images/none.png"; }, ["brief_file_missing", "/brand/hero/image"]],
];

describe("checkStoreBrief refuses", () => {
  it.each(inlineCases)("%s", async (_, change, ...expected) => {
    const input = brief();
    change(input);
    const report = await check(input);
    expect(report).toMatchObject({ formatVersion: 1, status: "refused", brief: null, omittedFindings: 0 });
    expect(spots(report)).toEqual(expected.map(([code, pointer]) => [code, "brief.json", null, null, pointer]));
    for (const finding of report.findings) {
      expect(finding).toMatchObject({ severity: "error", recheck });
      for (const text of [finding.observed, finding.cause, finding.fix]) expect(text).toMatch(/^[^\s].*\.$/su);
      expect(finding.fix).toContain(finding.location.pointer);
    }
  });

  const csvCases: [name: string, csv: string | Buffer, ...expected: [code: string, row: number, column: string | null, pointer: string][]][] = [
    ["a decimal comma", `${header}\n${line({ slug: "a", sku: "A" })}\n${line({ price: '"34,00"' })}`, ["brief_price_invalid", 3, "price", "/products/1/price"]],
    ["an empty cell, counting blank rows", `${header}\n\n${line({ name: "" })}`, ["brief_field_required", 3, "name", "/products/0/name"]],
    ["a cell after a line break in quotes", `${header}\n${line({ slug: "a", sku: "A", details: '"one\ntwo"' })}\n${line({ net_weight_g: "1.5" })}`, ["brief_number_invalid", 3, "net_weight_g", "/products/1/netWeightG"]],
    ["yes for true", `${header}\n${line({ subscribable: "yes" })}`, ["brief_value_invalid", 2, "subscribable", "/products/0/subscribable"]],
    ["yes for one_time", `${header},one_time\n${line()},yes`, ["brief_value_invalid", 2, "one_time", "/products/0/oneTime"]],
    ["neither subscribable nor one_time in CSV", `${header},one_time\n${line({ subscribable: "false" })},false\n${line({ slug: "b", sku: "B" })},true`, ["brief_offer_invalid", 2, "one_time", "/products/0/oneTime"]],
    ["a repeated SKU", `${header}\n${line()}\n${line({ slug: "b" })}`, ["brief_duplicate", 3, "sku", "/products/1/sku"]],
    ["a wrong and a missing column", `${header.replace("price", "prices")}\n${line()}`, ["brief_csv_invalid", 1, null, "/products"], ["brief_csv_invalid", 1, "price", "/products"]],
    ["a repeated column", `${header},sku\n${line()},X`, ["brief_csv_invalid", 1, "sku", "/products"]],
    ["semicolons", `${header.replaceAll(",", ";")}\n${line()}`, ["brief_csv_invalid", 1, null, "/products"], ["brief_csv_invalid", 2, null, "/products"]],
    ["an unquoted comma", `${header}\n${line({ price: "34,00" })}`, ["brief_csv_invalid", 2, null, "/products"]],
    ["an open quote", `${header}\n${line({ name: '"Magnesium' })}`, ["brief_csv_invalid", 2, null, "/products"]],
    ["a quote inside a value", `${header}\n${line({ name: '5" box' })}`, ["brief_csv_invalid", 2, null, "/products"]],
    ["an empty file", "", ["brief_csv_invalid", 1, null, "/products"]],
  ];
  it.each(csvCases)("CSV: %s", async (_, csv, ...expected) => {
    expect(spots(await withCsv(csv))).toEqual(expected.map(([code, row, column, pointer]) => [code, "products.csv", row, column, pointer]));
  });

  it("refuses explicit one_time leadingMode with a subscription-only SKU in CSV products", async () => {
    const csv = [
      `${header},one_time`,
      `${line({ slug: "sub-only", sku: "SUB-1", subscribable: "true" })},false`,
      `${line({ slug: "dual-mode", sku: "DUAL-1", subscribable: "true" })},true`,
    ].join("\n");
    const report = await check(
      { ...brief(), offer: { leadingMode: "one_time" }, products: { file: "products.csv" } },
      { "products.csv": csv },
    );
    expect(report).toMatchObject({ formatVersion: 1, status: "refused", brief: null, omittedFindings: 0 });
    expect(spots(report)).toEqual([["brief_offer_invalid", "brief.json", null, null, "/offer/leadingMode"]]);
  });

  it("explains a wrong cell the way a person can act on", async () => {
    const report = await withCsv(`${header}\n${line({ slug: "a", sku: "A" })}\n${line({ price: '"34,00"' })}`);
    expect(report.findings).toEqual([{
      code: "brief_price_invalid", severity: "error",
      location: { file: "products.csv", row: 3, column: "price", pointer: "/products/1/price" },
      observed: "Text of 5 characters is not a price.", cause: "A price is above zero and at most 21474836.47. It is text with a dot and at most two decimal places.",
      fix: "Write an amount such as 29.00. Place: row 3, column price.", recheck,
    }]);
  });

  it("names the place of an unknown field or column and the closest known name", async () => {
    const input = brief();
    input.brand.supportEmial = "x"; delete input.brand.supportEmail; input.zzz = 1;
    expect((await check(input)).findings.filter(finding => finding.code === "brief_field_unknown").map(({ observed, fix }) => [observed, fix.replace(/Known names: .*, target/u, "Known names: …")])).toEqual([
      ["Field 6 of /brand is not a known field.", "Rename it to supportEmail. Place: /brand."],
      ["Field 11 of the brief is not a known field.", "Remove it. Known names: …."]]);
    const twice = brief();
    twice.brand.supportEmial = "x"; twice.products[1] = null;
    expect((await check(twice)).findings.map(({ fix }) => fix.split(" ").slice(0, 4).join(" "))).toEqual(expect.arrayContaining(["Remove it. Known names:", "Write this product as"]));
    expect((await withCsv(`${header.replace("price", "prices")}\n${line()}`)).findings[0]).toMatchObject({
      observed: "Column 7 is not a known column.", fix: "Rename it to price. Place: row 1." });
  });

  it("describes a refused value by its type and shows a number only where a number belongs", async () => {
    const input = brief();
    input.store.id = null; input.brand.name = 4111; input.brand.strapline = true; input.brand.hero.title = { a: 1 }; input.brand.hero.body = ["a", "b"];
    input.products[0].stock = -5; input.products[1].stock = "x"; input.products[1].price = 29.5;
    expect((await check(input)).findings.map(finding => finding.observed)).toEqual([
      "null is not a store id.", "A number is not accepted text.", "A true or false value is not accepted text.", "An object is not accepted text.", "A list of length 2 is not accepted text.",
      "-5 is not a stock quantity.", "A number is not a price.", "Text of 1 character is not a stock quantity."]);
  });

  it.each([0, 501])("counts a product list of %i in the file that holds it", async count => {
    const rows = Array.from({ length: count }, (_, index) => product(index));
    const csv = [header, ...rows.map((_, index) => line({ slug: `p-${index}`, sku: `P-${index}` }))].join("\n");
    for (const [file, report] of [
      ["brief.json", await check({ ...brief(), products: rows })],
      ["products.csv", await withCsv(csv)],
      ["products.json", await check({ ...brief(), products: { file: "products.json" } }, { "products.json": JSON.stringify(rows) })],
    ] as const) {
      expect(spots(report)).toEqual([["brief_products_invalid", file, null, null, "/products"]]);
      expect(report.findings[0]?.observed).toBe(`A list of length ${count} is not an accepted product list.`);
    }
  });

  // 99999999.99 has the accepted form, and 100000000.00 has too many digits for it.
  it.each(["21474836.48", "99999999.99", "100000000.00", "999999999999"])("names the largest amount when it refuses %s", async amount => {
    const input = brief();
    input.products[0].price = amount; input.shipping = { flat: amount, freeFrom: amount };
    const { findings } = await check(input);
    expect(findings.map(finding => finding.location.pointer)).toEqual(["/products/0/price", "/shipping/flat", "/shipping/freeFrom"]);
    for (const { cause } of findings) expect(cause).toMatch(/ (?:at most|to) 21474836\.47\. /u);
    expect((await withCsv(`${header}\n${line({ price: amount })}`)).findings).toMatchObject([{ location: { row: 2, column: "price" }, cause: findings[0]!.cause }]);
  });

  it.each(["\u0080", "\u0085", "\u009f", "\u2028", "\u2029", "\u061c", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\u200b", "\u2060", "\ufeff"].map(character =>
    [character.codePointAt(0)!.toString(16).padStart(4, "0"), character]))("text with U+%s", async (_, character) => {
    const input = brief();
    input.brand.hero.body = `One${character}two`; input.products[1].details = `One${character}two`;
    const report = await check(input);
    expect(spots(report).map(([code, , , , pointer]) => [code, pointer])).toEqual([["brief_text_invalid", "/brand/hero/body"], ["brief_text_invalid", "/products/1/details"]]);
    expect(JSON.stringify(report)).not.toContain(character);
  });

  it("names a product file, a list and the place in its fixes", async () => {
    const fixes = async (change: (input: ReturnType<typeof brief>) => void) => { const input = brief(); change(input); return (await check(input)).findings.map(finding => finding.fix); };
    expect(await fixes(input => { input.products = { file: "../products.csv" }; })).toEqual([
      "Copy the file into the brief's folder and write its relative path, for example products.csv. Place: /products/file."]);
    expect(await fixes(input => { input.brand.hero.image = "../hero.jpg"; })).toEqual([
      "Copy the file into the brief's folder and write its relative path, for example images/hero.jpg. Place: /brand/hero/image."]);
    expect(await fixes(input => { input.plans.cadencesDays = []; input.plans.defaultCadenceDays = 0; })).toEqual([
      "Write a list with each interval once, for example [30, 60]. Place: /plans/cadencesDays.", "Write a whole number from 1 to 3660. Place: /plans/defaultCadenceDays."]);
  });

  it("says where a missing file is looked for", async () => {
    const input = brief();
    input.brand.hero.image = "images/none.png";
    expect((await check(input)).findings).toMatchObject([{ observed: "The file does not exist.", cause: "The check reads the brief and each file that it names, from the folder of the brief." }]);
  });

  it("gives a fix that is right for a file name that is too long", async () => {
    const input = brief();
    input.brand.hero.image = `${"long ".repeat(60)}name.png`;
    expect((await check(input)).findings).toMatchObject([{ code: "brief_file_unreadable", fix: "Use a shorter file name, or check the file's permissions. Place: /brand/hero/image." }]);
  });

  it("reports every problem together and counts those above 100", async () => {
    const rows = Array.from({ length: 120 }, (_, index) => line({ slug: `p-${index}`, sku: `P-${index}`, price: "free" }));
    const report = await check({ ...brief(), market: { ...brief().market, country: "CA" }, products: { file: "products.csv" } }, { "products.csv": [header, ...rows].join("\n") });
    expect(report.findings).toHaveLength(100);
    expect(report.omittedFindings).toBe(21);
    expect(report.findings[0]?.code).toBe("brief_unsupported");
  });

  it.each([
    ["intervals", () => JSON.stringify({ ...brief(), plans: { cadencesDays: Array(1_400_000).fill(0), defaultCadenceDays: 30, discountPercent: "10" } }), undefined, 1],
    ["unknown fields", () => JSON.stringify({ ...brief(), ...Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [`f${index}`, 1])) }), undefined, 200_000],
    ["CSV columns", () => JSON.stringify({ ...brief(), products: { file: "products.csv" } }), () => `${header},${"a,".repeat(1_400_000)}`, 1_400_001],
    ["CSV columns that repeat", () => JSON.stringify({ ...brief(), products: { file: "products.csv" } }), () => `${"x,".repeat(600_000)}${"sku,".repeat(300_000)}${header}`, 900_000],
    ["CSV rows", () => JSON.stringify({ ...brief(), products: { file: "products.csv" } }), () => `${header}\n${"a\n".repeat(1_400_000)}`, 1_400_000],
  ] as const)("lists at most 100 of very many wrong %s and counts the rest", { timeout: 20_000 }, async (_, input, csv, total) => {
    const report = await check(input(), csv ? { "products.csv": csv() } : {});
    expect(report.findings).toHaveLength(Math.min(total, 100));
    expect(report.omittedFindings).toBe(Math.max(0, total - 100));
  });

  it("refuses a text file that is too large before it reads it", async () => {
    const accepted = JSON.stringify(brief());
    expect((await check(accepted + " ".repeat(3_000_000 - accepted.length))).status).toBe("valid");
    expect((await check(" ".repeat(3_000_001))).findings).toMatchObject([{ code: "brief_file_refused", observed: "The file has 3000001 bytes." }]);
  });

  it("checks the rest of the brief when the product file is unusable", async () => {
    const report = await check({ ...brief(), store: { id: "X" }, products: { file: "products.csv" } });
    expect(spots(report)).toEqual([["brief_file_missing", "brief.json", null, null, "/products/file"], ["brief_store_id_invalid", "brief.json", null, null, "/store/id"]]);
  });

  it("locates a product of a JSON file in that file", async () => {
    const report = await check({ ...brief(), products: { file: "products.json" } }, { "products.json": JSON.stringify([product(1), { ...product(2), price: "x" }]) });
    expect(spots(report)).toEqual([["brief_price_invalid", "products.json", null, null, "/products/1/price"]]);
  });

  it.each([
    ["another file type", { file: "products.xlsx" }, "brief_unsupported", "/products/file"],
    ["a path outside", { file: "../products.csv" }, "brief_path_invalid", "/products/file"],
  ])("a product file with %s", async (_, products, code, pointer) => {
    expect(spots(await check({ ...brief(), products }))).toEqual([[code, "brief.json", null, null, pointer]]);
  });

  it("checks a product file next to an unknown field", async () => {
    const products = { file: "products.csv", sheet: 1 };
    const wrong = await check({ ...brief(), products }, { "products.csv": [header, line({ price: "free" }), line({ sku: "MAG-61" })].join("\n") });
    const unknown = ["brief_field_unknown", "brief.json", null, null, "/products"];
    expect(spots(wrong)).toEqual([unknown,
      ["brief_price_invalid", "products.csv", 2, "price", "/products/0/price"],
      ["brief_duplicate", "products.csv", 3, "slug", "/products/1/slug"]]);
    expect(spots(await check({ ...brief(), products: { sheet: 1 } }))).toEqual([["brief_field_required", "brief.json", null, null, "/products/file"], unknown]);
    // The findings are full before the header is read, and its file is still refused as a whole.
    const many = { file: "products.csv", ...Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`f${index}`, 1])) };
    expect((await check({ ...brief(), products: many }, { "products.csv": "slug;name\na;A\n" })).omittedFindings).toBe(51);
  });

  it("refuses files that are not plain content inside the folder", async () => {
    const image = (content: string | Buffer) => check(brief(), { "images/hero.png": content }).then(report => report.findings.map(finding => finding.code));
    expect(await image("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>")).toEqual(["brief_image_invalid"]);
    expect(await image(png(6000, 6000))).toEqual([]);
    expect(await image(png(6001, 10))).toEqual(["brief_image_invalid"]);
    expect(await image(Buffer.concat([png(1200, 600), Buffer.alloc(5_000_000 - 40)]))).toEqual([]);
    expect(await image(avif([160, 90], [7000, 900]))).toEqual(["brief_image_invalid"]);
    // The long side counts, also next to a declared size with a larger area.
    for (const long of [[7000, 100], [100, 7000]] as [number, number][])
      for (const sizes of [[long, [1000, 1000]], [[1000, 1000], long]] as [number, number][][]) expect(await image(avif(...sizes))).toEqual(["brief_image_invalid"]);
    // A size with an empty side is no picture. It neither hides nor replaces the real one.
    expect(await image(avif([6000, 4000], [0, 6500]))).toEqual([]);
    expect(await image(avif([0, 6500]))).toEqual(["brief_image_invalid"]);
    expect(await image(Buffer.alloc(5_000_001))).toEqual(["brief_file_refused"]);
    const linked = await check({ ...brief(), brand: { ...brief().brand, hero: { ...brief().brand.hero, image: "linked/hero.png" } } }, {}, folder => symlink(join(folder, "images"), join(folder, "linked")));
    expect(spots(linked)).toEqual([["brief_file_refused", "brief.json", null, null, "/brand/hero/image"]]);
    const csv = await check({ ...brief(), products: { file: "products.csv" } }, { "real.csv": `${header}\n${line()}` }, folder => symlink(join(folder, "real.csv"), join(folder, "products.csv")));
    expect(spots(csv)).toEqual([["brief_file_refused", "brief.json", null, null, "/products/file"]]);
  });

  it.each([
    ["too large", png(7000, 300), "brief_image_invalid", 1],
    ["not an image", "text", "brief_image_invalid", 1],
    ["missing", undefined, "brief_file_missing", 0],
  ])("reads an image that is %s once and reports it at every place", async (_, content, code, parses) => {
    const input = brief();
    input.brand.hero.image = "shared.png";
    input.products = Array.from({ length: 120 }, (_, index) => ({ ...product(index), image: "shared.png", imageAlt: "Bottle" }));
    input.products[1].image = "images/hero.png";
    const report = await check(input, content === undefined ? {} : { "shared.png": content });
    expect(spots(report)).toEqual(["/brand/hero", ...Array.from({ length: 120 }, (_, index) => `/products/${index}`).filter((_, index) => index !== 1)].slice(0, 100)
      .map(holder => [code, "brief.json", null, null, `${holder}/image`]));
    expect(new Set(report.findings.map(({ observed, cause }) => observed + cause)).size).toBe(1);
    expect(report.omittedFindings).toBe(20);
    const reads = vi.mocked(readInput).mock.calls.map(([, name]) => name);
    expect(reads).toEqual(["brief.json", "shared.png", "images/hero.png"]);
    expect(vi.mocked(readImageFacts)).toHaveBeenCalledTimes(parses + 1);
  });

  it("names the declared size of an image that is too large", async () => {
    const wideJpeg = Buffer.from(jpeg);
    wideJpeg.writeUInt16BE(7000, jpeg.length - 23);
    const wideCanvas = Buffer.from(webp);
    wideCanvas.writeUIntLE(6999, 24, 3);
    const animated = Buffer.from(avif([7000, 300]));
    animated.write("avis", 8, "latin1");
    for (const bytes of [wideJpeg, png(7000, 300), vp8(7000), vp8l(7000), wideCanvas, avif([7000, 300]), animated]) {
      const report = await check(brief(), { "images/hero.png": bytes });
      expect(report.findings.map(finding => finding.observed)).toEqual(["The image declares 7000 by 300 pixels."]);
    }
  });

  it("refuses an image whose structure it does not know", async () => {
    const image = (content: Buffer) => check(brief(), { "images/hero.png": content }).then(report => report.findings.map(finding => finding.observed));
    const unknown = ["The file is not a readable JPEG, PNG, WebP or AVIF image."];
    // These markers have no length or do not belong before the frame header, so what follows them says nothing about the size.
    for (const marker of [0x00, 0x01, 0xc8, 0xd0, 0xd7, 0xd8, 0xd9, 0xda, 0xdc, 0xf0]) {
      expect(await image(Buffer.concat([jpeg.subarray(0, 20), Buffer.from([0xff, marker, 0, 2]), jpeg.subarray(20)]))).toEqual(unknown);
    }
    expect(await image(Buffer.concat([jpeg.subarray(0, 20), Buffer.from([0xff, 0xff, 0xff]), jpeg.subarray(20)]))).toEqual([]);
    const damaged = (bytes: Buffer, at: number) => { const copy = Buffer.from(bytes); copy[at]! ^= 1; return copy; };
    for (const at of [0, 4, 7, 11]) expect(await image(damaged(png(10, 10), at))).toEqual(unknown);
    expect(await image(damaged(vp8(400), 23))).toEqual(unknown);
    expect(await image(damaged(vp8l(400), 20))).toEqual(unknown);
    const size = avif([10, 10]);
    expect(await image(damaged(size, size.indexOf("ipco")))).toEqual(unknown);
  });

  it.each([
    ["a trailing comma", '{\n  "format": 1,\n}', "brief_json_invalid", "The file is not valid JSON at line 3, character 1."],
    ["text without quotes", '{ "format": x }', "brief_json_invalid", "The file is not valid JSON at line 1, character 13."],
    ["cut JSON", '{ "format": ', "brief_json_invalid", "The file is not valid JSON: it ends too early."],
    ["an open text", '{ "format": "x', "brief_json_invalid", "The file is not valid JSON: it ends too early."],
    ["text after the end", '{}\n\n  "at position 1"', "brief_json_invalid", "The file is not valid JSON at line 3, character 3."],
    ["a second comma in a long file", `{ "a": [${"1, ".repeat(5000)}\n1,, 2] }`, "brief_json_invalid", "The file is not valid JSON at line 2, character 3."],
    ["a list", "[]", "brief_type_invalid", "The brief is not a JSON object."],
    ["another encoding", Buffer.from([0x7b, 0xff]), "brief_encoding_invalid", "The brief is not UTF-8 text."],
  ])("%s", async (_, content, code, observed) => {
    const report = await check(content);
    expect(spots(report)).toEqual([[code, "brief.json", null, null, ""]]);
    expect(report.findings[0]?.observed).toContain(observed);
  });

  it("reports a missing brief", async () => {
    expect((await checkStoreBrief({ briefPath: join(tmpdir(), "no-such-folder", "brief.json"), recheck })).findings[0]?.code).toBe("brief_file_missing");
  });

  describe("never repeats text from the input", () => {
    const marker = "Qz7xKp3-vW9_bR5tYm2";
    const parts = Array.from({ length: marker.length - 5 }, (_, index) => marker.slice(index, index + 6).toLowerCase());
    const refusesWithoutRepeating = async (...input: Parameters<typeof check>) => {
      const report = await check(...input);
      // Only the normal form of an accepted brief holds its text.
      const text = JSON.stringify({ ...report, brief: null }).toLowerCase();
      expect(parts.filter(part => text.includes(part))).toEqual([]);
      return report;
    };
    const complete = () => {
      const input = brief();
      Object.assign(input.products[0], { oneTime: true, gtin: "4006381333931", image: "images/hero.png", imageAlt: "A bottle", warning: "Keep out of reach" });
      input.offer = { leadingMode: "one_time" };
      input.returns = { days: 30, reasons: [{ code: "changed_mind", label: "Changed my mind" }] };
      input.operator = { email: "owner@northleaf.example" };
      input.target = { kind: "server", publicOrigin: "https://shop.example" };
      return input;
    };
    type Slot = { holder: any; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any -- walks plain JSON
    const slots = (holder: Slot["holder"], keep: (value: unknown) => boolean): Slot[] => Object.keys(holder).flatMap(key => [
      ...(keep(holder[key]) ? [{ holder, key }] : []), ...(typeof holder[key] === "object" ? slots(holder[key], keep) : [])]);
    const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
    /** Free text accepts the marker, so each value is also tried in a form that every field refuses. */
    const forms = [marker, `<b>${marker} ${"x".repeat(2100)}`, ` ${marker}`, `${marker}\n`];
    const files = (products: unknown) => ({ ...complete(), products });
    const rows = () => [complete().products[0], complete().products[1]];

    it("in any value of the brief or of a JSON product file, one at a time and all together", async () => {
      const count = slots(complete(), () => true).length;
      expect(count).toBeGreaterThan(60);
      for (const form of forms) {
        for (let index = 0; index < count; index += 1) {
          const input = complete();
          const { holder, key } = slots(input, () => true)[index]!;
          holder[key] = form;
          await refusesWithoutRepeating(input);
        }
        const all = complete();
        for (const { holder, key } of slots(all, value => typeof value !== "object" && value !== all.format)) holder[key] = form;
        expect((await refusesWithoutRepeating(all)).findings.length).toBeGreaterThan(20);
        for (let index = 0; index < slots(rows(), () => true).length; index += 1) {
          const list = rows();
          const { holder, key } = slots(list, () => true)[index]!;
          holder[key] = form;
          await refusesWithoutRepeating(files({ file: "products.json" }), { "products.json": JSON.stringify(list) });
        }
        await refusesWithoutRepeating(files({ file: form }));
        await refusesWithoutRepeating(files({ file: `${form}.csv` }));
        await refusesWithoutRepeating(files({ file: "products.csv", [form]: form }));
      }
    });

    it("in any field name", async () => {
      const count = slots({ root: complete() }, isObject).length;
      for (let index = 0; index < count; index += 1) {
        const root = { root: complete() };
        const { holder, key } = slots(root, isObject)[index]!;
        holder[key][marker] = marker;
        expect((await refusesWithoutRepeating(root.root)).findings[0]?.code).toBe("brief_field_unknown");
      }
    });

    it("in any cell or column name of a CSV product file", async () => {
      const csv = files({ file: "products.csv" });
      const names = header.split(",");
      const cells = (...all: string[]) => Object.fromEntries(all.map(name => [name, marker]));
      for (const name of names) {
        await refusesWithoutRepeating(csv, { "products.csv": `${header}\n${line({ [name]: marker })}` });
        await refusesWithoutRepeating(csv, { "products.csv": `${header}\n${line({ [name]: `"<b>${marker}\n"` })}` });
        await refusesWithoutRepeating(csv, { "products.csv": `${header.replace(name, marker)}\n${line()}` });
      }
      await refusesWithoutRepeating(csv, { "products.csv": `${header}\n${line(cells(...names))}\n${line(cells(...names))}` });
      for (const text of [marker, `${header}\n"${marker}`, `${header}\n"a"${marker}`, `${header}\n${marker}"`, `${header}\n${marker}`, `${marker};${marker}`]) {
        await refusesWithoutRepeating(csv, { "products.csv": text });
      }
    });

    it("in a file that is not JSON, not UTF-8 or not an image", async () => {
      for (const text of [marker, `"${marker}"`, `["${marker}"]`, `{"format": ${marker}}`, `{"${marker}" 1}`, `{"a":"${marker}`, Buffer.from(`${marker}\xff`, "latin1")]) {
        await refusesWithoutRepeating(text);
        await refusesWithoutRepeating(files({ file: "products.json" }), { "products.json": text });
      }
      const input = complete();
      input.brand.hero.image = `${marker}.png`;
      for (const image of [marker, png(6001, 10), Buffer.alloc(5_000_001)]) await refusesWithoutRepeating(input, { [`${marker}.png`]: image });
      await refusesWithoutRepeating(input, {}, folder => symlink(join(folder, "images/hero.png"), join(folder, `${marker}.png`)));
      await refusesWithoutRepeating(input, {}, folder => mkdir(join(folder, `${marker}.png`)));
    });

    it("in a repeated or internal value", async () => {
      const input = complete();
      for (const row of input.products) Object.assign(row, { slug: "qz7xkp3-vw9", sku: "QZ7XKP3-VW9", gtin: "0400000000008" });
      const report = await refusesWithoutRepeating(input);
      expect(report.findings.map(finding => finding.code)).toEqual(expect.arrayContaining(["brief_duplicate", "brief_gtin_internal"]));
      expect(JSON.stringify(report)).not.toContain("0400000000008");
    });
  });

  it.each([
    ["an object without a text form", '{"toString":null}'],
    ["deep nesting", "[".repeat(8000) + "]".repeat(8000)],
    ["a long run of spaces", JSON.stringify(`1${" ".repeat(100_000)}1`)],
  ])("refuses %s as an amount", { timeout: 5_000 }, async (_, value) => {
    const input = JSON.stringify({ ...brief(), products: [{ ...product(), price: "HERE" }], shipping: { flat: "HERE" } }).replaceAll('"HERE"', () => value);
    expect(spots(await check(input)).map(([code, , , , pointer]) => [code, pointer])).toEqual([
      ["brief_price_invalid", "/products/0/price"], ["brief_price_invalid", "/shipping/flat"]]);
  });

  it("writes nothing", async () => {
    let folder = "";
    const tree = async () => Promise.all((await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
      .map(async entry => [join(entry.parentPath, entry.name), (await readFile(join(entry.parentPath, entry.name))).toString("base64")]));
    let before: unknown;
    const report = await check({ ...brief(), products: { file: "products.csv" } }, { "products.csv": `${header}\n${line()}` }, async path => { folder = path; before = await tree(); });
    expect(report.status).toBe("valid");
    expect(await tree()).toEqual(before);
  });

  it("still makes the other checks of an object with an unknown field", async () => {
    const input = brief();
    input.plans.extra = 1; input.plans.defaultCadenceDays = 45;
    expect(spots(await check(input)).map(([code, , , , pointer]) => [code, pointer])).toEqual([["brief_field_unknown", "/plans"], ["brief_plan_invalid", "/plans/defaultCadenceDays"]]);
  });
});

describe("storeBriefJsonSchema", () => {
  const schema = storeSchema;
  it("accepts the input form and refuses unknown fields and wrong types", () => {
    expect(schema.safeParse(brief()).success).toBe(true);
    expect(schema.safeParse({ ...brief(), products: { file: "products.csv" } }).success).toBe(true);
    expect(schema.safeParse({ ...brief(), extra: 1 }).success).toBe(false);
    expect(schema.safeParse({ ...brief(), products: [{ ...product(), price: 29 }] }).success).toBe(false);
  });
  it("is frozen and describes the fields", () => {
    expect(Object.isFrozen(storeBriefJsonSchema)).toBe(true);
    expect(JSON.stringify(storeBriefJsonSchema)).toContain("A SKU is 1 to 80 capital letters");
    expect(JSON.stringify(storeBriefJsonSchema)).toContain("identifies the intended initial operator only and never grants access on its own");
  });
});

describe("openlup brief CLI", () => {
  const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
  const runCli = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  it("emits the valid JSON Schema from openlup brief schema", () => {
    for (const args of [["brief", "schema"], ["brief", "schema", "--json"]]) {
      const result = runCli(...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(storeBriefJsonSchema);
    }
    const extra = runCli("brief", "schema", "extra", "--json");
    expect(extra.status).toBe(64);
    expect(JSON.parse(extra.stdout)).toMatchObject({ formatVersion: 1, state: "refused", exitCode: 64 });
  });

  it("checks valid and invalid briefs via openlup brief check in text and --json modes", async () => {
    const folder = await mkdtemp(join(tmpdir(), "brief-cli-"));
    folders.push(folder);
    await mkdir(join(folder, "images"), { recursive: true });
    await writeFile(join(folder, "images/hero.png"), png(1200, 600));
    const validPath = join(folder, "valid.json");
    await writeFile(validPath, JSON.stringify({
      ...brief(),
      offer: { leadingMode: "subscription" },
      products: [{ ...product(1), oneTime: false }, product(2)],
      tax: { mode: "us_exclusive_test_table" },
      providers: { payments: "simulator", email: "capture", tax: "local-test-table", shipping: "manual" },
      operator: { email: "owner@northleaf.example" },
    }));
    const validJson = runCli("brief", "check", validPath, "--json");
    expect(validJson.status, validJson.stderr).toBe(0);
    expect(validJson.stderr).toBe("");
    expect(validJson.stdout).toMatch(/^\{[^\n]*\}\n$/u);
    expect(JSON.parse(validJson.stdout)).toMatchObject({
      formatVersion: 1, command: "brief check", state: "valid", exitCode: 0, status: "valid", findings: [],
      brief: {
        offer: { profile: "subscription_first", leadingMode: "subscription", permittedPurchaseModes: ["one_time", "subscription"] },
        tax: { mode: "us_exclusive_test_table" },
        operator: { email: "owner@northleaf.example" },
      },
    });
    const validText = runCli("brief", "check", validPath);
    expect(validText.status).toBe(0);
    expect(validText.stdout).toContain("brief check: valid");
    expect(validText.stdout).toContain("subscription_first");

    const invalidPath = join(folder, "invalid.json");
    await writeFile(invalidPath, JSON.stringify({
      ...brief(),
      products: [{ ...product(1), subscribable: false, oneTime: false }],
      tax: { mode: "us_exclusive_test_table" },
      providers: { payments: "simulator", email: "capture", tax: "acme-tax", shipping: "manual" },
    }));
    const invalidJson = runCli("brief", "check", invalidPath, "--json");
    expect(invalidJson.status).toBe(1);
    expect(invalidJson.stderr).toBe("");
    expect(invalidJson.stdout).toMatch(/^\{[^\n]*\}\n$/u);
    expect(JSON.parse(invalidJson.stdout)).toMatchObject({
      formatVersion: 1, command: "brief check", state: "refused", exitCode: 1, status: "refused", brief: null,
      findings: expect.arrayContaining([
        expect.objectContaining({ code: "brief_offer_invalid", location: expect.objectContaining({ pointer: "/products/0/oneTime" }) }),
        expect.objectContaining({ code: "brief_tax_invalid", location: expect.objectContaining({ pointer: "/providers/tax" }) }),
      ]),
    });
    const invalidText = runCli("brief", "check", invalidPath);
    expect(invalidText.status).toBe(1);
    expect(invalidText.stdout).toContain("brief check: refused");
    expect(invalidText.stdout).toContain("Observed:");
    expect(invalidText.stdout).toContain("Cause:");
    expect(invalidText.stdout).toContain("Fix:");
    expect(invalidText.stdout).toContain("Recheck:");

    const missingArg = runCli("brief", "check", "--json");
    expect(missingArg.status).toBe(64);
    expect(JSON.parse(missingArg.stdout)).toMatchObject({ formatVersion: 1, state: "refused", exitCode: 64 });
  });

  it("lists openlup brief schema and check in top-level --help", () => {
    const help = runCli("--help");
    expect(help.status, help.stderr).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout).toContain("openlup brief schema [--json]");
    expect(help.stdout).toContain("openlup brief check <file> [--json]");
  });
});

/** One mistake: the fields it writes, the findings it gives, and the change itself. */
type Mistake = { writes: string[]; gives: string[]; change: (input: any) => void }; // eslint-disable-line @typescript-eslint/no-explicit-any -- see brief()
type Node = { type?: string; description?: string; properties?: Record<string, Node>; items?: Node; anyOf?: Node[] };
const put = (pointer: string, value: unknown) => (input: unknown) => {
  const parts = pointer.split("/").slice(1);
  const last = parts.pop()!;
  const parent = parts.reduce<any>((at, part) => at[part], input); // eslint-disable-line @typescript-eslint/no-explicit-any -- see brief()
  if (value === undefined) delete parent[last]; else parent[last] = value;
};
const mistake = (gives: string[], ...values: [pointer: string, value: unknown][]): Mistake =>
  ({ writes: values.map(([pointer]) => pointer), gives, change: input => { for (const [pointer, value] of values) put(pointer, value)(input); } });

/** A brief that uses every field. */
const fullBrief = () => ({ ...brief(),
  products: [
    { ...product(1), oneTime: true, gtin: "4006381333931", image: "images/hero.png", imageAlt: "Bottle", warning: "Contains soy" },
    { ...product(2), oneTime: true, gtin: "96385074" },
  ],
  offer: { leadingMode: "one_time" },
  returns: { days: 30, reasons: [{ code: "changed_mind", label: "Changed my mind" }, { code: "damaged", label: "Damaged item" }] },
  operator: { email: "owner@northleaf.example" },
  target: { kind: "server", publicOrigin: "https://shop.example" } });

/** Each field with a value of the wrong type, and each object with an unknown field. New fields arrive here by themselves. */
function fieldMistakes(node: Node, at = ""): [string, Mistake][] {
  if (!node.description && !node.properties) throw new Error(`${at} has no rule in schema.ts, so a wrong value cannot be explained.`);
  const own: [string, Mistake][] = node.description
    ? [[`${at} wrong`, mistake([`${describeField(briefSchema, at.split("/").slice(1)).rule!.code} ${at}`], [at, at === "/products" ? 3 : {}])]] : [];
  if (node.properties) {
    own.push([`${at} unknown`, mistake([`brief_field_unknown ${at}`], [`${at}/extra`, 1])]);
    if (at) own.push([`${at} wrong`, mistake([`brief_type_invalid ${at}`], [at, 3])]);
  }
  return [...own, ...Object.entries(node.properties ?? {}).flatMap(([key, child]) => fieldMistakes(child, `${at}/${key}`)), ...(node.items ? fieldMistakes(node.items, `${at}/0`) : [])];
}
const listForm = (node: Node): Node => ({ ...node, ...(node.anyOf ? { ...node.anyOf.find(form => form.items), description: node.description ?? "list" } : {}),
  ...(node.properties ? { properties: Object.fromEntries(Object.entries(node.properties).map(([key, child]) => [key, listForm(child)])) } : {}) });

const mistakes = new Map<string, Mistake>([
  ...fieldMistakes(listForm(storeBriefJsonSchema as Node)),
  ["pale ink", mistake(["brief_contrast_low /brand/colors/ink"], ["/brand/colors/ink", "#eeeeee"])],
  // White text on this accent is also too pale, so the color of that text changes with it.
  ["pale accent", mistake(["brief_contrast_low /brand/colors/accent"], ["/brand/colors/accent", "#dddddd"], ["/brand/colors/accentInk", "#000000"])],
  ["pale accent and pale text on it", mistake(["brief_contrast_low /brand/colors/accent", "brief_contrast_low /brand/colors/accentInk"], ["/brand/colors/accent", "#dddddd"])],
  ["pale text on accent", mistake(["brief_contrast_low /brand/colors/accentInk"], ["/brand/colors/accentInk", "#1f6b40"])],
  ["hero image missing", mistake(["brief_file_missing /brand/hero/image"], ["/brand/hero/image", "gone.png"])],
  ["hero image unreadable", mistake(["brief_image_invalid /brand/hero/image"], ["/brand/hero/image", "brief.json"])],
  ["product image unreadable", mistake(["brief_image_invalid /products/0/image"], ["/products/0/image", "brief.json"])],
  ["product image outside", mistake(["brief_path_invalid /products/0/image"], ["/products/0/image", "../x.png"])],
  ["image without text", mistake(["brief_field_required /products/0/imageAlt"], ["/products/0/imageAlt", undefined])],
  ["other default interval", mistake(["brief_plan_invalid /plans/defaultCadenceDays"], ["/plans/defaultCadenceDays", 45])],
  ["repeated interval", mistake(["brief_plan_invalid /plans/cadencesDays"], ["/plans/cadencesDays/1", 30])],
  ["refused intervals that are equal", mistake(["brief_plan_invalid /plans/cadencesDays/1", "brief_plan_invalid /plans/cadencesDays/2"], ["/plans/cadencesDays/1", 0], ["/plans/cadencesDays/2", 0])],
  // zod treats a fraction more strictly than a number out of range.
  ["fractional interval", mistake(["brief_plan_invalid /plans/cadencesDays/2"], ["/plans/cadencesDays/2", 30.5])],
  ["invisible character", mistake(["brief_text_invalid /brand/name"], ["/brand/name", "North\u202eleaf"])],
  ["price above the maximum", mistake(["brief_price_invalid /products/1/price"], ["/products/1/price", "100000000.00"])],
  ["no plans", mistake(["brief_plan_invalid /products/0/subscribable", "brief_plan_invalid /products/1/subscribable"], ["/plans", undefined])],
  ["no subscriptions", mistake(["brief_plan_invalid /plans"], ["/products/0/subscribable", false], ["/products/1/subscribable", false])],
  ["price below a cent", mistake(["brief_price_invalid /products/0/price"], ["/products/0/price", "0.01"])],
  ["repeated slug", mistake(["brief_duplicate /products/1/slug"], ["/products/1/slug", "product-1"])],
  ["repeated SKU", mistake(["brief_duplicate /products/1/sku"], ["/products/1/sku", "P-1"])],
  ["repeated GTIN", mistake(["brief_duplicate /products/1/gtin"], ["/products/1/gtin", "4006381333931"])],
  ["internal GTIN", mistake(["brief_gtin_internal /products/1/gtin"], ["/products/1/gtin", "2000000000008"])],
  ["no purchase mode", mistake(["brief_offer_invalid /products/0/oneTime", "brief_offer_invalid /offer/leadingMode"], ["/products/0/subscribable", false], ["/products/0/oneTime", false])],
  ["subscription first without plans", mistake(["brief_offer_invalid /offer/leadingMode", "brief_plan_invalid /products/0/subscribable", "brief_plan_invalid /products/1/subscribable"], ["/offer/leadingMode", "subscription"], ["/plans", undefined])],
  ["subscription first without subscriptions", mistake(["brief_offer_invalid /offer/leadingMode", "brief_plan_invalid /plans"], ["/offer/leadingMode", "subscription"], ["/products/0/subscribable", false], ["/products/1/subscribable", false])],
  ["one-time leading without one-time products", mistake(["brief_offer_invalid /offer/leadingMode"], ["/offer/leadingMode", "one_time"], ["/products/0/oneTime", false], ["/products/1/oneTime", false])],
  ["repeated return reason code", mistake(["brief_duplicate /returns/reasons/1/code"], ["/returns/reasons/1/code", "changed_mind"])],
  ["us tax table without local provider", mistake(["brief_tax_invalid /providers/tax"], ["/tax/mode", "us_exclusive_test_table"])],
  ["local tax provider without us tax table", mistake(["brief_tax_invalid /providers/tax"], ["/providers/tax", "local-test-table"])],
  ["server without origin", mistake(["brief_field_required /target/publicOrigin"], ["/target/publicOrigin", undefined])],
  ["local with origin", mistake(["brief_origin_invalid /target/publicOrigin"], ["/target/kind", "local"])],
]);

/** Pairs that give other findings than the two mistakes alone, with the reason. */
const dependent: [reason: string, one: string, others: string[]][] = [
  ["Another format can give every other field another meaning.", "/format wrong", [...mistakes.keys()]],
  ["A contrast needs two colors.", "/brand/colors/paper wrong", ["pale ink", "pale accent", "pale accent and pale text on it"]],
  ["A contrast needs two colors.", "/brand/colors/accent wrong", ["pale text on accent"]],
  ["A contrast needs two colors.", "/brand/colors/accentInk wrong", ["pale accent and pale text on it"]],
  ["This text is readable on the other accent.", "pale text on accent", ["pale accent and pale text on it"]],
  ["Plans that are not an object cannot be compared with products.", "/plans wrong", ["no subscriptions", "price below a cent", "subscription first without subscriptions"]],
  ["A refused list cannot be compared with the default.", "/plans/cadencesDays wrong", ["other default interval"]],
  ["A refused interval cannot be compared, and nothing repeats it.", "/plans/cadencesDays/0 wrong", ["other default interval", "repeated interval"]],
  ["A refused interval cannot be compared with the default.", "refused intervals that are equal", ["other default interval"]],
  ["A refused interval cannot be compared with the default.", "fractional interval", ["other default interval"]],
  ["A discounted price needs the discount.", "/plans/discountPercent wrong", ["price below a cent"]],
  ["There are no products to compare.", "/products wrong", ["no plans", "subscription first without plans"]],
  ["A product that is not an object has no values to compare.", "/products/0 wrong", ["no plans", "subscription first without plans", "repeated slug", "repeated SKU", "repeated GTIN"]],
  ["Nothing repeats a refused value.", "/products/0/slug wrong", ["repeated slug"]],
  ["Nothing repeats a refused value.", "/products/0/sku wrong", ["repeated SKU"]],
  ["Nothing repeats a refused value.", "/products/0/gtin wrong", ["repeated GTIN"]],
  ["A value that is not text names no image.", "/products/0/image wrong", ["image without text"]],
  ["It is not known whether this product has subscriptions.", "/products/0/subscribable wrong", ["no plans", "subscription first without plans", "price below a cent"]],
  ["A non-subscribable product needs neither plans nor a subscription discount, and a refused offer disables the one-time lead check.", "no purchase mode", ["no plans", "subscription first without plans", "price below a cent", "/offer wrong", "/offer/leadingMode wrong"]],
  ["Without subscriptions, turning off one-time also leaves no purchase mode.", "one-time leading without one-time products", ["no subscriptions"]],
  ["Without plans or subscriptions there is no discount.", "price below a cent", ["no plans", "no subscriptions", "subscription first without plans", "subscription first without subscriptions"]],
  ["A brief without plans and subscriptions is good, or reports missing plans for subscription-first.", "no plans", ["no subscriptions", "subscription first without subscriptions"]],
  ["Without subscriptions, missing plans is reported on offer.leadingMode alone.", "subscription first without plans", ["no subscriptions"]],
  ["Nothing repeats a refused return reason.", "/returns/reasons/0 wrong", ["repeated return reason code"]],
  ["Nothing repeats a refused return reason code.", "/returns/reasons/0/code wrong", ["repeated return reason code"]],
  ["Tax compatibility requires both tax.mode and providers.tax.", "/tax wrong", ["local tax provider without us tax table"]],
  ["Tax compatibility requires both tax.mode and providers.tax.", "/tax/mode wrong", ["local tax provider without us tax table"]],
  ["Tax compatibility requires both tax.mode and providers.tax.", "/providers wrong", ["us tax table without local provider"]],
  ["Tax compatibility requires both tax.mode and providers.tax.", "/providers/tax wrong", ["us tax table without local provider"]],
  ["Pairing us_exclusive_test_table with local-test-table is valid.", "us tax table without local provider", ["local tax provider without us tax table"]],
  ["A value that is not text is no origin.", "/target/publicOrigin wrong", ["local with origin"]],
  ["Only a server needs an origin.", "server without origin", ["/target/kind wrong", "local with origin"]],
];

describe("one mistake in a brief does not hide another", () => {
  const found = async (...changes: Mistake[]) => {
    const input = fullBrief();
    for (const { change } of changes) change(input);
    return (await check(input)).findings.map(({ code, location }) => `${code} ${location.pointer}`).sort();
  };

  it("finds nothing in a good brief, and each single mistake alone", { timeout: 60_000 }, async () => {
    expect(await found()).toEqual([]);
    for (const [name, one] of mistakes) expect([name, ...await found(one)]).toEqual([name, ...[...one.gives].sort()]);
  });

  it("has a mistake for every rule between fields", async () => {
    const source = await readFile(new URL("../../src/lifecycle/brief/check.ts", import.meta.url), "utf8");
    const rules = source.slice(source.indexOf("async function checkImage"), source.indexOf("const refused ="));
    const causes = [...rules.matchAll(/cause: (?:"([^"]+)"|`([^`]+)`)/gu)].map(match => match[1] ?? match[2]!);
    expect(causes).toHaveLength([...rules.matchAll(/code: "/gu)].length);
    // Each rule has its own cause, so one mistake cannot stand in for two rules.
    expect(new Set(causes).size).toBe(causes.length);
    const known = new Set<string>();
    for (const one of mistakes.values()) { const input = fullBrief(); one.change(input); for (const { cause } of (await check(input)).findings) known.add(cause); }
    const without = causes.filter(cause => {
      const parts = cause.split(/\$\{[^}]+\}/u);
      return ![...known].some(text => text.startsWith(parts[0]!) && text.endsWith(parts.at(-1)!));
    });
    expect(without).toEqual([]);
  });

  it.each<[string, Mistake["change"], string[]]>([
    ["an interval that is text and a repeated one", put("/plans/cadencesDays", ["30", 60, 60]), ["/plans/cadencesDays", "/plans/cadencesDays/0"]],
    ["a repeated interval next to refused ones", put("/plans/cadencesDays", [60, 0, 60, 0]), ["/plans/cadencesDays", "/plans/cadencesDays/1", "/plans/cadencesDays/3"]],
    ["a repeated interval next to a fraction", put("/plans/cadencesDays", [30, 30, 30.5]), ["/plans/cadencesDays", "/plans/cadencesDays/2"]],
    ["only the values of refused intervals", put("/plans/cadencesDays", [60, 0, 0]), ["/plans/cadencesDays/1", "/plans/cadencesDays/2"]],
    ["a wrong origin of a local store", put("/target", { kind: "local", publicOrigin: "x" }), ["/target/publicOrigin", "/target/publicOrigin"]],
    ["a list with too many intervals", put("/plans/cadencesDays", Array(3_661).fill("northleaf-marker")), ["/plans/cadencesDays"]],
  ])("reports %s", async (_, change, pointers) => {
    const input = fullBrief();
    change(input);
    const { findings } = await check(input);
    expect(findings.map(finding => finding.location.pointer).sort()).toEqual(pointers);
    expect(JSON.stringify(findings)).not.toContain("marker");
  });

  it("finds both mistakes of every pair", { timeout: 120_000 }, async () => {
    const all = [...mistakes];
    const inside = (one: string, other: string) => one === other || other.startsWith(`${one}/`);
    // Two mistakes cannot both occur when one writes over the other.
    const apart = (a: Mistake, b: Mistake) => !a.writes.some(one => b.writes.some(two => inside(one, two) || inside(two, one)));
    const other: string[] = [];
    for (const [index, [first, a]] of all.entries()) for (const [second, b] of all.slice(index + 1)) {
      if (!apart(a, b)) continue;
      const both = [...a.gives, ...b.gives].sort();
      if (JSON.stringify(await found(a, b)) !== JSON.stringify(both)) other.push([first, second].sort().join(" + "));
    }
    expect(other.sort()).toEqual(dependent.flatMap(([, one, others]) => others.filter(name => apart(mistakes.get(one)!, mistakes.get(name)!)).map(name => [one, name].sort().join(" + "))).sort());
  });
});

it("accepts 1.23.0 StoreBrief literals without offer, oneTime, or permittedPurchaseModes while checkStoreBrief still emits them", async () => {
  const legacyBrief: StoreBrief = {
    format: "openlup.brief/v1",
    store: { id: "northleaf", mode: "test_store" },
    brand: {
      name: "Northleaf", strapline: "Daily goods", description: "Small team.", supportEmail: "help@northleaf.example",
      colors: { ink: "#14231b", paper: "#fbfaf6", accent: "#1f6b45", accentInk: "#ffffff", border: "#d9ddd3" },
      hero: { alt: "Bottles", title: "Feel steady", body: "Pick a routine." },
    },
    market: { country: "US", currency: "USD", locale: "en", timezone: "America/New_York" },
    products: [{
      slug: "magnesium", sku: "MAG-60", name: "Magnesium", description: "Daily capsules.", details: "Details.",
      contents: "60 capsules", priceMinor: 2900, subscribable: true, stock: 25, netWeightG: 90,
    }],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountBps: 1000 },
    shipping: { flatMinor: 500, freeFromMinor: 5000 },
    tax: { mode: "not_calculated_test_only" },
    providers: { payments: "simulator", email: "capture", tax: "none", shipping: "manual" },
    target: { kind: "local" },
  };
  expect(legacyBrief.offer).toBeUndefined();
  expect(legacyBrief.products[0]?.oneTime).toBeUndefined();
  expect(legacyBrief.products[0]?.permittedPurchaseModes).toBeUndefined();
  const checked = await check(brief());
  expect(checked.status).toBe("valid");
  expect(checked.brief?.offer).toEqual({
    profile: "one_time_with_subscriptions",
    leadingMode: "one_time",
    permittedPurchaseModes: ["one_time", "subscription"],
  });
  expect(checked.brief?.products.every(item => item.oneTime === true && Array.isArray(item.permittedPurchaseModes) && item.permittedPurchaseModes.length > 0)).toBe(true);
});
