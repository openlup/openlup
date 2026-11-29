---
kind: action_required
---

- Native privacy exports can include evidence about the subject's renewal occurrences.

Migration: The new field, callback, and argument are optional, so existing
source compiles unchanged. Native installations must apply the platform SQL
migrations before deploying this runtime. A runtime-only upgrade against an
installation that has the renewal occurrence storage but not the new privacy
reader refuses native privacy export and erasure with a 503 until the SQL is
applied.
