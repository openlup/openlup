---
kind: fix
audience: npm
---
The storefront proof waits for the checkout action before it looks for the
consent on the page before checkout. Before, a quote that arrived late could
hide the consent for longer than the proof waited, and the proof then failed
with a missing `email` field.
