- Add optional server callbacks for a verified US test sale to the native retry job and payment rail. A prepared retry cannot be sent again through the job.

Migration: Leave `saleRetry` and `saleRetryLease` unset for existing installations. The new declaration members are optional. The experimental hooks require matching sale and dispatch migrations, a scoped test card adapter and independent payment and tax evidence. Missing evidence keeps the default manual route.
