import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseError, Pool, type PoolClient } from "pg";
import { expect, it } from "vitest";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { actorId, documentRow, fixture, graph, hash, insertGraph, installPublicationActors, json, sealedState, stageProductRows, transaction } from "./catalogPublicationFixture.js";
import { installAccountMutations, type AccountMutationsStore, type AccountProfile } from "./customerAccountMutations.fixture.js";
import {
  activation, actorClaims, apply, applyV2, assertDormant, assessment, basisGate, before,
  capturePriceRefusal, catalogPath, coreModesForward, current, decision, dormant,
  executeGrantForward, insertSubscriptionPolicy, issueInheritedPrice, listForward, lockedV2,
  mutation, pairedGrants, prefix, prepareInheritedPricePublication, preview,
  pricePublicationEffects, prices, privateRoutines, readinessForward, recorder,
  recorderForward, refusal, replaced, routineAttributes, seedStandaloneCorePrice,
  snapshot, standaloneCorePrice, targetVerdict, validator, verifyPrefix, withPriceUpgrade,
} from "./catalogPricePublicationV2Pgtap.fixture.js";

it.each(["legacy", "admin-managed", "bootstrap"] as const)("preserves the released path across the installed %s upgrade", async profile => {
  const preGrant = prefix(executeGrantForward);
  await withPlatformCatalog(preGrant, afterRoot => withPlatformCatalog(before(), async root => {
    const fresh = await installAccountMutations(profile, true, "price-basis-pregrant-fresh", afterRoot);
    try {
      await verifyPrefix(preGrant, afterRoot, fresh);
    } finally { await fresh.close(); }
    const store = await installAccountMutations(profile, true, "price-basis-upgrade", root, afterRoot);
    try {
      if (profile === "admin-managed") await store.owner.query("CREATE ROLE openlup_catalog_publication LOGIN NOINHERIT");
      await installPublicationActors(store.owner);
      const released = await dormant(store);
      expect(released).toBe(refusal);
      const original = await routineAttributes(store.owner, replaced);
      expect(original).toHaveLength(replaced.length);
      const expected = preGrant.forward.map(unit => unit.file).filter(path => recorderForward.test(path));
      expect(expected).toHaveLength(1);
      expect((await store.runner.apply()).applied.slice(0, expected.length)).toEqual(expected);
      expect(await routineAttributes(store.owner, replaced)).toEqual(original);
      expect(await dormant(store)).toBe(released);
      if (profile === "legacy") {
        // The legacy inventory includes cluster roles. Verify the exact grant
        // again with the sibling role after the runner has checked the inventory.
        await store.owner.query("CREATE ROLE openlup_catalog_publication LOGIN NOINHERIT");
        const columnGrant = current().forward.find(unit => listForward.test(unit.file))!;
        await store.owner.query(readFileSync(columnGrant.file, "utf8"));
      }
      await assertDormant(store);
    } finally { await store.close(); }
  }));
}, postgresSetupTimeoutMs);

it("preserves raw verdict, gross preview and readiness, and v1 replay bytes across the core SKU upgrade", async () => {
  await withPriceUpgrade("bootstrap", coreModesForward, "populated-core-price-upgrade", async (store, _fresh, upgrade) => {
    const { owner, runtime, installation } = store;
    const password = randomUUID();
    const publicationUrl = new URL(owner.options.connectionString!);
    publicationUrl.username = "openlup_catalog_publication";
    publicationUrl.password = password;
    const publisher = new Pool({ connectionString: publicationUrl.href });
    const { rows: [{ rolpassword: priorPassword }] } = await owner.query<{ rolpassword: string | null }>(
      "SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname='openlup_catalog_publication'");
    let passwordChanged = false;
    try {
      if (installation.generation !== "qualified-v2") throw new Error("Expected the qualified runtime login");
      expect((await runtime.query("SELECT session_user AS login")).rows).toEqual([{ login: installation.runtimeLogin }]);
      await owner.query(`ALTER ROLE openlup_catalog_publication PASSWORD '${password}'`);
      passwordChanged = true;
      expect((await publisher.query("SELECT session_user AS login")).rows).toEqual([{ login: "openlup_catalog_publication" }]);
      await installPublicationActors(owner);
      const claims = JSON.stringify({ sub: actorId, role: "authenticated" });
      const recordSql = "SELECT public.catalog_publication_record_command($1) AS bytes";
      const issueV1 = () => transaction(owner, async db => {
        const draft = await graph(db, fixture());
        const command = { schemaVersion: 2, action: "publish", productId: draft.productId, commandKey: draft.commandKey,
          candidateRef: draft.candidateRef, candidateDigest: draft.candidateDigest, expectedHead: null, changes: [] };
        const fingerprint = hash(json([command, actorId]));
        await documentRow(db, { ...draft, fingerprint });
        await db.query("UPDATE public.catalog_products SET publication_facts=$2,variant_axes=$3,attribute_values=$4 WHERE id=$1",
          [draft.productId, draft.product, draft.product.axes, draft.product.attributes]);
        await db.query(`UPDATE public.catalog_skus SET publication_facts=$2,option_values=$2::jsonb->'options',
          sellable_standalone=false,sellable_in_subscription=false,attribute_values=$2::jsonb->'attributes',net_content_dimension='mass',net_content_unit='openlup:g',
          net_content_unscaled=100,net_content_scale=0 WHERE id=$1`, [draft.skuId, draft.facts]);
        const seal = sealedState(draft.product, [{ skuId: draft.skuId, digest: hash(json(draft.facts)) }]);
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        await db.query(recordSql, [{ ...draft.decision, postStateText: seal, postStateDigest: hash(seal) }]);
        await db.query("RESET SESSION AUTHORIZATION");
        const { rows: [{ id: approvalId }] } = await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1",
          [draft.productId]);
        const packet = { ...command, fingerprint, approvalId, product: draft.product, skus: [draft.facts] };
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        const { rows: [{ bytes }] } = await db.query(recordSql, [packet]);
        return { issue: draft, publish: packet, originalPublication: Buffer.from(bytes, "utf8") };
      });
      const { issue, publish, originalPublication } = await issueV1();
      const keys = [issue.productId, issue.commandKey];
      const savedPublication = async () => (await owner.query(`SELECT result FROM public.catalog_operator_receipts
        WHERE scope_id=$1 AND command_key=$2 AND kind='publish'`, keys)).rows.map(row => Buffer.from(row.result, "utf8"));
      expect(await savedPublication()).toEqual([originalPublication]);
      const replayPublication = () => transaction(publisher, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        const { rows: [{ bytes }] } = await db.query(recordSql, [publish]);
        return Buffer.from(bytes, "utf8");
      });
      await owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
        ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
      await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
      const priceListId = randomUUID(), commandKey = randomUUID();
      await owner.query(`INSERT INTO public.price_lists(id,name,region_code,currency,valid_from)
        VALUES($1,'Gross upgrade list','ZZ','XXX',clock_timestamp()-interval '1 hour')`, [priceListId]);
      const priceCommand = { schemaVersion: 1, commandKey, variantId: issue.skuId, priceListId,
        mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1200, expected: { entryId: null, unitPriceMinor: null } };
      const price = json(priceCommand);
      const rawPrice = () => transaction(runtime, async db => {
        await db.query("SET LOCAL ROLE authenticated");
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actorId, role: "authenticated" })]);
        const { rows: [result] } = await db.query("SELECT public.catalog_price_setup_apply($1,$2)::text AS bytes", [price, hash(price)]);
        return Buffer.from(result.bytes, "utf8");
      });
      const committedPrice = await rawPrice();
      expect(JSON.parse(committedPrice.toString("utf8"))).toHaveProperty("outcome", "committed");
      expect((await owner.query(`SELECT status,response_payload::text AS bytes FROM public.catalog_price_setup_receipts
        WHERE scope='catalog.price_setup.base' AND idempotency_key=$1`, [commandKey])).rows)
        .toEqual([{ status: "completed", bytes: committedPrice.toString("utf8") }]);
      const originalPriceReplay = await rawPrice();
      expect(JSON.parse(originalPriceReplay.toString("utf8"))).toHaveProperty("outcome", "replayed");

      const { rows: [{ at }] } = await owner.query("SELECT clock_timestamp()::text AS at");
      const baseTarget = { skuId: issue.skuId, requiredModes: ["one_time"] };
      const proposal = { ...baseTarget, operation: { priceListId, expectedListAmountBasis: "tax_inclusive", amountKind: "gross" } };
      const verdictTargets = [
        baseTarget,
        { ...baseTarget, requiredModes: ["one_time", "subscription"] },
        { ...baseTarget, skuId: randomUUID() },
        { ...proposal, operation: { ...proposal.operation, priceListId: randomUUID() } },
        { ...proposal, operation: { ...proposal.operation, amountKind: "net" } },
        proposal,
        { ...baseTarget, observeReplay: "unused by the landed array contract" },
      ];
      const arrayVerdicts = () => transaction(owner, async db => {
        const query = "SELECT public.catalog_publication_target_price_verdict($1,$2)::text AS bytes";
        const active = await db.query(query, [json(verdictTargets), at]);
        const observed = await db.query(query, [{ targets: verdictTargets }, at]);
        const missing = await db.query(query, [json(verdictTargets), "1900-01-01T00:00:00Z"]);
        await db.query("SAVEPOINT exclusive_price_list");
        await db.query("UPDATE public.price_lists SET amount_basis='tax_exclusive' WHERE id=$1", [priceListId]);
        const exclusive = await db.query(query, [json(verdictTargets), at]);
        await db.query("ROLLBACK TO SAVEPOINT exclusive_price_list");
        return [active, missing, exclusive, observed].map(result => Buffer.from(result.rows[0].bytes, "utf8"));
      });
      const originalVerdicts = await arrayVerdicts();
      expect(JSON.parse(originalVerdicts[0]!.toString()).targets.map((target: { reason: string | null }) => target.reason)).toEqual([
        null, "catalog_publication_sku_price_not_ready", "catalog_publication_sku_price_not_ready",
        "price_list_not_active", "catalog_price_setup_basis_mismatch", "expected_state_mismatch", null,
      ]);
      expect(JSON.parse(originalVerdicts[1]!.toString())).toEqual({ reason: "active_price_list_not_found" });
      expect(JSON.parse(originalVerdicts[2]!.toString()).targets[0].reason).toBe("base_price_amount_kind_invalid");

      const grossPackets = async () => {
        const preview = await transaction(runtime, async db => {
          await db.query("SET LOCAL ROLE authenticated");
          await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
          return db.query(`SELECT public.catalog_price_setup_preview($1,$2,p.amount)::text AS bytes
            FROM unnest(ARRAY[NULL,1500,0]::int[]) WITH ORDINALITY p(amount,n) ORDER BY n`, [issue.skuId, priceListId]);
        });
        const readiness = await owner.query(`SELECT public.catalog_publication_price_reasons(ARRAY[$1::uuid],$2)::text AS bytes,
          public.catalog_publication_readiness_snapshot(ARRAY[$3::text],repeat('0',64),$2)::text AS refusal`, [issue.skuId, at, issue.facts.code]);
        return [...preview.rows.map(row => row.bytes), readiness.rows[0].bytes, readiness.rows[0].refusal];
      };
      const gross = await grossPackets();
      const decisionPackets = async () => {
        const operation = { ...priceCommand, schemaVersion: 2, commandKey: "compatibility-price-edit",
          expectedListAmountBasis: "tax_inclusive", expected: { entryId: JSON.parse(committedPrice.toString()).receipt.current.entryId,
            unitPriceMinor: 1200, amountKind: "gross" } };
        const context = { priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null };
        const query = "SELECT public.catalog_publication_decide_prices_v2($1,$2,$3,$4,$5,$6)::text AS bytes";
        const bytes: string[] = [];
        for (const [status, addon, standalone, subscription] of [
          ["draft", false, true, false], ["active", true, true, false],
          ["active", false, false, false], ["active", false, true, true],
        ] as const) {
          const facts = { product: { id: issue.productId, schemaVersion: 3, lifecycleState: "active" }, skus: [
            { id: issue.skuId, status, lifecycleState: status, isAddon: addon, sellableStandalone: standalone, sellableInSubscription: subscription },
          ] };
          const sku = { status, is_addon: addon, sellable_standalone: standalone, sellable_in_subscription: subscription };
          const operations = json([{ productId: issue.productId, skuId: issue.skuId, operation }]);
          for (const args of [
            [null, null, null, null, { lane: "immediate", operation, sku }, at],
            [facts, facts, operations, context, { lane: "issuance", actor: actorId }, null],
            [facts, facts, operations, context, { lane: "assessment", actor: actorId }, at],
          ]) bytes.push((await owner.query(query, args)).rows[0].bytes);
        }
        return bytes;
      };
      const decisions = await decisionPackets();
      const priceReceiptBytes = () => owner.query("SELECT response_payload::text AS bytes FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1", [commandKey]);
      expect((await priceReceiptBytes()).rows).toEqual([{ bytes: committedPrice.toString() }]);
      await owner.query("UPDATE public.catalog_skus SET title='Live drift' WHERE id=$1", [issue.skuId]);
      expect(await replayPublication()).toEqual(originalPublication);
      expect(await rawPrice()).toEqual(originalPriceReplay);
      await upgrade();
      expect(await grossPackets()).toEqual(gross);
      expect(await decisionPackets()).toEqual(decisions);
      expect((await priceReceiptBytes()).rows).toEqual([{ bytes: committedPrice.toString() }]);
      const fresh = await issueV1();
      expect(JSON.parse(fresh.originalPublication.toString("utf8"))).toMatchObject({ productId: fresh.issue.productId, head: { revision: 1 } });
      // The qualified recorder's basis gate refuses v2 before these private calls.
      const context = { priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null };
      const operation = { ...priceCommand, schemaVersion: 2, commandKey: randomUUID(), variantId: fresh.issue.skuId,
        expectedListAmountBasis: context.amountBasis, expected: { ...priceCommand.expected, amountKind: null } };
      const canonicalCommand = json(operation);
      const claim = { outcome: "claimed", canonicalCommand, fingerprint: hash(canonicalCommand) };
      const evidence = { lane: "issuance", actor: actorId, issueId: fresh.issue.issueId,
        plan: [{ skuId: operation.variantId, priceListId, operation, needsFresh: false, requiredModes: [operation.mode] }],
        claims: { [operation.commandKey]: claim } };
      for (const [routine, query, args] of [
        ["catalog_publication_decide_prices_v2", "SELECT public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,$1,$2,NULL)", [context, evidence]],
        ["catalog_price_setup_mutate_claimed", "SELECT public.catalog_price_setup_mutate_claimed($1,clock_timestamp(),$2)", [claim, { previous: null, publicationId: evidence.issueId }]],
      ] as const) await expect(transaction(publisher, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [claims]);
        await db.query(query, [...args]);
      })).rejects.toMatchObject({ code: "42501", message: `permission denied for function ${routine}` });
      expect(await arrayVerdicts()).toEqual(originalVerdicts);
      await owner.query("UPDATE public.price_lists SET amount_basis='tax_exclusive' WHERE id=$1", [priceListId]);
      expect(await rawPrice()).toEqual(originalPriceReplay);
      expect(await replayPublication()).toEqual(originalPublication);
      expect(await savedPublication()).toEqual([originalPublication]);
      expect((await owner.query("SELECT count(*)::int AS effects FROM public.outbox_events WHERE aggregate_id=$1", [issue.productId])).rows)
        .toEqual([{ effects: 1 }]);
      for (const [routine, query] of [
        ["catalog_publication_assess_prices_v2", "SELECT public.catalog_publication_assess_prices_v2(NULL)"],
        ["catalog_publication_lock_effective_base_price_v2", "SELECT * FROM public.catalog_publication_lock_effective_base_price_v2(NULL,NULL,NULL)"],
      ]) await expect(publisher.query(query!)).rejects.toMatchObject({ code: "42501", message: `permission denied for function ${routine}` });
      expect((await owner.query("SELECT count(*)::int AS prices FROM public.price_entries WHERE variant_id=$1", [issue.skuId])).rows)
        .toEqual([{ prices: 1 }]);
    } finally {
      try {
        await publisher.end();
      } finally {
        if (passwordChanged) {
          await owner.query(priorPassword === null
            ? "ALTER ROLE openlup_catalog_publication PASSWORD NULL"
            : `ALTER ROLE openlup_catalog_publication PASSWORD '${priorPassword.replaceAll("'", "''")}'`);
        }
      }
    }
  });
}, postgresSetupTimeoutMs);

it("denies direct calls to the dormant locked price reader on a fresh qualified-v2 install", async () => {
  const preGrant = prefix(executeGrantForward);
  await withPlatformCatalog(preGrant, async root => {
    const store = await installAccountMutations("bootstrap", true, "price-basis-fresh", root);
    try {
      await verifyPrefix(preGrant, root, store);
      await installPublicationActors(store.owner);
      await assertDormant(store);
      await store.owner.query(`GRANT EXECUTE ON FUNCTION ${applyV2} TO openlup_catalog_publication`);
      expect(await dormant(store)).toBe(refusal);
      for (const [pool, role] of [[store.runtime, "SET LOCAL ROLE authenticated"],
        [store.owner, "SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication"],
        [store.owner, "SET LOCAL ROLE service_role"]] as const) {
        await expect(transaction(pool, async db => {
          await db.query(role);
          await db.query("SELECT * FROM public.catalog_publication_lock_effective_base_price_v2(NULL,NULL,NULL)");
        })).rejects.toMatchObject({ code: "42501", message: "permission denied for function catalog_publication_lock_effective_base_price_v2" });
      }
    } finally { await store.close(); }
  });
}, postgresSetupTimeoutMs);


it("keeps a standalone core SKU ready at a later instant after an advisory wait", async () => {
  await withPriceUpgrade("bootstrap", coreModesForward, "later-price-readiness", async (prior, candidate) => {
    const subject = standaloneCorePrice();
    const { priceListId, edit, data: { skuId } } = subject;
    const aggregate = "catalog_1490_legacy_1340_invalid";
    const gate = async (db: Pool, replacement: string | null = null) => (await db.query(`SELECT
      public.commerce_offer_policy_v2_readiness() AS readiness, statement_timestamp() >
        (SELECT valid_from FROM public.price_entries WHERE id=$1) AS later`, [replacement])).rows[0];
    const effects = async (db: Pool) => (await db.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id)::text FROM public.price_entries e WHERE variant_id=$1) AS prices,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.idempotency_key)::text FROM public.catalog_price_setup_receipts r
        WHERE metadata->>'variantId'=$1::uuid::text) AS receipts`, [skuId])).rows;
    for (const { owner } of [prior, candidate]) {
      await seedStandaloneCorePrice(owner, subject);
      const { readiness } = await gate(owner);
      expect(readiness.evidence).toMatchObject({ activeCoreSkuCount: 1, priceMismatchCount: 0, subscriptionPricePolicyDerivesBand: true });
      expect(readiness.reasons).not.toContain(aggregate);
    }
    const write = (store: AccountMutationsStore, command: typeof edit, wait = false) => transaction(store.runtime, async db => {
      await db.query("SET LOCAL ROLE authenticated");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
      const bytes = json(command);
      const apply = () => db.query("SELECT public.catalog_price_setup_apply($1,$2) AS result", [bytes, hash(bytes)]);
      if (!wait) return (await apply()).rows[0].result;
      const { rows: [{ pid }] } = await db.query("SELECT pg_backend_pid() AS pid");
      let pending: ReturnType<typeof apply> | undefined;
      await transaction(store.owner, async peer => {
        await peer.query("SELECT public.catalog_price_setup_lock_context($1,$2)", [priceListId, skuId]);
        pending = apply();
        void pending.catch(() => undefined);
        for (let attempt = 0; attempt < 300; attempt++) {
          if ((await peer.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting", [pid])).rows[0].waiting) return;
          await peer.query("SELECT pg_sleep(0.01)");
        }
        throw new Error("The writer did not wait on the price fence");
      });
      return (await pending!).rows[0].result;
    });
    for (const store of [prior, candidate]) {
      const before = await effects(store.owner);
      expect(await write(store, edit)).toEqual({ outcome: "validation_issue", reason: "command_invalid" });
      expect(await effects(store.owner)).toEqual(before);
      await store.owner.query(pairedGrants());
    }
    expect(await write(prior, edit)).toMatchObject({ outcome: "committed" });
    expect((await gate(prior.owner)).readiness.reasons).toContain(aggregate);
    const original = await effects(candidate.owner);
    expect(await write(candidate, edit)).toEqual({ outcome: "validation_issue", reason: "catalog_publication_sku_price_not_ready" });
    expect(await effects(candidate.owner)).toEqual(original);
    const committed = await write(candidate, { ...edit, unitPriceMinor: 120 }, true);
    expect(committed).toMatchObject({ outcome: "committed", receipt: { current: { unitPriceMinor: 120 } } });
    const { readiness, later } = await gate(candidate.owner, committed.receipt.current.entryId);
    expect(later).toBe(true);
    expect(readiness.evidence).toMatchObject({ activeCoreSkuCount: 1, priceMismatchCount: 0 });
    expect(readiness.reasons).not.toContain(aggregate);
  });
}, postgresSetupTimeoutMs);

