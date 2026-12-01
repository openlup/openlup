export const usCommerceE2eFoundationTables = {
  tables: ["tax_transactions", "subscription_terms_acceptances"] as const,
  // Capture and restore use the migration identity across installation plans and slots.
  forward: /^db\/platform\/migrations\/[0-9]{14}_us_commerce_e2e_m1_m2_m3_foundation\.sql$/u,
} as const;

export function tablesForUsCommerceE2eFoundation<T extends string>(tables: readonly T[], installed: boolean): readonly T[] {
  return installed
    ? tables
    : tables.filter(table => !(usCommerceE2eFoundationTables.tables as readonly string[]).includes(table));
}

export const taxAndMoneyDomain = {
  owned: {
    renewalIssuances: ["subscription_cycle_tax_issuances"],
    renewalBindings: ["subscription_cycle_tax_bindings"],
    renewalRebinds: ["subscription_cycle_calculation_rebinds"],
    moneyAndTax: [
      "commerce_money_limits_v2",
      "tax_calculations",
      "commerce_order_tax_snapshots",
      "commerce_order_line_sources",
      "commerce_order_delivery_buckets",
      "commerce_order_line_allocations",
      "commerce_order_tax_positions",
      "commerce_order_fee_lines",
      "tax_transactions",
    ],
    // Authoritative installation configuration with operator audit references.
    coverageRevisions: [
      "tax_coverage_revisions",
    ],
  },
  restore: {
    coverageRevisions: [
      "tax_coverage_revisions",
    ],
    orderLineSources: [
      "commerce_order_line_sources",
    ],
    postOrders: [
      "commerce_money_limits_v2",
      "tax_calculations",
      "commerce_order_tax_snapshots",
      "commerce_order_delivery_buckets",
      "commerce_order_line_allocations",
      "commerce_order_tax_positions",
      "commerce_order_fee_lines",
      "tax_transactions",
    ],
  },
  allowedInsertTriggers: {
    tax_calculations: ["tax_calculation_guard"],
  },
} as const;
