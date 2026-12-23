---
kind: feature
audience: npm
---
- Check a description of a new store with the experimental `checkStoreBrief`
  from `@openlup/platform/lifecycle`. It reads an `openlup.brief/v1` JSON file
  with products inline, in JSON or in CSV, works offline and writes nothing.
  Each finding names the file, JSON pointer, CSV row and column, cause and fix.
  `storeBriefJsonSchema` is the matching JSON Schema. No command creates a store
  from a brief yet.
