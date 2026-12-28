---
kind: feature
audience: npm
---

- Set `acceptUncollectedInvalidRequest: true` on `createStripePaymentAdapter`
  or the standalone verifier and reconciliation provider to record a
  signed `payment_intent.payment_failed` or matching readback with
  `invalid_request_error` as failed without issuer retry advice. The intent
  must require a payment method, report zero received and explicitly have no
  attached method. Accept an absent code, `payment_intent_authentication_failure`,
  `payment_method_provider_timeout` or `processing_error`. Conflicting charge,
  network decline, advice or action evidence prevents this decision.
  If your client uses `mapStripeIntent`, also pass the option to
  `mapStripeIntent(intent, false, "readback", { acceptUncollectedInvalidRequest: true })`
  so it verifies the original response before reducing provider fields.
  Omit the option for existing behavior. This decision does not cancel the intent.
