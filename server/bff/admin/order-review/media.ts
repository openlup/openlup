import { sendMachineActorWriteRefused } from "@openlup/platform/identity";
import { withObservedRoute } from "../../../_lib/observability/route.js";
import { readObservedResponseContext } from "../../../_lib/observability/requestContext.js";
import { sendBffError, sendBffSuccess, sendMethodNotAllowed } from "../../../_lib/bff/response.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import {
  orderReviewCommandKeySchema,
  orderReviewMediaReferenceSchema,
} from "../../../../src/domains/commerce/orderReviewContracts.js";
import { resolveOrderReviewRuntimeBinding, type OrderReviewRuntimeBinding } from "../../../runtime/commerce/orderReviewBinding.js";
import { getBundleDescriptor, resolveBundleId } from "../../../domains/platform-runtime/platformKernel.js";
import { authorizeOrderReviewAdmin } from "./index.js";
import { sendMediaNotFound, sendMediaUnavailable, streamAuthorizedOrderReviewMedia } from "../../order-review/streamMedia.js";

type Env = Record<string, string | undefined>;
type ActorAuthorization = string | { principalId: string; isMachineActor?: boolean };
type Authorize = (req: VercelRequest, res: VercelResponse) => Promise<ActorAuthorization | null>;

export function createAdminOrderReviewMediaBffHandler(options: {
  env?: Env;
  authorize: Authorize;
  resolveBinding?: () => Promise<OrderReviewRuntimeBinding | null>;
}): (req: VercelRequest, res: VercelResponse) => Promise<void> {
  const env = options.env ?? process.env;
  return async (req, res) => {
    if (getBundleDescriptor(resolveBundleId(env)).capabilities.data !== "postgres") return sendMediaNotFound(res);
    if (req.method !== "GET" && req.method !== "DELETE") return sendMethodNotAllowed(res, ["GET", "DELETE"]);
    const authorizedActor = await options.authorize(req, res);
    if (!authorizedActor) return;
    const actorRef = typeof authorizedActor === "string" ? authorizedActor : authorizedActor.principalId;
    const isMachineActor = typeof authorizedActor === "object" && authorizedActor.isMachineActor === true;
    if (isMachineActor && req.method === "DELETE") {
      return sendMachineActorWriteRefused(res, { responseRequestId: (r) => readObservedResponseContext(r as VercelResponse)?.requestId });
    }
    const mediaRef = first(req.query.mediaRef);
    if (!orderReviewMediaReferenceSchema.safeParse(mediaRef).success) return sendMediaNotFound(res);
    let binding: OrderReviewRuntimeBinding | null;
    try { binding = await (options.resolveBinding ?? (() => resolveOrderReviewRuntimeBinding(env)))(); } catch { return sendMediaUnavailable(res); }
    if (!binding) return sendMediaUnavailable(res);
    if (req.method === "DELETE") {
      const idempotencyKey = header(req, "idempotency-key");
      const parsedKey = orderReviewCommandKeySchema.safeParse(idempotencyKey);
      if (!parsedKey.success) {
        return sendBffError(res, "BAD_REQUEST", "A valid Idempotency-Key is required");
      }
      try {
        const result = await binding.deleteAdminMedia(actorRef, mediaRef!, parsedKey.data);
        return result ? sendBffSuccess(res, result) : sendMediaNotFound(res);
      } catch (error) {
        if (conflict(error)) return sendBffError(res, "CONFLICT", "Order review media conflicts with prior state");
        return sendMediaUnavailable(res);
      }
    }
    let authorized: Awaited<ReturnType<OrderReviewRuntimeBinding["authorizeAdminMedia"]>>;
    try { authorized = await binding.authorizeAdminMedia(actorRef, mediaRef!); } catch { return sendMediaUnavailable(res); }
    await streamAuthorizedOrderReviewMedia(req, res, authorized);
  };
}

function first(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }
function header(req: VercelRequest, name: string): string | undefined {
  const value = req.headers[name]; return Array.isArray(value) ? value[0] : value;
}
function conflict(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = String(error.code);
  return code === "23505" || code === "order_review_conflict";
}

export default withObservedRoute({
  route: "/api/bff/admin/order-review/media/:mediaRef",
  domain: "commerce",
  surface: "admin",
  risk: "mutation",
}, createAdminOrderReviewMediaBffHandler({ authorize: authorizeOrderReviewAdmin }));
