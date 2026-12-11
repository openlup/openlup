import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** Same actor/key namespace as the native edit, lifecycle and save-offer SQL writers. */
export function lockSubscriptionCommandKey(db: SubscriptionQueryExecutor, actorId: string, key: string) {
  return db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::text,0))", [actorId, key]);
}
