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
  } finally {
    try { await db.end(); } finally { await container.remove(); }
  }
}, postgresSetupTimeoutMs);
