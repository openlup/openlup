---
kind: fix
audience: npm
---

Corrects the managed Storage transfer proof fixture to record the Cache-Control
value it writes to S3, and checks that projection rejects a mismatched value.
