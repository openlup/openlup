---
kind: feature
audience: npm
---

- Pass `requireReadbackId` to `readInvoicePaymentEvidence` to require a payment ID or an explicit provider binding. Use `verifyReference` to compare the expected claim with the returned identifier or title. A failed comparison returns unknown without monetary evidence.
- Map the final ordered history with a second argument to `resolveInvoiceDocumentHistory`. Observe typed PDF validation errors through `onPdfError` on `runInvoiceDeliveryJob`. Delivery retries and finalization are unchanged.
