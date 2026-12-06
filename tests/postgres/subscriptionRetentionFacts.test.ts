import { readFileSync } from "node:fs";
import { Client } from "pg";
import { expect, it } from "vitest";
import { parseAccountRetentionFacts } from "@openlup/platform/subscriptions/retention";
import { readManagedMigrationChain, replaySql } from "../../scripts/public-ci-pgtap.mjs";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";

it("parses a managed retention RPC row as returned by PostgreSQL", async () => {
  const container = await runManagedCompatPostgres({
    name: `retention-facts-managed-${process.pid}`, password: "synthetic-retention-facts",
  });
  const db = new Client({ connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:") });
  try {
    await db.connect();
    const migrations = readManagedMigrationChain(process.cwd()).map(({ name, contents }) => ({
      name, contents: contents.replace(/^\\(?:un)?restrict [A-Za-z0-9]+\r?$/gmu, ""),
    }));
    await db.query(replaySql({
      adapter: "", // runManagedCompatPostgres has already applied the adapter.
      prereqs: readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"),
      migrations,
    }));
    const clientId = "b5a10000-0000-4000-8000-000000000001";
    const subscriptionId = "b5a20000-0000-4000-8000-000000000001";
    await db.query("INSERT INTO public.clients (id, email) VALUES ($1, 'account-retention@example.invalid')", [clientId]);
    await db.query(`
      INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, status, next_cycle_at)
      VALUES ($1, $2, 28, 'USD', 'active', '2030-02-05Z')
    `, [subscriptionId, clientId]);
    await db.query(`
      INSERT INTO public.subscription_events (subscription_id, event_type, occurred_at, actor_kind)
      VALUES ($1, 'subscription.customer_self_service.skip_next_cycle', '2030-01-29Z', 'customer'),
             ($1, 'subscription.customer_self_service.slide_next_cycle', '2030-01-30Z', 'customer')
    `, [subscriptionId]);
    await db.query("SET ROLE service_role");
    const { rows } = await db.query(
      "SELECT * FROM public.customer_self_service_account_retention($1, $2, '2030-01-31T00:00:00.123456Z')",
      [clientId, [subscriptionId]],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      subscription_id: subscriptionId,
      retention: { nudges: { onSkip: true, onReschedule: true } },
      pause_resume_preview: {
        "2_weeks": { resumesAt: "2030-02-14T00:00:00.123456+00:00", nextCycleAt: "2030-02-19T00:00:00+00:00" },
        "1_month": { resumesAt: "2030-02-28T00:00:00.123456+00:00", nextCycleAt: "2030-03-05T00:00:00+00:00" },
        "2_months": { resumesAt: "2030-04-02T00:00:00.123456+00:00", nextCycleAt: "2030-04-07T00:00:00+00:00" },
      },
    });
    expect(parseAccountRetentionFacts(rows[0])).toEqual({ ok: true, value: rows[0] });

    const cases = [
      {
        name: "year 10000 from p_now",
        now: "9999-12-31T00:00:00.123456Z", next: "2030-02-05Z", zone: "UTC",
        resumesAt: "10000-01-14T00:00:00.123456+00:00", nextCycleAt: "10000-01-14T00:00:00.123456+00:00",
      },
      {
        name: "year 10000 from next_cycle_at",
        now: "2030-01-31Z", next: "10000-01-01 00:00:00+00", zone: "UTC",
        resumesAt: "2030-02-14T00:00:00+00:00", nextCycleAt: "10000-01-15T00:00:00+00:00",
      },
      {
        name: "Paris local mean time and trimmed fractions",
        now: "1900-01-31T00:00:00.123456Z", next: "1900-02-05T00:00:00.120000Z", zone: "Europe/Paris",
        resumesAt: "1900-02-14T00:09:21.123456+00:09:21", nextCycleAt: "1900-02-19T00:09:21.12+00:09:21",
      },
      {
        name: "1 BC leap year",
        now: "0001-01-31 00:00:00+00 BC", next: "0001-02-15 00:00:00+00 BC", zone: "UTC",
        resumesAt: "0001-02-14T00:00:00+00:00 BC", nextCycleAt: "0001-02-29T00:00:00+00:00 BC",
      },
      {
        name: "positive infinity next cycle",
        now: "2030-01-31Z", next: "infinity", zone: "UTC",
        resumesAt: "2030-02-14T00:00:00+00:00", nextCycleAt: "infinity",
      },
      {
        name: "three-digit POSIX daylight offset",
        now: "2030-06-01Z", next: "2030-06-05Z", zone: "XST-167:59:60XDT,M3.2.0,M11.1.0",
        resumesAt: "2030-06-22T01:00:00+169:00", nextCycleAt: "2030-06-26T01:00:00+169:00",
      },
      {
        name: "negative infinity during an indefinite pause",
        now: "-infinity", next: "2030-02-05Z", zone: "UTC", paused: true,
        resumesAt: "-infinity", nextCycleAt: "-infinity",
      },
    ];
    for (const { name, now, next, zone, paused, resumesAt, nextCycleAt } of cases) {
      await db.query("BEGIN");
      try {
        await db.query("RESET ROLE");
        await db.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        await db.query("UPDATE public.subscriptions SET next_cycle_at = $1 WHERE id = $2", [next, subscriptionId]);
        if (paused) {
          await db.query("UPDATE public.subscriptions SET status = 'paused' WHERE id = $1", [subscriptionId]);
          await db.query(`
            INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, idempotency_key)
            VALUES ($1, 'indefinite', '2030-01-01Z', 'retention-facts-indefinite')
          `, [subscriptionId]);
        }
        await db.query("SET LOCAL ROLE service_role");
        const { rows } = await db.query(
          "SELECT * FROM public.customer_self_service_account_retention($1, $2, $3)",
          [clientId, [subscriptionId], now],
        );
        expect(rows, name).toHaveLength(1);
        expect(rows[0], name).toMatchObject({ pause_resume_preview: { "2_weeks": { resumesAt, nextCycleAt } } });
        expect.soft(parseAccountRetentionFacts(rows[0]), name).toEqual({ ok: true, value: rows[0] });
      } finally {
        await db.query("ROLLBACK");
      }
    }
  } finally {
    try { await db.end(); } finally { await container.remove(); }
  }
}, postgresSetupTimeoutMs);
