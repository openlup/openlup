import {
  createAdminChannelOpsHandler as createHandler,
  type AdminChannelOpsHandlerDeps,
  type AdminChannelOpsReadPort,
  type ChannelOpsIngestRow,
  type ChannelOpsOrderContext,
} from "@openlup/platform/channels/server";
import { bffResponder } from "../../_lib/bff/response.js";

export type {
  AdminChannelOpsHandlerDeps,
  AdminChannelOpsReadPort,
  ChannelOpsIngestRow,
  ChannelOpsOrderContext,
};

export function createAdminChannelOpsHandler(deps: AdminChannelOpsHandlerDeps) {
  return createHandler({ responder: bffResponder, ...deps });
}
