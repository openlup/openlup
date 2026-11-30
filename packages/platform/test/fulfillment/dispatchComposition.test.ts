import { describe, expect, it, vi } from "vitest";
import { createPostgresFulfillmentDispatchComposition } from "../../src/fulfillment/native/dispatchComposition.js";
import type { PgExecutor } from "../../src/fulfillment/postgresDispatchStore.js";

function candidateRow(id: string) {
  return {
    requestKey: `req:${id}`,
    fulfillmentRef: id,
    orderRef: `ord:${id}`,
    orderNumber: `ORD-${id}`,
    parcelRef: `parcel:${id}`,
    lines: [],
    contact: {
      schemaVersion: 1,
      source: "checkout",
      revision: 1,
      recipient: {
        name: "Example Recipient",
        email: "recipient@example.test",
        phone: "+12025550123",
        line1: "123 Example Street",
        line2: null,
        city: "Example City",
        postalCode: "10001",
        country: "US",
        deliveryInstructions: null,
        courierInstructions: null,
      },
      selection: {
        providerRef: "warehouse-a",
        carrierRef: "carrier-a",
        serviceRef: "service-a",
        deliveryKind: "courier",
        pickupPoint: null,
      },
    },
  };
}

describe("native dispatch composition", () => {
  it("reads one ordered SQL result for the entire batch and keeps legacy mapping", async () => {
    const rows = [candidateRow("s-1"), candidateRow("s-3")];
    const query = vi.fn<PgExecutor["query"]>().mockResolvedValue({ rows: rows.map(response => ({ response })) });
    const comp = createPostgresFulfillmentDispatchComposition({ query }, { portKey: "warehouse", providerRef: "warehouse-a" });
    const list = await comp.listCandidates(2);
    expect(list.map(c => c.fulfillmentRef)).toEqual(["s-1", "s-3"]);
    expect(list[0]).toMatchObject({ contactRevision: { schemaVersion: 1, source: "checkout", revision: 1 } });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("fulfillment_native_dispatch_candidates"), ["warehouse", "warehouse-a", 2]);
  });

  it("leaves unrelated SQL failures visible and rejects missing SQL responses", async () => {
    const error = Object.assign(new Error("unrecognized_refusal"), { code: "22023" });
    const query = vi.fn<PgExecutor["query"]>().mockRejectedValueOnce(error).mockResolvedValueOnce({ rows: [{}] });
    const comp = createPostgresFulfillmentDispatchComposition({ query }, { portKey: "warehouse", providerRef: "warehouse-a" });
    await expect(comp.listCandidates(2)).rejects.toBe(error);
    await expect(comp.listCandidates(2)).rejects.toThrow("fulfillment_native_response_missing");
  });
});
