import { sendBffError } from "../../_lib/bff/response.js";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import type { AuthorizedOrderReviewMedia } from "../../runtime/commerce/orderReviewBinding.js";

export async function streamAuthorizedOrderReviewMedia(
  req: VercelRequest,
  res: VercelResponse,
  authorized: AuthorizedOrderReviewMedia | null,
): Promise<void> {
  if (!authorized) return sendMediaNotFound(res);
  if (req.headers.range !== undefined) return sendBffError(res, "BAD_REQUEST", "Range requests are not supported");
  if ((authorized.media.state !== "stored" && authorized.media.state !== "confirmed")
    || !authorized.media.observedContentType || !authorized.media.observedByteLength || !authorized.media.observedDigest) return sendMediaNotFound(res);
  let body: AsyncIterable<Uint8Array>;
  try { body = await authorized.open(); } catch { return sendMediaUnavailable(res); }
  res.setHeader("Content-Type", authorized.media.observedContentType);
  res.setHeader("Content-Length", String(authorized.media.observedByteLength));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox");
  res.status(200);
  try { await pipe(body, res); } catch (error) { res.destroy(error as Error); }
}

export function sendMediaNotFound(res: VercelResponse): void { sendBffError(res, "NOT_FOUND", "Order review media unavailable"); }
export function sendMediaUnavailable(res: VercelResponse): void { sendBffError(res, "UPSTREAM_UNAVAILABLE", "Order review media storage unavailable"); }

async function pipe(body: AsyncIterable<Uint8Array>, res: VercelResponse): Promise<void> {
  const iterator = body[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      if (!res.write(next.value)) await waitForDrain(res);
    }
    res.end();
  } finally { await iterator.return?.(); }
}
function waitForDrain(res: VercelResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { res.off("drain", drain); res.off("close", close); res.off("error", error); };
    const drain = () => { cleanup(); resolve(); };
    const close = () => { cleanup(); reject(new Error("response_closed")); };
    const error = (cause: Error) => { cleanup(); reject(cause); };
    res.once("drain", drain); res.once("close", close); res.once("error", error);
  });
}
