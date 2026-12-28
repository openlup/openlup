---
kind: feature
audience: npm
---

- The bank payment adapter rejects repeated transaction and verification fields in form notifications. The normalizer raises a dedicated ambiguity error and the verifier keeps the existing `malformed` refusal class.
- For staging with production signing certificates, use `mode: "test"`, your production certificate trust configuration and `requireVerifiedTestMode: true`. Only notifications with an explicit signed `test_mode=1` qualify. Keep staging receipts separate from live receipts.
- Set `resolveRefundTruth` on the standalone verifier or adapter notification configuration to return a verified reversal, cumulative snapshot or event delta. Bind the provider reference and original money to an authoritative operation. Supply a stable, distinct operation ID per observation. The operation ID becomes part of the event key. Reconcile existing receipts before switching. Return null on ambiguity. Without a resolver the previous full reversal mapping and keys remain.
