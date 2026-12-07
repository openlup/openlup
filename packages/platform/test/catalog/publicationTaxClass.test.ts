import { expect, it } from "vitest";
import { requiredActivePublicationTaxClasses } from "../../src/catalog/publicationTaxClass.js";

const skuA = "00000000-0000-4000-8000-000000000001";
const skuB = "00000000-0000-4000-8000-000000000002";

it("resolves effective active tax classes for initial and overridden governed publications (DATA-2 Sub-case B)", () => {
  // Inherits type default when no overrides are present.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: {},
    skus: [{ id: skuA, status: "draft", lifecycleState: "draft" }],
  })).toEqual(["type:retired"]);

  // Product-level override bypasses retired type default when every live SKU inherits product.taxClass.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: { taxClass: "prod:active" },
    skus: [{ id: skuA, status: "active", lifecycleState: "active" }],
  })).toEqual(["prod:active"]);

  // Per-SKU overrides on every live SKU bypass retired type default even when product.taxClass is null/omitted.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: { taxClass: null },
    skus: [
      { id: skuA, status: "active", lifecycleState: "active", taxClassOverride: "sku:active-a" },
      { id: skuB, status: "draft", lifecycleState: "draft", taxClassOverride: "sku:active-b" },
    ],
  })).toEqual(["sku:active-a", "sku:active-b"]);

  // If any live SKU still falls through to type default, type default is still required.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: { taxClass: null },
    skus: [
      { id: skuA, status: "active", lifecycleState: "active", taxClassOverride: "sku:active-a" },
      { id: skuB, status: "active", lifecycleState: "active", taxClassOverride: null },
    ],
  })).toEqual(["sku:active-a", "type:retired"]);

  // Newly set product.taxClass on initial publication is always validated even when all SKUs override it.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:active",
    product: { taxClass: "prod:retired" },
    skus: [{ id: skuA, status: "draft", lifecycleState: "draft", taxClassOverride: "sku:active" }],
  })).toEqual(["prod:retired", "sku:active"]);
});

it("allows withdrawal-only publications and active sibling edits with retired historical tax classes (DATA-2 Sub-case A)", () => {
  // Full product withdrawal-only with unchanged retired type, product, and SKU tax classes requires no active classes.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: true,
    typeTaxClass: "type:retired",
    product: { taxClass: "prod:retired" },
    skus: [
      { id: skuA, status: "active", lifecycleState: "withdrawn", taxClassOverride: "sku:retired" },
      { id: skuB, status: "active", lifecycleState: "withdrawn" },
    ],
    previousProduct: { taxClass: "prod:retired" },
    previousSkus: [
      { id: skuA, taxClassOverride: "sku:retired" },
      { id: skuB },
    ],
  })).toEqual([]);

  // Partial single-SKU withdrawal-only leaves a sibling active with retired historical classes -> still unblocked.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: true,
    typeTaxClass: "type:retired",
    product: { taxClass: "prod:retired" },
    skus: [
      { id: skuA, status: "active", lifecycleState: "withdrawn", taxClassOverride: "sku:retired" },
      { id: skuB, status: "active", lifecycleState: "active" },
    ],
    previousProduct: { taxClass: "prod:retired" },
    previousSkus: [
      { id: skuA, taxClassOverride: "sku:retired" },
      { id: skuB },
    ],
  })).toEqual([]);

  // Non-withdrawal edit on active sibling SKU ignores retired historical taxClassOverride on already-withdrawn SKU.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:active",
    product: { taxClass: "prod:active" },
    skus: [
      { id: skuA, status: "active", lifecycleState: "withdrawn", taxClassOverride: "sku:retired" },
      { id: skuB, status: "active", lifecycleState: "active" },
    ],
    previousProduct: { taxClass: "prod:active" },
    previousSkus: [
      { id: skuA, taxClassOverride: "sku:retired" },
      { id: skuB },
    ],
  })).toEqual(["prod:active"]);

  // Non-withdrawal edit keeping unchanged retired product.taxClass for a withdrawn SKU succeeds when all active SKUs override it.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: { taxClass: "prod:retired" },
    skus: [
      { id: skuA, status: "active", lifecycleState: "withdrawn" },
      { id: skuB, status: "active", lifecycleState: "active", taxClassOverride: "sku:active" },
    ],
    previousProduct: { taxClass: "prod:retired" },
    previousSkus: [
      { id: skuA },
      { id: skuB, taxClassOverride: "sku:active" },
    ],
  })).toEqual(["sku:active"]);

  // Archiving a withdrawn SKU/product with unchanged retired historical overrides requires no active classes.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:retired",
    product: { taxClass: "prod:retired" },
    skus: [
      { id: skuA, status: "archived", lifecycleState: "archived", taxClassOverride: "sku:retired" },
      { id: skuB, status: "active", lifecycleState: "withdrawn" },
    ],
    previousProduct: { taxClass: "prod:retired" },
    previousSkus: [
      { id: skuA, taxClassOverride: "sku:retired" },
      { id: skuB },
    ],
  })).toEqual([]);
});

it("still validates restored SKUs, changed explicit overrides, cleared fallbacks, and legacy dialect 2 drafts", () => {
  // Restoring a withdrawn SKU back to active requires its effective tax class to be active again.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:active",
    product: { taxClass: "prod:active" },
    skus: [{ id: skuA, status: "active", lifecycleState: "active", taxClassOverride: "sku:retired" }],
    previousProduct: { taxClass: "prod:active" },
    previousSkus: [{ id: skuA, taxClassOverride: "sku:retired" }],
  })).toEqual(["sku:retired"]);

  // Explicitly changing product.taxClass or a withdrawn SKU's taxClassOverride validates the newly assigned class.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:active",
    product: { taxClass: "prod:newly-set-retired" },
    skus: [
      { id: skuA, status: "active", lifecycleState: "withdrawn", taxClassOverride: "sku:newly-set-retired" },
      { id: skuB, status: "active", lifecycleState: "active", taxClassOverride: "sku:active" },
    ],
    previousProduct: { taxClass: null },
    previousSkus: [
      { id: skuA, taxClassOverride: null },
      { id: skuB, taxClassOverride: "sku:active" },
    ],
  })).toEqual(["prod:newly-set-retired", "sku:active", "sku:newly-set-retired"]);

  // Clearing retired overrides back to null validates the inherited fallback class.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:active",
    product: { taxClass: null },
    skus: [{ id: skuA, status: "active", lifecycleState: "active", taxClassOverride: null }],
    previousProduct: { taxClass: "prod:retired" },
    previousSkus: [{ id: skuA, taxClassOverride: "sku:retired" }],
  })).toEqual(["type:active"]);

  // Legacy dialect 2 (no lifecycleState) validates typeTaxClass for non-archived SKUs and returns empty when classless.
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: "type:reduced",
    product: {},
    skus: [{ id: skuA, status: "draft" }],
  })).toEqual(["type:reduced"]);
  expect(requiredActivePublicationTaxClasses({
    withdrawalOnly: false,
    typeTaxClass: undefined,
    product: {},
    skus: [{ id: skuA, status: "draft" }],
  })).toEqual([]);
});
