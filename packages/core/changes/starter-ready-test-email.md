---
kind: feature
audience: npm
---
A starter can now send order mail through a ready test sender with one owned
setting and no adapter code. Set `testEmailProvider` in
`owned/email-transport.ts` to the import of a `@openlup/platform/communications/`
entry that exports `createTestEmailSender`. The existing `OPENLUP_EMAIL_*`
settings supply the sender address, the one approved recipient and the key.

A missing sender address or key keeps the codes `invalid_sender` and
`missing_credential`, and queued mail waits. Two codes are new:
`provider_settings_invalid` names a setting that the sender refuses, and
`provider_unavailable` means that the setting loads no ready sender.

An owned file from an earlier release keeps working. Add the setting to it to use
a ready sender. Test mode still reaches only the approved recipient, there is no
live mode, and the sender has not been qualified against a real provider account.
