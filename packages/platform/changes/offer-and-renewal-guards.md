---
kind: fix
audience: npm
---
- Offer pricing excludes a product for missing prices only when no sibling quote fails for another reason.
- Classic package edits refuse a currency change between current and desired prices, including frozen comparisons.
- When a changed quote has no context, `mergeSubscriptionAgreedQuote` accepts an optional complete `fallbackContext` from the host. A live context wins as a whole. Without either, the existing subscription context applies.

Migration: No action required. Supply only trusted subscription context when opting into the fallback.
