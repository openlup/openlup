import { describe, expect, it, vi } from "vitest";
import type { BffClient } from "../_core/bffClient.js";

import {
  adminCommerceOrderDetailRequestSchema,
  adminCommerceOrdersListRequestSchema,
} from "../../src/domains/commerce/omsContracts.js";
import { COMMERCE_CONTRACT_VERSION } from "../../src/domains/commerce/types.js";
import { toolInputSchema } from "../_core/toolFromContract.js";
import { buildOmsReadTools } from "./tools.js";

const tools = buildOmsReadTools();
const byName = new Map(tools.map((tool) => [tool.name, tool]));

describe("buildOmsReadTools", () => {
  it("exposes exactly the read-only OMS support tools", () => {
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "oms__get_order_detail",
      "oms__search_orders",
    ]);
    for (const tool of tools) {
      expect(tool.httpMethod).toBe("GET");
      expect(tool.contractVersion).toBe(COMMERCE_CONTRACT_VERSION);
      expect(tool.name).toMatch(/^[a-z]+__[a-z_]+$/);
    }
  });

  it("derives schemas from the OMS contracts", () => {
    expect(byName.get("oms__search_orders")?.requestSchema).toBe(adminCommerceOrdersListRequestSchema);
    expect(byName.get("oms__search_orders")?.inputSchema).toEqual(
      toolInputSchema(adminCommerceOrdersListRequestSchema),
    );
    expect(byName.get("oms__get_order_detail")?.requestSchema).toBe(adminCommerceOrderDetailRequestSchema);
    expect(byName.get("oms__get_order_detail")?.inputSchema).toEqual(
      toolInputSchema(adminCommerceOrderDetailRequestSchema),
    );
  });

  it("strips ASCII control chars and attaches _trustBoundary on OMS read responses", async () => {
    const get = vi.fn().mockResolvedValue({
      order: {
        orderId: "11111111-1111-4111-8111-111111111111",
        customer: { firstName: "Jan\n\x00", lastName: "Kowalski\x1b" },
      },
    });
    const result = await byName.get("oms__get_order_detail")?.call?.(
      { orderId: "11111111-1111-4111-8111-111111111111" },
      { bffClient: { get, post: vi.fn() } as unknown as BffClient },
    );
    expect(result?._trustBoundary).toMatchObject({ trustLevel: "untrusted_customer_data" });
    expect(((result?.order as Record<string, unknown>).customer as Record<string, string>).firstName).toBe("Jan");
    expect(((result?.order as Record<string, unknown>).customer as Record<string, string>).lastName).toBe("Kowalski");
  });
  it("keeps identifier and URL fields whole while capping free-text customer strings", async () => {
    const longId = `ord_${"a".repeat(600)}`;
    const longUrl = `https://tracking.example.invalid/parcel?ref=${"b".repeat(1_200)}`;
    const longNote = `note ${"c".repeat(900)}\u0007`;
    const get = vi.fn().mockResolvedValue({
      order: {
        orderId: longId, externalRef: longId, relatedOrderIds: [longId],
        trackingUrl: longUrl, note: longNote, customer: { firstName: "Jan", lastName: longNote },
      },
    });
    const result = await byName.get("oms__get_order_detail")?.call?.(
      { orderId: "11111111-1111-4111-8111-111111111111" },
      { bffClient: { get, post: vi.fn() } as unknown as BffClient },
    );
    const order = result?.order as Record<string, unknown>;
    expect(order.orderId).toBe(longId);
    expect(order.externalRef).toBe(longId);
    expect(order.relatedOrderIds).toEqual([longId]);
    expect(order.trackingUrl).toBe(longUrl);
    expect(order.note).toHaveLength(512);
    expect(order.note).toMatch(/^note c+\.\.\.$/u);
    expect((order.customer as Record<string, string>).lastName).toHaveLength(512);
    expect(Object.keys(order).sort()).toEqual(["customer", "externalRef", "note", "orderId", "relatedOrderIds", "trackingUrl"]);
  });

  it("caps a URL-shaped value under a free-text key", async () => {
    const urlShapedText = `https://x/${"d".repeat(2_000)}`;
    const get = vi.fn().mockResolvedValue({
      order: { note: urlShapedText, customer: { lastName: urlShapedText } },
    });
    const result = await byName.get("oms__get_order_detail")?.call?.(
      { orderId: "11111111-1111-4111-8111-111111111111" },
      { bffClient: { get, post: vi.fn() } as unknown as BffClient },
    );
    const order = result?.order as Record<string, unknown>;
    expect(order.note).toHaveLength(512);
    expect((order.customer as Record<string, string>).lastName).toHaveLength(512);
  });
});
