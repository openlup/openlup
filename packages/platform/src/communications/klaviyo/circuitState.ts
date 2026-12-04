import type { SyncBinding } from "../contracts/marketingSync.js";
import { canonical, keyOf, parseLedger, result, subjectKey } from "./primitives.js";
import type { AdapterRequest, Ledger, QuarantineCause, Storage } from "./types.js";

// Retain the cause when a grant admission CAS throws before any journal bytes
// survive. Shared host availability keeps it across adapter reconstruction;
// a fresh host process still starts quarantined for explicit reconciliation.
const quarantineCauses = new WeakMap<object, QuarantineCause>();
const providerCooling = new WeakMap<object, number>();

export function createCircuitState(binding: SyncBinding, storage: Storage) {
  const accountKey = canonical(["communications-adapter", binding.account, binding.environment]);
  const availability = storage.availability;
  if (!availability || availability.account !== binding.account || availability.environment !== binding.environment ||
    !["busy", "quarantined"].every(k => { const d = Object.getOwnPropertyDescriptor(availability, k); return d?.writable && typeof d.value === "boolean"; })) {
    throw new Error("Invalid account availability record");
  }
  if (!availability.quarantined) quarantineCauses.delete(availability);
  let quarantine = false;

  const isWithdrawal = (r: AdapterRequest) => r.operation === "consent.push" && r.payload.action === "withdraw";
  const isQuarantined = () => quarantine || availability.quarantined;

  const closeAccount = (grantCause?: AdapterRequest) => {
    const previous = quarantineCauses.get(availability);
    if (!grantCause || previous?.kind === "non-grant" ||
      (quarantine || availability.quarantined) && !previous) {
      quarantineCauses.set(availability, { kind: "non-grant" });
    } else {
      const grants = previous?.kind === "grants" ? previous.grants : new Map<string, string>();
      grants.set(keyOf(grantCause), subjectKey(grantCause));
      quarantineCauses.set(availability, { kind: "grants", grants });
    }
    quarantine = true;
    availability.quarantined = true;
  };

  function availabilityQuarantined(r: AdapterRequest): boolean {
    // Exempt only unresolved grant fences; every non-grant admission predicate remains.
    return (quarantine || availability.quarantined) &&
      !(isWithdrawal(r) && quarantineCauses.get(availability)?.kind === "grants");
  }

  const load = async () => {
    let raw: string | null;
    try { raw = await storage.get(accountKey); } catch { closeAccount(); throw new Error("storage"); }
    try {
      const ledger = parseLedger(raw);
      ledger.coolingUntil = Math.max(ledger.coolingUntil, providerCooling.get(availability) ?? 0);
      return { raw, ledger };
    } catch { closeAccount(); throw new Error("journal"); }
  };

  async function quarantineAccount(affectedKey?: string, grantCause?: AdapterRequest): Promise<void> {
    closeAccount(grantCause);
    // An error reply may follow a committed CAS. Write the existing quarantine bit
    // against the actual latest bytes, rather than trusting the failed writer's copy.
    try {
      const raw = await storage.get(accountKey), ledger = parseLedger(raw);
      ledger.quarantined ||= !grantCause;
      const saved = affectedKey ? ledger.entries[affectedKey]?.result : undefined;
      if (affectedKey && saved && (saved.kind === "accepted" || saved.kind === "acknowledged" || saved.kind === "completed")) {
        ledger.entries[affectedKey].result = result(ledger.entries[affectedKey].request, { ...saved, journal: "unknown" });
      }
      await storage.compareAndSwap(accountKey, raw, canonical(ledger));
    } catch { closeAccount(); /* Recovery storage faults are non-grant causes. */ }
  }

  async function persist(raw: string | null, ledger: Ledger, affectedKey?: string, grantCause?: AdapterRequest): Promise<"saved" | "conflict" | "uncertain"> {
    try {
      const next = canonical(ledger);
      if (!await storage.compareAndSwap(accountKey, raw, next)) return "conflict";
      if (await storage.get(accountKey) !== next) { await quarantineAccount(affectedKey, grantCause); return "uncertain"; }
      return "saved";
    } catch { await quarantineAccount(affectedKey, grantCause); return "uncertain"; }
  }

  async function releaseSlot(r?: AdapterRequest): Promise<boolean> {
    try {
      const release = await load();
      if (r ? availabilityQuarantined(r) : quarantine || availability.quarantined) return false;
      release.ledger.slot = false;
      if (await persist(release.raw, release.ledger) === "saved") return true;
    } catch { /* The durable slot stays held until host repair. */ }
    await quarantineAccount();
    return false;
  }

  function recordCooling(untilMs: number): void {
    // A lost cooldown write must never turn the withdrawal exemption into
    // permission to ignore an observed account-level provider rate limit.
    providerCooling.set(availability, Math.max(providerCooling.get(availability) ?? 0, untilMs));
  }

  function getQuarantineCause(): QuarantineCause | undefined {
    return quarantineCauses.get(availability);
  }

  return {
    availability,
    isQuarantined,
    availabilityQuarantined,
    closeAccount,
    load,
    quarantineAccount,
    persist,
    releaseSlot,
    recordCooling,
    getQuarantineCause,
  };
}

export type CircuitState = ReturnType<typeof createCircuitState>;
