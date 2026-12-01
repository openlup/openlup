import { z } from "../../lib/validation/zod.js";
import { channelSlugSchema, externalRefSchema } from "./contracts.js";

export {
  CHANNEL_ORDER_INGESTED_EVENT_CONTRACT_VERSION,
  CHANNEL_ORDER_INGESTED_EVENT_TYPE,
  channelOrderIngestedPayloadSchema,
  type ChannelOrderIngestedPayload,
} from "@openlup/platform/channels";

// Reserved outbound tracking push-back seam (app-local until promoted to @openlup/platform).
const timestampSchema = z.string().datetime({ offset: true });

export const CHANNEL_SHIPMENT_PUSH_REQUESTED_EVENT_TYPE =
  "channel.shipment.push_requested";
export const CHANNEL_SHIPMENT_PUSH_REQUESTED_EVENT_CONTRACT_VERSION =
  "channel.shipment.push_requested.v1";

export const channelShipmentPushRequestedPayloadSchema = z
  .object({
    contract_version: z.literal(
      CHANNEL_SHIPMENT_PUSH_REQUESTED_EVENT_CONTRACT_VERSION,
    ),
    order_id: z.guid(),
    channel_slug: channelSlugSchema,
    external_order_ref: externalRefSchema,
    carrier_kind: z.string().trim().min(1).max(64),
    tracking_ref: z.string().trim().max(120).nullable(),
    tracking_url: z.string().trim().max(500).nullable(),
    shipped_at: timestampSchema,
  })
  .strict();

export type ChannelShipmentPushRequestedPayload = z.infer<
  typeof channelShipmentPushRequestedPayloadSchema
>;
