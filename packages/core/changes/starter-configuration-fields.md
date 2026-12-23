---
kind: fix
audience: npm
---
Starter configuration refusals name the rejected field and its rule,
for example `legal.demoOnly` or `offer.products[0].media`. Codes stay the same,
except that the code of an unsupported language shows `invalid` when its name
is empty, long or has unusual characters.
