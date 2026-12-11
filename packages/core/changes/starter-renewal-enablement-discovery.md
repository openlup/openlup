- Expose the starter's existing sandbox renewal switch as `renewal.enabled`
  through its owned settings bindings and the starter settings catalogue.
  New and upgraded stores retain their existing renewal default and policy.

Migration: In an upgraded starter, copy the `renewal.enabled` entry from the
matching starter's `owned/settings-host.ts` into the `entries` registry, beside
`renewal.retryBackoffHours`. Apply just the new entry to a customized host and
keep a compatible entry you already own. Verify it through the starter settings catalogue. A missing entry returns
`commerce_setting_unknown`. A non-boolean value fails the settings check.
The binding reads the existing `owned/renewal.config.ts` value. No installed
policy or provider changes are required.
