---
kind: fix
audience: starter
---

Report `state: "skipped"`, `reason: "not_configured"`, and exit `0` with `OPENLUP_JOBS_NOT_MOUNTED` from `openlup jobs doctor --app <module> --json` when `createJobsInput()` throws `starter_store_jobs_not_mounted` on an extracted store with no `storeJobs` mount.
