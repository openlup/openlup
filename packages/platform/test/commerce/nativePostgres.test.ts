import { expect, it, vi } from "vitest";
import {
  createPostgresCommerceOmsPort,
  createPostgresCommerceOmsControlPlane,
  createPostgresCommerceReturnsPort,
  createPostgresProviderExceptionHealPort,
} from "@openlup/platform/commerce/server/postgres";

it("exposes Postgres OMS read and note methods alongside control-plane and heal ports", async () => {
  const query = vi.fn(async () => ({ rows: [] }));
  const port = createPostgresCommerceOmsPort({ query });
  await expect(port.requestReplacementShipment({} as never)).rejects.toThrow("rich managed projection is unavailable");
  expect(query).not.toHaveBeenCalled();
  await expect(port.listOrders({ page: 1, pageSize: 25 })).resolves.toMatchObject({
    orders: [],
    totalCount: 0,
    page: 1,
    pageSize: 25,
  });
  await expect(port.getOrderDetail({ orderId: "11111111-1111-4111-8111-111111111111" })).resolves.toBeNull();
  expect(port.addNote).toBeTypeOf("function");
  expect(createPostgresCommerceOmsControlPlane({ query }).resolveOperator).toBeTypeOf("function");
  expect(createPostgresProviderExceptionHealPort({ query }).releaseDelivered).toBeTypeOf("function");
});

it("serializes return line arrays as JSON before handing them to the executor", async () => {
  const query = vi.fn(async () => ({ rows: [{ value: { returnRequestId: "return-a", status: "requested", replayed: false } }] }));
  const port = createPostgresCommerceReturnsPort({ query });
  await expect(port.createRequest({ idempotencyKey: "request-a", orderId: "order-a", reasonCode: "other",
    lines: [{ orderItemId: "item-a", quantity: 1 }] })).resolves.toEqual({ returnRequestId: "return-a", status: "requested", replayed: false });
  expect(query).toHaveBeenCalledWith(expect.stringContaining("commerce_return_request_create"), [
    "request-a", "order-a", JSON.stringify([{ orderItemId: "item-a", sku: null, quantity: 1, restockDisposition: "restock" }]), "other", null, null,
  ]);
});
