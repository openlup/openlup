---
kind: feature
audience: npm
---

Hardens direct customer magic-link admission and adds opt-in client IP resolution for checkout payer evidence:

- `CustomerMagicLinkHandlerOptions` in `@openlup/platform/identity` adds an optional `checkDirectAttempt?: (input: { ip: string; email: string }) => Promise<MagicLinkDecision>` hook invoked on the `node-postgres` path before issuing a challenge while preserving the uniform `{ accepted: true }` response, and reports neutral `{ feature: "customer_auth", reason: "customer_auth_not_configured" }` details when configuration is missing.
- `providerPayerFromRequest` and `createCommerceCheckoutHandler` in `@openlup/platform/commerce/server` accept an optional `resolveClientIp?: (req: HttpRequest) => string | null` resolver while preserving the existing `x-forwarded-for` / `x-real-ip` fallback when omitted.

Migration: No action required for existing 1.x consumers. Adopters wiring `rateLimitClientAddress` into `resolveClientIp` should map `"unknown"` to `null`.
