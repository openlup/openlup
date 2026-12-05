---
kind: fix
audience: npm
---

Restore the `@openlup/platform/blob` SDK loader type from 1.5.1. Custom loaders
can again use PUT constructors that require a body, send results with private
body fields, or SDKs with their own GET constructor, checksum options, or list
continuation token types.
This fix changes TypeScript declarations only.
