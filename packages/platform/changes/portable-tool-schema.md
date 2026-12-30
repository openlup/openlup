---
kind: feature
audience: npm
---

Expose `toolInputSchema` from `@openlup/platform/operations` for callers that
derive tool schemas without loading the settings server. Input remains the
default and repeated fields stay inline.

Migration: Existing imports from `@openlup/platform/operations/server` keep
working. With this addition, schema-only consumers can switch the import
to `@openlup/platform/operations` and keep the same arguments.
