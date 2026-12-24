---
kind: feature
audience: npm
---

The starter closes a renewal whose payment was taken before a run ended. The provider's signed event of the successful payment now normally does it, without an operator. An event that an earlier release accepted has no effect. Until the renewal has a final result, the operator panel shows it under Exceptions, and the output of the background worker and of `./lifecycle up` gives the number of such renewals. If the event never arrives, or if the provider refused the payment, the case stays open: nobody can close it from the panel yet, and a refusal starts no retry and no notice by itself. The store does not charge it again.
