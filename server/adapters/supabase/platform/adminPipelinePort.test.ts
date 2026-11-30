import { describe, expect, it, vi } from "vitest";

import { createSupabaseAdminPipelinePort } from "./adminPipelinePort.js";

describe("createSupabaseAdminPipelinePort", () => {
  it("reads tester, template, send count, and event rows", async () => {
    const order = vi.fn().mockResolvedValue({
      data: [{ id: "template-1", name: "Welcome", sequence_order: 1 }],
      error: null,
    });
    const client = {
      from: vi.fn((table: string) => {
        if (table === "testers") {
          return {
            select: vi.fn().mockResolvedValue({
              data: [{ id: "tester-1", status: "active", email_sequence_step: 1 }],
              error: null,
            }),
          };
        }
        if (table === "email_templates") {
          return {
            select: vi.fn(() => ({
              not: vi.fn(() => ({ order })),
            })),
          };
        }
        if (table === "email_sends") {
          return {
            select: vi.fn().mockResolvedValue({ data: null, error: null, count: 7 }),
          };
        }
        return {
          select: vi.fn().mockResolvedValue({
            data: [{ event_type: "delivered" }],
            error: null,
          }),
        };
      }),
    };

    await expect(createSupabaseAdminPipelinePort(client as never).readPipeline({})).resolves.toEqual({
      testers: [{ id: "tester-1", status: "active", email_sequence_step: 1 }],
      templates: [{ id: "template-1", name: "Welcome", sequence_order: 1 }],
      emailSendCount: 7,
      emailEvents: [{ event_type: "delivered" }],
    });
    expect(order).toHaveBeenCalledWith("sequence_order", { ascending: true });
  });

  it("paginates testers and email_events beyond 1000 rows with deterministic id ordering", async () => {
    const testerRows = Array.from({ length: 1005 }, (_, idx) => ({
      id: `tester-${String(idx).padStart(4, "0")}`,
      status: "active",
      email_sequence_step: 1,
      email_sequence_paused: false,
    }));
    const eventRows = Array.from({ length: 1005 }, (_, idx) => ({
      id: `event-${String(idx).padStart(4, "0")}`,
      event_type: idx % 2 === 0 ? "delivered" : "opened",
    }));
    const rangeCalls: Array<{ table: string; from: number; to: number }> = [];
    const orderCalls: Array<{ table: string; column: string }> = [];

    const pagedQuery = (table: string, rows: unknown[]) => {
      const builder = {
        not: () => builder,
        order: (column: string) => {
          orderCalls.push({ table, column });
          return builder;
        },
        range: (from: number, to: number) => {
          rangeCalls.push({ table, from, to });
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
        },
      };
      return builder;
    };

    const client = {
      from: vi.fn((table: string) => {
        if (table === "testers") {
          return { select: vi.fn(() => pagedQuery("testers", testerRows)) };
        }
        if (table === "email_templates") {
          return {
            select: vi.fn(() => pagedQuery("email_templates", [{ id: "template-1", name: "Welcome", sequence_order: 1 }])),
          };
        }
        if (table === "email_sends") {
          return {
            select: vi.fn().mockResolvedValue({ data: null, error: null, count: 42 }),
          };
        }
        return { select: vi.fn(() => pagedQuery("email_events", eventRows)) };
      }),
    };

    const result = await createSupabaseAdminPipelinePort(client as never).readPipeline({});
    expect(result.testers).toHaveLength(1005);
    expect(result.emailEvents).toHaveLength(1005);
    expect(result.emailSendCount).toBe(42);
    expect(rangeCalls.filter((call) => call.table === "testers")).toEqual([
      { table: "testers", from: 0, to: 999 },
      { table: "testers", from: 1000, to: 1999 },
    ]);
    expect(rangeCalls.filter((call) => call.table === "email_events")).toEqual([
      { table: "email_events", from: 0, to: 999 },
      { table: "email_events", from: 1000, to: 1999 },
    ]);
    expect(orderCalls).toContainEqual({ table: "testers", column: "id" });
    expect(orderCalls).toContainEqual({ table: "email_events", column: "id" });
    expect(orderCalls).toContainEqual({ table: "email_templates", column: "sequence_order" });
    expect(orderCalls).toContainEqual({ table: "email_templates", column: "id" });
  });
});
