- Report `tax_transaction_capture_review` when a renewal capture needs reconciliation before tax posting or reversal.
- Hold an enrolled test renewal if the cancellation response supplies incomplete or conflicting renewal metadata, even when both recovery reads agree. Existing clients that omit metadata still need both verified reads.

Migration: Upgrade the starter and payment adapter together before enabling test renewals. Keep the original payment and tax evidence. If you see this reason, verify the captured attempt, installation and tax calculation before resuming tax work. Do not collect again.
