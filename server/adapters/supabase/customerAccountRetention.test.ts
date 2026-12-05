import { describe, expect, it, vi } from "vitest";
import { readCustomerAccountRetention } from "./customerAccountRetention.js";

const clientId = "00000000-0000-4000-8000-000000000001";
const subscriptionId = "00000000-0000-4000-8000-000000000002";
const foreignId = "00000000-0000-4000-8000-000000000003";
const retention = { nudges: { onSkip: true, onReschedule: false } };

describe("managed customer account retention fan-out", () => {
  it("does not call the RPC without visible subscriptions", async () => {
    const rpc = vi.fn();
    const client = { rpc };
    expect(await readCustomerAccountRetention(client, clientId, [])).toEqual(new Map());
    expect(rpc).not.toHaveBeenCalled();
  });

  it("caps before deduplication and retains hints without a forecast", async () => {
    const rpc = vi.fn(async () => ({
      data: [
        { subscription_id: subscriptionId, retention, pause_resume_preview: null },
        { subscription_id: foreignId, retention, pause_resume_preview: null },
      ],
      error: null,
    }));
    const client = { rpc };
    const ids = [...Array<string>(50).fill(subscriptionId), foreignId];
    expect(await readCustomerAccountRetention(client, clientId, ids)).toEqual(new Map([[subscriptionId, { retention }]]));
    expect(rpc).toHaveBeenCalledWith("customer_self_service_account_retention", {
      p_client_id: clientId, p_subscription_ids: [subscriptionId],
    });
  });

  it("omits the malformed row and keeps other subscriptions' retention data", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = { rpc: vi.fn(async () => ({ error: null, data: [
      { subscription_id: foreignId, retention, pause_resume_preview: { "2_months": { resumesAt: "invalid" } } },
      { subscription_id: subscriptionId, retention, pause_resume_preview: null },
    ] })) };
    try {
      expect(await readCustomerAccountRetention(client, clientId, [foreignId, subscriptionId]))
        .toEqual(new Map([[subscriptionId, { retention }]]));
      expect(warn).toHaveBeenCalledExactlyOnceWith("Customer account retention row invalid");
    } finally {
      warn.mockRestore();
    }
  });

  it("warns and omits the additive fields on RPC failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = {
      rpc: vi.fn(async () => ({ data: null, error: { code: "unavailable" } })),
    };
    try {
      expect(await readCustomerAccountRetention(client, clientId, [subscriptionId])).toEqual(new Map());
      expect(warn).toHaveBeenCalledExactlyOnceWith("Customer account retention read failed");
    } finally {
      warn.mockRestore();
    }
  });
});
