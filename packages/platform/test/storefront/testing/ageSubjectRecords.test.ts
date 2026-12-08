import { describe, expect, it } from "vitest";
import { agePostgresSubjectRecords } from "../../../src/storefront/testing/index.js";

function mockExecutor(clientId: string | null) {
  const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
  return {
    calls,
    async query(text: string, values?: readonly unknown[]) {
      calls.push({ text, values });
      if (text.startsWith("SELECT id FROM public.clients")) {
        return { rows: clientId ? [{ id: clientId }] : [] };
      }
      if (text.startsWith("UPDATE public.subscriptions")) return { rows: [{ id: "sub_1" }] };
      if (text.startsWith("UPDATE public.subscription_dunning_cases")) return { rows: [{ id: "dun_1" }] };
      if (text.startsWith("UPDATE public.commerce_orders")) return { rows: [{ id: "ord_1" }, { id: "ord_2" }] };
      return { rows: [] };
    },
  };
}

describe("agePostgresSubjectRecords", () => {
  it("refuses missing disposable confirmation, bad email, and non-positive shiftSeconds", async () => {
    const exec = mockExecutor("cli_1");
    await expect(agePostgresSubjectRecords(exec, {
      subjectEmail: "buyer@example.test",
      shiftSeconds: 3600,
      confirmDisposable: false as unknown as true,
    })).rejects.toThrow(/storefront_age_subject_requires_disposable_db/u);
    await expect(agePostgresSubjectRecords(exec, {
      subjectEmail: " buyer@example.test",
      shiftSeconds: 3600,
      confirmDisposable: true,
    })).rejects.toThrow(/storefront_age_subject_invalid/u);
    await expect(agePostgresSubjectRecords(exec, {
      subjectEmail: "buyer@example.test",
      shiftSeconds: -10,
      confirmDisposable: true,
    })).rejects.toThrow(/storefront_age_subject_invalid/u);
    expect(exec.calls).toEqual([]);
  });

  it("shifts subject timestamps backward inside one transaction and commits", async () => {
    const exec = mockExecutor("00000000-0000-0000-0000-000000000123");
    const result = await agePostgresSubjectRecords(exec, {
      subjectEmail: "buyer@example.test",
      shiftSeconds: 86_400,
      confirmDisposable: true,
    });
    expect(result).toEqual({
      clientId: "00000000-0000-0000-0000-000000000123",
      shiftedSeconds: 86_400,
      updatedSubscriptions: 1,
      updatedOrders: 2,
      updatedDunningCases: 1,
    });
    expect(exec.calls[0]?.text).toBe("BEGIN");
    expect(exec.calls[1]?.text).toBe("SET LOCAL row_security = off");
    expect(exec.calls[exec.calls.length - 1]?.text).toBe("COMMIT");
    const updates = exec.calls.filter((c) => c.text.startsWith("UPDATE "));
    expect(updates).toHaveLength(5);
    for (const u of updates) expect(u.values).toEqual(["00000000-0000-0000-0000-000000000123", 86_400]);
    expect(updates.some((u) => u.text.includes("subscription_pause_windows"))).toBe(false);
    const orderUpdate = updates.find((u) => u.text.includes("commerce_orders"));
    expect(orderUpdate?.text).not.toContain("created_at");
    expect(orderUpdate?.text).toContain("updated_at");
  });

  it("rolls back cleanly when subject client does not exist", async () => {
    const exec = mockExecutor(null);
    await expect(agePostgresSubjectRecords(exec, {
      subjectEmail: "missing@example.test",
      shiftSeconds: 3600,
      confirmDisposable: true,
    })).rejects.toThrow(/storefront_age_subject_missing/u);
    expect(exec.calls.map((c) => c.text)).toContain("ROLLBACK");
  });
});
