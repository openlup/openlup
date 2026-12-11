---
kind: fix
---

- Admit optional declared channel widths alongside tier-required widths when
  evaluating storefront readiness verdicts in `evaluateStorefrontFlow`, while
  keeping unsupported widths refused and preserving planted-defect reporting for
  admitted optional widths.

Migration: None required; existing `postgres_sandbox` verdict sets continue to
require `1280px`, and supplying additional `320px` verdicts now validates cleanly
without spurious width-incompatibility findings.
