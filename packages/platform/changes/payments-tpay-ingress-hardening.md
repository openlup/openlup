---
kind: fix
audience: npm
---

Harden payment webhook ingress and `@openlup/platform/payments/tpay` verification/reconciliation:

- Add optional `expectedMerchantId` and `securityCode` (`md5sum` verification) on `@openlup/platform/payments/tpay` webhook verification and adapter configuration, keeping omitted defaults unchanged.
- Add opt-in `requireExplicitZeroPaidOnFailure` on `@openlup/platform/payments/tpay` reconciliation to quarantine failed readbacks missing zero received-funds proof, keeping omitted 1.x defaults unchanged.
- Preserve optional `responseBody` and `contentType` on `PaymentIngressResult` and verified evidence so plain-text provider acknowledgements (such as `"TRUE"`) pass through `createVerifiedPaymentIngress` without breaking JSON callers.
- Export `errorText` from `@openlup/platform/payments` to extract readable text from plain PostgREST error objects (`code`, `message`, `details`, `hint`) and emit non-blocking `provider_payment_refund_manual_review_required` diagnostics when `payment.refunded` lacks automatic reversal evidence.

Migration: `PaymentIngressPort.receive` now returns `Promise<PaymentIngressResult>` (with optional `responseBody?: string; contentType?: string;` alongside `status` and `data`), and `createTpayPaymentReconciliationProvider` / `normalizeTpayTransaction` accept an optional second `TpayPaymentReconciliationProviderOptions` argument (`{ requireExplicitZeroPaidOnFailure?: boolean }`). Existing callers reading `status`/`data` or omitting the second argument require no changes; pass `{ requireExplicitZeroPaidOnFailure: true }` to opt into strict zero-paid failure readback checks.
