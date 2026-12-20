---
kind: fix
audience: npm
---
When PostgreSQL skips a locked or superseded prepared retry, the native retry
driver keeps the original diagnostic and withholds the escalation callback.
A still-prepared attempt remains eligible for readback after its lease expires.
This change does not authorize another payment attempt.
