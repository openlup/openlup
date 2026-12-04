import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("admin fulfillment commerce orders route boundary", () => {
  it("uses the fulfillment gateway instead of direct service-role port construction", () => {
    const source = read("server/bff/admin/fulfillment/commerce-orders.ts");
    const compose = read("server/bff/admin/fulfillment/commerce-orders/_compose.ts");

    expect(source).toContain("composeAdminCommerceFulfillmentRoute");
    expect(source).toContain("gateway.readPort");
    expect(compose).toContain("createSupabaseAdminCommerceFulfillmentGateway");
    expect(source).not.toContain("createServiceRoleClient");
    expect(source).not.toContain("createSupabaseCommerceFulfillmentPort");
    expect(compose).not.toContain("createServiceRoleClient");
    expect(compose).not.toContain("createSupabaseCommerceFulfillmentPort");
  });

});

function read(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}
