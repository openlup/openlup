import {
  channelOrderOpsResponseSchema,
  type ChannelOrderOpsResponse,
} from "@openlup/platform/channels";

export {
  CHANNEL_INGEST_ATTENTION_STATUSES,
  channelIngestNeedsAttention,
  channelOrderOpsResponseSchema,
  type ChannelOrderOpsResponse,
} from "@openlup/platform/channels";

/**
 * A read that could not happen because this deployment chose not to run the feature is NOT a
 * failure, and the two must not arrive at the caller as the same thing.
 *
 * The route refuses fail-closed while `CHANNEL_INGEST_WEBHOOK_ENABLED` is off, which is correct —
 * but it is a decision, not an outage, and a caller told only "503" has no way to tell them apart.
 * So the decision is carried through as a value and every other refusal keeps throwing.
 */
export type ChannelOrderOpsResult =
  | { kind: "disabled" }
  | { kind: "ok"; data: ChannelOrderOpsResponse };

/**
 * The one refusal reason that means "switched off here", spelled exactly as the route spells it.
 * Named so that a rename on the server side lands in a red test rather than in a silent panel.
 */
const CHANNEL_OPS_DISABLED_REASON = "feature_flag_disabled";

export async function getAdminChannelOrderOps(
  accessToken: string,
  orderId: string,
): Promise<ChannelOrderOpsResult> {
  const response = await fetch(
    `/api/bff/admin/channels/order-ops?orderId=${encodeURIComponent(orderId)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const body = (await response.json()) as {
    ok?: boolean;
    data?: unknown;
    error?: { details?: unknown };
  };
  if (!response.ok || body.ok !== true) {
    // Deliberately the narrowest possible match: an exact reason on a refused envelope. Nothing
    // about the status or the error code widens it, so a genuinely broken upstream — which answers
    // 503 too — still reaches the caller as a throw and is still said out loud.
    if (readRefusalReason(body.error?.details) === CHANNEL_OPS_DISABLED_REASON) {
      return { kind: "disabled" };
    }
    throw new Error(`channel_order_ops_failed_${response.status}`);
  }
  return { kind: "ok", data: channelOrderOpsResponseSchema.parse(body.data) };
}

function readRefusalReason(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const reason = (details as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}
