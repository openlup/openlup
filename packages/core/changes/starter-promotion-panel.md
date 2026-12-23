---
kind: feature
audience: npm
---
Administrators can schedule or withdraw the installed first-subscription offer
and one one-time order code under **Promotions**. The panel shows a sample price
before confirmation. All dates are in UTC. It is available in standalone
tax-inclusive stores that do not use purchase selection version 2.

The panel manages one code per store. After the first save, you can change its
percentage, limit and dates, but not its text. It cannot take over a code that
was added to the database another way, or reuse the text of such a code. A
paid order with the code can block price changes for 24 hours, for example if it
was paid through a live provider or refunded.

Migration: Apply the platform migrations before the updated host. Existing
promotions stay unchanged until you schedule them. If the reply to **Apply** is
lost, choose **Retry confirmation** on the same page before you reload it. After
a change, buyers need a fresh quote. Afterwards, do not edit a scheduled
promotion in the database, because checkout then refuses it.
