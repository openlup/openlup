import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { CatalogProductDetail } from "../../../src/domains/commerce/adminCatalogReadContracts.js";
import { createSupabaseAdminCatalogReadDataPort } from "./adminCatalogRead.js";
import { createSupabaseCatalogSkuEnvelopeReadPort, type CatalogSkuEnvelopeSupabaseClient } from "./catalogSkuEnvelope.js";
import { CatalogRpcError } from "../../domains/commerce/adminCatalogDataPort.js";
import { CATALOG_ENVELOPE_FIXTURE, catalogSkuEnvelopeFixture } from "../catalogSkuEnvelope.fixture.js";

type Row = Record<string, unknown>;

interface Seed {
  catalog_products: Row[];
  catalog_skus: Row[];
  catalog_product_document_revisions: Row[];
  price_entries: Row[];
  admin_audit_events: Row[];
}

interface RecordedCall {
  table: string;
  inFilters: Array<{ column: string; values: unknown[] }>;
  orFilters: string[];
}

interface MakeClientOptions {
  calls?: RecordedCall[];
  awaitBeforeResolve?: (table: string) => Promise<void> | void;
}

/**
 * Minimal Supabase query-builder fake covering the subset the read port uses:
 * select (with optional {count}), eq, in, or (slug/name ILIKE), order, range,
 * and an embedded `price_lists(currency)` join. Thenable so `await query` works.
 */
function makeClient(seed: Seed, options: MakeClientOptions = {}): SupabaseClient {
  const client = {
    from(table: keyof Seed) {
      let rows = [...(seed[table] ?? [])];
      let count: number | null = null;
      let joinPriceList = false;
      const recorded: RecordedCall = { table, inFilters: [], orFilters: [] };
      options.calls?.push(recorded);

      const builder: Record<string, unknown> = {
        select(_cols: string, opts?: { count?: string }) {
          if (typeof _cols === "string" && /price_lists(?:![^(]+)?\(/u.test(_cols)) joinPriceList = true;
          if (opts?.count) count = 0; // set after filtering, in then()
          return builder;
        },
        eq(column: string, value: unknown) {
          rows = rows.filter((r) => r[column] === value);
          return builder;
        },
        in(column: string, values: unknown[]) {
          recorded.inFilters.push({ column, values: [...values] });
          rows = rows.filter((r) => values.includes(r[column]));
          return builder;
        },
        or(expr: string) {
          recorded.orFilters.push(expr);
          // expr: slug.ilike."%term%",name.ilike."%term%"
          const term = expr.split('ilike."%')[1]?.split("%")[0] ?? "";
          rows = rows.filter(
            (r) =>
              String(r.slug ?? "").includes(term) || String(r.name ?? "").includes(term),
          );
          return builder;
        },
        order(column: string, opts?: { ascending?: boolean }) {
          const asc = opts?.ascending !== false;
          rows = [...rows].sort((a, b) => {
            const av = String(a[column] ?? "");
            const bv = String(b[column] ?? "");
            return asc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
          return builder;
        },
        range(from: number, to: number) {
          count = rows.length; // exact count BEFORE the page slice
          rows = rows.slice(from, to + 1);
          return builder;
        },
        async then(onFulfilled: (v: { data: unknown[]; error: null; count: number | null }) => unknown) {
          await options.awaitBeforeResolve?.(table);
          const data = joinPriceList
            ? rows.map((r) => ({ ...r, price_lists: { currency: r._currency ?? "PLN" } }))
            : rows;
          const finalCount = count !== null ? count : null;
          return onFulfilled({ data, error: null, count: finalCount });
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;
  return client;
}

const baseSeed: Seed = {
  catalog_products: [
    { id: "p1", slug: "duck", status: "draft", name: "Duck", allergens: ["duck"], marketing_content: { content: { species: "dog" } }, current_document_revision_id: "r1" },
    { id: "p2", slug: "salmon", status: "active", name: "Salmon", allergens: [], marketing_content: { content: { species: "cat" } }, current_document_revision_id: null },
  ],
  // The retired per-unit energy column is still SEEDED here and is deliberately
  // WRONG against the document: 480 implies 120 per 100 g for a 400 g unit, and the
  // document says 118. A read reporting 480 is reading the stale column; one
  // reporting 472 is reading the document. That disagreement is the whole fixture.
  catalog_skus: [
    { id: "v1", product_id: "p1", sku: "SKU-DUCK", status: "draft", pet_type: "dog", title: "Duck", net_weight_g: 400, format_code: "can", unit_form_code: "can", kcal_per_unit: 480, gtin: null },
    { id: "v2", product_id: "p2", sku: "SKU-SALMON", status: "active", pet_type: "cat", title: "Salmon", net_weight_g: 200, format_code: "can", unit_form_code: "can", kcal_per_unit: 300, gtin: "123" },
  ],
  catalog_product_document_revisions: [
    {
      id: "r1", product_id: "p1", revision_no: 5, schema_id: "product-document.v1", digest: "d1",
      document_payload: { energy: { unscaled: 118, scale: 0, unit: "KCAL_PER_100G" } },
    },
  ],
  price_entries: [
    { variant_id: "v2", mode: "one_time", unit_price_minor: 990, active: true, valid_from: "2026-06-01T00:00:00Z", valid_to: null, _currency: "PLN" },
    { variant_id: "v1", mode: "one_time", unit_price_minor: 1290, active: false, valid_from: "2026-05-01T00:00:00Z", valid_to: "2026-06-01T00:00:00Z", _currency: "PLN" },
  ],
  admin_audit_events: [
    { id: "e1", action: "create_draft", actor_kind: "machine", actor_email: null, source: "mcp_agent", entity_type: "catalog_product", entity_id: "duck", old_value: null, new_value: { slug: "duck" }, occurred_at: "2026-06-01T00:00:00Z" },
    { id: "e2", action: "set_price", actor_kind: "machine", actor_email: null, source: "mcp_agent", entity_type: "catalog_product", entity_id: "SKU-DUCK", old_value: null, new_value: { unit_price_minor: 1290 }, occurred_at: "2026-06-02T00:00:00Z" },
    { id: "eX", action: "create_draft", actor_kind: "machine", actor_email: null, source: "mcp_agent", entity_type: "catalog_product", entity_id: "salmon", old_value: null, new_value: {}, occurred_at: "2026-06-03T00:00:00Z" },
  ],
};

describe("supabaseAdminCatalogReadDataPort.list", () => {
  it("returns summaries with skuCount + hasActivePrice and a pre-page total", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const result = await port.list({ status: "all", limit: 50, offset: 0 });
    expect(result.total).toBe(2);
    const duck = result.products.find((p) => p.slug === "duck");
    const salmon = result.products.find((p) => p.slug === "salmon");
    expect(duck).toMatchObject({ status: "draft", species: "dog", skuCount: 1, hasActivePrice: false });
    expect(salmon).toMatchObject({ status: "active", species: "cat", skuCount: 1, hasActivePrice: true });
  });

  it("filters by petType (a SKU attribute)", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const result = await port.list({ status: "all", petType: "cat", limit: 50, offset: 0 });
    expect(result.products.map((p) => p.slug)).toEqual(["salmon"]);
    expect(result.total).toBe(1);
  });

  it("keeps the search text inside one quoted filter value", async () => {
    const calls: RecordedCall[] = [];
    await createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed, { calls })).list({ status: "all", query: 'duck, "wild"', limit: 50, offset: 0 });
    expect(calls[0]?.orFilters).toEqual(['slug.ilike."%duck, \\"wild\\"%",name.ilike."%duck, \\"wild\\"%"']);
  });

  it("honors limit/offset pagination over the full total", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const result = await port.list({ status: "all", limit: 1, offset: 1 });
    expect(result.total).toBe(2);
    expect(result.products).toHaveLength(1);
  });
});

describe("supabaseAdminCatalogReadDataPort.get", () => {
  it("assembles full detail incl. price history and computes readyToPublish", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const detail = await port.get("salmon");
    expect(detail).toMatchObject({ slug: "salmon", status: "active", species: "cat", readyToPublish: true, publishBlockers: [] });
    expect(detail.skus[0].gtin).toBe("123");
    expect(detail.skus[0].priceEntries[0]).toMatchObject({ unitPriceMinor: 990, currency: "PLN", active: true });
  });

  /** The one field these three tests are about, named once. */
  const perUnitEnergy = (detail: CatalogProductDetail) => detail.skus[0].kcalPerUnit;

  it("derives the per-unit energy from the current document, not the stale column", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    // round(118 per 100 g * 400 g / 100) — the same arithmetic the money path runs.
    expect(perUnitEnergy(await port.get("duck"))).toBe(472);
  });

  it("reports a null per-unit energy when the product has no published document", async () => {
    // Fail closed. The retired column says 300 for this SKU; with no document there
    // is no energy authority, and an operator shown "unknown" is better served than
    // one shown a number the storefront would contradict.
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    expect(perUnitEnergy(await port.get("salmon"))).toBeNull();
  });

  it("reports a null per-unit energy when the current pointer resolves to no revision", async () => {
    // The pointer is set but the revision row is gone (or moved under the read).
    // The guarded port refuses; the projection turns that refusal into null rather
    // than failing the whole admin read or falling back to the column.
    const port = createSupabaseAdminCatalogReadDataPort(
      makeClient({ ...baseSeed, catalog_product_document_revisions: [] }),
    );
    expect(perUnitEnergy(await port.get("duck"))).toBeNull();
  });

  it("flags publishBlockers when no SKU has an active price", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const detail = await port.get("duck");
    expect(detail.readyToPublish).toBe(false);
    expect(detail.publishBlockers).toContain("price_required_to_sell");
  });

  it("throws a P0002 NOT_FOUND CatalogRpcError when the slug is missing", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const error = await port.get("ghost").catch((e) => e);
    expect(error).toBeInstanceOf(CatalogRpcError);
    expect(error.sqlstate).toBe("P0002");
  });
});

describe("supabaseAdminCatalogReadDataPort.history", () => {
  it("returns events for the slug AND its sku codes, newest first", async () => {
    const port = createSupabaseAdminCatalogReadDataPort(makeClient(baseSeed));
    const result = await port.history({ slug: "duck", limit: 50, offset: 0 });
    expect(result.events.map((e) => e.id)).toEqual(["e2", "e1"]);
    expect(result.total).toBe(2);
    // the salmon event (eX) is excluded — different entity_id space
    expect(result.events.some((e) => e.id === "eX")).toBe(false);
  });
});

describe("supabaseAdminCatalogReadDataPort performance and parity", () => {
  it("slices the list page before querying active price variants and skips SKU/price queries when empty", async () => {
    const calls: RecordedCall[] = [];
    const products = Array.from({ length: 5 }, (_, index) => ({
      id: `p${index + 1}`,
      slug: `slug-${index + 1}`,
      status: "active",
      name: `Product ${index + 1}`,
      allergens: [],
      marketing_content: { content: { species: "dog" } },
      current_document_revision_id: null,
    }));
    const skus = products.map((p, index) => ({
      id: `v${index + 1}`,
      product_id: p.id,
      sku: `SKU-${index + 1}`,
      status: "active",
      pet_type: "dog",
      title: p.name,
      net_weight_g: 400,
      format_code: "can",
      unit_form_code: "can",
      gtin: null,
    }));
    const priceEntries = [
      { variant_id: "v1", mode: "one_time", unit_price_minor: 900, active: true, valid_from: "2026-06-01T00:00:00Z", valid_to: null },
      { variant_id: "v4", mode: "one_time", unit_price_minor: 950, active: true, valid_from: "2026-06-01T00:00:00Z", valid_to: null },
    ];
    const port = createSupabaseAdminCatalogReadDataPort(
      makeClient({
        catalog_products: products,
        catalog_skus: skus,
        catalog_product_document_revisions: [],
        price_entries: priceEntries,
        admin_audit_events: [],
      }, { calls }),
    );

    const page = await port.list({ status: "all", limit: 2, offset: 2 });
    expect(page.total).toBe(5);
    expect(page.products).toEqual([
      { slug: "slug-3", name: "Product 3", status: "active", species: "dog", skuCount: 1, hasActivePrice: false },
      { slug: "slug-4", name: "Product 4", status: "active", species: "dog", skuCount: 1, hasActivePrice: true },
    ]);
    const priceCalls = calls.filter((c) => c.table === "price_entries");
    expect(priceCalls).toHaveLength(1);
    expect(priceCalls[0]?.inFilters).toEqual([{ column: "variant_id", values: ["v3", "v4"] }]);

    calls.length = 0;
    const empty = await port.list({ status: "archived", limit: 50, offset: 0 });
    expect(empty).toEqual({ products: [], total: 0 });
    expect(calls.map((c) => c.table)).toEqual(["catalog_products"]);
  });

  it("chunks catalog_skus and price_entries by 150 UUIDs with dedup and preserves ordering across pages", async () => {
    const calls: RecordedCall[] = [];
    const products = Array.from({ length: 320 }, (_, index) => {
      const code = String(index + 1).padStart(4, "0");
      return {
        id: `prod-${code}`,
        slug: `product-${code}`,
        status: "active",
        name: `Product ${code}`,
        allergens: [],
        marketing_content: { content: { species: "dog" } },
        current_document_revision_id: null,
      };
    });
    const skus = products.map((p, index) => ({
      id: `var-${String(index + 1).padStart(4, "0")}`,
      product_id: p.id,
      sku: `SKU-${String(index + 1).padStart(4, "0")}`,
      status: "active",
      pet_type: "dog",
      title: p.name,
      net_weight_g: 400,
      format_code: "can",
      unit_form_code: "can",
      gtin: null,
    }));
    const priceEntries = skus
      .filter((_, index) => index % 3 === 0)
      .map((s) => ({
        variant_id: s.id,
        mode: "one_time",
        unit_price_minor: 1100,
        active: true,
        valid_from: "2026-06-01T00:00:00Z",
        valid_to: null,
      }));
    const port = createSupabaseAdminCatalogReadDataPort(
      makeClient({
        catalog_products: products,
        catalog_skus: skus,
        catalog_product_document_revisions: [],
        price_entries: priceEntries,
        admin_audit_events: [],
      }, { calls }),
    );

    const page = await port.list({ status: "all", limit: 200, offset: 0 });
    expect(page.total).toBe(320);
    expect(page.products).toHaveLength(200);
    expect(page.products[0]?.slug).toBe("product-0001");
    expect(page.products[199]?.slug).toBe("product-0200");

    const skuChunkSizes = calls
      .filter((c) => c.table === "catalog_skus")
      .map((c) => c.inFilters.find((f) => f.column === "product_id")?.values.length ?? 0);
    expect(skuChunkSizes).toEqual([150, 150, 20]);

    const priceChunkSizes = calls
      .filter((c) => c.table === "price_entries")
      .map((c) => c.inFilters.find((f) => f.column === "variant_id")?.values.length ?? 0);
    expect(priceChunkSizes).toEqual([150, 50]);

    for (const sampleSlug of ["product-0001", "product-0151", "product-0200"]) {
      const summary = page.products.find((p) => p.slug === sampleSlug);
      const detail = await port.get(sampleSlug);
      expect(summary?.hasActivePrice).toBe(detail.skus.some((s) => s.priceEntries.some((e) => e.active)));
    }
  });

  it("starts readProductEnergyPer100g concurrently with catalog_skus in get() and chunks >150 SKU prices", async () => {
    const skus = Array.from({ length: 160 }, (_, index) => ({
      id: `var-${String(index + 1).padStart(4, "0")}`,
      product_id: "p1",
      sku: `SKU-${String(index + 1).padStart(4, "0")}`,
      status: "active",
      pet_type: "dog",
      title: "Duck",
      net_weight_g: 400,
      format_code: "can",
      unit_form_code: "can",
      gtin: null,
    }));
    const calls: RecordedCall[] = [];
    const seenTablesBeforeSkusResolve: string[] = [];
    let releaseSkus!: () => void;
    const skusGate = new Promise<void>((resolve) => { releaseSkus = resolve; });
    const seed: Seed = {
      catalog_products: [baseSeed.catalog_products[0]!],
      catalog_skus: skus,
      catalog_product_document_revisions: baseSeed.catalog_product_document_revisions,
      price_entries: [
        { variant_id: "var-0001", mode: "one_time", unit_price_minor: 1000, active: true, valid_from: "2026-06-02T00:00:00Z", valid_to: null },
        { variant_id: "var-0001", mode: "one_time", unit_price_minor: 900, active: false, valid_from: "2026-05-01T00:00:00Z", valid_to: null },
        { variant_id: "var-0160", mode: "one_time", unit_price_minor: 1500, active: true, valid_from: "2026-06-03T00:00:00Z", valid_to: null },
      ],
      admin_audit_events: [],
    };
    const port = createSupabaseAdminCatalogReadDataPort(
      makeClient(seed, {
        calls,
        awaitBeforeResolve: async (table) => {
          if (table === "catalog_skus") {
            // Yield a microtask so concurrent readProductEnergyPer100g initiates before SKUs resolve.
            await Promise.resolve();
            seenTablesBeforeSkusResolve.push(...calls.map((c) => c.table));
            releaseSkus();
            await skusGate;
          }
        },
      }),
    );

    const detail = await port.get("duck");
    expect(seenTablesBeforeSkusResolve).toContain("catalog_product_document_revisions");
    expect(detail.skus).toHaveLength(160);
    expect(detail.skus[0]?.kcalPerUnit).toBe(472);
    expect(detail.skus[0]?.priceEntries.map((e) => e.unitPriceMinor)).toEqual([1000, 900]);
    expect(detail.skus[159]?.priceEntries.map((e) => e.unitPriceMinor)).toEqual([1500]);
    const priceChunkSizes = calls
      .filter((c) => c.table === "price_entries")
      .map((c) => c.inFilters.find((f) => f.column === "variant_id")?.values.length ?? 0);
    expect(priceChunkSizes).toEqual([150, 10]);
  });

  it("maintains parity between adminCatalogRead and catalogSkuEnvelope over shared product/SKU/document data", async () => {
    const product = catalogSkuEnvelopeFixture.products[0]!;
    const revision = catalogSkuEnvelopeFixture.revisions[0]!;
    const sharedSeed: Seed = {
      catalog_products: [{
        ...product,
        status: "active",
        name: "Catalog Foundation Fixture",
        allergens: [],
        marketing_content: { content: { species: "dog" } },
      }],
      catalog_skus: catalogSkuEnvelopeFixture.supabaseSkus.map((sku) => ({
        ...sku,
        pet_type: "dog",
        title: "Catalog Foundation Fixture",
        format_code: "can",
        unit_form_code: "can",
        gtin: null,
      })),
      catalog_product_document_revisions: [{
        ...revision,
        document_payload: { energy: { unscaled: 118, scale: 0, unit: "KCAL_PER_100G" } },
      }],
      price_entries: [{
        variant_id: CATALOG_ENVELOPE_FIXTURE.skuIds.grams400,
        mode: "one_time",
        unit_price_minor: 1490,
        active: true,
        valid_from: "2026-06-01T00:00:00Z",
        valid_to: null,
      }],
      admin_audit_events: [],
    };
    const fullEnvelopeSeed: Record<string, Record<string, unknown>[]> = {
      catalog_products: sharedSeed.catalog_products,
      catalog_skus: catalogSkuEnvelopeFixture.supabaseSkus as unknown as Record<string, unknown>[],
      catalog_product_document_revisions: sharedSeed.catalog_product_document_revisions,
      catalog_sku_eans: catalogSkuEnvelopeFixture.supabaseEans as unknown as Record<string, unknown>[],
    };
    const envelopeProbeClient = {
      from(table: string) {
        let rows = [...(fullEnvelopeSeed[table] ?? [])];
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (col: string, val: unknown) => { rows = rows.filter((r) => r[col] === val); return builder; },
          in: (col: string, vals: unknown[]) => { rows = rows.filter((r) => vals.includes(r[col])); return builder; },
          gt: (col: string, val: unknown) => { rows = rows.filter((r) => String(r[col]) > String(val)); return builder; },
          or: () => builder,
          order: (col: string, opts?: { ascending?: boolean }) => {
            const asc = opts?.ascending !== false;
            rows = [...rows].sort((a, b) => asc ? String(a[col]).localeCompare(String(b[col])) : String(b[col]).localeCompare(String(a[col])));
            return builder;
          },
          limit: (n: number) => { rows = rows.slice(0, n); return builder; },
          then: (resolve: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve(resolve({ data: rows, error: null })),
        };
        return builder;
      },
    } as unknown as CatalogSkuEnvelopeSupabaseClient;

    const adminPort = createSupabaseAdminCatalogReadDataPort(makeClient(sharedSeed));
    const envelopePort = createSupabaseCatalogSkuEnvelopeReadPort(envelopeProbeClient);

    const [adminList, adminDetail, envelopePage] = await Promise.all([
      adminPort.list({ status: "all", limit: 10, offset: 0 }),
      adminPort.get(product.slug),
      envelopePort.listSkuEnvelopes({ cursor: null, limit: 10 }),
    ]);

    expect(adminList.products[0]).toMatchObject({
      slug: product.slug,
      skuCount: envelopePage.items.length,
      hasActivePrice: true,
    });
    expect(adminDetail.skus.map((s) => ({
      sku: s.sku,
      status: s.status,
      netWeightGrams: s.netWeightGrams,
    }))).toEqual(envelopePage.items.map((e) => ({
      sku: e.sku.code,
      status: e.sku.sellability.status,
      netWeightGrams: e.sku.netContent.unscaled,
    })));
    expect(adminDetail.skus.map((s) => s.kcalPerUnit)).toEqual([236, 472, 944]);
  });
});
