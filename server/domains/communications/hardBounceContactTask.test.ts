import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { evaluateHardBounceContactTask } from "./hardBounceContactTask.js";
import { createResendWebhookHandler } from "./resendWebhookHandler.js";

describe("evaluateHardBounceContactTask", () => {
  it("prioritizes active-subscription permanent bounces as high and ignores soft bounces", () => {
    expect(evaluateHardBounceContactTask({
      mappedEventType: "bounce",
      emailSendId: "send-1",
      resendEmailId: "re_1",
      providerEventId: "evt_1",
      occurredAt: "2029-01-01T10:00:00.000Z",
      data: { email_id: "re_1", bounce: { type: "Permanent", subType: "General" } },
      recipientHasActiveSubscription: true,
    })).toEqual({
      reason: "email_hard_bounce",
      priority: "high",
      recipientHasActiveSubscription: true,
      emailSendId: "send-1",
      resendEmailId: "re_1",
      providerEventId: "evt_1",
      occurredAt: "2029-01-01T10:00:00.000Z",
      bounceType: "Permanent",
      bounceSubType: "General",
    });

    expect(evaluateHardBounceContactTask({
      mappedEventType: "bounce",
      emailSendId: "send-2",
      resendEmailId: "re_2",
      providerEventId: "evt_2",
      occurredAt: "2029-01-01T10:00:00.000Z",
      data: { email_id: "re_2", bounce: { type: "Transient", subType: "MailboxFull" } },
      recipientHasActiveSubscription: true,
    })).toBeNull();
  });

  it("triggers operator contact-task callback from webhook handler without breaking ACK on callback failure", async () => {
    const onHardBounceContactTask = vi.fn().mockRejectedValue(new Error("queue down"));
    const secret = ["whsec", Buffer.from("bounce-test-secret").toString("base64")].join("_");
    const rawBody = JSON.stringify({
      type: "email.bounced",
      created_at: "2029-01-01T10:00:00.000Z",
      data: { email_id: "re_3", bounce: { type: "Permanent", subType: "NoEmail" } },
    });
    const ts = "1700000000";
    const id = "msg_1";
    const sig = `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${rawBody}`).digest("base64")}`;

    const handle = createResendWebhookHandler({
      webhookSecret: secret,
      environmentTagName: "env",
      verifySignature: ({ signature }) => signature === sig,
      hasActiveSubscriptionForSend: async () => true,
      onHardBounceContactTask,
      createPort: () => ({
        findEmailSendByResendId: async () => ({ id: "send-3" }),
        applyProviderEvent: async () => undefined,
        recordAttempt: async () => undefined,
      }),
    });

    const response = await handle({
      method: "POST",
      rawBody,
      headers: { webhookId: id, timestamp: ts, signature: sig },
    });

    expect(response).toEqual({ status: 200, body: { success: true } });
    expect(onHardBounceContactTask).toHaveBeenCalledWith(expect.objectContaining({
      reason: "email_hard_bounce",
      priority: "high",
      emailSendId: "send-3",
      resendEmailId: "re_3",
    }));
  });
});
