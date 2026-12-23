---
kind: fix
audience: npm
---
Subscription package edits now check the deadline again when the buyer confirms.
A confirmation at or after the deadline is refused with
`subscription_edit_window_closed`, even if the preview was opened in time.
Nothing is saved. This applies to `createPostgresPackageEditor` and
`createPostgresSizedEditor`.

The preview now includes the subscription's own edit window. A preview made
before this upgrade, or before that window changed on the subscription, is
refused with `subscription_reprice_quote_not_accepted`. Show a new preview and
ask the buyer to confirm it. Edits that were already completed still return
their original result.

Migration: No database step is required. After upgrading, buyers with an open
preview must preview the change again. If you call these editors directly, handle
both codes. For a closed window, tell the buyer that this renewal can no
longer be edited.
