---
kind: fix
audience: npm
---
A verified payment webhook that ends in the generic 503 now records why. Each
failed delivery emits one `provider_payment_webhook_failed` event with the step
that failed and a fixed reason code, for example
`tax_transaction_commit_failed:tax_reference_conflict`. Without an
`operationalEvents` recorder the event is written to the server error log. It
never contains error text, provider identifiers or customer data. Responses and
provider retries stay unchanged, except that a thrown value whose message cannot
be read now returns the same 503 instead of escaping the ingress.
