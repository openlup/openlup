---
kind: feature
audience: npm
---
The starter host answers `GET /api/health`: 200 `{"ok":true}` while its database
answers within two seconds, else 503 `{"ok":false}`. The path asks the database
with one connection of its own at a time, so keep it private: do not forward it
from your public proxy.

`--trusted-proxy <address>` names the IP address from which a reverse proxy
connects. The host then counts checkout, intake and sign-in attempts per client,
from the one address in `X-Forwarded-For`. Before, all buyers behind a proxy
shared one limit. Without the option the header is still ignored. A `requesterKey`
function that a host passes to `composeNativeBindings` now also counts sign-in
attempts; before, sign-in used the socket address.
