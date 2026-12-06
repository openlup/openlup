---
kind: fix
---

### Subscription inventory forecast input read order

`buildSubscriptionInventoryForecast` restores the input read order from 1.5.1.
The response metadata getters run before the subscription count getters.
