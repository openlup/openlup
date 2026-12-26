---
kind: fix
audience: npm
---

### Reserve managed automatic promotion capacity before payment

- Reserve active automatic promotion capacity (`public.commerce_promotion_claims`) atomically during managed checkout order-draft creation, include reserved capacity and canonical customer email aliases in `public.commerce_promotion_redemption_counts`, release unconsumed holds on cancellation/expiry/failure, and classify automatic promotion capacity errors cleanly in `createCommerceOrderDraftRpcPort`.
