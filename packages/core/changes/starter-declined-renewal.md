---
kind: fix
audience: npm
---

A store that adds tax on top now writes to the customer once when a renewal payment is declined. Before, the delivery stopped without a word, and the account said "Contact the store", although an operator cannot settle it. The mail and the account now say what helps. After a temporary refusal the customer can pause, and the next delivery after the pause is charged to the same card. In every other case, such as an expired card, the customer cancels and orders again with another card, at the price of that day. After the upgrade, only declines of the last 72 hours get the mail.
