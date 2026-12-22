import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { assertAdmittedPlatformForward, assertDescendantSourceRelease, isExpandOnlyPlatformForward } from "./oss-source-release-contract.ts";
import { assertManagedInvoicingStatements, assertPortableCreationStatements, MANAGED_BASELINE, REVIEWED_FORWARD_PATH, readReviewedForwardRegistry, reviewedFunctionDefinitions, sqlSha256, type ReviewedForwardRegistry } from "./reviewed-platform-forward.ts";
import { SYNTHETIC_TREE, cleanupSourcePreviewSeeds, createReplacementHelpers, json } from "./fixtures/source-preview-release-fixture.ts";

describe("exact reviewed replacement admission in both gates (M09 and portable)", () => {
  afterAll(cleanupSourcePreviewSeeds);
  const { fixture, gates } = createReplacementHelpers();
  describe("M09 exact seven-forward admission", () => {
    const approved = readReviewedForwardRegistry(readFileSync(new URL(`../${REVIEWED_FORWARD_PATH}`, import.meta.url)));
    const entries = [...approved.portableCreationForwards!.filter(entry => entry.path.includes("invoicing")),
      ...approved.portableReplacementForwards!.filter(entry => entry.path.includes("invoicing")), ...approved.managedInvoicingForwards!];
    function readActual(root: string) {
      return entries.map(entry => {
        const fixture = join(root, "scripts/fixtures", entry.path.split("/").at(-1)!);
        const landed = join(root, entry.path);
        const source = existsSync(landed) ? landed : fixture;
        const bytes = readFileSync(source);
        expect(bytes.equals(readFileSync(fixture)), `Reviewed forward release bytes differ from fixture: ${entry.path}`).toBe(true);
        return { ...entry, source, bytes: bytes.toString("utf8") };
      });
    }
    const actual = readActual(fileURLToPath(new URL("../", import.meta.url)));
    it("selects landed bytes, falls back before introduction and refuses landed byte drift", () => {
      const root = mkdtempSync(join(tmpdir(), "openlup-m09-release-bytes-"));
      try {
        mkdirSync(join(root, "scripts/fixtures"), { recursive: true });
        for (const entry of entries) {
          const name = entry.path.split("/").at(-1)!;
          cpSync(new URL(`./fixtures/${name}`, import.meta.url), join(root, "scripts/fixtures", name));
        }
        const entry = entries[0]!;
        expect(readActual(root)[0]!.source).toBe(join(root, "scripts/fixtures", entry.path.split("/").at(-1)!));
        const landed = join(root, entry.path);
        mkdirSync(dirname(landed), { recursive: true });
        cpSync(join(root, "scripts/fixtures", entry.path.split("/").at(-1)!), landed);
        expect(readActual(root)[0]!.source).toBe(landed);
        writeFileSync(landed, Buffer.concat([readFileSync(landed), Buffer.from(" ")]));
        expect(() => readActual(root)).toThrow(`Reviewed forward release bytes differ from fixture: ${entry.path}`);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it("admits every final file through both gates and refuses byte, browser grant, definer and unpinned replacement plants", () => {
      // Keep exact preimages, rather than replaying an unrelated multi-megabyte
      // managed graph in every process plant. Real PostgreSQL owns graph proof.
      const managedSource = readFileSync(new URL(`../${MANAGED_BASELINE}`, import.meta.url), "utf8");
      const extract = (source:string,name:string) => { const start=source.indexOf(`CREATE FUNCTION public.${name}(`); const end=source.indexOf("\n$$;",start); if(start<0||end<0)throw new Error("Missing exact preimage");return source.slice(start,end+4); };
      const managedBaseline = ["accounting_invoice_correction_outbox_claim","accounting_invoice_correction_outbox_fail","accounting_invoice_correction_outbox_succeed"].map(name=>extract(managedSource,name)).join("\n");
      const nativeBaseline = extract(readFileSync(new URL("../db/platform/migrations/20260815150000_payment_truth_reconciliation.sql",import.meta.url),"utf8"),"payment_truth_apply_terminal");
      const replacement=actual.find(entry=>entry.path.includes("payment_decoupling"))!.bytes;
      const oldStart=nativeBaseline.indexOf("    SELECT COALESCE(jsonb_agg(");
      const oldEnd=nativeBaseline.indexOf("    IF v_order.subscription_cycle_id",oldStart);
      const newStart=replacement.indexOf("    -- Capture owed work only;");
      const newEnd=replacement.indexOf("    IF v_order.subscription_cycle_id",newStart);
      expect(replacement.slice(0,newStart)).toBe(nativeBaseline.slice(0,oldStart).replace("CREATE FUNCTION","CREATE OR REPLACE FUNCTION"));
      expect(replacement.slice(newEnd)).toBe(nativeBaseline.slice(oldEnd)+"\n");
      const native = { ...JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!), forward:[] };
      native.baseline.sha256=sqlSha256(nativeBaseline);
      const extra:Record<string,string> = { [MANAGED_BASELINE]:managedBaseline, [native.baseline.file]:nativeBaseline, "config/platform-migration-manifest.json":json(native) };
      const sample = fixture(registry => {
        registry.baselineSha256 = sqlSha256(managedBaseline);
        registry.portableCreationForwards = structuredClone(approved.portableCreationForwards);
        registry.portableReplacementForwards = structuredClone(approved.portableReplacementForwards);
        registry.managedInvoicingForwards = structuredClone(approved.managedInvoicingForwards);
      }, null, false, false, extra);
      const append = (plant?: { path:string; bytes:string }) => {
        const manifest = structuredClone(native);
        const change: Record<string,string> = {};
        for (const entry of actual) {
          const bytes = plant?.path === entry.path ? plant.bytes : entry.bytes;
          change[entry.path] = bytes;
          if (entry.path.startsWith("db/")) manifest.forward.push({ file:entry.path, sha256:sqlSha256(bytes) });
        }
        manifest.forward.sort((a: {file:string},b: {file:string}) => a.file.localeCompare(b.file));
        change["config/platform-migration-manifest.json"] = json(manifest);
        sample.apply(change);
      };
      try {
        append();
        const head = sample.commit("Exact M09 final files");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
        for (const entry of actual) {
          expect(entry.path.split("/").at(-1)!.slice(0,14) > "20261022185100").toBe(true);
          expect(sqlSha256(entry.bytes)).toBe(entry.sha256);
          const nativeTriggerPlants: string[] = [];
          if (approved.portableCreationForwards!.some(item => item.path === entry.path)) {
            const table = /^CREATE TABLE (public\.[a-z_]+)/mu.exec(entry.bytes)![1]!;
            const bytes = entry.bytes + `\nCREATE FUNCTION public.zz_trigger() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END; $$;\nCREATE TRIGGER injected AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.zz_trigger();`;
            // An in-file trigger function passes structural classification;
            // M09's whole-file pin, rather than that classifier, excludes it.
            expect(() => assertPortableCreationStatements(Buffer.from(bytes), [])).not.toThrow();
            nativeTriggerPlants.push(bytes);
          }
          for (const bytes of [entry.bytes + " ", entry.bytes + "\nGRANT EXECUTE ON FUNCTION public.existing() TO anon;\n",
            entry.bytes.replace(/LANGUAGE (?:plpgsql|sql)/u, "LANGUAGE plpgsql SECURITY DEFINER"),
            entry.bytes + "\nCREATE OR REPLACE FUNCTION public.unpinned() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;\n", ...nativeTriggerPlants]) {
            expect(() => assertAdmittedPlatformForward(sample.repo,sample.approval,head,entry.path,Buffer.from(bytes))).toThrow(`non-expand-only forward differs from reviewed replacement path or bytes: ${entry.path}`);
            expect(() => assertAdmittedPlatformForward(sample.repo,sample.rootCommit,head,entry.path,Buffer.from(bytes),true)).toThrow(`non-expand-only forward differs from reviewed replacement path or bytes: ${entry.path}`);
          }
        }
        sample.run(["checkout","--detach",sample.rootCommit]);
        sample.apply({[REVIEWED_FORWARD_PATH]:json(sample.registry)});
        append();
        const selfApproved=sample.commit("M09 SQL and its own approval together");
        for(const entry of actual) {
          expect(()=>assertAdmittedPlatformForward(sample.repo,sample.rootCommit,selfApproved,entry.path,Buffer.from(entry.bytes))).toThrow(/approved separately/u);
          expect(()=>assertAdmittedPlatformForward(sample.repo,sample.rootCommit,selfApproved,entry.path,Buffer.from(entry.bytes),true)).toThrow(/approved separately/u);
        }
        // These approval commits deliberately repin malicious bytes: semantic
        // refusals must run after the whole-file and function hashes pass.
        for (const entry of actual) {
          for (const kind of ["attributes","statement", ...(entry.path.startsWith("supabase/") ? ["search-path"] : []), ...(entry.path.includes("durable_duties") ? ["view-options"] : [])]) {
            sample.run(["checkout","--detach",sample.approval]);
            const bytes=kind === "attributes"
              ? entry.path.includes("payment_decoupling") ? entry.bytes.replace("LANGUAGE plpgsql\nSET", "LANGUAGE plpgsql\nSECURITY DEFINER\nSET") : entry.bytes.replace(/SECURITY (?:INVOKER|DEFINER)/u,entry.path.startsWith("supabase/") ? "SECURITY INVOKER" : "SECURITY DEFINER")
              : kind === "search-path" ? entry.bytes.replace(/SET search_path = public, pg_catalog/gu, "SET search_path = public")
              : kind === "view-options" ? entry.bytes.replace("WITH (security_invoker=true)", "WITH (security_invoker=false)")
              : entry.bytes+"\nGRANT SELECT ON public.invoicing_duties TO anon;\n";
            expect(bytes, `${entry.path}: ${kind} plant must change actual bytes`).not.toBe(entry.bytes);
            const repinned=structuredClone(sample.registry);
            const binding=[...repinned.portableCreationForwards!,...repinned.portableReplacementForwards!,...repinned.managedInvoicingForwards!].find(item=>item.path===entry.path)!;
            binding.sha256=sqlSha256(bytes);
            if ("functions" in binding) {
              const definitions=reviewedFunctionDefinitions(Buffer.from(bytes));
              for (const fn of binding.functions) fn.afterSha256=definitions.get(fn.signature)!;
            }
            sample.apply({[REVIEWED_FORWARD_PATH]:json(repinned)});
            const control=sample.commit("Repinned semantic plant control");
            append({path:entry.path,bytes});
            const planted=sample.commit("Repinned semantic plant feature");
            expect(() => assertAdmittedPlatformForward(sample.repo,control,planted,entry.path,Buffer.from(bytes)),`${entry.path}: ${kind}`).toThrow(/attributes|statement|privilege|unsupported|only one/u);
            expect(() => assertAdmittedPlatformForward(sample.repo,sample.rootCommit,planted,entry.path,Buffer.from(bytes),true)).toThrow(/attributes|statement|privilege|unsupported|only one/u);
          }
        }
        sample.run(["checkout","--detach",sample.approval]);
        append(); sample.commit("Managed entries introduced");
        const modified=structuredClone(sample.registry);modified.managedInvoicingForwards![2]!.sha256="a".repeat(64);
        sample.apply({[REVIEWED_FORWARD_PATH]:json(modified)});
        const changed=sample.commit("Managed approval modified after introduction");
        expect(() => assertAdmittedPlatformForward(sample.repo,sample.rootCommit,changed,actual.at(-1)!.path,Buffer.from(actual.at(-1)!.bytes),true)).toThrow(/approved separately/u);
      } finally { sample.cleanup(); }
    }, 120_000);
    it("keeps structural managed and native refusals even with otherwise repinned malicious bytes", () => {
      for (const entry of actual) {
        const creation = approved.portableCreationForwards!.some(item => item.path === entry.path);
        const managed = entry.path.startsWith("supabase/");
        if (!creation && !managed) continue;
        const check = (bytes:string) => managed ? assertManagedInvoicingStatements(Buffer.from(bytes),entry.path) : assertPortableCreationStatements(Buffer.from(bytes),[]);
        expect(() => check(entry.bytes)).not.toThrow();
        const plants: [string, string, RegExp][] = [
          ["browser grant", entry.bytes + "\nGRANT SELECT ON public.invoicing_duties TO anon;", /reviewed/u],
          ["unpinned replacement", entry.bytes + "\nCREATE OR REPLACE FUNCTION public.unpinned() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;", /reviewed/u],
          ["security attribute", managed ? entry.bytes.replace("SECURITY DEFINER", "SECURITY INVOKER") : entry.bytes.replace("SECURITY INVOKER", "SECURITY DEFINER"), /reviewed/u],
          ["escape string", entry.bytes + "\nCREATE VIEW public.zz AS SELECT E'escape';", /reviewed/u],
        ];
        if (managed) {
          plants.push(
            ["browser execute grant", entry.bytes.replace("TO service_role", "TO authenticated"), /^reviewed managed invoicing refuses statement or donor attribute drift$/u],
            ["missing GRANT", entry.bytes.replace(/^GRANT EXECUTE[^\n]*\n/mu, ""), /^reviewed managed invoicing has missing definitions or service-only ACLs$/u],
            ["missing REVOKE", entry.bytes.replace(/^REVOKE ALL ON FUNCTION[^\n]*\n/mu, ""), /^reviewed managed invoicing has missing definitions or service-only ACLs$/u],
            ...["public, pg_temp", "pg_catalog, public"].map((path): [string, string, RegExp] =>
              [`search_path = ${path}`, entry.bytes.replace("SET search_path = public, pg_catalog", `SET search_path = ${path}`), /^reviewed managed invoicing refuses statement or donor attribute drift$/u]),
          );
          if (!entry.path.includes("compatibility")) plants.push(
            ["CREATE OR REPLACE in creation file", entry.bytes.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"), /^reviewed managed invoicing definition or attributes drifted$/u],
          );
        } else {
          // The target is created in this file: the missing in-file trigger
          // function, rather than an unknown table, causes this refusal.
          const table = /^CREATE TABLE (public\.[a-z_]+)/mu.exec(entry.bytes)![1]!;
          plants.push(
            ["trigger function not defined in file", entry.bytes + `\nCREATE TRIGGER injected AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.existing();`, /^reviewed portable creation refuses an unsupported statement, pre-existing target or function attributes: CREATE TRIGGER injected /u],
            ["unsupported view WITH option", entry.bytes + "\nCREATE VIEW public.zz WITH (security_barrier=true) AS SELECT 1;", /^reviewed portable creation refuses an unsupported statement, pre-existing target or function attributes: CREATE VIEW public\.zz WITH \(security_barrier=true\) AS SELECT 1;$/u],
          );
        }
        for (const [name, bytes, refusal] of plants) {
          expect(bytes, `${entry.path}: ${name} must change the source`).not.toBe(entry.bytes);
          expect(() => check(bytes), `${entry.path}: ${name}`).toThrow(refusal);
        }
      }
      const cutover=actual.find(entry=>entry.path.includes("durable_duties"))!.bytes;
      const cutoverSeed = /^INSERT INTO public\.invoicing_cutover\([\s\S]*?;/mu.exec(cutover)![0];
      for(const bytes of [cutover.replace("SELECT 'paid',id", "SELECT 'paid',gen_random_uuid()"),
        cutover.replace("FROM public.commerce_settlement_transitions\n  UNION", "FROM public.commerce_orders\n  UNION"),
        cutover.replace("ON CONFLICT DO NOTHING;", "ON CONFLICT DO UPDATE SET source_kind='paid';"),
        cutover+"\n"+cutoverSeed]) {
        expect(()=>assertPortableCreationStatements(Buffer.from(bytes),[])).toThrow(/^reviewed portable creation refuses an unsupported statement, pre-existing target or function attributes: INSERT INTO public\.invoicing_cutover/u);
      }
      for (const index of [0,1,2]) for (const probe of ["path","missing","replacement class","extra signature","extra key","swapped"] as const) {
        const registry = structuredClone(approved);
        const entry = registry.managedInvoicingForwards![index]!;
        if (probe === "path") entry.path += ".extra";
        if (probe === "missing") registry.managedInvoicingForwards!.pop();
        if (probe === "replacement class") entry.functions[0]!.beforeSha256 = index===1 ? null : "0".repeat(64);
        if (probe === "extra signature") entry.functions[0]!.signature = "public.unpinned()";
        if (probe === "extra key") Object.assign(entry,{extra:true});
        if (probe === "swapped") [registry.managedInvoicingForwards![0],registry.managedInvoicingForwards![1]]=[registry.managedInvoicingForwards![1]!,registry.managedInvoicingForwards![0]!];
        expect(() => readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(/managed invoicing/u);
      }
      for (const probe of ["path","signature","timestamp","dunning","null hash","swapped","duplicate","extra key","binding key"] as const) {
        const registry=structuredClone(approved), entry=registry.portableReplacementForwards![1]!;
        if(probe==="extra key")Object.assign(entry,{extra:true});
        if(probe==="binding key")Object.assign(entry.functions[0]!,{extra:true});
        if(probe==="path")entry.path=entry.path.replace("192000","192001");
        if(probe==="signature")entry.functions[0]!.signature="public.unpinned()";
        if(probe==="timestamp")entry.functions[0]!.signature=entry.functions[0]!.signature.replace("timestamptz","timestamp with time zone");
        if(probe==="dunning")entry.functions[0]!.signature=registry.portableReplacementForwards![0]!.functions[0]!.signature;
        if(probe==="null hash")Object.assign(entry.functions[0]!,{beforeSha256:null});
        if(probe==="swapped")registry.portableReplacementForwards!.reverse();
        if(probe==="duplicate")entry.path=registry.portableReplacementForwards![0]!.path;
        expect(()=>readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(/portable replacement/u);
      }
      for(const length of [3,4,6]) {
        const registry=structuredClone(approved);
        registry.portableCreationForwards=Array.from({length},(_,i)=>structuredClone(approved.portableCreationForwards![i%5]!));
        expect(()=>readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(/portable creation/u);
      }
    });
  });
  describe("portable reviewed creation", () => {
    const manifestPath = "config/platform-migration-manifest.json";
    const portableBaseline = "db/platform/migrations/00000000000000_platform_baseline.sql";
    const approved = readReviewedForwardRegistry(readFileSync(new URL(`../${REVIEWED_FORWARD_PATH}`, import.meta.url)));
    const bindings = approved.portableCreationForwards!.slice(0, 2);
    // Immutable snapshots let the control PR test the exact future SQL without
    // introducing it into either installation chain or depending on Git history.
    const exact = bindings.map(({ path }) => readFileSync(new URL(`./fixtures/${path.split("/").at(-1)}`, import.meta.url), "utf8"));
    const prior = "CREATE TABLE public.fulfillment_shipments (id uuid);\nCREATE TABLE public.commerce_order_holds (id uuid);\nCREATE TABLE public.subscription_cycles (id uuid);";
    function creationFixture(contents = exact, repin = false, history = "", historyInForward = false) {
      const manifest = JSON.parse(SYNTHETIC_TREE[manifestPath]!);
      const baseline = prior + (historyInForward ? "" : history);
      manifest.baseline.sha256 = sqlSha256(baseline);
      const priorPath = "db/platform/migrations/20261022070000_existing.sql";
      if (historyInForward) manifest.forward.push({ file: priorPath, sha256: sqlSha256(history) });
      const sample = fixture(undefined, null, false, false, { [portableBaseline]: baseline, [manifestPath]: json(manifest), ...(historyInForward ? { [priorPath]: history } : {}) });
      sample.registry.portableCreationForwards = structuredClone(bindings);
      if (repin) sample.registry.portableCreationForwards.forEach((entry, index) => { entry.sha256 = sqlSha256(contents[index]!); });
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.approval = sample.commit("Separate portable creation approval");
      const append = (paths = bindings.map(({ path }) => path)) => {
        const next = structuredClone(manifest);
        paths.forEach((path, index) => { next.forward.push({ file: path, sha256: sqlSha256(contents[index]!) }); });
        sample.apply({ ...Object.fromEntries(paths.map((path, index) => [path, contents[index]!])), [manifestPath]: json(next) });
      };
      return { ...sample, append };
    }
    it("admits both exact P4 files through CI and release admission, with their actual hashes", () => {
      const sample = creationFixture();
      try {
        exact.forEach((sql, index) => { expect(sqlSha256(sql)).toBe(bindings[index]!.sha256); expect(isExpandOnlyPlatformForward(sql)).toBe(false); });
        sample.append(); const head = sample.commit("Exact portable creations");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it("admits transaction boundaries and comments only on newly created objects", () => {
      const contents = [exact[0]! + `
BEGIN;
COMMENT ON FUNCTION public.commerce_fulfillment_provider_command_guard() IS 'Guard';
COMMENT ON INDEX public.idx_fulfillment_provider_commands_claim IS 'Claim index';
COMMENT ON TRIGGER commerce_fulfillment_provider_command_guard ON public.commerce_fulfillment_provider_commands IS 'Guard trigger';
COMMIT;
`, exact[1]!];
      const sample = creationFixture(contents, true);
      try {
        sample.append([bindings[0]!.path]); const head = sample.commit("Creation comments and transaction");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it.each(["byte", "path", "version"])("refuses an unpinned portable creation %s in both gates", (probe) => {
      const contents = [...exact];
      if (probe === "byte") contents[0] += " ";
      const sample = creationFixture(contents);
      try {
        const paths = bindings.map(({ path }) => path);
        if (probe !== "byte") paths[0] = paths[0]!.replace(probe === "path" ? "fulfillment_command_ledger" : "20261022080000", probe === "path" ? "unlisted" : "20261022080001");
        sample.append(paths); const head = sample.commit("Unpinned portable creation");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement path or bytes/u);
      } finally { sample.cleanup(); }
    });
    it("admits doubled standard quotes and backslashes or escape strings inside a dollar body", () => {
      const contents = [exact[0]! + `
CREATE TABLE public.zz_quotes (c text DEFAULT 'it''s', "double""quote" text);
CREATE VIEW public.zz_quotes_view AS SELECT 'it''s';
CREATE FUNCTION public.zz_body() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $$ SELECT E'a\\b'; $$;
`, exact[1]!];
      const sample = creationFixture(contents, true);
      try {
        sample.append(); const head = sample.commit("Standard creation quotes and dollar body");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it.each([
      ...["PUBLIC", "anon", "authenticated", "service_role"].map((role) => `GRANT SELECT ON public.fulfillment_provider_attempts TO ${role};`),
      "CREATE OR REPLACE FUNCTION public.existing() RETURNS text LANGUAGE sql AS $$ SELECT 'changed'; $$;",
      "CREATE OR REPLACE VIEW public.existing AS SELECT 1;",
      "CREATE OR REPLACE TRIGGER existing BEFORE INSERT ON public.subscription_cycles FOR EACH ROW EXECUTE FUNCTION public.commerce_fulfillment_provider_command_guard();",
      "ALTER TABLE public.subscription_cycles ADD COLUMN extra text;",
      "DROP TABLE public.subscription_cycles;",
      "CREATE TABLE public.zz_t (c text DEFAULT 'a\\'); DROP TABLE public.subscriptions; -- '\nCREATE TABLE public.zz_following (id text);",
      "CREATE VIEW public.zz_v AS SELECT 'a\\'; GRANT SELECT ON public.subscriptions TO anon; -- '\nCREATE TABLE public.zz_following (id text);",
      'CREATE VIEW public.zz_v AS SELECT 1 AS "a\\"; GRANT SELECT ON public.subscriptions TO anon; -- "\nCREATE TABLE public.zz_following (id text);',
      "CREATE VIEW public.zz_v AS SELECT E'one';",
      "/* outer /* inner */ CREATE VIEW public.zz_v AS SELECT 1; */ GRANT SELECT ON public.subscriptions TO anon;",
      "CREATE VIEW public.zz_v AS SELECT U&'plain';",
      'CREATE VIEW public.zz_v AS SELECT 1 AS U&"plain";',
      'CREATE VIEW public.zz_v AS SELECT 1 AS "a;b";',
      'CREATE VIEW public.zz_v AS SELECT 1 AS "a$b";',
      "CREATE VIEW public.zz_v AS SELECT 1 AS x$$; GRANT SELECT ON public.subscriptions TO anon; SELECT 1 AS y$$;",
      "CREATE VIEW public.zz_v AS SELECT 1 AS x$$; DROP TABLE public.subscriptions; CREATE VIEW public.zz_w AS SELECT 1 AS y$$;",
      ...["x$1", "x$$", "_$$", "x0$$", "é$$", "é", '"é"', "1\u00a0", "1\ufeff"].map((alias) => `CREATE VIEW public.zz_v AS SELECT 1 AS ${alias};`),
      "CREATE VIEW public.zz_v AS SELECT $$one$$;",
      "CREATE VIEW public.zz_v AS SELECT $1;",
      "CREATE VIEW public.zz_v AS SELECT 'unterminated;",
      'CREATE VIEW public.zz_v AS SELECT 1 AS "unterminated;',
      "CREATE VIEW public.zz_v AS SELECT 1",
      "CREATE VIEW public.zz_v AS SELECT 1; GRANT SELECT ON public.subscriptions TO anon;",
      "CREATE FUNCTION public.zz_named() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $fn$ SELECT 'one'; $fn$;",
      "CREATE FUNCTION public.zz_different() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $fn$ SELECT $$one$$; $fn$; GRANT SELECT ON public.subscriptions TO anon;",
      "CREATE VIEW public.zz_v AS SELECT -- 'misleading opening\n'line one\nline two'; GRANT SELECT ON public.subscriptions TO anon;",
      'CREATE VIEW public.zz_v AS SELECT 1 AS -- "misleading opening\n"line one\nline two"; GRANT SELECT ON public.subscriptions TO anon;',
      "CREATE TABLE public.zz_t (id text) INHERITS (public.commerce_settings);",
      "CREATE TABLE public.zz_t (id integer DEFAULT (SELECT 1));",
      "CREATE TABLE public.zz_t (id integer); DELETE FROM public.subscriptions;",
      "CREATE INDEX zz_idx ON public.fulfillment_provider_attempts (id) INCLUDE (id) TABLESPACE app;",
      "CREATE FUNCTION public.bad() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT 'bad'; $$;",
      "CREATE FUNCTION public.bad() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $$ SELECT 'bad'; $$ SECURITY DEFINER;",
      "CREATE FUNCTION public.bad() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $$ select 1 $$ SECURITY DEFINER SET statement_timeout = $$0$$;",
      "CREATE FUNCTION public.bad() RETURNS text LANGUAGE sql SET search_path=pg_catalog AS $body$ select 1 $body$ SECURITY DEFINER SET statement_timeout = $body$0$body$;",
      "CREATE TRIGGER bad BEFORE INSERT ON public.subscription_cycles FOR EACH ROW EXECUTE FUNCTION public.existing();",
      "CREATE TRIGGER bad BEFORE INSERT ON app.existing FOR EACH ROW EXECUTE FUNCTION public.commerce_fulfillment_provider_command_guard();",
      "CREATE INDEX bad ON public.subscription_cycles (id);",
      "CREATE TABLE app.bad (id uuid);",
      "CREATE TABLE public.subscription_cycles (id uuid);",
      "REVOKE ALL ON public.subscription_cycles FROM PUBLIC, anon, authenticated;",
      "REVOKE ALL ON FUNCTION public.existing() FROM PUBLIC;",
      "REVOKE ALL ON public.fulfillment_provider_attempts FROM service_role;",
      "COMMENT ON TABLE public.subscription_cycles IS 'unrelated';",
      "COMMENT ON FUNCTION public.existing() IS 'unrelated';",
      "INSERT INTO public.subscription_cycles (id) VALUES ('existing') ON CONFLICT DO NOTHING;",
      "INSERT INTO public.fulfillment_provider_attempts (id) SELECT id FROM public.subscription_cycles ON CONFLICT DO NOTHING;",
      "INSERT INTO public.fulfillment_provider_attempts (id) VALUES ('new') ON CONFLICT (id) DO UPDATE SET id = 'changed';",
      "DELETE FROM public.fulfillment_provider_attempts;",
      "DO $$ BEGIN NULL; END $$;",
      "CREATE SCHEMA extra;",
      "BEGIN;\r\nCOMMIT;",
      "-- control\u0001\n",
      "/* unterminated",
      "CREATE FUNCTION public.bad() RETURNS text LANGUAGE sql AS $$ unterminated",
    ])("refuses independently repinned creation statements in both gates: %s", (addition) => {
      const contents = [exact[0]! + "\n" + addition, exact[1]!];
      const sample = creationFixture(contents, true);
      try {
        sample.append(); const head = sample.commit("Repinned unsupported creation", { regenerate: false });
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed portable creation|reviewed replacement|control characters/u);
      } finally { sample.cleanup(); }
    });
    it.each([false, true].flatMap((inForward) => [
      "CREATE FUNCTION public.commerce_fulfillment_provider_command_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE TABLE public.fulfillment_provider_attempts (id uuid);",
      "CREATE TRIGGER commerce_fulfillment_provider_command_guard BEFORE UPDATE ON public.fulfillment_shipments FOR EACH ROW EXECUTE FUNCTION public.existing();",
    ].map((history) => [inForward, "\n" + history] as const)))("refuses existing objects from the preceding chain (forward: %s): %s", (inForward, history) => {
      const sample = creationFixture(exact, false, history, inForward);
      try {
        sample.append(); const head = sample.commit("Existing portable function name");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/pre-existing or duplicate object/u);
      } finally { sample.cleanup(); }
    });
    it.each(["simultaneous", "late", "changed"])("checks introduction-time portable creation approval: %s", (timing) => {
      const sample = creationFixture();
      try {
        if (timing !== "changed") {
          sample.apply({ [REVIEWED_FORWARD_PATH]: json({ ...sample.registry, portableCreationForwards: undefined }) });
          sample.approval = sample.commit("Before creation approval");
        }
        sample.append();
        if (timing === "simultaneous") sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
        let head = sample.commit("Creation introduction");
        if (timing !== "simultaneous") {
          if (timing === "changed") sample.registry.portableCreationForwards![0]!.sha256 = "1".repeat(64);
          sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
          head = sample.commit("Creation approval after introduction");
        }
        const [ci, release] = gates(sample, head);
        if (timing === "simultaneous") { expect(ci).not.toThrow(); expect(release).not.toThrow(); }
        else if (timing === "late") {
          // One PR range may bind its new SQL, but release cannot repair a bad mainline introduction.
          expect(ci).not.toThrow(); expect(release).toThrow(/approved separately/u);
        } else {
          expect(ci).toThrow(/path or bytes/u); expect(release).toThrow(/approved separately/u);
        }
      } finally { sample.cleanup(); }
    });
    it.each(["missing", "extra", "duplicate", "path", "hash", "fields", "replacement overlap"])("refuses malformed portable creation registry: %s", (probe) => {
      const registry = structuredClone(approved), entries = registry.portableCreationForwards!;
      if (probe === "missing") entries.pop();
      else if (probe === "extra") entries.push(structuredClone(entries[0]!));
      else if (probe === "duplicate") entries[1] = structuredClone(entries[0]!);
      else if (probe === "path") entries[0]!.path = "db/platform/migrations/20261022080000_unlisted.sql";
      else if (probe === "hash") entries[0]!.sha256 = "invalid";
      else if (probe === "fields") Object.assign(entries[0]!, { functions: [] });
      else registry.portableReplacementForwards![0]!.path = entries[0]!.path;
      expect(() => readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(/reviewed portable creation/u);
    });
  });
  describe("portable reviewed replacement", () => {
    const path = "db/platform/migrations/20261021120000_dunning_lifecycle_active_repair.sql";
    const priorPath = "db/platform/migrations/20260815090000_dunning_lifecycle_state.sql";
    const portableBaseline = "db/platform/migrations/00000000000000_platform_baseline.sql";
    const manifestPath = "config/platform-migration-manifest.json";
    const signature = "public.dunning_lifecycle_handle_failure(uuid,timestamptz,text,text,integer,timestamptz,text,text)";
    // Exact proposed bytes: keep active subscriptions active on dunning exhaustion (invariant repair).
    const exactSql = String.raw`-- Keep the portable subscription active when the canonical retry cadence ends.
-- The same open case and pending order remain repairable through the existing
-- checkout token and captured settlement rail. Preserve the terminal automatic
-- retry verdict and final notice; do not create a pause window or a second PSP.
-- migration:allow-function: forward replacement of the existing invoker routine;
-- its fixed search path and revoked browser/PUBLIC privileges remain unchanged.

CREATE OR REPLACE FUNCTION public.dunning_lifecycle_handle_failure(
  p_case_id uuid,
  p_occurred_at timestamptz,
  p_failure_class text,
  p_failure_reason text,
  p_retry_attempt integer,
  p_next_retry_at timestamptz,
  p_template_slug text,
  p_recovery_url_path text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_case public.subscription_dunning_cases;
  v_notification_id uuid;
  v_event_id uuid;
  v_at timestamptz := COALESCE(p_occurred_at, now());
BEGIN
  SELECT * INTO v_case FROM public.subscription_dunning_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_dunning_case_not_found';
  END IF;
  IF v_case.status <> 'open' THEN
    RETURN jsonb_build_object(
      'caseId', v_case.id, 'caseStatus', v_case.status, 'paused', false, 'terminal', true
    );
  END IF;

  IF p_next_retry_at IS NOT NULL THEN
    UPDATE public.subscription_dunning_cases
    SET retry_attempt = GREATEST(COALESCE(p_retry_attempt, v_case.retry_attempt + 1), 1),
        next_retry_at = p_next_retry_at,
        failure_class = COALESCE(p_failure_class, failure_class),
        failure_reason = COALESCE(p_failure_reason, failure_reason),
        updated_at = v_at
    WHERE id = v_case.id
    RETURNING * INTO v_case;

    v_notification_id := public.dunning_lifecycle_queue_notice(
      v_case.id, 'payment_failed', p_template_slug, v_case.retry_attempt, p_recovery_url_path
    );
    RETURN jsonb_build_object(
      'caseId', v_case.id, 'caseStatus', v_case.status, 'notificationId', v_notification_id,
      'retryAttempt', v_case.retry_attempt, 'paused', false, 'terminal', false
    );
  END IF;

  UPDATE public.subscription_dunning_cases
  SET retry_attempt = GREATEST(COALESCE(p_retry_attempt, v_case.retry_attempt), v_case.retry_attempt),
      next_retry_at = NULL,
      failure_class = COALESCE(p_failure_class, failure_class),
      failure_reason = COALESCE(p_failure_reason, failure_reason),
      updated_at = v_at
  WHERE id = v_case.id
  RETURNING * INTO v_case;

  v_notification_id := public.dunning_lifecycle_queue_notice(
    v_case.id, 'payment_expired', p_template_slug, 0, p_recovery_url_path
  );

  INSERT INTO public.subscription_events (
    subscription_id, event_type, idempotency_key, payload, occurred_at
  ) VALUES (
    v_case.subscription_id, 'dunning_ladder_exhausted',
    'dunning-exhausted:' || v_case.id::text,
    jsonb_build_object('caseId', v_case.id, 'retryAttempt', v_case.retry_attempt),
    v_at
  )
  ON CONFLICT ON CONSTRAINT subscription_events_subscription_id_idempotency_key_key DO NOTHING
  RETURNING id INTO v_event_id;

  RETURN jsonb_build_object(
    'caseId', v_case.id, 'caseStatus', v_case.status, 'notificationId', v_notification_id,
    'retryAttempt', v_case.retry_attempt, 'paused', false,
    'pauseWindowId', NULL, 'terminal', true
  );
END;
$$;
`;
    const approved = JSON.parse(readFileSync(new URL("../config/reviewed-platform-forwards.json", import.meta.url), "utf8")) as ReviewedForwardRegistry;
    const migration = readFileSync(new URL(`../${priorPath}`, import.meta.url), "utf8");
    const priorSql = migration.slice(migration.indexOf("CREATE FUNCTION public.dunning_lifecycle_handle_failure("), migration.indexOf("$$;", migration.indexOf("CREATE FUNCTION public.dunning_lifecycle_handle_failure(")) + 3);
    function portableFixture(edit?: (registry: ReviewedForwardRegistry) => void, prior = priorSql, inBaseline = false) {
      const manifest = JSON.parse(SYNTHETIC_TREE[manifestPath]!);
      const history = inBaseline ? { [portableBaseline]: prior } : { [priorPath]: prior };
      if (inBaseline) manifest.baseline.sha256 = sqlSha256(prior);
      else manifest.forward.push({ file: priorPath, sha256: sqlSha256(prior) });
      // Prior SQL belongs to the synthetic released root, before the separate control.
      const sample = fixture(undefined, null, false, false, { ...history, [manifestPath]: json(manifest) });
      sample.registry.portableReplacementForwards = structuredClone(approved.portableReplacementForwards!);
      edit?.(sample.registry);
      sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
      sample.approval = sample.commit("Separate portable approval and prior chain");
      const append = (sql = exactSql, targetPath = path) => {
        const next = structuredClone(manifest);
        next.forward.push({ file: targetPath, sha256: sqlSha256(sql) });
        sample.apply({ [targetPath]: sql, [manifestPath]: json(next) });
      };
      return { ...sample, append };
    }
    it.each([false, true])("admits the exact portable bytes in both gates (prior in baseline: %s)", (inBaseline) => {
      const sample = portableFixture(undefined, priorSql, inBaseline);
      try {
        const binding = sample.registry.portableReplacementForwards![0]!;
        expect(sqlSha256(exactSql)).toBe(binding.sha256);
        expect(reviewedFunctionDefinitions(Buffer.from(priorSql)).get(signature)).toBe(binding.functions[0]!.beforeSha256);
        expect(reviewedFunctionDefinitions(Buffer.from(exactSql)).get(signature)).toBe(binding.functions[0]!.afterSha256);
        expect(isExpandOnlyPlatformForward(exactSql)).toBe(false);
        sample.append(); const head = sample.commit("Exact portable feature");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it.each(["different function", "body byte", "body byte with file repinned", "body byte with definition repinned", "unlisted version", "unlisted path"])("refuses portable %s in both gates", (probe) => {
      const changed = exactSql.replace("'terminal', true", "'terminal', truE");
      const sample = portableFixture((registry) => {
        if (probe === "body byte with file repinned") registry.portableReplacementForwards![0]!.sha256 = sqlSha256(changed);
        if (probe === "body byte with definition repinned") registry.portableReplacementForwards![0]!.functions[0]!.afterSha256 = reviewedFunctionDefinitions(Buffer.from(changed)).get(signature)!;
      });
      try {
        const sql = probe === "different function" ? exactSql.replace("public.dunning_lifecycle_handle_failure(", "public.unrelated(") : probe.startsWith("body byte") ? changed : exactSql;
        const targetPath = probe === "unlisted version" ? path.replace("20261021120000", "20261021120001") : probe === "unlisted path" ? path.replace("active_repair", "unlisted") : path;
        sample.append(sql, targetPath); const head = sample.commit("Refused portable feature");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement|reviewed portable/u);
      } finally { sample.cleanup(); }
    });
    it.each(["other signature", "second entry", "third managed replacement", "invalid path", "null before hash"])("refuses registry repin: %s", (probe) => {
      const registry = structuredClone(approved);
      const forward = registry.portableReplacementForwards![0]!;
      if (probe === "other signature") forward.functions[0]!.signature = "public.unrelated(uuid,timestamptz,text,text,integer,timestamptz,text,text)";
      else if (probe === "second entry") registry.portableReplacementForwards!.push(structuredClone(forward));
      else if (probe === "third managed replacement") registry.replacementForwards.push(structuredClone(registry.replacementForwards[0]!));
      else if (probe === "invalid path") forward.path = "supabase/migrations/20261021120000_unlisted.sql";
      else forward.functions[0]!.beforeSha256 = null;
      expect(() => readReviewedForwardRegistry(Buffer.from(json(registry)))).toThrow(probe === "third managed replacement" ? /two replacement forwards/u : /reviewed portable replacement/u);
    });
    it.each(["GRANT EXECUTE ON FUNCTION public.dunning_lifecycle_handle_failure(uuid,timestamptz,text,text,integer,timestamptz,text,text) TO service_role;", "REVOKE ALL ON FUNCTION public.dunning_lifecycle_handle_failure(uuid,timestamptz,text,text,integer,timestamptz,text,text) FROM PUBLIC;", "second CREATE OR REPLACE", "BEGIN;", "header drift", "trailing SECURITY DEFINER"])("refuses independently repinned portable SQL: %s", (probe) => {
      const sql = probe === "second CREATE OR REPLACE" ? exactSql + exactSql : probe === "header drift" ? exactSql.replace("LANGUAGE plpgsql", "LANGUAGE plpgsql SECURITY DEFINER") : probe === "trailing SECURITY DEFINER" ? exactSql.replace("$$;", () => "$$ SECURITY DEFINER;") : `${exactSql}\n${probe}`;
      const sample = portableFixture((registry) => {
        const forward = registry.portableReplacementForwards![0]!;
        forward.sha256 = sqlSha256(sql);
        // Duplicate definitions refuse before their hashes can be collected.
        if (probe !== "second CREATE OR REPLACE") forward.functions[0]!.afterSha256 = reviewedFunctionDefinitions(Buffer.from(sql)).get(signature)!;
      });
      try {
        sample.append(sql); const head = sample.commit("Repinned unsupported portable SQL");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/reviewed replacement|reviewed portable/u);
      } finally { sample.cleanup(); }
    });
    it.each([false, true])("refuses portable before-hash drift (prior in baseline: %s)", (inBaseline) => {
      const sample = portableFixture(undefined, priorSql.replace("v_pause_window_id uuid;", "v_pause_window_id uuid; -- drift"), inBaseline);
      try {
        sample.append(); const head = sample.commit("Portable prior drift");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/definition drifted/u);
      } finally { sample.cleanup(); }
    });
    it("admits portable SQL and its repin with the matching manifest in the same feature", () => {
      const sample = portableFixture();
      try {
        sample.append(exactSql + "\n");
        sample.registry.portableReplacementForwards![0]!.sha256 = sqlSha256(exactSql + "\n");
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) });
        const head = sample.commit("Co-located portable feature");
        for (const gate of gates(sample, head)) expect(gate).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it("refuses adding unrelated future portable pins alongside one SQL introduction", () => {
      const sample = portableFixture((registry) => { delete registry.portableReplacementForwards; });
      try {
        sample.append();
        sample.registry.portableReplacementForwards = structuredClone(approved.portableReplacementForwards!);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Portable feature approves itself");
        for (const gate of gates(sample, head)) expect(gate).toThrow(/approved separately/u);
      } finally { sample.cleanup(); }
    });
    it("releases an earlier managed feature after a later portable control approval", () => {
      const sample = fixture();
      try {
        sample.apply(sample.change); sample.commit("Managed feature before portable control");
        sample.registry.portableReplacementForwards = structuredClone(approved.portableReplacementForwards!);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Later portable control");
        expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).not.toThrow();
      } finally { sample.cleanup(); }
    });
    it("binds the portable approval through later release controls", () => {
      const sample = portableFixture();
      try {
        sample.append(); sample.commit("Portable feature before changed approval");
        sample.registry.portableReplacementForwards![0]!.functions[0]!.afterSha256 = "f".repeat(64);
        sample.apply({ [REVIEWED_FORWARD_PATH]: json(sample.registry) }); const head = sample.commit("Altered portable approval");
        expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).toThrow(/approved separately/u);
      } finally { sample.cleanup(); }
    });
  });
});
