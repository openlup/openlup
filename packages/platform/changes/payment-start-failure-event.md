---
kind: feature
audience: npm
---
A payment that cannot start now leaves a trace. The PostgreSQL rail records one
`provider_payment_start_failed` event with the stage, a fixed reason code, the
purpose and the prepared attempt. An adapter can list its own codes in the new
optional `refusalCodes`. The event never contains error text, provider data or
customer data.

Without an `operationalEvents` recorder, a verified payment that matches no
order, names another attempt or arrives after the order is closed now also writes
one line to the server error log, with the stored evidence row. An event without
the provider's time is only stored, as before.

Compatibility: results, thrown errors and webhook answers do not change. A
`provider_payment_webhook_failed` event can now name a database code of an attempt
that was `unclassified` before; other recorder payloads do not change. Hosts without a recorder get these new log lines.
