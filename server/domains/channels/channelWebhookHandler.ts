import {
  ChannelIngestUnavailableError,
  createChannelWebhookHandler as createHandler,
  emptyChannelWebhookPort,
  type ChannelWebhookHandlerDeps,
  type ChannelWebhookPort,
} from "@openlup/platform/channels/server";
import { bffResponder } from "../../_lib/bff/response.js";

export { ChannelIngestUnavailableError, emptyChannelWebhookPort };
export type { ChannelWebhookHandlerDeps, ChannelWebhookPort };

export function createChannelWebhookHandler(deps: ChannelWebhookHandlerDeps) {
  return createHandler({ responder: bffResponder, ...deps });
}
