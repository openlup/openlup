import type { ConversionEventPayload } from "../contracts/index.js";
import { evaluateConversionConsent, validateConversionEventPayload } from "../index.js";

// Minimal read shape keeps the marketing entry independent of the database adapter.
type ReconciliationRow = Readonly<{
  orderId: string; eligible: boolean; currency: string | null;
  capturedMinor: string | null; refundedMinor: string | null;
}>;
type Observations = readonly ConversionEventPayload[];
type Comparison = "unobserved" | "matched" | "mismatch" | "unknown";

/** Compare one merchant's gross minor-unit observations with one trusted reconciliation batch.
 * The batch alone owns currency totals. This diagnostic never sends events or books revenue. */
export function compareCommerceConversions(
  batch: { schemaVersion: 2; rows: readonly ReconciliationRow[] },
  observations: { buyer: Observations; server: Observations },
) {
  const rows = batch.rows.filter(row => row.eligible);
  const orders = new Set(rows.map(row => row.orderId));
  const unmatched = new Set<string>();
  const identities = new Map<string, string>();
  const conflicts = new Set<string>();
  function collect(events: Observations) {
    return events.filter(event => {
      if (!evaluateConversionConsent(event.consent).allowed ||
          (event.eventName !== "purchase" && event.eventName !== "refund")) return false;
      const key = JSON.stringify([event.eventName, event.orderId, event.currency, event.valueMinor]);
      if (identities.has(event.eventId) && identities.get(event.eventId) !== key) conflicts.add(event.eventId);
      identities.set(event.eventId, key);
      if (!event.orderId || !orders.has(event.orderId)) {
        unmatched.add(event.eventId);
        return false;
      }
      return true;
    });
  }
  const buyer = collect(observations.buyer);
  const server = collect(observations.server);

  function compare(row: ReconciliationRow, name: "purchase" | "refund") {
    const expected = name === "purchase" ? row.capturedMinor : row.refundedMinor;
    function check(events: Observations): Comparison {
      const amounts = new Map<string, bigint>();
      for (const event of events) {
        if (event.orderId !== row.orderId || event.eventName !== name) continue;
        if (conflicts.has(event.eventId) || !validateConversionEventPayload(event).valid ||
            event.currency !== row.currency || event.valueMinor === undefined) return "mismatch";
        amounts.set(event.eventId, BigInt(event.valueMinor));
      }
      if (!amounts.size) return "unobserved";
      if (expected === null) return "unknown";
      if (name === "purchase" && amounts.size !== 1) return "mismatch";
      const sum = [...amounts.values()].reduce((total, amount) => total + amount, 0n);
      return String(sum) === expected ? "matched" : "mismatch";
    }
    return { buyer: check(buyer), server: check(server), combined: check([...buyer, ...server]) };
  }
  return {
    orders: rows.map(row => ({ orderId: row.orderId, purchase: compare(row, "purchase"), refund: compare(row, "refund") })),
    unmatched: [...unmatched].sort(),
  };
}
