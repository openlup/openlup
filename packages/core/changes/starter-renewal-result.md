---
kind: feature
audience: npm
---

The starter closes a renewal whose payment was taken before a run ended. The provider's signed event now does it, without an operator. Until the renewal has a final result, the operator panel shows it under Exceptions, and the output of the background worker and of `./lifecycle up` gives the number of such renewals. If the event never arrives, the case stays open: nobody can close it from the panel yet. The store does not charge it again.
