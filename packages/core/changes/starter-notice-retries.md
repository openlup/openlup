---
kind: fix
audience: npm
---

One buyer whose subscription mail always fails no longer holds back the mail of the other buyers. A notice that could not leave the store, for example because the test recipient was not approved, is no longer dropped after six tries in about 30 minutes: the store tries it once a day for up to 30 days, as long as it is still true. A mail that the provider may already have is not sent again.
