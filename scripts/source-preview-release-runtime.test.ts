import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { assertAdmittedPlatformForward, assertDescendantSourceRelease, isExpandOnlyPlatformForward } from "./oss-source-release-contract.ts";
import { assertAppendOnlyMigrationHistory } from "./oss-published-tree-check.ts";
import { assertManagedInvoicingStatements, MANAGED_BASELINE, REVIEWED_FORWARD_PATH, readReviewedForwardRegistry, reviewedFunctionDefinitions, sqlSha256, type ReviewedForwardRegistry } from "./reviewed-platform-forward.ts";
import { SYNTHETIC_TREE, cleanupSourcePreviewSeeds, createReplacementHelpers, json } from "./fixtures/source-preview-release-fixture.ts";

describe("exact reviewed replacement admission in both gates (M08 and runtime)", () => {
  afterAll(cleanupSourcePreviewSeeds);
  const { functions, definition, baseline, paths, sql, identityPath, identityPrivileges, identitySql, addIdentity, fixture, gates } = createReplacementHelpers();
  describe("M08 stock-evidence replacement admission", () => {
    const path = "db/platform/migrations/20261022165000_fulfillment_stock_evidence_replay_reopen.sql";
    const priorPath = "db/platform/migrations/20260814000000_fulfillment_stock_evidence.sql";
    const portableBaseline = "db/platform/migrations/00000000000000_platform_baseline.sql";
    const manifestPath = "config/platform-migration-manifest.json";
    const signature = "public.fulfillment_record_stock_evidence(text,text,text,text,text,text,integer,integer)";
    // Exact future forward, including its single trailing LF; this control adds no SQL file.
    const exactSql = `CREATE OR REPLACE FUNCTION public.fulfillment_record_stock_evidence(
  p_source_key text, p_idempotency_key text, p_fingerprint text, p_sku text,
  p_threshold_kind text, p_severity text, p_provider_for_sale integer,
  p_local_available integer
) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE v_existing public.fulfillment_stock_evidence%ROWTYPE;
BEGIN
  SELECT * INTO v_existing FROM public.fulfillment_stock_evidence
   WHERE idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation_fingerprint <> p_fingerprint THEN
      RAISE EXCEPTION 'fulfillment_stock_evidence_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    UPDATE public.fulfillment_stock_evidence SET
      status = 'open', severity = p_severity,
      provider_for_sale_quantity = p_provider_for_sale,
      local_available_quantity = p_local_available,
      last_seen_at = clock_timestamp(), resolved_at = NULL
     WHERE idempotency_key = p_idempotency_key;
    RETURN jsonb_build_object('replayed', true);
  END IF;
  INSERT INTO public.fulfillment_stock_evidence(
    idempotency_key, operation_fingerprint, source_key, sku, threshold_kind,
    severity, provider_for_sale_quantity, local_available_quantity
  ) VALUES (
    p_idempotency_key, p_fingerprint, p_source_key, p_sku, p_threshold_kind,
    p_severity, p_provider_for_sale, p_local_available
  );
  RETURN jsonb_build_object('replayed', false);
END $$;
`;
    const approved = readReviewedForwardRegistry(readFileSync(new URL("../config/reviewed-platform-forwards.json", import.meta.url)));
    // This fixture models introduction of the named stock slot, before later approvals.
    const stockSlot = approved.portableReplacementForwards!.findIndex(pin => pin.path === path);
    expect(stockSlot).toBe(2);
    approved.portableReplacementForwards = approved.portableReplacementForwards!.slice(0, stockSlot + 1);
    const migration = readFileSync(new URL(`../${priorPath}`, import.meta.url), "utf8");
    const start = migration.indexOf("CREATE FUNCTION public.fulfillment_record_stock_evidence(");
    const priorSql = migration.slice(start, migration.indexOf("$$;", start) + 3);
    function stockFixture(edit?: (registry: ReviewedForwardRegistry) => void, prior = priorSql, inBaseline = false) {
      const manifest = JSON.parse(SYNTHETIC_TREE[manifestPath]!);
      const history = inBaseline ? { [portableBaseline]: prior } : { [priorPath]: prior };
      if (inBaseline) manifest.baseline.sha256 = sqlSha256(prior);
      else manifest.forward.push({ file: priorPath, sha256: sqlSha256(prior) });
      const sample = fixture(undefined, null, false, false, { ...history, [manifestPath]: json(manifest) });
      // Carry existing M09 and M10 approvals unchanged, including absent future SQL.
      for (const key of ["portableReplacementForwards", "portableCreationForwards", "managedInvoicingForwards", "batchedForwards"] as const) {
        Object.assign(sample.registry, { [key]: structuredClone(approved[key]) });
      }
      edit?.(sample.registry);
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.approval = sample.commit("Separate stock-evidence control approval");
      const append = (sql = exactSql, targetPath = path) => {
        const next = structuredClone(manifest);
        next.forward.push({ file: targetPath, sha256: sqlSha256(sql) });
        sample.apply({ [targetPath]: sql, [manifestPath]: json(next) });
      };
      return { ...sample, append };
    }
    it.each([false, true])("admits exact stock bytes with portable prior in baseline: %s", inBaseline => {
      const sample = stockFixture(undefined, priorSql, inBaseline);
      try {
        const pin = sample.registry.portableReplacementForwards![2]!;
        expect(pin.path).toBe(path);
        expect(pin.sha256).toBe(sqlSha256(exactSql));
        expect(pin.functions).toEqual([{ signature,
          beforeSha256: reviewedFunctionDefinitions(Buffer.from(priorSql)).get(signature),
          afterSha256: reviewedFunctionDefinitions(Buffer.from(exactSql)).get(signature),
        }]);
        expect(isExpandOnlyPlatformForward(exactSql)).toBe(false);
        sample.append(); const head = sample.commit("Exact stock-evidence feature");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it.each(["body", "file repin", "definition repin", "file byte", "other function", "other version", "other path"])("refuses stock %s in both gates", probe => {
      const changed = exactSql.replace("status = 'open'", "status = 'resolved'");
      const sample = stockFixture(registry => {
        const pin = registry.portableReplacementForwards![2]!;
        if (probe === "file repin") pin.sha256 = sqlSha256(changed);
        if (probe === "definition repin") pin.functions[0]!.afterSha256 = reviewedFunctionDefinitions(Buffer.from(changed)).get(signature)!;
      });
      try {
        const sql = probe === "other function" ? exactSql.replace("public.fulfillment_record_stock_evidence(", "public.unrelated(")
          : probe === "file byte" ? exactSql + "\n" : probe.endsWith("repin") || probe === "body" ? changed : exactSql;
        const targetPath = probe === "other version" ? path.replace("20261022165000", "20261022165001")
          : probe === "other path" ? path.replace("replay_reopen", "unlisted") : path;
        sample.append(sql, targetPath); const head = sample.commit("Refused stock-evidence feature");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement|reviewed portable/u);
      } finally { sample.cleanup(); }
    });
    it.each(["path repin", "signature repin", "duplicate entry", "fourth entry", "wrong index", "missing function", "duplicate function", "null preimage"])("refuses stock registry %s", probe => {
      const registry = structuredClone(approved);
      const pins = registry.portableReplacementForwards!, pin = pins[2]!;
      if (probe === "path repin") pin.path = path.replace("20261022165000", "20261022165001");
      if (probe === "signature repin") pin.functions[0]!.signature = "public.unrelated(text,text,text,text,text,text,integer,integer)";
      if (probe === "duplicate entry") pins[2] = structuredClone(pins[1]!);
      if (probe === "fourth entry") pins.push(structuredClone(pin));
      if (probe === "wrong index") [pins[1], pins[2]] = [pins[2]!, pins[1]!];
      if (probe === "missing function") pin.functions = [];
      if (probe === "duplicate function") pin.functions.push(structuredClone(pin.functions[0]!));
      if (probe === "null preimage") pin.functions[0]!.beforeSha256 = null;
      expect(() => readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(/reviewed portable replacement/u);
    });
    it.each(["header", "trailing attribute", "grant", "revoke", "transaction", "extra statement", "extra function", "duplicate function"])("refuses independently repinned stock %s in both gates", probe => {
      const sql = probe === "header" ? exactSql.replace("LANGUAGE plpgsql", "LANGUAGE plpgsql SECURITY DEFINER")
        : probe === "trailing attribute" ? exactSql.replace("$$;", () => "$$ SECURITY DEFINER;")
        : probe === "grant" ? exactSql + `GRANT EXECUTE ON FUNCTION ${signature} TO service_role;`
        : probe === "revoke" ? exactSql + `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`
        : probe === "transaction" ? exactSql + "BEGIN;"
        : probe === "extra statement" ? exactSql + "SELECT 1;"
        : probe === "extra function" ? exactSql + definition("public.unpinned()", 1, true) : exactSql + exactSql;
      const sample = stockFixture(registry => {
        const pin = registry.portableReplacementForwards![2]!;
        pin.sha256 = sqlSha256(sql);
        if (probe !== "duplicate function") pin.functions[0]!.afterSha256 = reviewedFunctionDefinitions(Buffer.from(sql)).get(signature)!;
      });
      try {
        sample.append(sql); const head = sample.commit("Repinned unsupported stock SQL");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement|reviewed portable/u);
      } finally { sample.cleanup(); }
    });
    it.each([false, true])("refuses stock preimage drift with prior in baseline: %s", inBaseline => {
      const sample = stockFixture(undefined, priorSql.replace("RETURN jsonb_build_object('replayed', true)", "RETURN jsonb_build_object('replayed', false)"), inBaseline);
      try {
        sample.append(); const head = sample.commit("Stock preimage drift");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/definition drifted/u);
      } finally { sample.cleanup(); }
    });
    it.each(["new approval", "changed approval"])("admits co-located stock approval under the existing class: %s", probe => {
      const sample = stockFixture(probe === "new approval" ? registry => { registry.portableReplacementForwards = registry.portableReplacementForwards!.slice(0, stockSlot); } : undefined);
      try {
        const sql = probe === "changed approval" ? exactSql + "\n" : exactSql;
        sample.append(sql);
        sample.registry.portableReplacementForwards = structuredClone(approved.portableReplacementForwards!);
        sample.registry.portableReplacementForwards[2]!.sha256 = sqlSha256(sql);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
        const head = sample.commit("Stock feature carries its own exact pins");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it.each(["M09", "M10"])("freezes existing %s controls in self-check while release binds the stock entry", programme => {
      const sample = stockFixture();
      try {
        sample.append();
        const pin = programme === "M09" ? sample.registry.portableReplacementForwards![1]! : sample.registry.batchedForwards![0]!;
        pin.sha256 = "f".repeat(64);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
        const head = sample.commit("Feature changes existing control");
        // Self-check freezes the whole registry; release binds the introduced forward's entry.
        expect(gates(sample, head)[0]).toThrow(/approved separately/u);
        expect(gates(sample, head)[1]).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it("binds the stock approval through later release controls", () => {
      const sample = stockFixture();
      try {
        sample.append(); sample.commit("Stock feature before altered approval");
        sample.registry.portableReplacementForwards![2]!.functions[0]!.afterSha256 = "f".repeat(64);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
        const head = sample.commit("Altered stock control");
        expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
      } finally { sample.cleanup(); }
    });
  });
  it.each(["managed", "runtime", "identity"])("admits same-feature pins within the established %s class", kind => {
    const sample = fixture(kind === "identity" ? addIdentity : undefined, null, kind !== "managed");
    try {
      if (kind === "identity") {
        sample.run(["reset", "--hard", sample.rootCommit]);
        const prior = { ...sample.registry, runtimeForwards: sample.registry.runtimeForwards!.slice(0, 1) };
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(prior) }); sample.approval = sample.commit("Established class before identity introduction");
      } else {
        const forward = kind === "managed" ? sample.registry.replacementForwards[0]! : sample.registry.runtimeForwards![0]!;
        sample.change[forward.path] += "\n";
        forward.sha256 = sqlSha256(sample.change[forward.path]!);
      }
      sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("SQL and exact pins in one feature");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  });
  it("admits exact bytes after a separate control commit, including new signatures in the pinned file", () => {
    const sample = fixture();
    try {
      sample.apply(sample.change); const head = sample.commit("Feature");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      for (const bytes of sql) expect(isExpandOnlyPlatformForward(bytes)).toBe(false);
    } finally { sample.cleanup(); }
  });
  it("admits a feature merged as a merge commit after its separately merged control, although it branched before it", () => {
    const sample = fixture();
    try {
      sample.run(["checkout", "-b", "feature", sample.rootCommit]);
      sample.apply(sample.change); sample.commit("Feature");
      sample.run(["checkout", "--detach", sample.approval]);
      // Resolve generated metadata on the main side; commit() regenerates it for the merged tree.
      sample.run(["merge", "--no-ff", "--no-commit", "-X", "ours", "feature"]);
      const head = sample.commit("Merge feature after separate control");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  });
  it("refuses a feature merged before its control even with merge commits", () => {
    const sample = fixture();
    try {
      sample.run(["checkout", "-b", "feature", sample.rootCommit]);
      sample.apply(sample.change); sample.commit("Feature");
      sample.run(["checkout", "--detach", sample.rootCommit]);
      sample.run(["merge", "--no-ff", "--no-commit", "feature"]);
      sample.commit("Merge feature before control");
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      const head = sample.commit("Late reviewed control");
      // Required CI compares against the mainline base before the feature was merged.
      for (const gate of gates({ ...sample, approval: sample.rootCommit }, head)) expect(gate).toThrow(/reviewed replacement/u);
    } finally { sample.cleanup(); }
  });
  it("refuses a merged branch whose own earlier commit carries its control", () => {
    const sample = fixture();
    try {
      sample.run(["checkout", "-b", "feature", sample.rootCommit]);
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); sample.commit("Branch-local control");
      sample.apply(sample.change); sample.commit("Feature on its own control");
      sample.run(["checkout", "--detach", sample.rootCommit]);
      sample.run(["merge", "--no-ff", "--no-commit", "feature"]);
      const head = sample.commit("Merge self-approving branch");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
    } finally { sample.cleanup(); }
  });
  it("refuses a merged feature that carries its own control", () => {
    const sample = fixture();
    try {
      sample.run(["checkout", "-b", "feature", sample.rootCommit]);
      sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.commit("Self-authorized feature");
      sample.run(["checkout", "--detach", sample.rootCommit]);
      sample.run(["merge", "--no-ff", "--no-commit", "feature"]);
      const head = sample.commit("Merge self-authorized feature");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
    } finally { sample.cleanup(); }
  });
  it.each(["one byte", "another path", "additional SQL", "old definition", "missing signature", "duplicate signature"])("refuses %s in required CI and release prepare", (probe) => {
    const sample = fixture((registry, bytes) => {
      if (probe === "old definition") registry.replacementForwards[0]!.functions[0]!.beforeSha256 = "0".repeat(64);
      if (probe === "missing signature" || probe === "duplicate signature") {
        bytes[2] = probe === "missing signature" ? definition(functions[1]!, 2, true) : `${bytes[2]}\n${definition(functions[1]!, 2, true)}`;
        registry.replacementForwards[1]!.sha256 = sqlSha256(bytes[2]!);
      }
    });
    try {
      if (probe === "one byte") sample.change[paths[0]!] += "\n";
      if (probe === "additional SQL") sample.change[paths[0]!] += "\nDROP TABLE public.existing;";
      if (probe === "another path") { sample.change["supabase/migrations/20261001000004_other.sql"] = sample.change[paths[0]!]!; delete sample.change[paths[0]!]; }
      sample.apply(sample.change); const head = sample.commit("Refused feature");
      for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement/u);
    } finally { sample.cleanup(); }
  });
  it("refuses a control introduced with its SQL even when release spans multiple later commits", () => {
    const sample = fixture();
    try {
      sample.run(["reset", "--hard", sample.rootCommit]);
      sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.commit("Self-authorized feature"); const head = sample.commit("Later unrelated commit");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
      expect(() => assertAppendOnlyMigrationHistory(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
    } finally { sample.cleanup(); }
  });
  it.each([
    "SELECT 1;",
    "DO $$ BEGIN NULL; END; $$;",
    "GRANT ALL ON FUNCTION public.commerce_offer_policy_v2_readiness() TO PUBLIC;",
    "GRANT EXECUTE ON FUNCTION public.commerce_offer_policy_v2_readiness() TO anon;",
    "GRANT EXECUTE ON FUNCTION public.unrelated() TO authenticated;",
    "CREATE FUNCTION app.unrelated() RETURNS jsonb LANGUAGE sql AS $$ SELECT '1'::jsonb; $$;",
    "CREATE FUNCTION public.unrelated() RETURNS jsonb LANGUAGE sql AS $open$ SELECT '1'::jsonb;",
  ])("refuses unsupported SQL even with a separately pinned whole-file hash: %s", (addition) => {
    const sample = fixture((registry, bytes) => { bytes[0] += `\n${addition}`; registry.replacementForwards[0]!.sha256 = sqlSha256(bytes[0]!); });
    try {
      sample.apply(sample.change); const head = sample.commit("Unsupported statement");
      for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement/u);
    } finally { sample.cleanup(); }
  });
  it("admits the one exact runtime capability forward after separate approval in both gates", () => {
    const sample = fixture((registry, bytes) => {
      const forward = registry.runtimeForwards![0]!;
      const privileges = [
        "GRANT EXECUTE ON FUNCTION public.record_admin_audit_event(uuid,text,text,text,text,jsonb,jsonb,text,text,uuid,text) TO service_role;",
        "GRANT EXECUTE ON FUNCTION public.subscription_current_template_snapshot(uuid) TO service_role;",
        "GRANT SELECT (principal_id, active) ON public.platform_communication_operators TO service_role;",
        "GRANT SELECT (status, template_slug) ON public.email_sends TO service_role;",
        "GRANT SELECT (event_type) ON public.email_events TO service_role;",
        "GRANT SELECT (id, email, first_name, last_name, phone, identity_kind, lifecycle_stage, created_at, updated_at, acquisition_source, auth_user_id, metadata, marketing_contact_id) ON public.clients TO service_role;",
        "GRANT SELECT (id, client_id, order_number, status, created_at, updated_at) ON public.commerce_orders TO service_role;",
        "GRANT SELECT (id, client_id, updated_at, cadence_days, template_version, currency, region_code, payment_method_kind, status, next_cycle_at) ON public.subscriptions TO service_role;",
        "GRANT SELECT (subscription_id, status, next_retry_at, scheduled_at, renewal_quarantined_until) ON public.subscription_cycles TO service_role;",
        "GRANT SELECT (subscription_id, provider_kind, provider_customer_ref, provider_method_ref, method_kind, status, active, expires_at, client_id, updated_at, created_at) ON public.commerce_payment_method_refs TO service_role;",
        "GRANT SELECT (id, slug, status, name, description, ingredients, allergens, marketing_content, primary_sku_id) ON public.catalog_products TO service_role;",
        "GRANT SELECT (id, product_id, sku, title, pet_type, status, net_weight_g, format_code, unit_form_code, is_addon, sellable_standalone, sellable_in_subscription, requires_pet_profile, min_order_qty) ON public.catalog_skus TO service_role;",
        "GRANT SELECT (subscription_id, event_type, occurred_at) ON public.subscription_events TO service_role;",
        "GRANT UPDATE (email, identity_kind, marketing_contact_id, metadata, updated_at) ON public.clients TO service_role;",
        "GRANT SELECT (client_id) ON public.commerce_carts TO service_role;",
        "GRANT SELECT (client_id) ON public.commerce_checkout_sessions TO service_role;",
        "GRANT SELECT (client_id) ON public.customer_delivery_preferences TO service_role;",
        "GRANT SELECT (client_id) ON public.customer_external_refs TO service_role;",
        "GRANT SELECT (client_id) ON public.customer_orderer_profiles TO service_role;",
        "GRANT SELECT (client_id) ON public.customer_payment_preferences TO service_role;",
        "GRANT SELECT (client_id) ON public.pets TO service_role;",
        "GRANT SELECT (client_id) ON public.promotion_code_claims TO service_role;",
        "GRANT SELECT (client_id) ON public.promotion_redemptions TO service_role;",
        "GRANT SELECT (client_id, consent_type, captured_at) ON public.client_consents TO service_role;",
        "GRANT SELECT (client_id) ON public.client_source_links TO service_role;",
        "GRANT SELECT (client_id) ON public.customer_personalization TO service_role;",
        "GRANT UPDATE (client_id) ON public.client_consents TO service_role;",
        "GRANT UPDATE (client_id) ON public.client_source_links TO service_role;",
        "GRANT UPDATE (client_id) ON public.customer_personalization TO service_role;",
        "GRANT UPDATE (updated_at) ON public.subscriptions TO service_role;",
        "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_text(text) TO service_role;",
        "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_digits(text) TO service_role;",
        "GRANT SELECT (id, auth_user_id, email, first_name, last_name, phone, lifecycle_stage) ON public.clients TO authenticated;",
        "GRANT SELECT (id, role, membership_state, email, is_machine_actor, created_at) ON public.admin_users TO authenticated;",
        "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_text(text) TO authenticated;",
        "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_digits(text) TO authenticated;",

      ];
      bytes[3] += `\n${privileges.join("\n")}`;
      forward.privileges.push(...privileges);
      forward.sha256 = sqlSha256(bytes[3]!);
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Runtime reader feature");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  });
  it("admits the identity capabilities forward next to the runtime forward after separate approval in both gates", () => {
    const sample = fixture(addIdentity, null, true);
    try {
      expect(sqlSha256(identitySql)).toBe("65aca3641460d0a911b11e40c16ae209c3ae3be827ad4ceca2ee56cf5f718126");
      sample.apply(sample.change); const head = sample.commit("Identity capabilities feature");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  }, 30_000);
  it.each([
    ["identity", "CRLF"], ["identity", "bare CR"], ["identity", "comment CR"],
    ["runtime", "CRLF"], ["runtime", "bare CR"], ["runtime", "comment CR"],
  ] as const)("refuse carriage returns in reviewed SQL forwards (parser parity): %s %s in both gates even when independently repinned", (entry, shape) => {
    const sample = fixture((registry, bytes) => {
      if (entry === "identity") addIdentity(registry, bytes);
      const index = entry === "identity" ? 4 : 3;
      if (shape === "CRLF") bytes[index] = bytes[index]!.replace(/\n/gu, "\r\n");
      else if (shape === "bare CR") bytes[index] = bytes[index]!.replace(";\n", ";\r");
      else bytes[index] = bytes[index]!.replace("-- Managed ", "-- Managed\r ");
      registry.runtimeForwards![entry === "identity" ? 1 : 0]!.sha256 = sqlSha256(bytes[index]!);
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Parser parity fixture");
      // Both gates refuse these bytes at the shared admission function before the reviewed route.
      for (const gate of gates(sample, head)) expect.soft(gate).toThrow(/migration SQL refuses control characters/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it.each([
    ["identity", "NUL", 0x00], ["identity", "vertical tab", 0x0b], ["identity", "form feed", 0x0c], ["identity", "ESC", 0x1b], ["identity", "DEL", 0x7f],
    ["runtime", "NUL", 0x00], ["runtime", "vertical tab", 0x0b], ["runtime", "form feed", 0x0c], ["runtime", "ESC", 0x1b], ["runtime", "DEL", 0x7f],
  ] as const)("refuse control characters in reviewed SQL forwards (parser parity): %s %s in a comment in both gates even when independently repinned", (entry, _label, byte) => {
    const sample = fixture((registry, bytes) => {
      if (entry === "identity") addIdentity(registry, bytes);
      const index = entry === "identity" ? 4 : 3;
      bytes[index] = bytes[index]!.replace("-- Managed ", `-- Managed${String.fromCharCode(byte)} `);
      registry.runtimeForwards![entry === "identity" ? 1 : 0]!.sha256 = sqlSha256(bytes[index]!);
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Parser parity fixture");
      for (const gate of gates(sample, head)) expect.soft(gate).toThrow(/migration SQL refuses control characters/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it("admits a pinned identity forward with a tab in a comment in both gates (parser parity)", () => {
    const sample = fixture((registry, bytes) => {
      addIdentity(registry, bytes);
      bytes[4] = bytes[4]!.replace("-- Managed ", "-- Managed\t ");
      registry.runtimeForwards![1]!.sha256 = sqlSha256(bytes[4]!);
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Parser parity fixture");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  }, 30_000);
  it.each([
    "GRANT INSERT ON public.clients TO service_role;",
    "GRANT INSERT (metadata) ON public.clients TO service_role;",
    "GRANT INSERT (identity_kind) ON public.clients TO service_role;",
    "GRANT INSERT (id) ON public.clients TO service_role;",
    "GRANT INSERT (first_name) ON public.clients TO service_role;",
    "GRANT UPDATE (email) ON public.clients TO service_role;",
    "GRANT SELECT (id) ON public.clients TO service_role;",
    "GRANT INSERT (email) ON public.clients TO authenticated;",
    "GRANT INSERT (email) ON public.clients TO anon;",
    "GRANT INSERT (email) ON public.clients TO PUBLIC;",
    "GRANT INSERT ON public.admin_users TO service_role;",
    "GRANT INSERT (is_machine_actor) ON public.admin_users TO service_role;",
    "GRANT INSERT (id, email, role, is_machine_actor, membership_state, membership_provenance, membership_accepted_at) ON public.admin_users TO service_role;",
    "GRANT INSERT (membership_revoked_by) ON public.admin_users TO service_role;",
    "GRANT INSERT (created_at) ON public.admin_users TO service_role;",
    "GRANT UPDATE (role) ON public.admin_users TO service_role;",
    "GRANT SELECT (membership_revoked_at) ON public.admin_users TO service_role;",
    "GRANT DELETE ON public.admin_users TO service_role;",
    "GRANT INSERT (email) ON public.admin_users TO authenticated;",
    "GRANT INSERT (email) ON public.admin_users TO anon;",
    "GRANT INSERT (email) ON public.admin_users TO PUBLIC;",
    "GRANT EXECUTE ON FUNCTION public.admin_revoke_admin_user(uuid,text) TO service_role;",
    "GRANT INSERT (client_id) ON public.client_consents TO service_role;",
    "GRANT DELETE ON public.clients TO service_role;",
    "GRANT TRUNCATE ON public.clients TO service_role;",
    "GRANT ALL ON public.clients TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_text(text) TO service_role;",
    definition("public.admin_clients_search_v3(p_query text, p_page integer, p_page_size integer, p_stage text)", 2, true),
    "DROP POLICY admin_all_pets ON public.pets;",
    "REVOKE INSERT (email) ON public.clients FROM service_role;",
    "SELECT 1;",
    "duplicate statement", "duplicate capability", "duplicate column", "missing privilege pin", "empty privileges", "non-empty functions", "present retiredPolicies", "third runtime forward", "duplicate path", "invalid path", "privilege order",
  ])("refuses identity admission %s in both gates even when independently repinned", (probe) => {
    const sample = fixture((registry, bytes) => {
      addIdentity(registry, bytes);
      const forward = registry.runtimeForwards![1]!;
      if (probe === "duplicate statement") { bytes[4] += `${identityPrivileges[0]}\n`; forward.privileges.push(identityPrivileges[0]!); }
      else if (probe === "duplicate capability") { const grant = "GRANT INSERT (email) ON public.clients TO service_role;"; bytes[4] += `${grant}\n`; forward.privileges.push(grant); }
      else if (probe === "duplicate column") { const grant = "GRANT INSERT (email, email) ON public.clients TO service_role;"; bytes[4] = grant; forward.privileges = [grant]; }
      else if (probe === "missing privilege pin") forward.privileges.pop();
      else if (probe === "empty privileges") forward.privileges = [];
      else if (probe === "non-empty functions") forward.functions = [{ ...registry.runtimeForwards![0]!.functions[0]! }];
      else if (probe === "present retiredPolicies") forward.retiredPolicies = [];
      else if (probe === "third runtime forward") registry.runtimeForwards!.push({ ...forward, path: "supabase/migrations/20261018160001_extra.sql" });
      else if (probe === "duplicate path") forward.path = registry.runtimeForwards![0]!.path;
      else if (probe === "invalid path") forward.path = "supabase/migrations/invalid.sql";
      else if (probe === "privilege order") forward.privileges.reverse();
      else if (probe.includes("is_machine_actor")) { bytes[4] = probe; forward.privileges = [probe]; }
      else if (probe.includes(";")) { bytes[4] += `${probe}\n`; if (probe.startsWith("GRANT")) forward.privileges.push(probe); }
      forward.sha256 = sqlSha256(bytes[4]!);
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Refused identity feature");
      for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it("releases an earlier unreleased runtime forward after a later control appends identity approval", () => {
    const sample = fixture(undefined, null, true);
    try {
      sample.apply(sample.change); sample.commit("Runtime feature before later control");
      addIdentity(sample.registry, []);
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const control = sample.commit("Later identity control");
      sample.apply({ [identityPath]: identitySql }); const head = sample.commit("Later identity feature");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).not.toThrow();
      expect(() => assertAppendOnlyMigrationHistory(sample.repo, control, head)).not.toThrow();
    } finally { sample.cleanup(); }
  }, 30_000);
  it.each(["privileges", "sha256", "functions", "path"] as const)("refuses release when a runtime forward's own %s changed after introduction", (probe) => {
    const sample = fixture(undefined, null, true);
    try {
      sample.apply(sample.change); sample.commit("Runtime feature before altered control");
      const forward = sample.registry.runtimeForwards![0]!;
      if (probe === "privileges") forward.privileges.push("GRANT SELECT (id) ON public.clients TO service_role;");
      else if (probe === "sha256") forward.sha256 = "f".repeat(64);
      else if (probe === "functions") forward.functions[0]!.afterSha256 = "f".repeat(64);
      else forward.path = forward.path.replace("runtime_readers", "renamed_runtime_readers");
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Altered runtime control");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(probe === "path" ? /differs from reviewed replacement path or bytes/u : /approved separately/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it("refuses release when a runtime forward's own entry is removed after introduction", () => {
    const sample = fixture(undefined, null, true);
    try {
      sample.apply(sample.change); sample.commit("Runtime feature before removed approval");
      delete sample.registry.runtimeForwards;
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Removed runtime control");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/differs from reviewed replacement path or bytes/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it.each(["baselineSha256", "releasePolicy"] as const)("refuses release when shared registry %s changed after introduction", (probe) => {
    const sample = fixture(undefined, null, true);
    try {
      sample.apply(sample.change); sample.commit("Runtime feature before altered shared control");
      if (probe === "baselineSha256") sample.registry.baselineSha256 = "e".repeat(64);
      else Object.assign(sample.registry, { releasePolicy: "relaxed" });
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Altered shared registry control");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
    } finally { sample.cleanup(); }
  }, 30_000);
  it("accepts registry formatting changes while preserving every semantic binding", () => {
    const sample = fixture(addIdentity, null, true);
    try {
      sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) + "\n" }); const head = sample.commit("Feature with registry whitespace");
      expect(() => assertAppendOnlyMigrationHistory(sample.repo, sample.approval, head)).not.toThrow();
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).not.toThrow();
    } finally { sample.cleanup(); }
  }, 30_000);
  it("admits exactly eight pinned browser policy retirements before runtime grants in both gates", () => {
    const sample = fixture(undefined, null, true, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Pinned policy contraction");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  });
  it.each(["wrong table", "wrong name", "wrong preimage", "missing binding", "duplicate binding", "extra binding", "missing statement", "duplicate statement", "unlisted statement", "alter policy", "create policy", "if exists", "after grant", "prior policy drift"])("refuses independently repinned policy retirement: %s", (probe) => {
    const sample = fixture(undefined, null, true, true);
    try {
      const forward = sample.registry.runtimeForwards![0]!;
      const path = forward.path;
      if (probe === "wrong table") forward.retiredPolicies![0]!.table = "admin_users";
      else if (probe === "wrong name") forward.retiredPolicies![0]!.name = "customer_own";
      else if (probe === "wrong preimage") forward.retiredPolicies![0]!.beforeSha256 = "f".repeat(64);
      else if (probe === "missing binding") forward.retiredPolicies!.pop();
      else if (probe === "duplicate binding") forward.retiredPolicies![1] = { ...forward.retiredPolicies![0]! };
      else if (probe === "extra binding") forward.retiredPolicies!.push({ ...forward.retiredPolicies![0]! });
      else if (probe === "missing statement") sample.change[path] = sample.change[path]!.replace("DROP POLICY admin_all_pets ON public.pets;", "");
      else if (probe === "duplicate statement") sample.change[path] = `DROP POLICY admin_all_pets ON public.pets;\n${sample.change[path]}`;
      else if (probe === "unlisted statement") sample.change[path] = `DROP POLICY customer_own ON public.clients;\n${sample.change[path]}`;
      else if (probe === "alter policy") sample.change[path] = sample.change[path]!.replace("DROP POLICY admin_all_pets ON public.pets;", "ALTER POLICY admin_all_pets ON public.pets USING (true);");
      else if (probe === "create policy") sample.change[path] += "\nCREATE POLICY allow_all ON public.clients USING (true);";
      else if (probe === "if exists") sample.change[path] = sample.change[path]!.replace("DROP POLICY admin_all_pets", "DROP POLICY IF EXISTS admin_all_pets");
      else if (probe === "after grant") sample.change[path] = sample.change[path]!.replace("DROP POLICY admin_all_pets ON public.pets;", "") + "\nDROP POLICY admin_all_pets ON public.pets;";
      else if (probe === "prior policy drift") {
        sample.apply({ "supabase/migrations/20261001000000_policy_drift.sql": "ALTER POLICY admin_all_pets ON public.pets USING (false);" }); sample.commit("Earlier policy drift");
      }
      forward.sha256 = sqlSha256(sample.change[path]!);
      if (probe === "same feature approval") {
        sample.run(["reset", "--hard", sample.rootCommit]);
        sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      } else {
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); sample.approval = sample.commit("Independent repin"); sample.apply(sample.change);
      }
      const head = sample.commit("Refused policy contraction");
      for (const gate of gates(sample, head)) expect(gate).toThrow();
    } finally { sample.cleanup(); }
  });
  it("refuses runtime control introduced with SQL across a later release commit", () => {
    const sample = fixture(undefined, null, true);
    try {
      sample.run(["reset", "--hard", sample.rootCommit]);
      sample.apply({ ...sample.change, [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.commit("Self-authorized runtime feature"); const head = sample.commit("Later unrelated runtime commit");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
      expect(() => assertAppendOnlyMigrationHistory(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
    } finally { sample.cleanup(); }
  });
  it("allows a tagged runtime body mentioning attribute keywords without treating them as attributes", () => {
    const sample = fixture((registry, bytes) => {
      bytes[3] = bytes[3]!.replace(/SELECT '2'::jsonb;/gu, "SELECT jsonb_build_object('note', 'SECURITY DEFINER SET search_path STABLE');").replace(/\$\$/gu, "$reader$");
      const forward = registry.runtimeForwards![0]!;
      forward.sha256 = sqlSha256(bytes[3]!);
      const definitions = reviewedFunctionDefinitions(Buffer.from(bytes[3]!));
      for (const binding of forward.functions) binding.afterSha256 = definitions.get(binding.signature)!;
    }, null, true);
    try {
      sample.apply(sample.change); const head = sample.commit("Runtime body literals");
      for (const gate of gates(sample, head)) expect(gate).not.toThrow();
    } finally { sample.cleanup(); }
  });
  it.each([
    "byte drift", "prior function drift", "header drift", "trailing SECURITY DEFINER", "trailing SET search_path", "trailing STABLE", "tagged trailing SECURITY DEFINER", "duplicate runtime forward", "duplicate privilege", "duplicate update capability", "wrong runtime function", "unknown column", "missing privilege pin", "null prior definition", "duplicate runtime signature",
    "GRANT SELECT (id) ON public.unrelated TO service_role;",
    "GRANT SELECT ON public.admin_users TO service_role;",
    "GRANT SELECT (membership_provenance) ON public.admin_users TO authenticated;",
    "GRANT SELECT (id) ON public.admin_users TO anon;",
    "GRANT SELECT (id) ON public.admin_users TO PUBLIC;",
    "GRANT UPDATE (id) ON public.subscriptions TO service_role;",
    "GRANT INSERT ON public.admin_users TO service_role;",
    "GRANT INSERT (email) ON public.clients TO service_role;",
    "GRANT ALL ON public.admin_users TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.admin_clients_search_v3(text,integer,integer,text) TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.unrelated() TO service_role;",
    "UPDATE public.admin_users SET role = 'admin';",
    "CREATE TABLE public.unrelated (id integer);",
    "CREATE POLICY unrelated ON public.admin_users USING (true);",
    "REVOKE SELECT (id) ON public.admin_users FROM service_role;",
    "GRANT SELECT (id,id) ON public.admin_users TO service_role;",
    "GRANT SELECT (id) ON public.admin_users TO service_role;",
    "GRANT SELECT (current_document_revision_id) ON public.catalog_products TO service_role;",
    "GRANT SELECT (kcal_per_unit) ON public.catalog_skus TO service_role;",
    "GRANT SELECT (payload) ON public.subscription_events TO service_role;",
    "GRANT SELECT (country) ON public.clients TO service_role;",
    "GRANT UPDATE (auth_user_id) ON public.clients TO service_role;",
    "GRANT UPDATE (status) ON public.subscriptions TO service_role;",
    "GRANT UPDATE (next_cycle_at) ON public.subscriptions TO service_role;",
    "GRANT UPDATE (updated_at) ON public.subscriptions TO authenticated;",
    "GRANT UPDATE ON public.subscriptions TO service_role;",
    "GRANT UPDATE (email) ON public.client_consents TO service_role;",
    "GRANT UPDATE (client_id) ON public.commerce_carts TO service_role;",
    "GRANT UPDATE (client_id) ON public.client_source_links TO authenticated;",
    "GRANT UPDATE (client_id) ON public.client_source_links TO PUBLIC;",
    "GRANT UPDATE ON public.clients TO service_role;",
    "GRANT SELECT (metadata) ON public.clients TO authenticated;",
    "GRANT SELECT (membership_revoked_by) ON public.admin_users TO authenticated;",
    "GRANT EXECUTE ON FUNCTION public.commerce_oms_normalize_search_alnum(text) TO authenticated;",

    "GRANT SELECT ON public.catalog_products TO service_role;",
    "GRANT INSERT (client_id) ON public.client_consents TO service_role;",
    "GRANT DELETE ON public.clients TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.customer_support_absorb_lead_v1(uuid,uuid,uuid,text,text,timestamp with time zone) TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.admin_set_subscription_band_percent(numeric) TO service_role;",
    "GRANT EXECUTE ON FUNCTION public.subscription_current_template_snapshot(uuid) TO authenticated;",
    "SELECT 1;",
  ])("refuses runtime admission %s in both gates even when independently repinned", (probe) => {
    const sample = fixture((registry, bytes) => {
      const forward = registry.runtimeForwards![0]!;
      if (probe === "prior function drift") forward.functions[0]!.beforeSha256 = "0".repeat(64);
      else if (probe === "null prior definition") forward.functions[0]!.beforeSha256 = null;
      else if (probe === "duplicate runtime signature") forward.functions[1] = { ...forward.functions[0]! };
      else if (probe === "duplicate runtime forward") registry.runtimeForwards!.push(forward);
      else if (probe === "duplicate privilege") { bytes[3] += `\n${forward.privileges[0]}`; forward.privileges.push(forward.privileges[0]!); }
      else if (probe === "duplicate update capability") {
        const grants = ["GRANT UPDATE (email,metadata) ON public.clients TO service_role;", "GRANT UPDATE (metadata) ON public.clients TO service_role;"];
        bytes[3] += `\n${grants.join("\n")}`; forward.privileges.push(...grants);
      }
      else if (probe === "wrong runtime function") {
        bytes[3] = bytes[3]!.replace(/public\.admin_clients_search_v3/gu, "public.unrelated_reader_v1");
        forward.functions[0]!.signature = "public.unrelated_reader_v1(text,integer,integer,text)";
      }
      else if (probe === "header drift") { bytes[3] = bytes[3]!.replace("LANGUAGE sql", "LANGUAGE sql SECURITY DEFINER"); }
      else if (probe.startsWith("trailing ") || probe === "tagged trailing SECURITY DEFINER") {
        const attribute = probe.endsWith("SET search_path") ? "SET search_path TO public" : probe.endsWith("STABLE") ? "STABLE" : "SECURITY DEFINER";
        bytes[3] = bytes[3]!.replace("$$;", () => `$$ ${attribute};`);
        if (probe.startsWith("tagged ")) bytes[3] = bytes[3]!.replace(/\$\$/gu, "$reader$");
      }
      else if (probe === "unknown column") { bytes[3] += "\nGRANT SELECT (secret) ON public.admin_users TO service_role;"; forward.privileges.push("GRANT SELECT (secret) ON public.admin_users TO service_role;"); }
      else if (probe === "missing privilege pin") forward.privileges.push("GRANT SELECT (id) ON public.clients TO service_role;");
      else if (probe.includes(";")) { bytes[3] += `\n${probe}`; forward.privileges.push(probe); }
      forward.sha256 = sqlSha256(bytes[3]!);
      const definitions = reviewedFunctionDefinitions(Buffer.from(bytes[3]!));
      for (const binding of forward.functions) binding.afterSha256 = definitions.get(binding.signature)!;
    }, null, true);
    try {
      const path = sample.registry.runtimeForwards![0]!.path;
      if (probe === "byte drift") sample.change[path] += "\n";
      sample.apply(sample.change); const head = sample.commit("Refused runtime feature");
      for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement/u);
    } finally { sample.cleanup(); }
  });
  it.each(["baseline", "forward"] as const)("refuses creation when its signature exists in the preceding %s", (history) => {
    const sample = fixture(undefined, history);
    try {
      sample.apply(sample.change); const head = sample.commit("Creation collides with history");
      for (const gate of gates(sample, head)) expect(gate).toThrow(/definition drifted/u);
    } finally { sample.cleanup(); }
  });
});
