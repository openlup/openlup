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
  mutation, pairedGrants, policyFixtures, prefix, prepareInheritedPricePublication, preview,
  pricePublicationEffects, prices, privateRoutines, readinessForward, recorder,
  recorderForward, refusal, replaced, routineAttributes, seedStandaloneCorePrice,
  snapshot, standaloneCorePrice, subscriptionRows, targetVerdict, validator, verifyPrefix,
  withPriceUpgrade, type SubscriptionEntry,
} from "./catalogPricePublicationV2Pgtap.fixture.js";

it("keeps released price and readiness responses byte-identical with the paired grants closed", async () => {
  await withPriceUpgrade("bootstrap", coreModesForward, "shipped-core-price", async (store, _fresh, upgrade) => {
    const { owner, runtime, installation } = store;
    if (installation.generation !== "qualified-v2") throw new Error("Expected the qualified runtime login");
    const subject = standaloneCorePrice();
    const { priceListId, data: { skuId }, edit } = subject;
    const publication = await seedStandaloneCorePrice(owner, subject);
    const password = randomUUID(), url = new URL(owner.options.connectionString!);
    url.username = "openlup_catalog_publication";
    url.password = password;
    const { rows: [{ rolpassword: priorPassword }] } = await owner.query<{ rolpassword: string | null }>(
      "SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname='openlup_catalog_publication'");
    const publisher = new Pool({ connectionString: url.href });
    let passwordChanged = false;
    try {
      await owner.query(`ALTER ROLE openlup_catalog_publication PASSWORD '${password}'`);
      passwordChanged = true;
      const v1 = json({ schemaVersion: 1, commandKey: "released-core-price", variantId: skuId, priceListId, mode: "one_time",
        minQty: 1, amountKind: "gross", unitPriceMinor: 160, expected: { entryId: edit.expected.entryId, unitPriceMinor: 150 } });
      const applySql = "SELECT public.catalog_price_setup_apply($1,$2)::text AS bytes";
      const applyFreshV1 = (command: string) => transaction(runtime, async db => {
        await db.query("SET LOCAL ROLE authenticated");
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
        return JSON.parse((await db.query<{ bytes: string }>(applySql, [command, hash(command)])).rows[0]!.bytes);
      });
      const committed = await applyFreshV1(v1);
      expect(committed).toMatchObject({ outcome: "committed", receipt: { current: { unitPriceMinor: 160 } } });
      const operation = { ...edit, expected: { ...edit.expected, entryId: committed.receipt.current.entryId, unitPriceMinor: 160 } };
      const v2 = json(operation);
      const { rows: [sku] } = await owner.query(`SELECT status,is_addon,sellable_standalone,sellable_in_subscription
        FROM public.catalog_skus WHERE id=$1`, [skuId]);
      expect(sku).toEqual({ status: "active", is_addon: false, sellable_standalone: true, sellable_in_subscription: false });
      const evidence = { lane: "immediate", operation, sku };
      const targets = json([{ skuId, requiredModes: ["one_time"], operation,
        skuFacts: { status: "active", isAddon: false, sellableStandalone: true, sellableInSubscription: false } }]);
      const { rows: [{ digest }] } = await owner.query("SELECT public.catalog_publication_read_head()->>'headDigest' AS digest");
      expect(digest).toMatch(/^[a-f0-9]{64}$/u);
      const denied = async (db: PoolClient, sql: string, args: readonly unknown[]) => {
        await db.query("SAVEPOINT unavailable_price");
        await expect(db.query(sql, [...args]), sql).rejects.toMatchObject({ code: "42501", routine: "aclcheck_error" });
        await db.query("ROLLBACK TO SAVEPOINT unavailable_price; RELEASE SAVEPOINT unavailable_price");
      };
      const privateCalls = [
        ["SELECT public.catalog_price_setup_apply_v2($1,$2,NULL)", [v2, hash(v2)]],
        ["SELECT * FROM public.catalog_publication_lock_effective_base_price_v2($1,$2,$3)", [skuId, priceListId, publication.publish.approvalId]],
        ["SELECT public.catalog_publication_assess_prices_v2(NULL)", []],
        ["SELECT public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,NULL,$1,statement_timestamp())", [evidence]],
        ["SELECT public.catalog_publication_target_price_verdict($1,statement_timestamp())", [targets]],
        ["SELECT public.catalog_price_setup_mutate_claimed(NULL,NULL,NULL)", []],
        ["SELECT public.catalog_publication_price_operations_v2(NULL)", []],
        ["SELECT public.catalog_publication_price_revision_facts_v2(NULL,NULL)", []],
        ["SELECT public.catalog_publication_price_tax_class_v2(NULL,NULL,false)", []],
        ["SELECT public.catalog_publication_lock_price_plan_v2(NULL,NULL,NULL)", []],
        ["SELECT public.catalog_publication_price_receipt_facts_v2(NULL,NULL,NULL,NULL,NULL)", []],
      ] as const;
      const probe = async () => {
        const responses: Record<string, string> = {};
        for (const role of ["openlup_catalog_publication", installation.runtimeLogin, "authenticated", "service_role"]) {
          const publicationLogin = role === "openlup_catalog_publication";
          const browser = role === "authenticated";
          const service = role === "service_role" || role === installation.runtimeLogin;
          await transaction(publicationLogin ? publisher : runtime, async db => {
            if (browser) await db.query("SET LOCAL ROLE authenticated");
            if (role === "service_role") await db.query("SET LOCAL ROLE service_role");
            expect((await db.query("SELECT session_user AS login,current_user AS role")).rows)
              .toEqual([{ login: publicationLogin ? role : installation.runtimeLogin, role }]);
            await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
            for (const [sql, args] of privateCalls) await denied(db, sql, args);
            for (const [label, allowed, sql, args, shape] of [
              ["v1 price replay", browser || publicationLogin, applySql, [v1, hash(v1)], { outcome: "replayed" }],
              ["v2 dispatch", browser || publicationLogin, applySql, [v2, hash(v2)], JSON.parse(refusal)],
              ["preview", browser, "SELECT public.catalog_price_setup_preview($1,$2,NULL)::text AS bytes", [skuId, priceListId],
                { outcome: "preview", inGate: true }],
              ["proposed preview", browser, "SELECT public.catalog_price_setup_preview($1,$2,9)::text AS bytes", [skuId, priceListId],
                { outcome: "preview", inGate: true, proposed: { unitPriceMinor: 9 } }],
              ["v1 publication replay", publicationLogin, "SELECT public.catalog_publication_record_command($1) AS bytes", [publication.publish],
                JSON.parse(publication.bytes)],
              ["locked base", publicationLogin, "SELECT to_jsonb(p)::text AS bytes FROM public.catalog_publication_lock_effective_base_price($1,$2) p",
                [skuId, priceListId], { unit_price_minor: 160 }],
              ["activation readiness", publicationLogin || service, "SELECT public.catalog_publication_activation_readiness($1,$2)::text AS bytes",
                [[publication.code], digest], { kind: "batch", value: { items: [{ skuCode: publication.code, priceReasons: [] }] } }],
              ["command validator", service, "SELECT public.catalog_price_setup_v2_command_valid($1)::text AS bytes", [v2], true],
              ["basis gate", service, "SELECT public.catalog_price_basis_gate('command_invalid')::text AS bytes", [], JSON.parse(refusal)],
            ] as const) {
              if (!allowed) { await denied(db, sql, args); continue; }
              const { rows: [{ bytes }] } = await db.query<{ bytes: string }>(sql, [...args]);
              const result = JSON.parse(bytes);
              if (typeof shape === "boolean") expect(result).toBe(shape);
              else expect(result, `${role} ${label}`).toMatchObject(shape);
              if (label === "v1 publication replay") expect(bytes).toBe(publication.bytes);
              responses[`${role} ${label}`] = bytes;
            }
            const aggregate = "SELECT public.commerce_offer_policy_v2_readiness()::text AS bytes";
            if (publicationLogin) expect(JSON.parse((await db.query<{ bytes: string }>(aggregate)).rows[0]!.bytes).evidence)
              .toMatchObject({ activeCoreSkuCount: 1, priceMismatchCount: 0 });
            else await denied(db, aggregate, []);
          });
        }
        return responses;
      };
      const decisionReason = async () => (await owner.query(`SELECT public.catalog_publication_decide_prices_v2(
        NULL,NULL,NULL,NULL,$1,statement_timestamp())->'reason' AS reason`, [evidence])).rows[0].reason;
      const draft = await prepareInheritedPricePublication(owner, publication, operation);
      const freshV2Refusal = async () => {
        const before = await pricePublicationEffects(owner, subject);
        const result = await transaction(publisher, db => issueInheritedPrice(db, draft)).catch((error: unknown) => {
          if (!(error instanceof DatabaseError)) throw error;
          return json({ code: error.code, message: error.message, constraint: error.constraint, detail: error.detail, hint: error.hint });
        });
        expect(result).toBe(json({ code: "23514", message: "command_invalid", constraint: "command_invalid" }));
        expect(await pricePublicationEffects(owner, subject)).toBe(before);
        return result;
      };
      expect(await decisionReason()).toBeNull();
      const original = await probe();
      const originalFreshRefusal = await freshV2Refusal();
      // One simple-query message gives both aggregate calls the same statement timestamp.
      const forward = current().forward.find(unit => coreModesForward.test(unit.file))!;
      await transaction(owner, async db => {
        await db.query("SAVEPOINT aggregate_upgrade");
        const aggregate = `SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication;
          SELECT public.commerce_offer_policy_v2_readiness()::text AS bytes;
          RESET SESSION AUTHORIZATION;`;
        const results = await db.query<{ bytes: string }>(`${aggregate}
${readFileSync(forward.file, "utf8")}
${aggregate}`);
        if (!Array.isArray(results)) throw new Error("Expected both aggregate reads");
        const bytes = results.flatMap(result => result.rows.map(row => row.bytes));
        expect(bytes).toHaveLength(2);
        expect(bytes[1]).toBe(bytes[0]);
        await db.query("ROLLBACK TO SAVEPOINT aggregate_upgrade; RELEASE SAVEPOINT aggregate_upgrade");
      });

      await upgrade();
      expect(await decisionReason()).toBe("catalog_publication_sku_price_not_ready");
      expect(await probe()).toEqual(original);
      expect(await freshV2Refusal()).toBe(originalFreshRefusal);
      expect(await applyFreshV1(json({ ...JSON.parse(v1), commandKey: "fresh-released-core-price", unitPriceMinor: 170,
        expected: { entryId: operation.expected.entryId, unitPriceMinor: 160 } })))
        .toMatchObject({ outcome: "committed", receipt: { current: { unitPriceMinor: 170 } } });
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

it("refuses a below-quantum edit for an inherited standalone core SKU at issuance", async () => {
  const candidate = prefix(coreModesForward, true);
  await withPlatformCatalog(candidate, async root => {
    const store = await installAccountMutations("bootstrap", true, "inherited-core-price", root);
    const { owner } = store;
    try {
      await verifyPrefix(candidate, root, store);
      const subject = standaloneCorePrice();
      const publication = await seedStandaloneCorePrice(owner, subject);
      const draft = await prepareInheritedPricePublication(owner, publication, subject.edit);
      await owner.query(pairedGrants());
      const issueAsPublisher = async (db: PoolClient) => {
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        return issueInheritedPrice(db, draft);
      };
      const before = await pricePublicationEffects(owner, subject);
      expect(draft.publish.skus).toEqual(publication.publish.skus);
      expect(draft.publish.skus[0]).toMatchObject({ status: "active", isAddon: false, sellableStandalone: true, sellableInSubscription: false });
      await expect(transaction(owner, issueAsPublisher)).rejects.toMatchObject({ code: "23514",
        constraint: "catalog_publication_sku_price_not_ready", detail: "SKU and required mode" });
      expect(await pricePublicationEffects(owner, subject)).toBe(before);

      await transaction(owner, async db => {
        const { rows: [{ definition }] } = await db.query<{ definition: string }>(
          "SELECT pg_get_functiondef($1::regprocedure) AS definition", [decision]);
        const withoutInheritedFacts = definition.replace("AND ref->'skuId'=t->'skuId'))",
          "AND lane='reader' AND ref->'skuId'=t->'skuId'))");
        expect(withoutInheritedFacts).not.toBe(definition);
        await db.query("SAVEPOINT inherited_price_lookup");
        await db.query(withoutInheritedFacts);
        const bytes = await issueAsPublisher(db);
        await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        await db.query("RESET SESSION AUTHORIZATION");
        expect(JSON.parse(bytes)).toMatchObject({ head: { revision: 2 }, changes: [] });
        expect((await db.query(`SELECT issued_count FROM public.catalog_publications WHERE product_id=$1 AND revision=2`,
          [subject.data.productId])).rows).toEqual([{ issued_count: 0 }]);
        expect((await db.query(`SELECT unit_price_minor FROM public.price_entries WHERE variant_id=$1 AND active`,
          [subject.data.skuId])).rows).toEqual([{ unit_price_minor: 9 }]);
        await db.query("ROLLBACK TO SAVEPOINT inherited_price_lookup; RELEASE SAVEPOINT inherited_price_lookup");
      });
      expect(await pricePublicationEffects(owner, subject)).toBe(before);
    } finally { await store.close(); }
  });
}, postgresSetupTimeoutMs);


it("matches explicit subscription refusal bytes for inferred core prices on every publication path", async () => {
  await withPriceUpgrade("bootstrap", coreModesForward, "core-price-refusal-parity", async (prior, candidate) => {
    const subject = standaloneCorePrice();
    const { data: { skuId }, priceListId, entryId } = subject;
    const operation = { ...subject.edit, unitPriceMinor: 120 };
    const receiptEntryId = randomUUID(), wrongEntryId = randomUUID(), policyId = randomUUID();
    const storedIds = [randomUUID(), randomUUID()];
    const writtenAt = "2001-01-01T00:00:00Z";
    const context = { priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null };

    const run = async (store: AccountMutationsStore, subscriptionEligible: boolean) => {
      const { owner } = store;
      const publication = await seedStandaloneCorePrice(owner, subject, { subscriptionEligible, withPolicy: false });
      expect(publication.publish.skus[0]).toMatchObject({ status: "active", isAddon: false, sellableStandalone: true, sellableInSubscription: subscriptionEligible });
      const draft = await prepareInheritedPricePublication(owner, publication, operation);
      await owner.query(pairedGrants());
      const issueId: string = JSON.parse(publication.bytes).head.publicationId;
      const insertStored = async (db: PoolClient, rows: readonly SubscriptionEntry[]) => {
        for (const [index, [kind, minQty, minor]] of rows.entries()) {
          await db.query(`INSERT INTO public.price_entries(id,variant_id,price_list_id,mode,amount_kind,min_qty,unit_price_minor,valid_from)
            VALUES($1,$2,$3,'subscription',$4,$5,$6,(date '2000-03-01'+$7::integer)::timestamptz)`,
          [storedIds[index], skuId, priceListId, kind, minQty, minor, index]);
        }
      };
      const issue = async (db: PoolClient) => {
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        return issueInheritedPrice(db, draft);
      };
      const probe = (phase: "fresh" | "completed" | "locked") => transaction(owner, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
        const results: Record<string, (string | null)[]> = {};
        for (const [policy, config] of Object.entries(policyFixtures)) for (const [stored, rows] of Object.entries(subscriptionRows)) {
          await db.query("SAVEPOINT subscription_state");
          if (config) await insertSubscriptionPolicy(db, priceListId, config.quantum, policyId, config.expires);
          await insertStored(db, rows);
          for (const identity of ["correct", "wrong amount", "wrong entry"] as const) for (const kind of ["gross", "net"] as const) {
            await db.query("SAVEPOINT base_state");
            const id = phase === "fresh" ? entryId : receiptEntryId;
            const minor = phase === "fresh" ? operation.expected.unitPriceMinor : operation.unitPriceMinor;
            await db.query("UPDATE public.price_entries SET id=$2,unit_price_minor=$3,amount_kind=$4 WHERE id=$1",
              [id, identity === "wrong entry" ? wrongEntryId : id, minor + Number(identity === "wrong amount"), kind]);
            const key = [policy, stored, identity, kind].join(" / ");
            if (phase === "locked") {
              results[key] = [await capturePriceRefusal(db, async () => {
                await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
                const read = await db.query("SELECT * FROM public.catalog_publication_lock_effective_base_price_v2($1,$2,$3)",
                  [skuId, priceListId, draft.publish.approvalId]);
                expect(read.rows).toEqual([{ id: receiptEntryId, unit_price_minor: 120, amount_kind: "gross" }]);
                return null;
              })];
            } else {
              const { rows: [{ bytes }] } = await db.query<{ bytes: string }>("SELECT public.catalog_publication_assess_prices_v2($1) AS bytes", [draft.assessment]);
              const assessment = JSON.parse(bytes);
              expect(["pass", "blocked-input"], key).toContain(assessment.outcome);
              results[key] = [assessment.outcome === "pass" ? null : bytes,
                await capturePriceRefusal(db, async () => { await issue(db); return null; })];
              if (phase === "completed") {
                // The real recorder also proves after a write. Supply that phase's
                // evidence with the same completed receipt, rows and sealed SKU.
                const plan = [{ skuId, priceListId, operation, needsFresh: false,
                  requiredModes: subscriptionEligible ? ["one_time", "subscription"] : ["one_time"] }];
                const evidence = { lane: "issuance", actor: actorId, issueId, written: true, plan,
                  claims: { [operation.commandKey]: { outcome: "claimed" } } };
                results[key].push(await capturePriceRefusal(db, async () => {
                  await db.query("SELECT public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,$1,$2,$3)", [context, evidence, writtenAt]);
                  return null;
                }));
              }
            }
            await db.query("ROLLBACK TO SAVEPOINT base_state; RELEASE SAVEPOINT base_state");
          }
          await db.query("ROLLBACK TO SAVEPOINT subscription_state; RELEASE SAVEPOINT subscription_state");
        }
        return results;
      });

      const fresh = await probe("fresh");
      await transaction(owner, async db => {
        const response = { outcome: "committed", receipt: { actorId, commandKey: operation.commandKey, variantId: skuId,
          priceListId, amountBasis: context.amountBasis, previous: { ...operation.expected, validFrom: "-infinity" },
          current: { entryId: receiptEntryId, unitPriceMinor: operation.unitPriceMinor, amountKind: "gross", validFrom: writtenAt } } };
        await db.query("UPDATE public.price_entries SET active=false,valid_to=$2 WHERE id=$1", [entryId, writtenAt]);
        await db.query(`INSERT INTO public.price_entries(id,variant_id,price_list_id,mode,unit_price_minor,valid_from)
          VALUES($1,$2,$3,'one_time',$4,$5)`, [receiptEntryId, skuId, priceListId, operation.unitPriceMinor, writtenAt]);
        await db.query(`INSERT INTO public.catalog_price_setup_receipts(scope,idempotency_key,request_fingerprint,status,response_payload,metadata)
          VALUES ('catalog.price_setup.base',$1,$2,'completed',$3,$4)`,
        [operation.commandKey, hash(json(operation)), response, { actorId, variantId: skuId, priceListId, publicationId: issueId }]);
      });
      const completed = await probe("completed");
      await transaction(owner, async db => {
        await insertStored(db, subscriptionRows.valid);
        expect(JSON.parse(await issue(db))).toMatchObject({ head: { revision: 2 }, changes: [] });
      });
      await owner.query("DELETE FROM public.price_entries WHERE id=$1", [storedIds[0]]);
      return { fresh, completed, locked: await probe("locked") };
    };

    const predecessor = await run(prior, true);
    expect(predecessor.fresh["absent / valid / correct / gross"]).toEqual([null, null]);
    expect(predecessor.completed["absent / valid / correct / gross"]).toEqual([null, null, null]);
    expect(predecessor.locked["absent / valid / correct / gross"]).toEqual([null]);
    for (const bytes of predecessor.completed["absent / wrong threshold / wrong amount / gross"]!) {
      expect(JSON.parse(bytes!)).toMatchObject({ reason: "price_shape_invalid", sqlstate: "23514", field: "Effective base entry" });
    }
    for (const bytes of predecessor.completed["positive / absent / correct / net"]!) {
      expect(JSON.parse(bytes!)).toMatchObject({ reason: "catalog_publication_price_changed", sqlstate: "40001" });
    }
    const inferred = await run(candidate, false);
    for (const phase of ["fresh", "completed", "locked"] as const) {
      expect(Object.keys(inferred[phase])).toEqual(Object.keys(predecessor[phase]));
      for (const [testCase, bytes] of Object.entries(predecessor[phase])) {
        expect(inferred[phase][testCase], `${phase}: ${testCase}`).toEqual(bytes);
      }
    }
  });
}, postgresSetupTimeoutMs);

