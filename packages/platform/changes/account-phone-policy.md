---
kind: fix
audience: npm
---
Customer account mutation schemas accept a ten-digit local phone number
when configured with calling code 1. Existing nine-digit policies are unchanged.

Migration: No database change is required. Select the new policy in the
account host when serving this numbering plan.
