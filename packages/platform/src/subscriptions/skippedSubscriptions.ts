import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** Return true to leave a subscription for another worker, for example of another store in the same database. */
export type SkipSubscription = (subscriptionId: string) => Promise<boolean>;

/** One query reads at most this many rows, those that are not skipped included. */
export const longestPage = 500;

/** Read a page of at most `limit` rows that are not skipped. Skipped rows keep their place in a queue, so a page without
 * enough others is read again with at least twice the size. The order stays that of the query. */
export async function unskippedPage<T>(limit: number, skip: SkipSubscription | undefined,
  read: (limit: number) => Promise<T[]>, id: (row: T) => unknown): Promise<T[]> {
  if (!skip) return read(limit);
  const known = new Map<string, boolean>();
  for (let page = limit, found = -1; ;) {
    const rows = await read(page), kept: T[] = [];
    for (const row of rows) {
      const key = String(id(row));
      if (!known.has(key)) known.set(key, await skip(key));
      if (!known.get(key)) kept.push(row);
    }
    // A short page is no end: a query can leave out rows that are locked just now.
    if (kept.length >= limit || rows.length === kept.length || rows.length === found || page >= longestPage) return kept.slice(0, limit);
    found = rows.length;
    page = Math.min(Math.max(2 * page, limit + rows.length - kept.length), longestPage);
  }
}

/** Run a claim that passes over locked rows while a second session holds the skipped ones, so they keep their state and
 * their attempts. `due` lists `id` and `subscription_id`; `lock` takes the skipped ids. One such claim runs at a time,
 * because two that hold each other's rows would both find nothing. Behind a full page may be more skipped rows, so the claim
 * then gets no more places than the page has others. Without any it does not run, and the answer is undefined. */
export async function holdSkipped<T>(options: { withSession<R>(work: (db: SubscriptionQueryExecutor) => Promise<R>): Promise<R>;
  skipSubscription?: SkipSubscription }, due: string, lock: string, limit: number, claim: (limit: number) => Promise<T>): Promise<T | undefined> {
  const skip = options.skipSubscription;
  if (!skip) return claim(limit);
  return options.withSession(async db => {
    const skipped: string[] = [], { rows } = await db.query(`${due} LIMIT ${longestPage}`);
    for (const row of rows) {
      if (await skip(String(row.subscription_id))) skipped.push(String(row.id));
    }
    const places = rows.length < longestPage ? limit : Math.min(limit, rows.length - skipped.length);
    if (!places) return undefined;
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('openlup:skipped-subscriptions',0))");
      if (skipped.length) await db.query(lock, [skipped]);
      return await claim(places);
    } finally { await db.query("ROLLBACK"); }
  });
}
