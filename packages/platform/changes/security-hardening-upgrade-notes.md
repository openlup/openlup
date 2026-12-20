---
kind: action_required
audience: npm
---
A custom `generateToken` for `createPostgresCustomerSessionBinding` or
`resolveCustomerSessionBinding` must return a base64url token of at least 43
characters (32 bytes); a shorter token makes `requestChallenge` throw
`customer_challenge_token_entropy_insufficient`.

Recipe `server/` code may import only `node:crypto`, `node:buffer`,
`node:url` and `node:util`; move any other Node built-in behind a port the
application supplies, because the recipe isolation check now refuses it.

`createHardenedFetch` refuses `localhost`, private, loopback and link-local
addresses as allowed origins and request targets. When `fetchImpl` is the
global `fetch`, it also refuses hostnames that resolve to them. Use it only for
public HTTPS origins and reach internal services through another client.

`createCustomerVerifyOtpHandler` refuses a request whose `Content-Type` is not
JSON with 400; send `application/json`.

`createCustomerVerifyOtpHandler` returns 401 when the verified session e-mail
differs from the request e-mail; send the e-mail the code was issued for.
