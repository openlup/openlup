---
kind: feature
audience: npm
---
`createManagedSurveyResponseSubmit` in `@openlup/platform/marketing/server`
accepts an optional `resolveClientIp`. Pass the address that your host trusts,
or `null` when it is unknown, so that the rate limit and the stored response do
not depend on a request header. Without it, the address comes from the request
headers as before.
