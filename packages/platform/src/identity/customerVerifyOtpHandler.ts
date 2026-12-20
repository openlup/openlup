import { createIdentityResponder, type IdentityResponseOptions } from "./response.js";
import { z } from "zod";
z.config({ jitless: true });
import type { HttpRequest, HttpResponse } from "../http/index.js";
import { resolveCustomerSessionBinding, type CustomerSessionBinding } from "./customerSessionBinding.js";
const VERIFY_FOR_EMAIL_SYMBOL = Symbol.for("openlup.customerChallengeVerifyForEmail");
// In-process budget: each instance of a multi-instance deployment keeps its own.
const verifyAttemptsByClient = new Map<string, { count: number; resetAt: number }>();
const OTP_VERIFY_ATTEMPT_LIMIT = 10;
/** Reserves one attempt for the client address and e-mail; a success releases the budget. */
function reserveOtpVerifyAttempt(key: string, now = Date.now()): boolean {
  const existing = verifyAttemptsByClient.get(key);
  if (!existing || existing.resetAt <= now) {
    if (existing) verifyAttemptsByClient.delete(key);
    if (verifyAttemptsByClient.size >= 50_000) verifyAttemptsByClient.delete(verifyAttemptsByClient.keys().next().value!);
    verifyAttemptsByClient.set(key, { count: 1, resetAt: now + 900_000 });
    return true;
  }
  return existing.count < OTP_VERIFY_ATTEMPT_LIMIT ? ((existing.count += 1), true) : false;
}
function otpVerifyClientAddress(req: HttpRequest, extractClientIp?: (headers: HttpRequest["headers"]) => string): string {
  const resolved = extractClientIp?.(req.headers)?.trim();
  if (resolved) return resolved;
  return (typeof req.socket?.remoteAddress === "string" && req.socket.remoteAddress.trim()) || "unknown";
}
function rejectUnsafeOtpPost(req: HttpRequest, res: HttpResponse, candidates: readonly (string | undefined)[], sendBffError: (res: HttpResponse, code: "BAD_REQUEST" | "FORBIDDEN", message: string) => void): boolean {
  const ct = req.headers?.["content-type"];
  if (ct !== undefined && (typeof ct !== "string" || (ct.trim() !== "" && !/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(ct)))) {
    sendBffError(res, "BAD_REQUEST", "JSON Content-Type required");
    return true;
  }
  const orig = req.headers?.origin;
  if (orig === undefined) return false;
  const allowed = candidates.flatMap((v) => { try { const u = new URL(v?.trim() ?? ""); return u.protocol === "https:" || u.protocol === "http:" ? [u.origin] : []; } catch { return []; } });
  // Without a configured origin there is nothing to compare against; the request host is not trusted for it.
  if (allowed.length === 0) return false;
  if (typeof orig === "string" && allowed.includes(orig)) return false;
  sendBffError(res, "FORBIDDEN", "Cross-origin request refused");
  return true;
}

const customerOtpVerifyRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(160),
  token: z.string().trim().min(16).max(256),
}).strict();

const customerOtpVerifyResponseSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
  user: z.object({ id: z.guid(), email: z.string().email() }).strict(),
}).strict();

export function createCustomerVerifyOtpHandler(options: IdentityResponseOptions & { enabled: () => boolean; env: Record<string, string | undefined>; resolveSession: typeof resolveCustomerSessionBinding; extractClientIp?: (headers: HttpRequest["headers"]) => string }) {
const { sendBffError, sendBffSuccess, sendMethodNotAllowed } = createIdentityResponder(options);
return async (req: HttpRequest, res: HttpResponse): Promise<void> => {
  if (!options.enabled()) {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", "Customer accounts are disabled");
    return;
  }
  if (req.method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
  if (rejectUnsafeOtpPost(req, res, [options.env.APP_BASE_URL, options.env.CUSTOMER_AUTH_REDIRECT_ORIGIN, options.env.SITE_URL], sendBffError)) return;
  const request = customerOtpVerifyRequestSchema.safeParse(req.body);
  if (!request.success) {
    sendBffError(res, "BAD_REQUEST", "Invalid one-time code request", { details: request.error.flatten() });
    return;
  }
  const attemptKey = `${otpVerifyClientAddress(req, options.extractClientIp)}\u0000${request.data.email}`;
  if (!reserveOtpVerifyAttempt(attemptKey)) {
    sendBffError(res, "RATE_LIMITED", "Too many verification attempts");
    return;
  }
  const resolved = options.resolveSession(options.env);
  if (!resolved.binding) {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", "Customer auth is not configured", {
      details: { feature: "customer_auth", reason: resolved.error },
    });
    return;
  }
  type EmailBoundBinding = CustomerSessionBinding & { [VERIFY_FOR_EMAIL_SYMBOL]?: (token: string, expectedEmail: string) => ReturnType<CustomerSessionBinding["verifyChallenge"]> };
  const verifyEmail = (resolved.binding as EmailBoundBinding)[VERIFY_FOR_EMAIL_SYMBOL];
  const session = verifyEmail ? await verifyEmail(request.data.token, request.data.email) : await resolved.binding.verifyChallenge(request.data.token);
  if (!session || session.user.email.trim().toLowerCase() !== request.data.email) {
    sendBffError(res, "UNAUTHORIZED", "One-time code is invalid or expired");
    return;
  }
  verifyAttemptsByClient.delete(attemptKey);
  sendBffSuccess(res, customerOtpVerifyResponseSchema.parse(session));
};
}
