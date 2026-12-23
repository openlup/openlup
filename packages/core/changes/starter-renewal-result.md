---
kind: feature
audience: npm
---

The starter closes a renewal whose payment was taken before a run ended. The provider's signed event now does it without an operator. If the event does not arrive, `./lifecycle renewal-result --configuration <id> --operation <renewal ID> --reference <provider payment> --operator <name> --reason <text>` records the payment that you found at the provider. The provider gives the result, so nobody can declare a renewal as paid. The command never charges, and a repeated command changes nothing. Until the renewal has a final result, the case stays under Exceptions, and the output of the background worker and `./lifecycle up` give the number of such renewals. The operator panel and the starter's guide to support exceptions describe both ways.
