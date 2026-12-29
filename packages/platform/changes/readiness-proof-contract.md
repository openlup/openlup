---
kind: feature
audience: npm
---
Extend `AppVerificationReport` and `openlup verify --json` with a truthful readiness JSON contract (`formatVersion`, `mode`, `target`, `status`, `notForLive`, `profileExclusions`, `items`, `proof`, and `nextAction`), distinguishing supported, bound, and witnessed proof states (`true`, `false`, and `null`), blocking `satisfied` on unbound requested providers, disabled required renewals, absent or unanswered workers, empty stock, or missing/stale/mismatched proof, and emitting single-document JSON output with deterministic exit codes (`0` satisfied, `1` unsatisfied, `2` unknown).

Migration: all new fields on `AppVerificationReport` and `AppVerificationFinding` are additive. Stores previously reporting `ready` while naming unbound providers, disabled renewals, unanswered workers, or missing/stale/mismatched proof will now report `unsatisfied` or `unknown` until repaired.
