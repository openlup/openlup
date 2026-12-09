import { withObservedRoute } from "../../_lib/observability/route.js";
import { sendMethodNotAllowed } from "../../_lib/bff/response.js";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { orderReviewGrantReferenceSchema, orderReviewMediaReferenceSchema } from "../../../src/domains/commerce/orderReviewContracts.js";
import { resolveOrderReviewRuntimeBinding, type OrderReviewRuntimeBinding } from "../../runtime/commerce/orderReviewBinding.js";
import { getBundleDescriptor, resolveBundleId } from "../../domains/platform-runtime/platformKernel.js";
import { sendMediaNotFound, sendMediaUnavailable, streamAuthorizedOrderReviewMedia } from "./streamMedia.js";

type Resolver = () => Promise<OrderReviewRuntimeBinding | null>;

export function createOrderReviewMediaBffHandler(resolveBinding: Resolver = () => resolveOrderReviewRuntimeBinding(), env: Record<string, string | undefined> = process.env) {
  return async function orderReviewMedia(req: VercelRequest, res: VercelResponse): Promise<void> {
    if (getBundleDescriptor(resolveBundleId(env)).capabilities.data !== "postgres") return sendMediaNotFound(res);
    if (req.method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
    const grant = bearer(req);
    const mediaRef = first(req.query.mediaRef);
    if (!orderReviewGrantReferenceSchema.safeParse(grant).success || !orderReviewMediaReferenceSchema.safeParse(mediaRef).success) {
      return sendMediaNotFound(res);
    }
    let binding: OrderReviewRuntimeBinding | null;
    try { binding = await resolveBinding(); } catch { return sendMediaUnavailable(res); }
    if (!binding) return sendMediaUnavailable(res);
    let authorized: Awaited<ReturnType<OrderReviewRuntimeBinding["authorizeCustomerMedia"]>>;
    try { authorized = await binding.authorizeCustomerMedia(grant!, mediaRef!); } catch { return sendMediaUnavailable(res); }
    await streamAuthorizedOrderReviewMedia(req, res, authorized);
  };
}

function bearer(req: VercelRequest): string | undefined {
  const raw = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  return /^Bearer ([^ ]+)$/.exec(raw ?? "")?.[1];
}
function first(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }

export default withObservedRoute({
  route: "/api/bff/order-review/media/:mediaRef",
  domain: "commerce",
  surface: "public",
  risk: "read",
}, createOrderReviewMediaBffHandler());
