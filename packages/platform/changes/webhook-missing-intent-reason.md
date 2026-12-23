---
kind: fix
audience: npm
---
The failure record of a payment webhook names `starter_payment_intent_missing`
when a host throws it. Before, the starter's lookup gave `database_contract_mismatch`.
