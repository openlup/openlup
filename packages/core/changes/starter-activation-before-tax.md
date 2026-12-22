---
kind: fix
audience: npm
---
In new starters, a refused tax posting no longer stops a paid first
subscription from starting. The webhook starts or renews the subscription
first and posts the sale last. The renewal worker posts paid sales that are
still unposted and reports them as `taxPosting`. A first subscription purchase
now records its pending sale before payment. An existing store owns its host
files. Port the changes in `host/tax-transactions.ts`,
`host/native-composition.ts`, `host/purchase-composition.ts` and
`host/scheduled-renewal.ts` together.
