import { Readable } from "node:stream";
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { config, createResendWebhookRouteHandler } from "./resend-webhook.js";
import { WebhookBodyTooLargeError } from "../server/_lib/payment/webhookSignature.js";

const now = Math.floor(Date.now() / 1000);
const secret = `whsec_${Buffer.from("resend-test-secret").toString("base64")}`;

function response() {
  const res = {
    statusCode: 200,
    headers: new Map<string, unknown>(),
    setHeader(key: string, value: unknown) { this.headers.set(key, value); return this; },
    status(code: number) { this.statusCode = code; return this; },
    json: vi.fn(),
  };
  return res;
}

describe("/api/resend-webhook", () => {
  it("declares a stream-first Vercel binding and verifies the stream bytes", async () => {
    const rawBody = '{ "type": "email.unknown", "data": {} }';
    const id = "evt_raw";
    const timestamp = String(now);
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`${id}.${timestamp}.${rawBody}`).digest("base64");
    const recordAttempt = vi.fn().mockResolvedValue(undefined);
    const handler = createResendWebhookRouteHandler({
      webhookSecret: secret,
      createPort: () => ({
        findEmailSendByResendId: vi.fn(),
        applyProviderEvent: vi.fn(),
        recordAttempt,
      }),
    });
    const req = Readable.from([Buffer.from(rawBody)]) as never;
    Object.assign(req, { method: "POST", headers: {
      "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}`,
    }, query: {} });
    const res = response();
    await handler(req, res as never);
    expect(config).toEqual({ api: { bodyParser: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json).toHaveBeenCalledWith({ ignored: true });
    expect(recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "unsupported_event" }));
  });

  it("does not leak internal body-read error details in HTTP responses", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const route = createResendWebhookRouteHandler({
        webhookSecret: secret,
        readRawBody: async () => {
          throw new Error(`${["postgres://user", "supersecret@db.example/app"].join(":")} stream reset`);
        },
      });
      const res = response();
      await route({ method: "POST", headers: {} } as never, res as never);
      expect(res.statusCode).toBe(500);
      expect(res.json).toHaveBeenCalledWith({ error: "webhook_body_read_failed" });
      expect(JSON.stringify(res.json.mock.calls)).not.toContain("supersecret");
      expect(errorSpy).toHaveBeenCalledWith(
        "[webhook] body_read_failed",
        expect.not.stringContaining("supersecret"),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("returns 413 with a fixed error code when webhook body exceeds limit", async () => {
    const route = createResendWebhookRouteHandler({
      webhookSecret: secret,
      readRawBody: async () => {
        throw new WebhookBodyTooLargeError();
      },
    });
    const res = response();
    await route({ method: "POST", headers: {} } as never, res as never);
    expect(res.statusCode).toBe(413);
    expect(res.json).toHaveBeenCalledWith({ error: "payload_too_large" });
  });

  it("does not leak post-signature processing error details in HTTP 500 responses", async () => {
    const rawBody = '{ "type": "email.delivered", "data": { "email_id": "em_1" } }';
    const id = "evt_fail";
    const timestamp = String(now);
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`${id}.${timestamp}.${rawBody}`).digest("base64");
    const route = createResendWebhookRouteHandler({
      webhookSecret: secret,
      readRawBody: async () => rawBody,
      createPort: () => {
        throw new Error(`${["postgres://admin", "supersecret@db.example:5432/app"].join(":")} failed`);
      },
    });
    const res = response();
    await route(
      {
        method: "POST",
        headers: {
          "svix-id": id,
          "svix-timestamp": timestamp,
          "svix-signature": `v1,${signature}`,
        },
        query: {},
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith({ error: "webhook_processing_failed" });
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("supersecret");
  });
});
it("selected native callback never constructs persistence for an invalid signature",async()=>{
 vi.stubEnv("PLATFORM_BUNDLE","node-postgres");
 try{const route=createResendWebhookRouteHandler({webhookSecret:secret,readRawBody:async()=>"{}"});const res=response();await route({method:"POST",headers:{}} as never,res as never);expect(res.statusCode).toBe(401);}finally{vi.unstubAllEnvs();}
});
