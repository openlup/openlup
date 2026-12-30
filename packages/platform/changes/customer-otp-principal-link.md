---
kind: fix
audience: npm
---

Link `public.clients.principal_id` atomically via `public.customer_identity_challenge_redeem` when verifying a 6-digit customer OTP in `createPostgresCustomerOtpStore`, generate a fresh principal UUID when `clients.principal_id` is `NULL`, enforce `identity_privacy_erasures` before redemption, and map principal-conflict (`23505`) errors cleanly to `{ ok: false, reason: "invalid_or_expired" }`.
