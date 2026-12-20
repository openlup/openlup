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
addresses as allowed origins and request targets, and with the default global
`fetch` also hostnames that resolve to them; use it only for public HTTPS
origins and reach internal services through another client.
