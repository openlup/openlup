---
kind: fix
---

- Native destination v2 subscription reads and rechecks return a retryable database error when they cannot immediately acquire the shared acquisition-order lock. The error carries SQLSTATE `55P03`, message `destination_busy`, detail `subscriptionId`, and hint `Retry the same scoped operation.` The PostgreSQL destination port exposes that diagnostic through the error's `cause`.

Migration:

Apply the current native migration catalogue before serving destination v2 reads. On this diagnostic, roll back any open transaction and retry the same scoped read or recheck with the original authenticated inputs.
