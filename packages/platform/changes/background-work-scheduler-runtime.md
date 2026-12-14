---
kind: feature
---

- Add `@experimental` `createDeclarativeHttpScheduler`, `createPollingWorker`, `ScheduledJobFencing` (`"outer_lease"` / `"self_fenced"` enforcement), `{ preserveOutcome: true }` on `scheduledJobsFromContribution`, `SCHEDULER_CAPABILITIES` / `resolveSchedulerCapability` in `@openlup/platform/kernel`, extended `createScheduledJobHttpEntry` options (`resolveInvocation`, `timeoutMs`, `backstop.readState`), and `createManagedJobRunV3Calls` / `{ protocol: "v2" | "v3" }` in `@openlup/platform/job-ledger`, while defaulting `createNodeHost` scheduler timezone to `"UTC"`.
- Preserve 100% SemVer 1.x behavior and signatures for `createVercelScheduler`, `authorizeCron`, `PLATFORM_BUNDLE_DESCRIPTORS`, `scheduledJobsFromContribution` (default 1-arg form), `createManagedJobRunCalls().finishJobRunV3` (`Promise<void>`), and default `createSupabasePlatformJobRunLedger` calls.

Migration: None; additive TypeScript runtime and port capabilities using existing v2/v3 job-run ledger RPCs.
