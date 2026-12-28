---
kind: feature
audience: npm
---

Add optional `policyAuthority?: "repo" | "database"` to `SettingsAppBindings` (`@openlup/platform/operations/server`) so `openlup settings apply` refuses live database writes before connecting when an application declares repository policy authority (`policyAuthority: "repo"`).
