import { expect, it } from "vitest";
import type { Pool } from "pg";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { installAccountMutationsBeforeForward } from "./customerAccountMutations.fixture.js";
import { later, lifecycleDeclined, lifecycleRows } from "./subscriptionLifecycleClosureFixture.js";
import { call, recordRenewalMethod } from "./subscriptionNativeFixture.js";

const channel = "card_rail";
const manifest = (() => {
  const value = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (value?.schemaVersion !== 3) throw new Error("Expected the complete native catalogue");
  return value;
})();
const forward = manifest.forward.find(unit => unit.file.endsWith("_renewal_payment_settles.sql"))?.file;
if (!forward) throw new Error("Missing the renewal payment forward");

const routine = async (owner: Pool, name: string) => (await owner.query(`SELECT p.prosecdef AS definer,p.proconfig AS settings,p.provolatile AS volatile,
    has_function_privilege('public',p.oid,'EXECUTE') AS anyone,p.proowner::regrole::text AS owner
  FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname=$1`, [name])).rows;
const edited = ["subscription_retry_decision", "payment_order_refund_balance", "subscription_retry_job_candidates",
  "subscription_retry_prepare", "payment_provider_attempt_prepare"];

it.each(["legacy", "bootstrap", "admin-managed"] as const)("upgrades the waiting renewals of an installed %s store without a changed row", async profile => {
  const store = await installAccountMutationsBeforeForward(manifest, forward, profile, "renewal-settles-upgrade");
  try {
    const declined = async () => {
      const f = await lifecycleDeclined(store.owner, { runtime: store.runtime, channel });
      await recordRenewalMethod(store.owner, f, `method-${f.operation}`);
      return f;
    };
    const plain = await declined(), net = await declined(), unknown = await declined();
    await store.owner.query(`UPDATE public.subscription_retry_obligations SET cycle_snapshot=cycle_snapshot||'{"pricingSnapshot":{"pricingMode":"net_fixed"}}'
      WHERE renewal_operation_id=$1`, [net.operation]);
    await store.owner.query("UPDATE public.subscription_retry_obligations SET failure_class='indeterminate' WHERE renewal_operation_id=$1", [unknown.operation]);
    await store.owner.query(`UPDATE public.subscription_retry_receipts SET input=jsonb_set(input,'{failureClass}','"indeterminate"') WHERE kind='failure'
      AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`, [unknown.operation]);
    await store.owner.query("UPDATE public.payment_provider_attempts SET failure_class='indeterminate' WHERE settlement_intent_id=$1", [unknown.original.settlementIntentId]);
    const routes = async () => {
      const found: unknown[] = [];
      for (const { operation } of [plain, net, unknown]) found.push((await store.runtime.query(`SELECT public.subscription_retry_decision(id,now())->>'route' AS route
        FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1`, [operation])).rows[0].route);
      return found;
    };
    const attributes = async () => await Promise.all(edited.map(name => routine(store.owner, name)));
    expect(await routes()).toEqual(["retry", "manual", "customer"]);
    const rows = await lifecycleRows(store.owner), before = await attributes();

    expect((await store.runner.apply()).applied[0]).toBe(forward);
    expect((await store.runner.apply()).applied).toEqual([]);

    expect(await lifecycleRows(store.owner)).toEqual(rows);
    expect(await attributes()).toEqual(before);
    expect(await routes()).toEqual(["retry", "manual", "customer"]);
    const actions = ["renewal_sale_retry", "renewal_sale_binding", "renewal_sale_retry_state",
      "renewal_sale_dispatch", "renewal_sale_capture", "subscription_retry_at_marker"];
    for (const name of actions) {
      expect(await routine(store.owner, name)).toEqual([expect.objectContaining({
        definer: true, anyone: false, settings: ["search_path=pg_catalog, pg_temp"],
      })]);
    }
    // The legacy installation uses the owner for both connections.
    const ownerLogin = profile === "legacy";
    expect(store.runtime === store.owner).toBe(ownerLogin);
    const grants = await store.runtime.query(`SELECT proname, has_function_privilege(current_user,p.oid,'EXECUTE') AS allowed
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname=ANY($1) ORDER BY proname`, [actions]);
    expect(grants.rows).toEqual([
      { proname: "renewal_sale_binding", allowed: ownerLogin },
      { proname: "renewal_sale_capture", allowed: true },
      { proname: "renewal_sale_dispatch", allowed: true },
      { proname: "renewal_sale_retry", allowed: true },
      { proname: "renewal_sale_retry_state", allowed: ownerLogin },
      { proname: "subscription_retry_at_marker", allowed: ownerLogin },
    ]);
    const result = await store.runtime.query(`SELECT public.renewal_sale_retry(settlement_intent_id,'read','{}') AS stored,
      public.renewal_sale_retry(settlement_intent_id,'enroll','{}') AS late,
      public.renewal_sale_retry(settlement_intent_id,'claim','{}') AS claim
      FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1`, [net.operation]);
    expect(result.rows).toEqual([{ stored: null, late: null, claim: null }]);
    // Every refusal from before the upgrade can still turn out to be paid, so the store asks about each one.
    expect((await store.runtime.query("SELECT operation_id,phase FROM public.subscription_renewal_payments_due($1,$2,10) ORDER BY 1", [later(2), channel])).rows)
      .toEqual([plain, net, unknown].map(({ operation }) => ({ operation_id: operation, phase: "refused" })).sort((a, b) => a.operation_id < b.operation_id ? -1 : 1));
    for (const name of ["subscription_renewal_payments_due", "subscription_renewal_payment_attach"])
      expect(await routine(store.owner, name)).toEqual([expect.objectContaining({ definer: true, anyone: false, settings: ["search_path=pg_catalog, pg_temp"] })]);
    await expect(call(store.runtime, "subscription_renewal_payment_attach", [plain.operation, "another_rail", "synthetic"])).rejects.toThrow("subscription_renewal_payment_closed");
    expect(await lifecycleRows(store.owner)).toEqual(rows);
  } finally { await store.close(); }
}, postgresSetupTimeoutMs + postgresTeardownTimeoutMs + 60_000);
