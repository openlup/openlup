---
kind: feature
audience: npm
---

The starter closes a renewal whose payment was taken before a run ended. The provider's signed event of the successful payment now normally does it, without an operator. An event that an earlier release accepted has no effect. Until the renewal has a final result, the operator panel shows it under Exceptions, and the output of the background worker and of `./lifecycle up` gives the number of such renewals. The store does not charge it again.

If the event never arrives, `./lifecycle renewal-result` records a payment that an operator found at the provider. It reads the payment once and requires the store's payment ID, the amount, the currency and the account, so nobody can declare a renewal as paid. It never charges. It cannot record a retry without a result. For a retry, ask the provider to send the event of that payment again.

If the store recorded a refusal and cannot correct it although the provider has the money, the command changes nothing. It tells the operator to pause the subscription before the automatic retry, and then to refund the payment.

The command does not record a refused payment yet. That case stays open, with no retry and no notice.
