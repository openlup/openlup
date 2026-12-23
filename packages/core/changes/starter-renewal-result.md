---
kind: feature
audience: npm
---

The starter closes a renewal whose payment was taken before a run ended. The provider's signed event now does it without an operator. If the event does not arrive, `./lifecycle renewal-result --configuration <id> --operation <renewal ID> --reference <provider payment> --operator <name> --reason <text>` records the payment that you found at the provider. The provider gives the result, so nobody can declare a renewal as paid. The command never charges, and a repeated command changes nothing. The case stays under Exceptions until the renewal has a final result. The operator panel and the starter's guide to support exceptions describe both ways.
