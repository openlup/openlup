---
kind: fix
audience: npm
---

The buyer now gets one mail for every refund that settled. Before, a refund through the payment simulator and a refund of a part of an order sent none. The mail is queued together with the refund: for the simulator at once, for a payment provider when its signed event arrives, also when you refund in the provider's dashboard. A refund of a part names its own amount. The one that completes the order names the total. A pending or refused refund and one that was only recorded send nothing, and refunds from before the upgrade get no mail.

If your own adapter calls `enqueuePartialRefund`, you can keep the call. It returns the event that the store has already queued for that refund. It does not recognize several refunds that one provider event confirmed together.
