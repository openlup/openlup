import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyStandardWebhookSignature } from "../../src/communications/standardWebhooks.js";
import * as communications from "../../src/communications/index.js";

const instant = 1_920_034_567;
const eventId = "synthetic-notice-42";
const document = '{ "notice": "雪と光" }\n';
const material = Buffer.from("neutral-hook-material");
const encoded = material.toString("base64");

function sign(timestamp: string, key: string | Buffer = material): string {
  return createHmac("sha256", key).update([eventId, timestamp, document].join(".")).digest("base64");
}

async function check(secret: string, signature: string, timestamp = String(instant), body = document) {
  return {
    auth: await verifyStandardWebhookSignature({
      headers: { id: eventId, timestamp, signature }, secret, rawBody: body, now: () => instant * 1000,
    }),
  };
}

describe("independent webhook protocol policies", () => {
  it.each([
    { form: "literal", secret: material.toString(), auth: true },
    { form: "base64 padded", secret: `whsec_${encoded}`, auth: true },
    { form: "base64 unpadded", secret: `whsec_${encoded.replace(/=+$/, "")}`, auth: true },
    { form: "outer whitespace", secret: `\n${material.toString()}\t`, auth: true },
    { form: "versioned encoded secret", secret: `v1,whsec_${encoded}`, auth: true },
    { form: "versioned literal secret", secret: `v1,${material.toString()}`, auth: true },
  ])("key policy: $form", async ({ secret, auth }) => {
    expect(await check(secret, `v1,discarded-member v1,${sign(String(instant))}`)).toEqual({ auth });
  });

  it.each([
    { grammar: "version one", prefix: "v1,", auth: true },
    { grammar: "bare member", prefix: "", auth: true },
    { grammar: "version two", prefix: "v2,", auth: false },
    { grammar: "asymmetric identifier", prefix: "v2a,", auth: false },
    { grammar: "other version", prefix: "v7,", auth: false },
    { grammar: "empty version", prefix: ",", auth: false },
    { grammar: "nested version", prefix: "v1,v1,", auth: false },
  ])("rotation signature grammar: $grammar", async ({ prefix, auth }) => {
    const digest = sign(String(instant));
    expect(await check(material.toString(), `v1,wrong ${prefix}${digest} v1,also-wrong`)).toEqual({ auth });
    expect(await check(material.toString(), "v1,wrong v1,also-wrong")).toEqual({ auth: false });
  });

  it("checks complete members independently through the communications export", async () => {
    const secret = "synthetic-test-only";
    const id = "synthetic";
    const timestamp = "1700000000";
    const rawBody = "{}";
    const digest = createHmac("sha256", secret).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
    const verify = (signature: string) => communications.verifyStandardWebhookSignature({
      headers: { id, timestamp, signature }, secret, rawBody, now: () => 1_700_000_000_000,
    });
    expect(await verify(`v2,${digest}`)).toBe(false);
    expect(await verify(`v1,${digest},extra`)).toBe(false);
    expect(await verify(`v2,${digest} v1,wrong`)).toBe(false);
    expect(await verify(`v2,wrong v1,${digest}`)).toBe(true);
    expect(await verify(`v1,${digest} v2,wrong`)).toBe(true);
    expect(await verify(`v2,wrong ${digest}`)).toBe(true);
  });

  it.each([-300, 300, -301, 301])("replay offset %i with Auth milliseconds", async (offset) => {
    const timestamp = String(instant + offset);
    const accepted = offset >= -300 && offset <= 300;
    expect(await check(material.toString(), sign(timestamp), timestamp)).toEqual({ auth: accepted });
  });

  it("requires the original whitespace and UTF-8 bytes", async () => {
    const signature = `v1,${sign(String(instant))}`;
    expect(await check(material.toString(), signature)).toEqual({ auth: true });
    expect(await check(material.toString(), signature, String(instant), document.replace(" }", "}")))
      .toEqual({ auth: false });
  });

  it.each(["", "whsec_", "whsec_%", "whsec_Q", "whsec_Zh=="])(
    "refuses unusable secret %j even when permissive decoding signs it", async (secret) => {
      const key = secret.startsWith("whsec_") ? Buffer.from(secret.substring(6), "base64") : secret;
      expect(await check(secret, `v1,${sign(String(instant), key)}`)).toEqual({ auth: false });
    },
  );
});


it("publishes standard verification separately from reference provider protocols", () => {
  expect(communications.verifyStandardWebhookSignature).toBe(verifyStandardWebhookSignature);
  for (const name of ["verifyResendWebhookSignature", "createResendTransport", "postResendEmail", "RESEND_EVENT_MAP"]) {
    expect(Object.hasOwn(communications, name)).toBe(false);
  }
});
