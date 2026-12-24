---
kind: feature
audience: npm
---
A starter behind a reverse proxy can count checkout, price, intake and sign-in
attempts per buyer. Before, all buyers behind the proxy shared one limit, so one
of them could stop the purchases of all. In a Compose store, set
`OPENLUP_STARTER_TRUSTED_PROXY` in `.env` to the IP address from which the proxy
connects, or to `gateway` for a proxy on the same machine. A direct host takes
`--trusted-proxy <address>`. The host then reads the last address of
`X-Forwarded-For`, and only from that proxy.

`providerBindings.requesterKey` in `owned/host-mount.ts` names the requester with
the store's own rule, also for the sign-in limits.

Migration: No change is required. Without the option the header stays ignored and
the limits count as before. The managed upgrade replaces `compose.yaml`; a store
that keeps its own copy adds `OPENLUP_STARTER_TRUSTED_PROXY` to the environment
of the `application` service before it uses the option. Before you turn it on,
let the proxy set or append `X-Forwarded-For` and keep the port on `127.0.0.1`.
