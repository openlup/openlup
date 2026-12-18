---
kind: fix
audience: npm
---
Use `v1,<base64>` for HMAC-SHA256 signatures with `verifyStandardWebhookSignature`.
The verifier now ignores unsupported version prefixes. Legacy bare digests
and space-separated signatures for key rotation remain supported.
