---
kind: fix
---

Native payment recording refuses fresh attempts on cancelled intents and on unsettled cycle intents linked to a cancelled subscription, preserving settled behavior and exact replays.

Migration: Apply the complete native platform migration chain through the closed-settlement provider-attempt forward.
