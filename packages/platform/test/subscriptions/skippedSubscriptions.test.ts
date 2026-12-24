import { expect, it, vi } from "vitest";
import { holdSkipped, unskippedPage } from "../../src/subscriptions/skippedSubscriptions.js";

const queue = (...ids: string[]) => vi.fn(async (limit: number) => ids.slice(0, limit));
const foreign = async (id: string) => id.startsWith("x");
const page = (limit: number, read: ReturnType<typeof queue>, skip: typeof foreign | undefined = foreign) => unskippedPage(limit, skip, read, id => id);

it("reads once and asks nothing without a skip", async () => {
  const read = queue("x1", "a");
  expect(await unskippedPage(1, undefined, read, id => id)).toEqual(["x1"]);
  expect(read.mock.calls).toEqual([[1]]);
});
it("fills the batch behind any number of skipped rows, and never past it", async () => {
  const others = Array.from({ length: 60 }, (_, n) => `x${n}`), own = Array.from({ length: 30 }, (_, n) => `a${n}`);
  expect(await page(25, queue(...others, ...own))).toEqual(own.slice(0, 25));
  expect(await page(25, queue(...own, ...others))).toEqual(own.slice(0, 25));
  expect(await page(25, queue(...others))).toEqual([]);
});
it("asks once for each subscription and stops at 500 rows", async () => {
  const skip = vi.fn(foreign), read = queue(...Array.from({ length: 500 }, () => "x"), "a");
  expect(await page(25, read, skip)).toEqual([]);
  expect(skip).toHaveBeenCalledTimes(1);
  expect(read.mock.calls.map(([limit]) => limit)).toEqual([25, 50, 100, 200, 400, 500]);
});
it("reads on after a short page, because a query can leave out locked rows", async () => {
  const read = vi.fn(async (limit: number) => limit === 2 ? ["x1"] : ["x1", "a"]);
  expect(await page(2, read)).toEqual(["a"]);
});
it("holds the skipped rows until the claim ends, also when it fails", async () => {
  const said: string[] = [], db = { async query(text: string, values?: unknown[]) {
    said.push(values ? `${text} ${JSON.stringify(values)}` : text);
    return { rows: text.startsWith("due") ? [{ id: "1", subscription_id: "x" }, { id: "2", subscription_id: "a" }] : [] };
  } };
  const options = { withSession: <T>(work: (session: typeof db) => Promise<T>) => work(db), skipSubscription: foreign };
  await expect(holdSkipped(options, "due", "lock", 7, async () => { said.push("claim"); throw new Error("fixture"); })).rejects.toThrow("fixture");
  const turn = "SELECT pg_advisory_xact_lock(hashtextextended('openlup:skipped-subscriptions',0))";
  expect(said).toEqual(["due LIMIT 500", "BEGIN ISOLATION LEVEL READ COMMITTED", turn, 'lock [["1"]]', "claim", "ROLLBACK"]);
  // Another claim can hold these rows as its skipped ones, so this one waits for its turn too.
  said.length = 0;
  await holdSkipped({ ...options, skipSubscription: async () => false }, "due", "lock", 7, async () => said.push("claim"));
  expect(said).toEqual(["due LIMIT 500", "BEGIN ISOLATION LEVEL READ COMMITTED", turn, "claim", "ROLLBACK"]);
});
it("gives a claim behind a full page no more places than the page has others", async () => {
  const places = async (rows: number, own: number) => {
    const db = { query: async (text: string) => ({ rows: text.startsWith("due") ? Array.from({ length: rows }, (_, n) => ({ id: n, subscription_id: n < own ? "a" : "x" })) : [] }) };
    return holdSkipped({ withSession: work => work(db), skipSubscription: foreign }, "due", "lock", 2, async limit => limit);
  };
  expect([await places(499, 0), await places(500, 1), await places(500, 9), await places(500, 0)]).toEqual([2, 1, 2, undefined]);
});
