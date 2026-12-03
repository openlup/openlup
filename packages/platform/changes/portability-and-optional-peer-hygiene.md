---
kind: feature
audience: npm
---

Improve portability and optional-peer diagnostics across `@openlup/platform`:

- The `openlup` settings CLI (`bindSettings`) translates direct missing-`pg` errors (`ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND`) into `OPENLUP_E_PEER_MISSING: pg is required by the OpenLup settings CLI; install it alongside @openlup/platform` while preserving `{ cause }` and passing transitive or unrelated errors through unchanged.
- `AdminMagicLinkHandlerOptions` adds an optional `missingConfigDetails?: Record<string, unknown>` field, and `createAdminMagicLinkHandler` defaults to neutral missing-configuration details (`{ feature: "admin_auth", reason: "admin_auth_not_configured" }`) instead of hardcoding a provider environment variable name.
- `CommunicationRecipientRef` in `@openlup/platform/communications/contracts` accepts optional generic parameters `<System extends string = "supabase", Table extends string = "testers">` so adopters can type custom directory vocabularies without breaking existing 1.x callers.

Migration: No action required for existing 1.x consumers. Unparameterized `CommunicationRecipientRef` keeps the default `"supabase"` and `"testers"` literal types; adopters wanting custom directory identifiers may pass explicit type arguments (for example `CommunicationRecipientRef<"postgres", "contacts">`), and callers that rely on specific missing-config HTTP 503 `details` in `createAdminMagicLinkHandler` may supply `missingConfigDetails`.
