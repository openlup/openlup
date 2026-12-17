---
kind: fix
audience: npm
---
- The scheduler HTTP entry refuses malformed bearer headers with 401 and treats blank or non-string cron configuration as missing (503). The shared comparison refuses empty credentials.

Migration: Set a nonblank string for `CRON_SECRET`. Whitespace-only configuration previously returned 401.
