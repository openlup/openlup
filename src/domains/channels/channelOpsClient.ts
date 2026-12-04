import {
  channelOrderOpsResponseSchema,
  type ChannelOrderOpsResponse,
} from "@openlup/platform/channels";
import {
  BffClientError,
  type BffRequestOptions,
  requestBff,
  withBearerAuth,
} from "@/lib/bff/client";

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

/**
 * Fetches channel operations status for a single order via the admin BFF endpoint.
 */
export async function getAdminChannelOrderOps(
  accessToken: string,
  orderId: string,
  options: BffRequestOptions = {},
): Promise<ChannelOrderOpsResult> {
  try {
    const data = await requestBff(
      `/api/bff/admin/channels/order-ops?orderId=${encodeURIComponent(orderId)}`,
      channelOrderOpsResponseSchema,
      withBearerAuth(accessToken, options),
    );
    return { kind: "ok", data };
  } catch (error) {
    // Deliberately the narrowest possible match: an exact reason on a refused envelope. Nothing
    // about the status or the error code widens it, so a genuinely broken upstream — which answers
    // 503 too — still reaches the caller as a throw and is still said out loud.
    if (
      error instanceof BffClientError &&
      readRefusalReason(error.details) === CHANNEL_OPS_DISABLED_REASON
    ) {
      return { kind: "disabled" };
    }
    throw error;
  }
}

function readRefusalReason(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const reason = (details as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}
