- Add a one-time dispatch check and a capture evidence reader for explicitly enrolled test renewals. Ordinary renewals keep their existing behavior.

Migration: Apply the next ordered native migration before mounting a compatible worker. Keep the opt-in off while upgrading. Retain all evidence and reconcile any marked attempts before rollback.
