---
kind: feature
audience: npm
---
`execute` of the PostgreSQL payment rail accepts a second argument. With
`{ expireUnsentOrder: true }`, a first payment that the adapter reports as
`notDispatched` expires its order and frees the stock. The answer then holds
`orderExpired: true`, read from the closed order. Without the argument nothing
changes.

Migration: No change is required and no database step. To use it:

```ts
// before
const { execution, attempt } = await rail.execute(request);
// after
const { execution, attempt, orderExpired } = await rail.execute(request, { expireUnsentOrder: true });
```
