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
  snapshot, standaloneCorePrice, targetVerdict, validator, verifyPrefix, withPricePrefix, withPriceUpgrade,
} from "./catalogPricePublicationV2Pgtap.fixture.js";

it("uses sealed prospective SKU facts in assessment, issuance proof, and locked readback", async () => {
  await withPricePrefix("bootstrap", coreModesForward, true, "sealed-core-price", async store => {
    const { owner } = store;
    await installPublicationActors(owner);
      await owner.query(pairedGrants());
      const priceListId = randomUUID(), data = fixture();
      await owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
        ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
      await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
      await owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Publication','ZZ','XXX','-infinity')", [priceListId]);
      const draft = await transaction(owner, db => graph(db, data, null, false, { lifecycle: "active" }));
      const priceContext = { priceListId, regionCode: "ZZ", currency: "XXX", amountBasis: "tax_inclusive", tax: null };
      const edit = { schemaVersion: 2, commandKey: randomUUID(), variantId: data.skuId, priceListId, mode: "one_time", minQty: 1,
        amountKind: "gross", expectedListAmountBasis: "tax_inclusive", unitPriceMinor: 120,
        expected: { entryId: null, unitPriceMinor: null, amountKind: null } };
      const seal = sealedState(draft.product, [{ skuId: data.skuId, digest: hash(json(draft.facts)) }]);
      const postState = { canonicalText: seal, digest: hash(seal), skus: [draft.facts] };
      const notReady = "catalog_publication_sku_price_not_ready";
      const approveId = await transaction(owner, async db => {
        const { rows: [{ payload }] } = await db.query("SELECT payload FROM public.catalog_draft_revisions WHERE draft_id=$1", [data.draftId]);
        payload.publication.evidence.priceContext = priceContext;
        payload.skus[0].priceOperations = [edit];
        await db.query("ALTER TABLE public.catalog_draft_revisions DISABLE TRIGGER catalog_draft_revisions_immutable");
        await db.query("UPDATE public.catalog_draft_revisions SET payload=$2 WHERE draft_id=$1", [data.draftId, payload]);
        await db.query("ALTER TABLE public.catalog_draft_revisions ENABLE TRIGGER catalog_draft_revisions_immutable");
        const candidateDigest = hash(json(["catalog-candidate", 1, payload,
          [{ ...draft.product.type, definitionDigest: draft.product.definitionDigest }], null]));
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
        const assess = async () => JSON.parse((await db.query("SELECT public.catalog_publication_assess_prices_v2($1) AS result", [
          { action: "assess_price_v2", productId: data.productId, candidateRef: draft.candidateRef, candidateDigest, postState },
        ])).rows[0].result);
        expect((await db.query("SELECT status FROM public.catalog_skus WHERE id=$1", [data.skuId])).rows).toEqual([]);
        expect(await assess()).toMatchObject({ outcome: "blocked-input", reason: notReady });
        await stageProductRows(db, data);
        expect((await db.query("SELECT status FROM public.catalog_skus WHERE id=$1", [data.skuId])).rows).toEqual([{ status: "draft" }]);
        expect(await assess()).toMatchObject({ outcome: "blocked-input", reason: notReady });
        const approve = { ...draft.decision, candidateDigest, postStateText: seal, postStateDigest: postState.digest };
        const command = { schemaVersion: 2, action: "publish", productId: data.productId, commandKey: draft.commandKey,
          candidateRef: draft.candidateRef, candidateDigest, expectedHead: null, changes: [] };
        const fingerprint = hash(json([command, actorId]));
        await documentRow(db, { ...draft, fingerprint });
        await db.query("UPDATE public.catalog_products SET publication_facts=$2,status='active',variant_axes=$3,attribute_values=$4 WHERE id=$1",
          [data.productId, draft.product, draft.product.axes, draft.product.attributes]);
        await db.query(`UPDATE public.catalog_skus SET publication_facts=$2,status='active',sellable_standalone=true,
          option_values=$2::jsonb->'options',attribute_values=$2::jsonb->'attributes',
          combination_digest=decode($2::jsonb->>'optionDigest','hex'),net_content_dimension='mass',net_content_unit='openlup:g',
          net_content_unscaled=100,net_content_scale=0 WHERE id=$1`, [data.skuId, draft.facts]);
        const record = "SELECT public.catalog_publication_record_command($1) AS bytes";
        await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
        await db.query(record, [approve]);
        await db.query("RESET SESSION AUTHORIZATION");
        const { rows: [{ id: approvalId }] } = await db.query("SELECT id FROM public.catalog_publication_decisions WHERE product_id=$1", [data.productId]);
        const publish = { ...command, fingerprint, approvalId, product: draft.product, skus: [draft.facts] };
        const issue = async () => {
          await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
          const result = JSON.parse((await db.query(record, [publish])).rows[0].bytes);
          await db.query("RESET SESSION AUTHORIZATION");
          return result;
        };
        const effects = () => db.query(`SELECT
          (SELECT count(*)::int FROM public.price_entries WHERE variant_id=$1 AND mode='one_time') AS prices,
          (SELECT count(*)::int FROM public.catalog_price_setup_receipts WHERE idempotency_key=$2) AS receipts,
          (SELECT count(*)::int FROM public.catalog_publications WHERE product_id=$3) AS issues`, [data.skuId, edit.commandKey, data.productId]);
        const refusesIssue = async () => {
          await expect(issue()).rejects.toMatchObject({ code: "23514", constraint: notReady });
          await db.query("ROLLBACK TO SAVEPOINT price_proof; RELEASE SAVEPOINT price_proof");
          expect((await effects()).rows).toEqual([{ prices: 0, receipts: 0, issues: 0 }]);
        };
        await db.query("SAVEPOINT price_proof");
        await refusesIssue();
        await db.query(`INSERT INTO public.price_entries(variant_id,price_list_id,mode,unit_price_minor,valid_from)
          VALUES($1,$2,'subscription',100,'-infinity')`, [data.skuId, priceListId]);
        expect(await assess()).toMatchObject({ outcome: "pass" });
        await db.query(`SAVEPOINT price_proof;
          CREATE FUNCTION pg_temp.hide_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN UPDATE public.price_entries SET active=false WHERE variant_id=NEW.variant_id AND mode='subscription'; RETURN NEW; END $$;
          CREATE TRIGGER hide_subscription AFTER INSERT ON public.price_entries FOR EACH ROW
          WHEN (NEW.mode='one_time') EXECUTE FUNCTION pg_temp.hide_subscription()`);
        await refusesIssue();
        expect(await issue()).toMatchObject({ schemaVersion: 3, head: { revision: 1 } });
        expect((await effects()).rows).toEqual([{ prices: 1, receipts: 1, issues: 1 }]);
        return approvalId as string;
      });
      await transaction(owner, async db => {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
        const read = async () => {
          await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
          const result = await db.query("SELECT * FROM public.catalog_publication_lock_effective_base_price_v2($1,$2,$3)", [data.skuId, priceListId, approveId]);
          await db.query("RESET SESSION AUTHORIZATION");
          return result;
        };
        expect((await read()).rows).toEqual([{ id: expect.any(String), unit_price_minor: 120, amount_kind: "gross" }]);
        await db.query("SAVEPOINT missing_subscription");
        await db.query("UPDATE public.price_entries SET active=false WHERE variant_id=$1 AND mode='subscription'", [data.skuId]);
        await expect(read()).rejects.toMatchObject({ code: "23514", constraint: notReady });
        await db.query("ROLLBACK TO SAVEPOINT missing_subscription; RELEASE SAVEPOINT missing_subscription");
      });
  });
}, postgresSetupTimeoutMs);

const installedPriceEntries = [
  "public.catalog_publication_assess_prices_v2(jsonb)",
  "public.catalog_publication_record_command(jsonb)",
  "public.catalog_publication_lock_effective_base_price_v2(uuid,uuid,uuid)",
  "public.catalog_price_setup_apply_claimed(jsonb,timestamp with time zone)",
] as const;
const decisionIdentity = "public.catalog_publication_decide_prices_v2(jsonb,jsonb,jsonb,jsonb,jsonb,timestamp with time zone)";
const landedIdentity = "public.catalog_publication_target_price_verdict(jsonb,timestamp with time zone)";

type InstalledRoutine = {
  schema: string; name: string; identity: string; definition: string; language: string; searchPath: string[] | null;
};
async function installedRoutines(db: Pick<Pool, "query">) {
  return (await db.query<InstalledRoutine>(`SELECT n.nspname AS schema,p.proname AS name,
    n.nspname||'.'||p.proname||'('||oidvectortypes(p.proargtypes)||')' AS identity,pg_get_functiondef(p.oid) AS definition,
    l.lanname AS language, string_to_array((SELECT substr(c,13) FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'),', ') AS "searchPath"
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE p.prokind IN ('f','p') AND (p.oid>=16384 OR n.nspname NOT IN ('pg_catalog','information_schema'))
    ORDER BY identity`)).rows.map(row => ({ ...row, identity: row.identity.replaceAll(", ", ",") }));
}

function installedBody(routine: InstalledRoutine) {
  if (routine.language === "c" || routine.language === "internal") return routine.definition;
  expect(["sql", "plpgsql"], routine.identity).toContain(routine.language);
  const body = /\nAS (\$[a-z_0-9]*\$)([\s\S]*)\1\s*$/iu.exec(routine.definition)?.[2];
  if (body === undefined) throw new Error(`Cannot parse installed body for ${routine.identity}`);
  return body;
}

function installedTokens(body: string, identity: string) {
  const lexeme = /--[^\n]*|\/\*|\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_][a-z_0-9$]*|[^\s]/giu;
  let comment = 0;
  const tokens: string[] = [];
  for (const { 0: token } of body.matchAll(lexeme)) {
    if (token === "/*") comment++;
    else if (token === "*/") comment--;
    else if (comment === 0 && !token.startsWith("--")) {
      tokens.push(token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token.toLowerCase());
    }
  }
  expect(comment, identity).toBe(0);
  return tokens;
}

function installedCalls(routine: InstalledRoutine, body: string, definitions: InstalledRoutine[]) {
  if (routine.language === "c" || routine.language === "internal") return [];
  // Strings and comments cannot masquerade as calls.
  const tokens = installedTokens(body, routine.identity);
  expect(tokens, `${routine.identity} must use statically resolved calls`).not.toContain("execute");
  const path = routine.searchPath ?? ["public"];
  const calls = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i + 1] !== "(") continue;
    const qualified = tokens[i - 1] === ".";
    for (const target of definitions) {
      if (target.name === tokens[i] && (qualified ? target.schema === tokens[i - 2] : path.includes(target.schema))) {
        // Keep every installed overload as a candidate. A change in overloads
        // must also change the witness instead of hiding a different callee.
        calls.add(target.identity);
      }
    }
  }
  return [...calls].sort();
}

function helperPolicySites(body: string, identity: string, ownerReasons: ReadonlySet<string>) {
  const tokens = installedTokens(body, identity);
  const replay: string[] = [];
  const refusals: string[] = [];
  for (const [index, token] of tokens.entries()) {
    const names = token.match(/[a-z_][a-z_0-9]*/gu) ?? [];
    const jsonLabel = tokens[index + 1] === "," && (tokens[index - 1] === "(" || tokens[index - 1] === ",");
    if (names.some(name => /replay|receipt[a-z_]*(?:observ|flag|status|state|lock|present|found|seen|exists|completed)|(?:observ|has|is|check)[a-z_]*receipt/iu.test(name))
      || (!jsonLabel && names.some(name => /^(?:p_|is_|already_)?(?:written|fresh|completed)$/u.test(name)))) {
      replay.push(tokens.slice(Math.max(0, index - 3), index + 4).join(" "));
    }
    if (token.startsWith("'") && names.some(name => ownerReasons.has(name))) {
      refusals.push(tokens.slice(Math.max(0, index - 1), index + 2).join(" "));
    }
  }
  return { replay, refusals };
}

type PolicySites = ReturnType<typeof helperPolicySites>;

function assertHelperPolicy(routine: InstalledRoutine, allowed: PolicySites, ownerReasons: ReadonlySet<string>) {
  const { identity } = routine;
  const actual = helperPolicySites(installedBody(routine), identity, ownerReasons);
  expect(actual.replay, `${identity} branches on replay or a receipt observation`).toEqual(allowed.replay);
  expect(actual.refusals, `${identity} selects or overrides an owner refusal`).toEqual(allowed.refusals);
}

function assertInstalledPriceGraph(definitions: InstalledRoutine[], predecessor: InstalledRoutine[]) {
  const byIdentity = new Map(definitions.map(routine => [routine.identity, routine]));
  const graph = new Map<string, { calls: string[]; definition: string }>();
  const walk = (identity: string, visited: Set<string>) => {
    if (visited.has(identity)) return;
    visited.add(identity);
    const routine = byIdentity.get(identity);
    if (!routine) throw new Error(`Missing installed price routine ${identity}`);
    const body = installedBody(routine);
    const node = graph.get(identity) ?? { calls: installedCalls(routine, body, definitions), definition: hash(body) };
    graph.set(identity, node);
    for (const call of node.calls) walk(call, visited);
  };
  for (const entry of installedPriceEntries) {
    const visited = new Set<string>();
    walk(entry, visited);
    expect(visited.has(decisionIdentity), entry).toBe(true);
  }
  const ownerBody = installedBody(byIdentity.get(decisionIdentity)!);
  const ownerReasons = new Set(["price_operation_invalid", "expected_state_mismatch",
    ...Array.from(ownerBody.matchAll(/^\s*\('([a-z_]+)',/gmu), match => match[1]!)]);
  const predecessorByIdentity = new Map(predecessor.map(routine => [routine.identity, routine]));
  const claimedWriter = installedPriceEntries[3];
  const mutationIdentity = "public.catalog_price_setup_mutate_claimed(jsonb,timestamp with time zone,jsonb)";
  // Existing lanes retain their installed predecessors' behavior. The mutation
  // helper carries the standalone part of the former claimed writer.
  const helpers = [...graph.keys()].filter(identity => identity !== decisionIdentity
    && !installedPriceEntries.slice(0, 3).some(entry => identity === entry)).map(identity => {
    const routine = byIdentity.get(identity)!;
    const prior = predecessorByIdentity.get(identity === mutationIdentity ? claimedWriter : identity);
    return { routine, allowed: helperPolicySites(prior && identity !== claimedWriter ? installedBody(prior) : "", identity, ownerReasons) };
  });
  for (const { routine, allowed } of helpers) {
    assertHelperPolicy(routine, allowed, ownerReasons);
    if (routine.identity === landedIdentity) {
      expect([...graph].filter(([, node]) => node.calls.includes(routine.identity)).map(([caller]) => caller)).toEqual([decisionIdentity]);
    }
  }
  // Seal the reviewed code and its edges, including the decision owner and all
  // application helpers. An extra expression can change decisions without
  // changing any edge or reusing a known variable name.
  const reviewedGraph = [...graph].sort(([left], [right]) => left.localeCompare(right));
  expect(hash(JSON.stringify(reviewedGraph)), JSON.stringify(reviewedGraph)).toBe("a281543187a91e756a7251189379571d9e4aaad59f05158b7800fdf5e17ba12b");
  return { helpers, ownerReasons };
}

it("uses one installed builder and refusal selector across the publication price call graph", async () => {
  await withPriceUpgrade("bootstrap", recorderForward, "price-decision-structure", async (store, _fresh, upgrade) => {
      const predecessor = await installedRoutines(store.owner);
      await upgrade();
      const definitions = await installedRoutines(store.owner);
      const { helpers, ownerReasons } = assertInstalledPriceGraph(definitions, predecessor);
      await transaction(store.owner, async db => {
        for (const { routine, allowed } of helpers) {
          const { identity, definition, language } = routine;
          expect(["plpgsql", "sql"], identity).toContain(language);
          for (const [expression, violation] of [
            ["CASE WHEN ('{}'::jsonb->>'observeReplay')::boolean THEN 1 END", "branches on replay or a receipt observation"],
            ["CASE WHEN ('{}'::jsonb->>'receiptObservation')::boolean THEN 1 END", "branches on replay or a receipt observation"],
            ["CASE WHEN true THEN 'catalog_publication_price_changed' END", "selects or overrides an owner refusal"],
            ["jsonb_set('{}'::jsonb, '{reason}', to_jsonb('catalog_publication_price_changed'::text))", "selects or overrides an owner refusal"],
          ] as const) {
            const changed = language === "plpgsql"
              ? definition.replace(/^([ \t]*BEGIN)\b/imu, `$1\n  PERFORM ${expression};`)
              : definition.replace(/\nAS \$[a-z_0-9]*\$/iu, `$&\n  SELECT ${expression};`);
            expect(changed, identity).not.toBe(definition);
            await db.query("SAVEPOINT installed_helper_probe");
            await db.query(changed);
            const { rows: [installed] } = await db.query<{ definition: string }>(
              "SELECT pg_get_functiondef($1::regprocedure) AS definition", [identity]);
            expect(() => assertHelperPolicy({ ...routine, definition: installed!.definition }, allowed, ownerReasons), identity)
              .toThrow(violation);
            await db.query("ROLLBACK TO SAVEPOINT installed_helper_probe; RELEASE SAVEPOINT installed_helper_probe");
          }
        }
        for (const [identity, addedDecision] of [
          [installedPriceEntries[0], "PERFORM (sku->>'id')::uuid FROM jsonb_array_elements(post_state->'skus') sku WHERE sku->'memberships' @> '[{\"admitted\":true}]';"],
          [installedPriceEntries[1], "IF child_results #>> '{probe,outcome}' = 'claimed' THEN PERFORM 1; END IF;"],
          [installedPriceEntries[2], "PERFORM t FROM jsonb_array_elements(plan) t WHERE t->>'skuId' = p_sku::text;"],
          [installedPriceEntries[3], "IF p_claim->>'outcome' <> 'claimed' THEN RETURN jsonb_build_object('reason','price_operation_invalid'); END IF;"],
          [decisionIdentity, "plan := jsonb_build_array(jsonb_build_object('operation',p_saved_operations));"],
          ["public.catalog_publication_read_sku_revision(uuid,jsonb)", "IF p_product IS NULL THEN RETURN NULL; END IF;"],
        ] as const) {
          const definition = definitions.find(routine => routine.identity === identity)!.definition;
          const changed = definition.replace(/\bBEGIN\b/iu, `BEGIN\n  ${addedDecision}`);
          expect(changed, identity).not.toBe(definition);
          await db.query("SAVEPOINT installed_decision_probe");
          await db.query(changed);
          const mutated = await installedRoutines(db);
          expect(() => assertInstalledPriceGraph(mutated, predecessor), identity).toThrow();
          await db.query("ROLLBACK TO SAVEPOINT installed_decision_probe; RELEASE SAVEPOINT installed_decision_probe");
        }
      });
  });
}, postgresSetupTimeoutMs);

it.each(["legacy", "admin-managed", "bootstrap"] as const)("keeps the core SKU decision private across clean and upgraded %s installs", async profile => {
  const signatures = [decision, targetVerdict];
  await withPriceUpgrade(profile, coreModesForward, "core-price-authority", async (prior, fresh, upgrade) => {
    const assertAuthority = async (store: AccountMutationsStore) => {
      const { owner } = store;
      const { rows: [{ present }] } = await owner.query("SELECT to_regrole('openlup_catalog_publication') IS NOT NULL AS present");
      if (!present) await owner.query("CREATE ROLE openlup_catalog_publication LOGIN NOINHERIT");
      try {
        await assertDormant(store);
        expect((await owner.query(`SELECT r.rolname, signature FROM pg_catalog.pg_roles r
          CROSS JOIN unnest($1::text[]) f(signature)
          WHERE r.rolname IN ('openlup_catalog_publication','anon','authenticated','service_role')
            AND has_function_privilege(r.oid,signature::regprocedure,'EXECUTE')`, [signatures])).rows).toEqual([]);
        await transaction(owner, async db => {
          await db.query("SET LOCAL SESSION AUTHORIZATION openlup_catalog_publication");
          for (const sql of [
            "SELECT public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,NULL,NULL,NULL)",
            "SELECT public.catalog_publication_target_price_verdict(NULL,NULL)",
          ]) {
            await db.query("SAVEPOINT private_price");
            await expect(db.query(sql)).rejects.toMatchObject({ code: "42501" });
            await db.query("ROLLBACK TO SAVEPOINT private_price; RELEASE SAVEPOINT private_price");
          }
        });
      } finally { if (!present) await owner.query("DROP ROLE openlup_catalog_publication"); }
    };
    for (const store of [prior, fresh]) await installPublicationActors(store.owner);
    const original = await routineAttributes(prior.owner, signatures);
    expect(original).toHaveLength(2);
    const contract = (all: InstalledRoutine[], identity: string) => {
      const routine = all.find(entry => entry.identity === identity)!;
      return { definition: routine.definition, calls: installedCalls(routine, installedBody(routine), all) };
    };
    const wrappers = [...installedPriceEntries, "public.catalog_price_setup_mutate_claimed(jsonb,timestamp with time zone,jsonb)"];
    const before = await installedRoutines(prior.owner);
    await assertAuthority(prior);
    await upgrade();
    for (const store of [prior, fresh]) {
      await assertAuthority(store);
      expect(await routineAttributes(store.owner, signatures)).toEqual(original);
      const after = await installedRoutines(store.owner);
      for (const identity of wrappers) expect(contract(after, identity)).toEqual(contract(before, identity));
      const owner = contract(after, decisionIdentity);
      expect(owner.calls).toContain(landedIdentity);
      expect(owner.definition).not.toBe(contract(before, decisionIdentity).definition);
      expect(contract(after, landedIdentity).definition).not.toBe(contract(before, landedIdentity).definition);
    }
  });
}, postgresSetupTimeoutMs);

it("revokes browser default EXECUTE on the installed private price routines", async () => {
  const store = await installAccountMutations("bootstrap", false, "price-recorder-acl", undefined, undefined, { isolatedCluster: true });
  const signatures = privateRoutines;
  try {
    const forward = current().forward.find(unit => recorderForward.test(unit.file))!;
    const db = await store.owner.connect();
    try {
      await db.query("BEGIN");
      await db.query(`DROP FUNCTION ${signatures.join(", ")};
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;`);
      await db.query(readFileSync(forward.file, "utf8"));
      expect((await db.query(`SELECT role, signature FROM unnest($1::text[]) r(role)
        CROSS JOIN unnest($2::text[]) f(signature)
        WHERE has_function_privilege(role,signature::regprocedure,'EXECUTE')`,
      [["anon", "authenticated", "service_role", "openlup_catalog_publication"], signatures])).rows).toEqual([]);
    } finally { await db.query("ROLLBACK"); db.release(); }
  } finally { await store.close(); }
}, postgresSetupTimeoutMs);

it("finds no native v2 writer or gate on the managed rail", async () => {
  const managed = await runManagedCompatPostgres({ name: `price-basis-managed-${process.pid}`, password: "synthetic-managed-basis" });
  const owner = new Pool({ connectionString: managed.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:") });
  try {
    const db = await owner.connect();
    try {
      await db.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
      await db.query("SET ROLE postgres");
      for (const file of readdirSync("supabase/migrations").filter(name => name.endsWith(".sql")).sort()) {
        await db.query(readFileSync(`supabase/migrations/${file}`, "utf8").replace(/^\\(?:un)?restrict .*$/gmu,""));
      }
      expect(await routineAttributes(owner,
        [apply, applyV2, ...privateRoutines, targetVerdict, recorder, basisGate, validator, preview, activation, snapshot, prices])).toEqual([]);
      expect((await db.query("SELECT to_regclass('public.catalog_price_setup_receipts') AS receipts")).rows).toEqual([{ receipts: null }]);
    } finally { db.release(); }
  } finally { await closePostgres(managed, owner); }
}, postgresSetupTimeoutMs);

it.each(["legacy", "admin-managed", "bootstrap"] as const)("preserves installed readiness authority and gross packets across %s installs", async profile => {
  await withPriceUpgrade(profile, readinessForward, "activation-readiness", async (prior, fresh, upgrade) => {
    const signatures = [preview, activation, snapshot, prices, targetVerdict];
    const original = await routineAttributes(prior.owner, signatures);
    expect(original).toHaveLength(signatures.length);
    expect(original.map(({ definer, volatility }) => [definer, volatility])).toEqual([
      [true, "v"], [true, "v"], [false, "s"], [false, "s"], [false, "s"],
    ]);
    const graphBefore = await installedRoutines(prior.owner);
    const grossWitness = async (store: AccountMutationsStore, issue: Awaited<ReturnType<typeof graph>>, list: string) => transaction(store.owner, async db => {
      const { rows: [{ digest }] } = await db.query("SELECT public.catalog_publication_read_head()->>'headDigest' AS digest");
      const result: string[] = [];
      for (const basis of [null, "tax_inclusive"]) {
        await db.query("UPDATE public.price_lists SET amount_basis=$2 WHERE id=$1", [list, basis]);
        await db.query("SET LOCAL ROLE authenticated");
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
        const { rows } = await db.query(`SELECT public.catalog_price_setup_preview($1,$2,p.amount)::text AS bytes
          FROM unnest(ARRAY[NULL,1500,0]::int[]) WITH ORDINALITY p(amount,n) ORDER BY n`, [issue.skuId, list]);
        expect(rows.map(row => JSON.parse(row.bytes).outcome)).toEqual(["preview", "preview", "validation_issue"]);
        result.push(...rows.map(row => row.bytes));
        await db.query("RESET ROLE");
        const observe = (codes: string[], head: string) => db.query(
          "SELECT public.catalog_publication_activation_readiness($1,$2)::text AS bytes", [codes, head]);
        const codes = ["absent", issue.facts.code];
        for (const rows of [(await observe(codes, digest)).rows, (await observe(codes, "f".repeat(64))).rows]) {
          result.push(rows[0].bytes);
        }
        await db.query("SAVEPOINT shape_probe");
        await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
          VALUES($1,$2,'any',1000,'net','2000-01-01T00:00:00Z')`, [list, issue.skuId]);
        const cumulative = (await observe(codes, digest)).rows[0].bytes;
        expect(JSON.parse(cumulative).value.items[1].priceReasons).toEqual(["price_readiness_missing", "price_shape_invalid"]);
        result.push(cumulative);
        await db.query("ROLLBACK TO SAVEPOINT shape_probe");
      }
      return result;
    });
    const setup = (store: AccountMutationsStore) => transaction(store.owner, async db => {
      const issue = await graph(db, fixture());
      // The fixture produces the released pre-lifecycle packet.
      await insertGraph(db, issue);
      const list = randomUUID();
      await db.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
        ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text`);
      await db.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
      await db.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'List','ZZ','XXX','2000-01-01T00:00:00Z')", [list]);
      await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
        VALUES($1,$2,'one_time',1000,'2000-01-01T00:00:00Z')`, [list, issue.skuId]);
      return { issue, list };
    });
    await installPublicationActors(prior.owner);
    const { issue, list } = await setup(prior);
    const before = await grossWitness(prior, issue, list);
    await upgrade();
    expect(await grossWitness(prior, issue, list)).toEqual(before);
    await installPublicationActors(fresh.owner);
    const clean = await setup(fresh);
    for (const [store, subject, priceList] of [[prior, issue, list], [fresh, clean.issue, clean.list]] as const) {
      expect(await routineAttributes(store.owner, signatures)).toEqual(original);
      const after = await installedRoutines(store.owner);
      const routine = (all: InstalledRoutine[], name: string) => all.find(entry => entry.identity === name)!;
      for (const name of [...installedPriceEntries, decisionIdentity, landedIdentity, activation]) {
        expect(routine(after, name).definition).toBe(routine(graphBefore, name).definition);
      }
      for (const [caller, callee] of [[activation, snapshot], [snapshot, prices], [prices, targetVerdict]] as const) {
        const identity = (s: string) => s.replace("timestamptz", "timestamp with time zone");
        const fn = routine(after, identity(caller));
        expect(installedCalls(fn, installedBody(fn), after)).toContain(identity(callee));
      }
      const { rows: [{ present }] } = await store.owner.query("SELECT to_regrole('openlup_catalog_publication') IS NOT NULL AS present");
      const cleanupPublicationRole = async () => {
        let dropError: unknown;
        try {
          await store.owner.query("DROP OWNED BY openlup_catalog_publication");
        } catch (error) {
          dropError = error;
        }
        try {
          await store.owner.query("DROP ROLE openlup_catalog_publication");
        } catch (error) {
          dropError ??= error;
        }
        if (dropError !== undefined) throw dropError;
      };
      if (!present) await store.owner.query("CREATE ROLE openlup_catalog_publication LOGIN NOINHERIT");
      try {
        if (!present) {
          const grant = current().forward.find(unit => unit.file.endsWith("_catalogue_read_grant.sql"))!;
          await store.owner.query(readFileSync(grant.file, "utf8"));
        }
        const acl = await store.owner.query(`SELECT r.rolname, f, has_function_privilege(r.oid,to_regprocedure(f),'EXECUTE') AS allowed
          FROM pg_roles r CROSS JOIN unnest($1::text[]) f
          WHERE r.rolname IN ('anon','authenticated','service_role','openlup_catalog_publication')`, [signatures]);
        for (const { rolname, f, allowed } of acl.rows) expect(allowed, `${profile}: ${rolname} ${f}`).toBe(
          (rolname === "authenticated" && f === preview) || (f === activation &&
            (rolname === "service_role" || (rolname === "openlup_catalog_publication" && profile === "bootstrap"))));
        await assertDormant(store);
        await store.owner.query("UPDATE public.price_lists SET amount_basis='tax_exclusive' WHERE id=$1", [priceList]);
        await transaction(store.owner, async db => {
          await db.query("SET LOCAL ROLE authenticated");
          await db.query("SELECT set_config('request.jwt.claims',$1,true)", [actorClaims()]);
          expect((await db.query("SELECT public.catalog_price_setup_preview($1,$2) AS value", [subject.skuId, priceList])).rows[0].value)
            .toEqual({ outcome: "validation_issue", reason: "catalog_price_setup_basis_mismatch" });
        });
        const { rows: [{ digest }] } = await store.owner.query("SELECT public.catalog_publication_read_head()->>'headDigest' AS digest");
        for (const role of ["service_role", ...(profile === "bootstrap" ? ["openlup_catalog_publication"] : [])]) {
          await transaction(store.owner, async db => {
            await db.query(`SET LOCAL ROLE ${role}`);
            expect((await db.query("SELECT public.catalog_publication_activation_readiness($1,$2) AS value", [[subject.facts.code], digest])).rows[0].value)
              .toMatchObject({ kind: "batch", value: { priceContext: { priceListId: priceList },
                items: [{ taxClassKey: null, priceReasons: ["base_price_amount_kind_invalid"] }] } });
            for (const call of ["catalog_publication_readiness_snapshot(NULL,NULL,NULL)", "catalog_publication_price_reasons(NULL,NULL)",
              "catalog_publication_target_price_verdict(NULL,NULL)"]) {
              await db.query("SAVEPOINT private_read");
              await expect(db.query(`SELECT public.${call}`)).rejects.toMatchObject({ code: "42501" });
              await db.query("ROLLBACK TO SAVEPOINT private_read");
            }
          });
        }
      } finally {
        if (!present) await cleanupPublicationRole();
      }
    }
  }, { legacyServiceRole: true });
}, postgresSetupTimeoutMs);
