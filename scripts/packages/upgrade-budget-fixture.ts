/** Test support: core release gates carrying the upgrade-page budget that the release documentation pass requires. */
export const DEFAULT_UPGRADE_BUDGET = { maxPackedBytes: 200_000, maxFiles: 14, maxPageBytes: 160 * 1024 };

type CoreGates = Record<string, unknown> & { pack?: Record<string, unknown> };

/** Merges the default `pack.upgrade` into a core gates object; fields already in `gates.pack.upgrade` win. */
export function coreGatesWithUpgradeBudget(gates: CoreGates = {}): CoreGates {
  const pack = gates.pack ?? {};
  return { ...gates, pack: { ...pack, upgrade: { ...DEFAULT_UPGRADE_BUDGET, ...(pack.upgrade as object | undefined) } } };
}
