- Add the packaged `jobs-catalog.json` artifact covering all nine domain background-job builders (`outbox-dispatch`, `subscription-renewal`, `subscription-care`, `checkout-recovery`, `promotion-claim-sweep`, `platform-watchdog`, `platform-job-runs-prune`, `customer-diagnostic-prune`, `email-health-watchdog`) with default schedules, fencing modes, constraints, and 6-fact `policyRefs`.
- Add the experimental read-only `openlup jobs list|show|explain|doctor` CLI subcommands (`@openlup/platform`) for offline catalog discovery, alias lookup, diagnostic explanation, and `--app` composition health inspection.

Migration: No breaking change for existing 1.x `@openlup/platform` consumers or CLI invocations.
