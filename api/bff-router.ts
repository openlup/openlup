import bffRouter from "./bff/[...path].js";
import { rewriteBffRouterRequestUrl as rewritePlatformBffRouterRequestUrl } from "@openlup/platform/bff";
import type { VercelRequest, VercelResponse } from "../server/_lib/types/vercel.js";

export function rewriteBffRouterRequestUrl(req: VercelRequest): void {
  rewritePlatformBffRouterRequestUrl(req);
}

export default function bffRouterEntrypoint(
  req: VercelRequest,
  res: VercelResponse,
): unknown {
  try {
    rewriteBffRouterRequestUrl(req);
  } catch {
    res.status(400).json({ ok: false, error: { code: "BAD_REQUEST", message: "Invalid BFF request URL" } });
    return;
  }
  return bffRouter(req, res);
}
