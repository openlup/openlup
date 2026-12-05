---
kind: fix
audience: npm
---

The purchase continuation controller refuses a submit when storage no longer
matches the admitted continuation identity and attempt, or the payload fingerprint
under the selected policy. The controller returns `storage_unavailable` before
deriving a command key when it observes a conflicting record.
