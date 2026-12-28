---
kind: fix
audience: npm
---

- Keep accounting assigned to uncertain document deliveries and active retries until every fault clears. Apply native `20261227140011_support_document_delivery.sql` before updating the starter. Check the original transport evidence before taking action. Never send the document again on an unknown result.
