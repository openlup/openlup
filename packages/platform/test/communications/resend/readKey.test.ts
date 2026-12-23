import { expect, it, vi } from "vitest";

const reads = vi.hoisted((): unknown[] => []);
vi.mock("../../../src/communications/deliveryReconciliation.js", async original => {
  const real = await original<typeof import("../../../src/communications/deliveryReconciliation.js")>();
  return { ...real, runDeliveryReconciliation: (input: Parameters<typeof real.runDeliveryReconciliation>[0]) => real.runDeliveryReconciliation({ ...input,
    readEmail: async id => { const read = await input.readEmail(id); reads.push(read); return read; } }) };
});
import { runResendDeliveryReconciliation } from "../../../src/communications/resend/index.js";

// Not shaped like a Resend key, so that only the known key of the request can remove it.
const apiKey = "house.credential.marker";
const answers: [string, typeof fetch][] = [
  ["message", async () => Response.json({ message: `Bad key ${apiKey}` }, { status: 401 })],
  ["error object", async () => Response.json({ error: { message: apiKey, code: apiKey } }, { status: 500 })],
  ["error text", async () => Response.json({ error: `None for ${apiKey}` }, { status: 404 })],
  ["thrown error", async () => { throw new Error(`Refused ${apiKey}`); }],
];
it.each(answers)("the read of a status removes the key from the provider's %s", async (_name, fetcher) => {
  reads.length = 0;
  const port = { findFrozenSends: async () => [{ id: "send-1", messageId: "m1" }], applyPolledEvent: async () => {},
    recordPollAttempt: async () => {}, recordSendNotFound: async () => ({ abandoned: false }) };
  await runResendDeliveryReconciliation({ port, now: "2030-01-01T00:00:00.000Z", graceMinutes: 1, limit: 1, apiKey, fetch: fetcher });
  expect(reads).toEqual([expect.objectContaining({ ok: false, providerError: expect.stringContaining("[redacted]") })]);
  expect(JSON.stringify(reads)).not.toContain(apiKey);
});
