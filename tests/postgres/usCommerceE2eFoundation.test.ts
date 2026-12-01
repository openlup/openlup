import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { graph, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

let env: LifecycleInstallation;

beforeAll(async () => {
  env = await lifecycleInstallation("qualified-v2");
  await installPublicationActors(env.owner);
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await env?.close();
}, postgresTeardownTimeoutMs);

async function rpc<T = unknown>(db: Pool | PoolClient, fn: string, args: unknown[] = []): Promise<T> {
  const placeholders = args.map((_, index) => `$${index + 1}`).join(", ");
  const { rows } = await db.query<{ result: T }>(`SELECT public.${fn}(${placeholders}) AS result`, args);
  return rows[0]!.result;
}

const money = (amountMinor: number, currency = "USD") => ({ amountMinor, currency });

async function seedSkuWithPrice(options: {
  currency: string;
  regionCode: string;
  basis: "tax_inclusive" | "tax_exclusive";
  amountKind: "gross" | "net";
  unitPriceMinor: number;
  mode?: "one_time" | "subscription" | "any";
  governed?: boolean;
  lifecycleState?: "active" | "draft";
}) {
  const suffix = randomUUID().slice(0, 8);
  const productId = randomUUID();
  const skuId = randomUUID();
  const skuCode = `US-E2E-${suffix}`;
  const priceListId = randomUUID();
  const priceEntryId = randomUUID();
  const validFrom = new Date(Date.now() - 86_400_000).toISOString();

  await transaction(env.owner, async db => {
    if (options.governed) {
      const pub = await graph(
        db,
        { productId, skuId, skuCode, draftId: randomUUID(), documentId: randomUUID() },
        null,
        true,
        {
          lifecycle: options.lifecycleState ?? "active",
          subscriptionEligible: true,
        },
      );
      await insertGraph(db, pub);
      if ((options.lifecycleState ?? "active") === "active") {
        await db.query(
          "UPDATE public.catalog_skus SET sellable_standalone = true, sellable_in_subscription = true, min_order_qty = 1 WHERE id = $1",
          [skuId],
        );
      }
    } else {
      await db.query(
        `INSERT INTO public.catalog_products (id, slug, name, status)
         VALUES ($1, $2, $3, 'active')`,
        [productId, `us-e2e-${suffix}`, `US E2E Product ${suffix}`],
      );
      await db.query(
        `INSERT INTO public.catalog_skus (id, product_id, sku, title, status, sellable_standalone, sellable_in_subscription, min_order_qty)
         VALUES ($1, $2, $3, $4, 'active', true, true, 1)`,
        [skuId, productId, skuCode, `US E2E SKU ${suffix}`],
      );
    }
    await db.query(
      `INSERT INTO public.price_lists (id, name, region_code, currency, status, amount_basis, valid_from)
       VALUES ($1, $2, $3, $4, 'active', $5, $6)`,
      [priceListId, `List ${suffix}`, options.regionCode, options.currency, options.basis, validFrom],
    );
    await db.query(
      `INSERT INTO public.price_entries (id, price_list_id, variant_id, mode, min_qty, unit_price_minor, amount_kind, active, valid_from)
       VALUES ($1, $2, $3, $4, 1, $5, $6, true, $7)`,
      [priceEntryId, priceListId, skuId, options.mode ?? "any", options.unitPriceMinor, options.amountKind, validFrom],
    );
  });
  return { productId, skuId, skuCode, priceListId, priceEntryId };
}

async function seedClient() {
  const clientId = randomUUID();
  await env.owner.query("INSERT INTO public.clients (id, email) VALUES ($1, $2)", [
    clientId,
    `us-e2e-${clientId}@example.invalid`,
  ]);
  return clientId;
}

describe("US commerce E2E M1+M2+M3 additive SQL foundation", () => {
  it("grants EXECUTE on v2 catalogue price writer routines to openlup_catalog_publication", async () => {
    const { rows } = await env.owner.query<{ fn: string; allowed: boolean }>(
      `SELECT fn, has_function_privilege('openlup_catalog_publication', fn::regprocedure, 'EXECUTE') AS allowed
       FROM unnest($1::text[]) AS fn`,
      [[
        "public.catalog_price_setup_apply_v2(text,text,uuid)",
        "public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)",
      ]],
    );
    expect(rows).toEqual([
      { fn: "public.catalog_price_setup_apply_v2(text,text,uuid)", allowed: true },
      { fn: "public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)", allowed: true },
    ]);
  });

  it("supports tax_exclusive and tax_inclusive order drafts, line-sum balance, order inputs, and rejects basis mismatch", async () => {
    const clientId = await seedClient();
    const exclusive = await seedSkuWithPrice({
      currency: "USD",
      regionCode: "US",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 2500,
      governed: true,
    });
    const calcId = randomUUID();
    const exclusiveKey = `us-exclusive-${randomUUID()}`;
    const exclusiveQuote = {
      currency: "USD",
      taxIncluded: false,
      context: { mode: "one_time", taxCalculationId: calcId },
      lines: [
        {
          sku: exclusive.skuCode,
          quantity: 2,
          unitPriceGross: money(2500, "USD"),
          lineSubtotalGross: money(5000, "USD"),
        },
      ],
      discounts: [],
      subtotalGross: money(5000, "USD"),
      discountTotalGross: money(0, "USD"),
      shippingGross: money(500, "USD"),
      shippingDiscountGross: money(0, "USD"),
      netTotal: money(5500, "USD"),
      taxTotal: money(440, "USD"),
      totalGross: money(5940, "USD"),
    };
    const exclusiveDraft = {
      contractVersion: "commerce.v0",
      source: "commerce.order_draft.bff.v0",
      status: "draft",
      paymentStatus: "not_started",
      currency: "USD",
      taxIncluded: false,
      context: exclusiveQuote.context,
      lines: exclusiveQuote.lines,
      discounts: exclusiveQuote.discounts,
      totals: {
        subtotalGross: exclusiveQuote.subtotalGross,
        discountTotalGross: exclusiveQuote.discountTotalGross,
        shippingGross: exclusiveQuote.shippingGross,
        shippingDiscountGross: exclusiveQuote.shippingDiscountGross,
        netTotal: exclusiveQuote.netTotal,
        taxTotal: exclusiveQuote.taxTotal,
        totalGross: exclusiveQuote.totalGross,
      },
    };

    const created = await rpc<{ orderDraft: { orderId: string; replayed: boolean } }>(
      env.runtime,
      "commerce_create_promoted_order_draft_with_outbox",
      [exclusiveKey, { quote: exclusiveQuote }, exclusiveDraft, clientId],
    );
    expect(created.orderDraft.replayed).toBe(false);
    const orderId = created.orderDraft.orderId.slice("order_".length);

    const { rows: [orderRow] } = await env.owner.query<{
      total_amount_minor: string;
      tax_minor: number;
      tax_calculation_id: string | null;
    }>(
      "SELECT total_amount_minor, tax_minor, tax_calculation_id FROM public.commerce_orders WHERE id = $1",
      [orderId],
    );
    expect(Number(orderRow!.total_amount_minor)).toBe(5940);
    expect(orderRow!.tax_minor).toBe(440);
    expect(orderRow!.tax_calculation_id).toBe(calcId);

    // catalog_price_setup_order_inputs validates tax_minor inclusively in the balance equation.
    const inputs = await rpc<Record<string, unknown>>(env.owner, "catalog_price_setup_order_inputs", [orderId]);
    expect(inputs).toMatchObject({
      id: orderId,
      currency: "USD",
      subtotal: 5000,
      discount: 0,
      shipping: 500,
      shippingDiscount: 0,
      taxMinor: 440,
      total: 5940,
    });

    // Mutating tax_minor without updating total_amount_minor violates commerce_order_assert_line_sum.
    await expect(
      env.owner.query("UPDATE public.commerce_orders SET tax_minor = 100 WHERE id = $1", [orderId]),
    ).rejects.toMatchObject({ code: "23514", message: "commerce_order_line_sum_mismatch" });

    // Basis mismatch: taxIncluded: true against a tax_exclusive-only net SKU is refused.
    const mismatchDraft = {
      ...exclusiveDraft,
      taxIncluded: true,
      totals: { ...exclusiveDraft.totals, totalGross: money(5500, "USD") },
    };
    await expect(
      rpc(env.runtime, "commerce_create_promoted_order_draft_with_outbox", [
        `us-mismatch-${randomUUID()}`,
        { quote: { ...exclusiveQuote, taxIncluded: true, totalGross: money(5500, "USD") } },
        mismatchDraft,
        clientId,
      ]),
    ).rejects.toMatchObject({ code: "22023", message: "commerce_order_draft_catalog_price_changed" });

    // tax_inclusive preserves tax_minor = 0 even when totals.taxTotal > 0 (VAT included in gross lines).
    const inclusive = await seedSkuWithPrice({
      currency: "PLN",
      regionCode: "PL",
      basis: "tax_inclusive",
      amountKind: "gross",
      unitPriceMinor: 1000,
      governed: true,
    });
    const inclusiveQuote = {
      currency: "PLN",
      taxIncluded: true,
      context: { mode: "one_time" },
      lines: [
        {
          sku: inclusive.skuCode,
          quantity: 1,
          unitPriceGross: money(1000, "PLN"),
          lineSubtotalGross: money(1000, "PLN"),
        },
      ],
      discounts: [],
      subtotalGross: money(1000, "PLN"),
      discountTotalGross: money(0, "PLN"),
      shippingGross: money(0, "PLN"),
      shippingDiscountGross: money(0, "PLN"),
      netTotal: money(813, "PLN"),
      taxTotal: money(187, "PLN"),
      totalGross: money(1000, "PLN"),
    };
    const inclusiveDraft = {
      contractVersion: "commerce.v0",
      source: "commerce.order_draft.bff.v0",
      status: "draft",
      paymentStatus: "not_started",
      currency: "PLN",
      taxIncluded: true,
      context: inclusiveQuote.context,
      lines: inclusiveQuote.lines,
      discounts: [],
      totals: {
        subtotalGross: inclusiveQuote.subtotalGross,
        discountTotalGross: inclusiveQuote.discountTotalGross,
        shippingGross: inclusiveQuote.shippingGross,
        shippingDiscountGross: inclusiveQuote.shippingDiscountGross,
        netTotal: inclusiveQuote.netTotal,
        taxTotal: inclusiveQuote.taxTotal,
        totalGross: inclusiveQuote.totalGross,
      },
    };
    const incCreated = await rpc<{ orderDraft: { orderId: string } }>(
      env.runtime,
      "commerce_create_promoted_order_draft_with_outbox",
      [`pl-inclusive-${randomUUID()}`, { quote: inclusiveQuote }, inclusiveDraft, clientId],
    );
    const incId = incCreated.orderDraft.orderId.slice("order_".length);
    const { rows: [incRow] } = await env.owner.query<{ total_amount_minor: string; tax_minor: number }>(
      "SELECT total_amount_minor, tax_minor FROM public.commerce_orders WHERE id = $1",
      [incId],
    );
    expect(Number(incRow!.total_amount_minor)).toBe(1000);
    expect(incRow!.tax_minor).toBe(0);
  });

  it("opens governed subscription checkout, blocks non-active published SKUs, and derives tax_exclusive subscription prices", async () => {
    const clientId = await seedClient();
    const sku = await seedSkuWithPrice({
      currency: "CAD",
      regionCode: "CA",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 4000,
      mode: "one_time",
      governed: true,
    });
    const policyId = randomUUID();
    const effectiveFrom = new Date(Date.now() - 86_400_000).toISOString();
    await env.owner.query(
      `INSERT INTO public.subscription_price_policy_revisions
        (id, price_list_id, region_code, currency, channel, revision_no, discount_bps, rounding_quantum_minor, rounding_rule, effective_from, digest)
       VALUES ($1, $2, 'CA', 'CAD', 'D2C', 1, 1000, 1, 'FLOOR_TO_QUANTUM', $3,
         public.catalog_price_setup_policy_digest($1, 1, $2, 'CA', 'CAD', 'D2C', $3, NULL, 1000, 1, 'FLOOR_TO_QUANTUM'))`,
      [policyId, sku.priceListId, effectiveFrom],
    );

    expect(await rpc<boolean>(env.runtime, "catalog_admission_requires_quote_authority", [[sku.skuCode], "1"])).toBe(false);

    const { rows: derived } = await env.runtime.query<{
      base_price_entry_id: string;
      base_unit_minor: number;
      policy_revision_id: string;
      policy_digest: string;
      unit_price_minor: number;
    }>(
      "SELECT * FROM public.catalog_admission_derived_subscription_prices($1, $2, $3, $4, now())",
      [sku.priceListId, "CAD", sku.skuId, 2],
    );
    expect(derived).toHaveLength(1);
    expect(derived[0]!.unit_price_minor).toBe(3600);

    const facts = {
      version: "catalog_facts_v2",
      skuId: sku.skuId,
      basePriceEntryId: derived[0]!.base_price_entry_id,
      baseUnitAmountMinor: derived[0]!.base_unit_minor,
      policyRevisionId: derived[0]!.policy_revision_id,
      policyDigest: derived[0]!.policy_digest,
      resolvedUnitAmountMinor: 3600,
      resolvedLineAmountMinor: 7200,
      currency: "CAD",
      mode: "subscription",
    };
    const subQuote = {
      currency: "CAD",
      taxIncluded: false,
      context: { mode: "subscription", cadenceDays: 30 },
      lines: [
        {
          sku: sku.skuCode,
          quantity: 2,
          unitPriceGross: money(3600, "CAD"),
          lineSubtotalGross: money(7200, "CAD"),
          catalogFacts: facts,
        },
      ],
      discounts: [],
      subtotalGross: money(7200, "CAD"),
      discountTotalGross: money(0, "CAD"),
      netTotal: money(7200, "CAD"),
      taxTotal: money(360, "CAD"),
      totalGross: money(7560, "CAD"),
    };
    const subDraft = {
      contractVersion: "commerce.v0",
      source: "commerce.order_draft.bff.v0",
      status: "draft",
      paymentStatus: "not_started",
      currency: "CAD",
      taxIncluded: false,
      context: subQuote.context,
      lines: subQuote.lines,
      discounts: [],
      totals: {
        subtotalGross: subQuote.subtotalGross,
        discountTotalGross: subQuote.discountTotalGross,
        netTotal: subQuote.netTotal,
        taxTotal: subQuote.taxTotal,
        totalGross: subQuote.totalGross,
      },
    };
    const created = await rpc<{ orderDraft: { orderId: string } }>(
      env.runtime,
      "commerce_create_promoted_order_draft_with_outbox",
      [`ca-sub-${randomUUID()}`, { quote: subQuote }, subDraft, clientId],
    );
    expect(created.orderDraft.orderId).toMatch(/^order_/u);

    // Non-active published SKU is still rejected.
    const draftSku = await seedSkuWithPrice({
      currency: "GBP",
      regionCode: "GB",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 1500,
      governed: true,
      lifecycleState: "draft",
    });
    const retiredQuote = {
      currency: "GBP",
      taxIncluded: false,
      context: { mode: "one_time" },
      lines: [{ sku: draftSku.skuCode, quantity: 1, unitPriceGross: money(1500, "GBP"), lineSubtotalGross: money(1500, "GBP") }],
      discounts: [],
      subtotalGross: money(1500, "GBP"),
      discountTotalGross: money(0, "GBP"),
      totalGross: money(1500, "GBP"),
    };
    await expect(
      rpc(env.runtime, "commerce_create_order_draft_with_outbox", [
        `gb-retired-${randomUUID()}`,
        { quote: retiredQuote },
        {
          contractVersion: "commerce.v0",
          source: "commerce.order_draft.bff.v0",
          status: "draft",
          paymentStatus: "not_started",
          currency: "GBP",
          taxIncluded: false,
          context: retiredQuote.context,
          lines: retiredQuote.lines,
          totals: { totalGross: retiredQuote.totalGross },
        },
        clientId,
      ]),
    ).rejects.toMatchObject({ code: "22023", message: "commerce_order_draft_catalog_price_changed" });
  });

  it("enforces tax_transactions RLS and idempotent pending -> committed -> reversed lifecycle", async () => {
    const clientId = await seedClient();
    const orderId = randomUUID();
    const sku = await seedSkuWithPrice({
      currency: "AUD",
      regionCode: "AU",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 1000,
    });
    await transaction(env.owner, async db => {
      await db.query(
        "INSERT INTO public.commerce_orders (id, client_id, status, currency_code, total_amount_minor, tax_minor) VALUES ($1, $2, 'pending_payment', 'USD', 1080, 80)",
        [orderId, clientId],
      );
      await db.query(
        "INSERT INTO public.commerce_order_items (order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor) VALUES ($1, $2, 1, 1, 1000, 1000)",
        [orderId, sku.skuId],
      );
    });

    // Direct table access by service_role is denied.
    await expect(env.runtime.query("SELECT * FROM public.tax_transactions")).rejects.toMatchObject({ code: "42501" });

    // Record pending + idempotent replay.
    const pending1 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_record_pending", [orderId, null]);
    expect(pending1).toMatchObject({ orderId, status: "pending", replayed: false });
    const pending2 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_record_pending", [orderId, null]);
    expect(pending2).toMatchObject({ orderId, status: "pending", replayed: true, id: pending1.id });

    // Cannot reverse pending before commit.
    await expect(
      rpc(env.runtime, "tax_transaction_reverse", [orderId, "rev_too_early", "2026-12-01T12:00:00Z"]),
    ).rejects.toMatchObject({ code: "22023", message: "tax_transaction_invalid_transition" });

    // Commit + idempotent replay + conflict on different ref.
    const committed1 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_commit", [
      orderId,
      "tax_txn_001",
      "2026-12-01T12:01:00Z",
      null,
    ]);
    expect(committed1).toMatchObject({
      orderId,
      status: "committed",
      providerTransactionRef: "tax_txn_001",
      replayed: false,
    });
    const committed2 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_commit", [
      orderId,
      "tax_txn_001",
      "2026-12-01T12:02:00Z",
      null,
    ]);
    expect(committed2).toMatchObject({ orderId, status: "committed", replayed: true });
    await expect(
      rpc(env.runtime, "tax_transaction_commit", [orderId, "tax_txn_different", "2026-12-01T12:02:00Z", null]),
    ).rejects.toMatchObject({ code: "23505", message: "tax_transaction_conflict" });

    // Reverse + idempotent replay + conflict + cannot re-commit reversed.
    const reversed1 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_reverse", [
      orderId,
      "tax_rev_001",
      "2026-12-01T12:05:00Z",
    ]);
    expect(reversed1).toMatchObject({
      orderId,
      status: "reversed",
      providerReversalRef: "tax_rev_001",
      replayed: false,
    });
    const reversed2 = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_reverse", [
      orderId,
      "tax_rev_001",
      "2026-12-01T12:06:00Z",
    ]);
    expect(reversed2).toMatchObject({ orderId, status: "reversed", replayed: true });
    await expect(
      rpc(env.runtime, "tax_transaction_reverse", [orderId, "tax_rev_other", "2026-12-01T12:06:00Z"]),
    ).rejects.toMatchObject({ code: "23505", message: "tax_transaction_conflict" });
    await expect(
      rpc(env.runtime, "tax_transaction_commit", [orderId, "tax_txn_001", "2026-12-01T12:07:00Z", null]),
    ).rejects.toMatchObject({ code: "22023", message: "tax_transaction_invalid_transition" });

    const read = await rpc<Record<string, unknown>>(env.runtime, "tax_transaction_read", [orderId]);
    expect(read).toMatchObject({
      id: pending1.id,
      orderId,
      status: "reversed",
      providerTransactionRef: "tax_txn_001",
      providerReversalRef: "tax_rev_001",
    });
  });

  it("enforces subscription_terms_acceptances RLS, absorption census, idempotency, and renewalTerms pricingMode", async () => {
    const clientId = await seedClient();
    const orderId = randomUUID();
    const sku = await seedSkuWithPrice({
      currency: "NZD",
      regionCode: "NZ",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 2000,
    });
    await transaction(env.owner, async db => {
      await db.query(
        "INSERT INTO public.commerce_orders (id, client_id, status, currency_code, total_amount_minor, tax_minor) VALUES ($1, $2, 'pending_payment', 'NZD', 2150, 150)",
        [orderId, clientId],
      );
      await db.query(
        "INSERT INTO public.commerce_order_items (order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor) VALUES ($1, $2, 1, 1, 2000, 2000)",
        [orderId, sku.skuId],
      );
    });

    // Absorption policy is 'block'; service_role can SELECT (client_id) for census but cannot read disclosure or write directly.
    const { rows: [policy] } = await env.owner.query<{ disposition: string }>(
      "SELECT disposition FROM public.client_absorption_policy WHERE table_name = 'subscription_terms_acceptances'",
    );
    expect(policy?.disposition).toBe("block");

    const disclosure = "Your subscription renews every 30 days at $20.00 plus applicable sales tax until canceled.";
    const rec1 = await rpc<Record<string, unknown>>(env.runtime, "subscription_terms_acceptance_record", [
      clientId,
      orderId,
      null,
      "us-rosca-v1",
      disclosure,
      "net_fixed",
      "2026-12-01T12:00:00Z",
    ]);
    expect(rec1).toMatchObject({
      clientId,
      orderId,
      subscriptionId: null,
      disclosureVersion: "us-rosca-v1",
      renderedDisclosure: disclosure,
      pricingMode: "net_fixed",
      replayed: false,
    });

    // Idempotent replay with identical payload.
    const rec2 = await rpc<Record<string, unknown>>(env.runtime, "subscription_terms_acceptance_record", [
      clientId,
      orderId,
      null,
      "us-rosca-v1",
      disclosure,
      "net_fixed",
      "2026-12-01T12:01:00Z",
    ]);
    expect(rec2).toMatchObject({ id: rec1.id, replayed: true });

    // Conflicting disclosure for the same order fails with 23505.
    await expect(
      rpc(env.runtime, "subscription_terms_acceptance_record", [
        clientId,
        orderId,
        null,
        "us-rosca-v2",
        disclosure,
        "net_fixed",
        "2026-12-01T12:01:00Z",
      ]),
    ).rejects.toMatchObject({ code: "23505", message: "subscription_terms_acceptance_conflict" });

    // service_role census SELECT (client_id) works; reading other columns or mutating directly is refused.
    const { rows: censusRows } = await env.runtime.query<{ client_id: string }>(
      "SELECT client_id FROM public.subscription_terms_acceptances WHERE client_id = $1",
      [clientId],
    );
    expect(censusRows).toEqual([{ client_id: clientId }]);
    await expect(
      env.runtime.query("SELECT rendered_disclosure FROM public.subscription_terms_acceptances"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      env.runtime.query("DELETE FROM public.subscription_terms_acceptances WHERE client_id = $1", [clientId]),
    ).rejects.toMatchObject({ code: "42501" });

    const list = await rpc<Record<string, unknown>[]>(env.runtime, "subscription_terms_acceptance_list", [
      clientId,
      orderId,
      null,
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: rec1.id, disclosureVersion: "us-rosca-v1", pricingMode: "net_fixed" });

    // renewalTerms normalization accepts pricingMode: 'net_fixed' and rejects invalid values.
    const { rows: [normalized] } = await env.owner.query<{ result: { renewalTerms: { pricingMode: string } } }>(
      `SELECT public.subscription_register_renewal_purchase_with_shipping__normalize(
         $1::jsonb,
         jsonb_populate_record(NULL::public.subscription_activations, '{"cadence_days":30}'::jsonb)
       ) AS result`,
      [JSON.stringify({
        currency: "USD",
        shippingAmountMinor: 0,
        unattendedChargeAuthorizedAt: "2026-12-01T12:00:00Z",
        renewalTerms: { version: "native.renewal-terms.v1", pricingMode: "net_fixed" },
      })],
    );
    expect(normalized!.result.renewalTerms.pricingMode).toBe("net_fixed");

    await expect(
      env.owner.query(
        `SELECT public.subscription_register_renewal_purchase_with_shipping__normalize(
           $1::jsonb,
           jsonb_populate_record(NULL::public.subscription_activations, '{"cadence_days":30}'::jsonb)
         )`,
        [JSON.stringify({
          currency: "USD",
          shippingAmountMinor: 0,
          unattendedChargeAuthorizedAt: "2026-12-01T12:00:00Z",
          renewalTerms: { version: "native.renewal-terms.v1", pricingMode: "invalid_mode" },
        })],
      ),
    ).rejects.toMatchObject({ code: "22023", message: "subscription_renewal_purchase_invalid" });
  });

  it("surfaces taxMinor in communication_paid_fact for paid tax_exclusive orders", async () => {
    const clientId = await seedClient();
    const sku = await seedSkuWithPrice({
      currency: "CHF",
      regionCode: "CH",
      basis: "tax_exclusive",
      amountKind: "net",
      unitPriceMinor: 3000,
    });
    const quote = {
      currency: "CHF",
      taxIncluded: false,
      context: { mode: "one_time" },
      lines: [{ sku: sku.skuCode, quantity: 1, unitPriceGross: money(3000, "CHF"), lineSubtotalGross: money(3000, "CHF") }],
      discounts: [],
      subtotalGross: money(3000, "CHF"),
      discountTotalGross: money(0, "CHF"),
      netTotal: money(3000, "CHF"),
      taxTotal: money(240, "CHF"),
      totalGross: money(3240, "CHF"),
    };
    const draft = {
      contractVersion: "commerce.v0",
      source: "commerce.order_draft.bff.v0",
      status: "draft",
      paymentStatus: "not_started",
      currency: "CHF",
      taxIncluded: false,
      context: quote.context,
      lines: quote.lines,
      discounts: [],
      totals: {
        subtotalGross: quote.subtotalGross,
        discountTotalGross: quote.discountTotalGross,
        netTotal: quote.netTotal,
        taxTotal: quote.taxTotal,
        totalGross: quote.totalGross,
      },
    };
    const created = await rpc<{ orderDraft: { orderId: string } }>(
      env.runtime,
      "commerce_create_promoted_order_draft_with_outbox",
      [`ch-paid-${randomUUID()}`, { quote }, draft, clientId],
    );
    const orderId = created.orderDraft.orderId.slice("order_".length);
    const paidAt = "2026-12-01T13:00:00Z";
    await rpc(env.runtime, "commerce_open_settlement_intent", [`settle:${orderId}`, orderId, "sandbox", 3240, "CHF", {}, paidAt]);
    await env.owner.query(
      "UPDATE public.commerce_settlement_intents SET status = 'settled', settled_at = $2 WHERE order_id = $1",
      [orderId, paidAt],
    );
    await env.owner.query(
      "UPDATE public.commerce_orders SET status = 'paid', paid_at = $2 WHERE id = $1",
      [orderId, paidAt],
    );

    const { rows: [row] } = await env.owner.query<{ fact: { state: string; taxMinor: number; event: { data: Record<string, unknown> } } }>(
      "SELECT public.communication_paid_fact(o) AS fact FROM public.commerce_orders o WHERE o.id = $1",
      [orderId],
    );
    expect(row!.fact.state).toBe("complete");
    expect(row!.fact.taxMinor).toBe(240);
    expect(row!.fact.event.data).toMatchObject({
      orderId,
      amountMinor: 3240,
      currency: "CHF",
      purchaseKind: "one_time",
    });
    expect("taxMinor" in row!.fact.event.data).toBe(false);
  });
});
