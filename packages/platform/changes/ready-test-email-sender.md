---
kind: feature
audience: npm
---
`createTestEmailSender` in the experimental
`@openlup/platform/communications/resend` subpath is a ready test-mode sender.
It reads the existing `OPENLUP_EMAIL_*` settings that you pass in and returns
`{ providerKind, sendTest }` for
`createOwnedTestEmailTransport`. It sends only to the one address in
`OPENLUP_EMAIL_TEST_RECIPIENT`. In test mode a missing or malformed setting
throws `provider_settings_invalid`, which names every wrong setting, its cause
and its fix without showing a value. There is no live mode.
