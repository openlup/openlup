---
kind: action_required
---

- New versioned checkout money requires verified destination evidence with checkout issuance and checkout order lineage. Connected restore retains the original live and erased money evidence.
- Native expired checkout recreation returns typed `unavailable` if either order has a versioned destination binding.

Migration: Apply the full platform migration chain before restarting native checkout recovery. Use READ COMMITTED for fresh admission and the native recreation transaction. Handle `unavailable` and route authorized requests for orders with versioned destinations through the owner's v2 order workflow. Continue to authorize payment and status recovery through their separate entry points.
