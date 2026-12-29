- Expose `receivedCondition` in `public.commerce_return_contents(uuid)` so runtime connections can read the recorded receipt condition without direct table `SELECT` access on `public.commerce_return_receipts`.

Migration: Apply the next ordered native migration (`20261227140018_return_contents_received_condition.sql`) to replace `public.commerce_return_contents(uuid)` in place with the additive `receivedCondition` field while preserving its `lines`, `receivedAt`, `SECURITY DEFINER`, pinned search path, and execute grants.
