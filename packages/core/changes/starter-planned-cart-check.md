---
kind: feature
audience: npm
---
`node host/capabilities.ts <configuration> --json --proposal` in the starter
reads a planned cart from standard input and checks it against the declared
rules before you build a client. For display, quote, purchase, operator edit,
renewal and recovery it reports separately whether the rules allow the operation,
the reason, a missing binding and the next step. It works offline, writes nothing
and cannot confirm an active code, a price or stock.
