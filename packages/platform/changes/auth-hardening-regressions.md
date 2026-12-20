---
kind: fix
audience: npm
---
The Auth email hook again sends a customer magic link whose callback carries
a `returnTo` path. It checks the callback path and the decoded `returnTo`
value separately with the return-path rules. A hostile or repeated `returnTo`,
or a `returnTo` target that carries its own `returnTo`, still refuses the
redirect.

`createCustomerVerifyOtpHandler` counts attempts per client address and
e-mail, and a successful verification releases the budget. Pass
`extractClientIp`, as for the magic-link handler, so the budget follows the
resolved client address instead of the proxy peer. The handler refuses on
`Origin` only when `APP_BASE_URL`, `CUSTOMER_AUTH_REDIRECT_ORIGIN` or
`SITE_URL` is configured.

`createAdminBffPreflight` again exempts direct (`node-postgres`)
operator-token writes from the machine-write fence, as in 1.15.0.

Telemetry attribute keys that contain `ssn` or `cvv`, such as `cvv2` and
`customerSsn`, are redacted again.
