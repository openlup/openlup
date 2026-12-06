---
kind: action_required
---

### Storefront testing selectors and request matchers

The experimental `@openlup/platform/storefront/testing` subpath supports
separate state and action selectors and named request matchers. Additional
matches appear in format-1 verdict steps and clean-run stimulus counts.

Migration: Move custom state selectors from `actions` to `states`, keeping
action selectors in `actions`. Move `commands.keyHeader` beside `commands`
in adapter and runner options, keeping `create` and `read` in `commands`.
Harnesses using markup anchors and the default header keep their proof
declarations. Saved format-1 verdicts need no migration.
