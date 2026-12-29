import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions,
  type QualifiedPostgresInstallation } from "@openlup/platform/migrations";
import { CATALOG_DRAFT_MAX_BYTES, canonicalCatalogDraftJson } from "@openlup/platform/catalog";
import { applyTaxCoverageRevision, evaluationDigest } from "@openlup/platform/tax";
// eslint-disable-next-line no-restricted-imports -- witness the reporting verifier's private result for a refusal
import { checkedQuoteResult } from "../../packages/platform/src/tax/digest.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";
import { readPlatformMigrationManifest, readPlatformMigrations, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { storeJourneyResources, type JourneyInstallation } from "../helpers/storeJourney.js";
import { installAccountMutations } from "./customerAccountMutations.fixture.js";
import { beginSql, claim, completeSql, exclusiveKind, fixture, invoke, quoteDigest, seal, verifiedAdapterMoney,
  type Claim, type JsonPath } from "./commerceQuoteV2StorageFixture.js";

const signature = "public.tax_calculation_adapter_money_v1(jsonb,jsonb,jsonb)";
const validateSql = "SELECT public.tax_calculation_adapter_money_v1($1::jsonb,$2::jsonb,$3::jsonb) AS result";
const roles = ["anon", "authenticated", "service_role"];
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const asJson = (value: unknown) => value === undefined ? null : JSON.stringify(value);
type Validation = { moneyText: string; resultDigest: string | null } | null;
async function validate(db: Pool | PoolClient, money: unknown, pin?: unknown, body?: unknown) {
  const { rows } = await db.query<{ result: Validation }>(validateSql, [asJson(money), asJson(pin), asJson(body)]);
  return rows[0]!.result;
}
function edit<T>(original: T, path: JsonPath, value: unknown): T {
  const copy = structuredClone(original);
  const parent = path.slice(0, -1).reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], copy);
  (parent as Record<string | number, unknown>)[path.at(-1)!] = value;
  return copy;
}

const resources = storeJourneyResources();
let store: JourneyInstallation;
let sample: Awaited<ReturnType<typeof verifiedAdapterMoney>>;
beforeAll(async () => {
  store = await resources.installation("adapter-money");
  sample = await verifiedAdapterMoney(await fixture(store), "final", true);
}, postgresSetupTimeoutMs);

async function claimVerifiedCompletion(source: Pick<JourneyInstallation, "owner" | "runtime">, extended: boolean,
  scenario: "ordinary" | "upgrade" | "expired" = "ordinary") {
  const value = await fixture(source);
  const now = Date.now() - (scenario === "expired" ? 90_000 : 0);
  // Pending frames must survive the populated migration, but never outlive the destination snapshot.
  const lifetime = scenario === "upgrade" ? Math.min(postgresSetupTimeoutMs, Date.parse(value.issued.evidenceExpiresAt) - now) : undefined;
  const { request, result, pin, body, invocation, identity } = await verifiedAdapterMoney(value, "final", extended, new Date(now).toISOString(), lifetime);
  expect(await applyTaxCoverageRevision(source.owner, { expectedHead: "coverage-a", document: {
    installationRef: identity.installationRef, accountRef: request.input.scope.accountRef, coverage: request.input.coverage, actorRef: "fixture",
  } })).toHaveProperty("coverageDigest", pin.coverage.digest);
  const grant = await invoke<Claim>(source.runtime, beginSql, { identity, invocation, operation: "claim", pin, recovery: pin.recovery });
  expect(grant.kind).toBe("claimed");
  const { outcome, contradiction, ...preimage } = body;
  const { calculationId, generation, claimToken } = grant;
  const envelope = { ...preimage, calculationId, generation, invocationDigest: grant.pin.invocationDigest };
  const { quoteId, status, schemaVersion, contractVersion, moneyDigest: _money, quoteDigest: _quote, ...money } = outcome.quote;
  const projection = { ...money, taxEvidence: { ...money.taxEvidence, calculationId,
    evidenceDigest: evaluationDigest("evaluation-evidence", envelope) } };
  const quote = { ...projection, quoteId, status, schemaVersion, contractVersion, moneyDigest: quoteDigest("commerce.quote-money.v2", projection) };
  const seal = { destination: body.destination, kind: exclusiveKind, requestDigest: pin.requestDigest,
    disposition: body.disposition, validUntil: body.validUntil, evidence: body.evidence, contradiction,
    outcome: { kind: "final", quote: { ...quote, quoteDigest: quoteDigest("commerce.quote.v2", quote) } } };
  const base = { identity, invocation, calculationId, generation, claimToken, operation: "complete", seal };
  const full = { ...base, seal: { ...seal, adapterMoneyResult: result.money } };
  return { base, full, expected: { kind: "terminal", outcome: seal.outcome, validUntil: seal.validUntil } };
}

it("rejects expired adapter money without completing the claim", async () => {
  const { full } = await claimVerifiedCompletion(store, true, "expired");
  const read = async () => (await store.owner.query("SELECT * FROM public.tax_calculations WHERE calculation_id=$1", [full.calculationId])).rows;
  const before = await read();
  expect(before).toHaveLength(1);
  await expect(invoke(store.runtime, completeSql, full)).rejects.toMatchObject({
    code: "55000", message: "tax_calculation_expired", detail: "/taxEvidence/expiresAt",
  });
  expect(await read()).toStrictEqual(before);
});

it("upgrades the populated installed predecessor in ledger order and preserves stored frames and replay", async () => {
  const predecessor = structuredClone(catalog);
  const expectedPaths = [unit!.file, activation.file];
  for (const plan of [predecessor, predecessor.qualified, predecessor.qualifiedAdmin]) {
    const boundary = plan.forward.findIndex(entry => entry.file === unit!.file);
    expect(boundary).toBeGreaterThanOrEqual(0);
    plan.forward = plan.forward.slice(0, boundary);
  }
  predecessor.qualified.objectInventorySha256.bootstrapMigrator.withRestore = await withPlatformCatalog(predecessor, async root => {
    const measurement = await installAccountMutations("bootstrap", true, "adapter-money-predecessor", root);
    try { return measurement.inventory; }
    finally { await measurement.close(); }
  });
  const paths = new Set([predecessor, predecessor.qualified, predecessor.qualifiedAdmin]
    .flatMap(plan => [plan.baseline, ...plan.forward]).map(unit => unit.file));
  const sourceCatalog = readPlatformMigrations(process.cwd());
  const before = [predecessor.qualified.baseline, ...predecessor.qualified.forward];
  const suffix = catalog.qualified.forward.slice(before.length - 1);
  const ledger = "SELECT catalog_path,sha256,position,executed_at::text FROM public.platform_schema_migrations ORDER BY position";

  const installation: QualifiedPostgresInstallation = {
    generation: "qualified-v2", roleMode: "installer-managed", bootstrapLogin: "postgres",
    migrationLogin: "postgres", runtimeLogin: "adapter_money_runtime", restoreLogin: "adapter_money_restore",
  };
  let instance: PostgresContainer | undefined, owner: Pool | undefined, runtime: Pool | undefined, migrator: Pool | undefined;
  const supplementRefusal = { code: "22023", message: "tax_invalid_input", detail: "/seal/adapterMoneyResult",
    hint: "Supply the original verified adapter money through the native tax completion adapter." };
  try {
    instance = await runPostgresContainer({ name: `adapter-money-upgrade-${process.pid}`, password: "synthetic-adapter-upgrade" });
    expect(await waitForPostgresTcpReady(instance.connectionString)).toBe(true);
    owner = new Pool({ connectionString: instance.connectionString });
    await owner.query(`CREATE ROLE adapter_money_runtime LOGIN NOINHERIT PASSWORD 'synthetic-adapter-upgrade';
      CREATE ROLE adapter_money_restore LOGIN NOINHERIT PASSWORD 'synthetic-adapter-upgrade'`);
    const runtimeUrl = new URL(instance.connectionString);
    runtimeUrl.username = installation.runtimeLogin;
    runtime = new Pool({ connectionString: runtimeUrl.href });
    const source = { owner, runtime, runtimeUrl: runtimeUrl.href };
    const binding = { connectionString: instance.connectionString };
    const migrationPool = new Pool({ ...binding, options: qualifiedPostgresStartupOptions(installation) });
    migrator = migrationPool;
    const options = { installation, poolFactory: () => migrationPool };
    const prior = createPlatformPostgresMigrationRunner(binding, { ...options, catalog: {
      readManifest: () => predecessor,
      readMigrations: () => ({ ...sourceCatalog, migrations: sourceCatalog.migrations.filter(unit => paths.has(unit.file)) }),
    } });
    expect(await prior.apply()).toStrictEqual({ applied: before.map(unit => unit.file) });
    const history = (await owner.query(ledger)).rows;
    expect(history).toHaveLength(before.length);
    expect((await owner.query("SELECT to_regprocedure($1) AS validator,to_regprocedure($2) AS reader", [signature, reader])).rows)
      .toStrictEqual([{ validator: null, reader: null }]);
    const createCase = async (extended: boolean) => {
      const completion = await claimVerifiedCompletion(source, extended, "upgrade");
      await expect(invoke(source.runtime, completeSql, completion.full)).rejects.toMatchObject({ code: "22023", message: "tax_invalid_input",
        detail: "/seal", hint: "Supply the documented input." });
      return completion;
    };
    const pending = [await createCase(false), await createCase(true)];
    const historical = [await createCase(false), await createCase(true)];
    const collisions = [await createCase(false), await createCase(true)];
    const complete = (wire: object) => invoke(source.runtime, completeSql, wire);
    for (const { base, expected } of historical) expect(await complete(base)).toStrictEqual(expected);
    const erasedIds: string[] = [];
    for (const { base } of collisions) {
      const evidence = base.seal.evidence.adapterEvidence;
      const { adapter, accountRef, mode } = evidence.scope;
      const digest = evaluationDigest("provider-calculation", {
        installationRef: base.identity.installationRef, adapter, accountRef, mode, providerRef: evidence.calculationRef,
      });
      const id = randomUUID();
      erasedIds.push(id);
      await owner.query("INSERT INTO public.tax_calculations(calculation_id,state,provider_digest) VALUES($1,'erased',$2)", [id, digest]);
    }
    const collision = { kind: "terminal", outcome: { kind: "refused", code: "tax_provider_reference_conflict", field: "/taxEvidence",
      remedy: "Reconcile the original calculation with the tax adapter owner before further work." } };
    type StoredRow = { xmin: string; ctid: string; incumbent: unknown; money: string | null; digest: string | null };
    const read = (db: Pool | PoolClient, id: string) => db.query<StoredRow>(`SELECT xmin::text, ctid::text,
      to_jsonb(r) - ARRAY['adapter_money_text','adapter_result_digest'] AS incumbent,
      to_jsonb(r)->>'adapter_money_text' AS money, to_jsonb(r)->>'adapter_result_digest' AS digest
      FROM public.tax_calculations r WHERE calculation_id=$1`, [id]).then(result => result.rows[0]!);
    const ids = [...pending, ...historical, ...collisions].map(({ base }) => base.calculationId).concat(erasedIds);
    const storedBefore = await Promise.all(ids.map(id => read(source.owner, id)));
    const expectedRows = new Map<string, StoredRow>();
    const db = await owner.connect();
    try {
      await db.query("BEGIN");
      for (const { base, expected } of [...pending, ...collisions]) {
        await db.query("SET LOCAL ROLE service_role");
        const reply = await invoke(db, completeSql, base);
        await db.query("RESET ROLE");
        if (collisions.some(candidate => candidate.base.calculationId === base.calculationId)) expect(reply).toMatchObject(collision);
        else expect(reply).toStrictEqual(expected);
        expectedRows.set(base.calculationId, await read(db, base.calculationId));
      }
    } finally { await db.query("ROLLBACK"); db.release(); }
    const attachments = () => source.owner.query(`SELECT tgname, oid::text, tgfoid::text, pg_get_triggerdef(oid) AS definition
      FROM pg_trigger WHERE tgname IN ('tax_calculation_guard','tax_calculation_privacy_guard') ORDER BY tgname`).then(result => result.rows);
    const routine = (signature: string) => source.owner.query(`SELECT oid::text, proowner::text, proacl, provolatile, prosecdef, proconfig
      FROM pg_proc WHERE oid=$1::regprocedure`, [signature]).then(result => result.rows[0]);
    const eraseDefinition = () => source.owner.query("SELECT pg_get_functiondef('public.tax_calculation_erase_v1(uuid)'::regprocedure) AS definition")
      .then(result => result.rows[0].definition);
    const replaced = ["public.tax_calculation_guard_v1()", "public.tax_calculation_transition_v1(jsonb,boolean)"];
    const originalTriggers = await attachments();
    const originalRoutines = await Promise.all(replaced.map(routine));
    const originalErase = await eraseDefinition();

    const upgrade = createPlatformPostgresMigrationRunner(binding, options);
    expect(await upgrade.status()).toStrictEqual({ applied: before.map(unit => unit.file), pending: suffix.map(unit => unit.file) });
    const { applied } = await upgrade.apply();
    expect(applied.slice(0, expectedPaths.length)).toStrictEqual(expectedPaths);
    expect(applied).toStrictEqual(suffix.map(unit => unit.file));
    const historyAfter = (await owner.query(ledger)).rows;
    expect(historyAfter.slice(0, history.length)).toStrictEqual(history);
    expect(historyAfter.slice(history.length).map(({ catalog_path, sha256, position }) => [catalog_path, sha256, position]))
      .toStrictEqual(suffix.map((unit, index) => [unit.file, unit.sha256, before.length + index]));
    expect(await upgrade.apply()).toStrictEqual({ applied: [] });
    expect(await Promise.all(ids.map(id => read(source.owner, id)))).toStrictEqual(storedBefore);
    expect(await attachments()).toStrictEqual(originalTriggers);
    expect(await Promise.all(replaced.map(routine))).toStrictEqual(originalRoutines);
    expect(await eraseDefinition()).toBe(originalErase);
    expect(await routine(reader)).toMatchObject({ proowner: originalRoutines[0].proowner, provolatile: "v",
      prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] });

    for (const { base, full, expected } of pending) {
      await expect(complete(base)).rejects.toMatchObject(supplementRefusal);
      expect(await complete(full)).toStrictEqual(expected);
      const stored = await read(source.owner, base.calculationId);
      expect(stored.incumbent).toStrictEqual(expectedRows.get(base.calculationId)!.incumbent);
      expect(stored).toMatchObject({ money: canonicalCatalogDraftJson(full.seal.adapterMoneyResult), digest: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      expect(await complete(full)).toStrictEqual(expected);
      expect(await read(source.owner, base.calculationId)).toStrictEqual(stored);
    }
    // Both upgraded seals carry valid money. Only the composed request has a closed domain.
    for (const { base } of pending) {
      const pair = (await source.runtime.query(`SELECT public.tax_calculation_read_adapter_money_v1($1)->>'status' AS status,
        public.tax_calculation_read_probe_v1($1,$2) AS probe`, [base.calculationId, base.seal.evidence.adapterDigest])).rows[0];
      expect(pair.status).toBe("final");
      if (base === pending[0]!.base) expect(pair.probe).toBeNull();
      else expect(pair.probe).toMatchObject({ result: { kind: "final", evidenceDigest: base.seal.evidence.adapterDigest } });
    }
    for (const { base, full, expected } of historical) {
      const stored = await read(source.owner, base.calculationId);
      expect(stored).toMatchObject({ money: null, digest: null });
      expect(await complete(base)).toStrictEqual(expected);
      expect(await complete(full)).toStrictEqual(expected);
      expect(await read(source.owner, base.calculationId)).toStrictEqual(stored);
    }
    for (const { base, full } of collisions) {
      const reply = await complete(full);
      expect(reply).toMatchObject(collision);
      const stored = await read(source.owner, base.calculationId);
      expect(stored.incumbent).toStrictEqual(expectedRows.get(base.calculationId)!.incumbent);
      expect(stored).toMatchObject({ money: null, digest: null });
      expect(await complete(full)).toStrictEqual(reply);
      expect(await read(source.owner, base.calculationId)).toStrictEqual(stored);
    }
  } finally { await closePostgres(instance, [owner, runtime, migrator].filter((pool): pool is Pool => pool !== undefined)); }
}, postgresSetupTimeoutMs);
afterAll(() => resources.close(), postgresTeardownTimeoutMs);

it.each([
  ["final", true], ["final", false], ["estimate", true], ["estimate", false],
] as const)("matches verifier bytes and digest for %s with composition=%s", async (purpose, extended) => {
  const { result, pin, body } = purpose === "final" && extended ? sample
    : await verifiedAdapterMoney(await fixture(store), purpose, extended);
  expect(result.money.components.map(row => row.ref)).toEqual([
    { kind: "merchandise", lineKey: "item-a", sourceOrdinal: 1 },
    { kind: "merchandise", lineKey: "item-b", sourceOrdinal: 2 },
    { kind: "delivery", bucketKey: "shipping-a" }, { kind: "delivery", bucketKey: "handling-a" },
  ]);
  expect(result.money.components[0]!.allocations).toHaveLength(2);
  const positions = result.money.components[0]!.final.taxPositions;
  expect(positions.map(row => row.rateDecimal)).toEqual(["7.2500", undefined]);
  expect(positions[1]).not.toHaveProperty("rateDecimal");
  expect(result.evidence.positions.fees.map(row => row.scope.kind).sort()).toEqual(["delivery", "order"]);
  const moneyText = canonicalCatalogDraftJson(result.money);
  const resultDigest = sha256(canonicalCatalogDraftJson(["platform.tax.adapter-result-seal.v1",
    [result.kind, sha256(moneyText), result.evidenceDigest]]));
  expect(await validate(store.owner, result.money, pin, body)).toStrictEqual({ moneyText, resultDigest });
  expect(await validate(store.owner, result.money)).toStrictEqual({ moneyText, resultDigest: null });
});

it("returns no money text or digest for a refused result or incomplete context", async () => {
  const { request, result, pin, body } = sample;
  const checked = checkedQuoteResult(request, { kind: "refused", code: "tax_invalid_input", field: "/input", remedy: "Correct the input." });
  expect(checked).toHaveProperty("result", undefined);
  expect(await validate(store.owner, undefined, pin, { ...body, evidence: null, outcome: { kind: "refused" } })).toBeNull();
  expect(await validate(store.owner, result.money, pin, { ...body, evidence: null, outcome: { kind: "refused" } })).toBeNull();
  for (const [candidatePin, candidateBody] of [[pin, undefined], [undefined, body], [null, null], [pin, null], [null, body]]) {
    expect(await validate(store.owner, result.money, candidatePin, candidateBody)).toBeNull();
  }
});

const zeroState = { amountMinor: 0, netMinor: 0, taxMinor: 0, totalMinor: 0, taxPositions: [] };
const emptyMoney = { amountBasis: "exclusive", components: [], fees: [], netTotal: 0, taxTotal: 0, feeTotal: 0, payableMinor: 0 };
const component = { ref: { kind: "merchandise", lineKey: "item-a", sourceOrdinal: 1 }, initial: zeroState, final: zeroState, allocations: [] };
const adjustment = { adjustmentRef: "discount-a", sequence: 1, basisReductionMinor: 1, netReductionMinor: 1, taxReductionMinor: 0,
  beforeMinor: 1, afterMinor: 0, before: { ...zeroState, amountMinor: 1, netMinor: 1, totalMinor: 1 }, after: zeroState };
const position = { positionRef: "position-a", jurisdictionRef: "district-a", taxableMinor: 0, taxMinor: 0 };
const fee = { feeKey: "fee-a", amountMinor: 0 };

it("enforces closed nesting, safe integers, reference length and exact rate spelling", async () => {
  const { money } = sample.result;
  const first = money.components[0]!, allocation = first.allocations[0]!, state = allocation.before;
  const paths: [JsonPath, unknown][] = [
    [[], { ...money, extra: 0 }], [[], null], [[], []], [["components"], null],
    [["components", 0], { ...first, extra: 0 }], [["components", 0, "ref"], { ...first.ref, extra: 0 }],
    [["components", 2, "ref"], { ...money.components[2]!.ref, sourceOrdinal: 1 }],
    [["components", 0, "allocations", 0], { ...allocation, extra: 0 }],
    [["components", 0, "allocations", 0, "before"], { ...state, extra: 0 }],
    [["components", 0, "final", "taxPositions", 0], { ...position, "rateDecimal?": "0" }],
    [["components", 0, "final", "taxPositions", 0], { ...position, taxMinor: undefined }],
    [["fees", 0], { ...fee, extra: 0 }], [["fees", 0, "feeKey"], ""], [["fees", 0, "feeKey"], "🧪".repeat(64) + "x"],
    [["components", 0, "ref", "sourceOrdinal"], 0], [["components", 0, "allocations", 0, "sequence"], 0],
    [["components", 0, "allocations", 0, "basisReductionMinor"], 0],
    ...[null, "1", -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(value => [["netTotal"], value] as [JsonPath, unknown]),
    ...[null, 0, "00", "00.1", ".1", "1.", "1.0000001", "9007199254.740992", "1\n"].map(value =>
      [["components", 0, "final", "taxPositions", 0, "rateDecimal"], value] as [JsonPath, unknown]),
  ];
  for (const [path, value] of paths) {
    const candidate = path.length ? edit(money, path, value) : value;
    expect(await validate(store.owner, candidate), JSON.stringify(path)).toBeNull();
  }
  const limit = { ...emptyMoney, netTotal: Number.MAX_SAFE_INTEGER,
    components: [{ ...component, final: { ...zeroState, taxPositions: [
      { ...position, positionRef: "🧪".repeat(64), rateDecimal: "9007199254.740991" },
      { ...position, positionRef: "position-b", rateDecimal: "0.010000" },
    ] } }], fees: [{ ...fee, feeKey: "a".repeat(128) }] };
  expect(await validate(store.owner, limit)).toStrictEqual({ moneyText: canonicalCatalogDraftJson(limit), resultDigest: null });
  const numericWire = JSON.stringify({ ...emptyMoney, netTotal: 1 }).replace('"netTotal":1', '"netTotal":1.00');
  expect((await store.owner.query<{ result: Validation }>(validateSql, [numericWire, null, null])).rows[0]!.result)
    .toStrictEqual({ moneyText: canonicalCatalogDraftJson({ ...emptyMoney, netTotal: 1 }), resultDigest: null });
  for (const [invalid, code] of [["\0", "22P05"], ["\uD800", "22P02"], ["\uDFFF", "22P02"]]) {
    await expect(store.owner.query(validateSql, [JSON.stringify({ ...emptyMoney, fees: [{ ...fee, feeKey: invalid }] }), null, null]))
      .rejects.toMatchObject({ code });
  }
});

function adapterMoneyAtByteLimit() {
  const state = () => ({ ...zeroState, taxPositions: Array.from({ length: 16 }, (_, i) =>
    ({ ...position, positionRef: "position-" + i, jurisdictionRef: "🧪" })) });
  const large = { ...emptyMoney, components: Array.from({ length: 192 }, (_, i) => ({
    ...component, ref: { ...component.ref, lineKey: "item-" + i, sourceOrdinal: i + 1 }, initial: state(), final: state(),
  })) };
  const positions = large.components.flatMap(({ initial, final }) => [...initial.taxPositions, ...final.taxPositions]);
  let remainingBytes = CATALOG_DRAFT_MAX_BYTES - Buffer.byteLength(canonicalCatalogDraftJson(large), "utf8");
  for (const row of positions) {
    const count = Math.min(126, remainingBytes);
    row.jurisdictionRef += "a".repeat(count);
    remainingBytes -= count;
  }
  expect(remainingBytes).toBe(0);
  return { large, lastPosition: positions.at(-1)! };
}

it("enforces all array ceilings and the exact UTF-8 byte boundary", async () => {
  for (const [key, limit, build] of [
    ["components", 512, (length: number) => ({ ...emptyMoney, components: Array.from({ length }, (_, i) =>
      ({ ...component, ref: { ...component.ref, lineKey: "item-" + i, sourceOrdinal: i + 1 } })) })],
    ["fees", 256, (length: number) => ({ ...emptyMoney, fees: Array.from({ length }, (_, i) => ({ ...fee, feeKey: "fee-" + i })) })],
    ["allocations", 256, (length: number) => ({ ...emptyMoney, components: [
      { ...component, allocations: Array.from({ length }, (_, i) => ({ ...adjustment, sequence: i + 1 })) },
    ] })],
    ["positions", 32, (length: number) => ({ ...emptyMoney, components: [{ ...component, final: {
      ...zeroState, taxPositions: Array.from({ length }, (_, i) => ({ ...position, positionRef: "position-" + i })),
    } }] })],
  ] as const) {
    const atLimit = build(limit);
    expect(await validate(store.owner, atLimit), key).toStrictEqual({ moneyText: canonicalCatalogDraftJson(atLimit), resultDigest: null });
    expect(await validate(store.owner, build(limit + 1)), key).toBeNull();
  }

  const { large, lastPosition } = adapterMoneyAtByteLimit();
  const moneyText = canonicalCatalogDraftJson(large);
  expect(Buffer.byteLength(moneyText, "utf8")).toBe(1_048_576);
  expect(await validate(store.owner, large)).toStrictEqual({ moneyText, resultDigest: null });
  lastPosition.jurisdictionRef += "a";
  expect(Buffer.byteLength(JSON.stringify(large), "utf8")).toBe(1_048_577);
  expect(await validate(store.owner, large)).toBeNull();
}, 30_000);

it("refuses a one-byte-oversized adapter money supplement without writing completion", async () => {
  const { base, full, expected } = await claimVerifiedCompletion(store, true);
  const { large, lastPosition } = adapterMoneyAtByteLimit();
  lastPosition.jurisdictionRef += "a";
  const oversized = { ...base, seal: { ...base.seal, adapterMoneyResult: large } };
  const { rows: [sizes] } = await store.owner.query<{ base: number; supplement: number }>(`WITH request AS (SELECT $1::jsonb AS value)
    SELECT octet_length(public.catalog_publication_canonical(value #- '{seal,adapterMoneyResult}',0)) AS base,
      octet_length(public.catalog_publication_canonical(value #> '{seal,adapterMoneyResult}',0)) AS supplement FROM request`, [oversized]);
  expect(sizes!.base).toBeLessThan(CATALOG_DRAFT_MAX_BYTES);
  expect(sizes!.supplement).toBe(CATALOG_DRAFT_MAX_BYTES + 1);

  const readRows = async () => (await store.owner.query("SELECT to_jsonb(r) AS row FROM public.tax_calculations r ORDER BY calculation_id")).rows;
  const before = await readRows();
  expect(before).toContainEqual({ row: expect.objectContaining({ calculation_id: base.calculationId, state: "pending",
    outcome_text: null, outcome_digest: null, adapter_money_text: null, adapter_result_digest: null }) });
  await expect(invoke(store.runtime, completeSql, oversized)).rejects.toMatchObject({ code: "22023",
    message: "tax_invalid_input", detail: "/seal/adapterMoneyResult",
    hint: "Supply the original verified adapter money through the native tax completion adapter." });
  expect(await readRows()).toStrictEqual(before);

  expect(await invoke(store.runtime, completeSql, full)).toStrictEqual(expected);
  const moneyText = canonicalCatalogDraftJson(full.seal.adapterMoneyResult);
  const resultDigest = evaluationDigest("adapter-result-seal",
    [full.seal.outcome.kind, sha256(moneyText), full.seal.evidence.adapterDigest]);
  expect(await readRows()).toContainEqual({ row: expect.objectContaining({ calculation_id: base.calculationId,
    state: "terminal", adapter_money_text: moneyText, adapter_result_digest: resultDigest }) });
});

it("refuses independent component, allocation, position and fee mismatches", async () => {
  const { result: { money }, pin, body } = sample;
  const first = money.components[0]!, step = first.allocations[0]!;
  const mutations: [string, JsonPath, unknown][] = [
    ["component key", ["components", 0, "ref", "lineKey"], "item-other"],
    ["component ordinal", ["components", 0, "ref", "sourceOrdinal"], 3],
    ["component order", ["components"], [money.components[1], first, ...money.components.slice(2)]],
    ["delivery order", ["components"], [...money.components.slice(0, 2), money.components[3], money.components[2]]],
    ["delivery key", ["components", 2, "ref", "bucketKey"], "shipping-other"],
    ["initial basis", ["components", 0, "initial", "amountMinor"], first.initial.amountMinor - 1],
    ["final total", ["components", 0, "final", "totalMinor"], first.final.totalMinor - 1],
    ["allocation count", ["components", 0, "allocations"], [step]],
    ["allocation order", ["components", 0, "allocations"], [...first.allocations].reverse()],
    ["allocation identity", ["components", 0, "allocations", 0, "adjustmentRef"], "discount-other"],
    ["allocation sequence", ["components", 0, "allocations", 0, "sequence"], 4],
    ["basis reduction", ["components", 0, "allocations", 0, "basisReductionMinor"], step.basisReductionMinor + 1],
    ["net reduction", ["components", 0, "allocations", 0, "netReductionMinor"], step.netReductionMinor + 1],
    ["tax reduction", ["components", 0, "allocations", 0, "taxReductionMinor"], step.taxReductionMinor + 1],
    ["scalar before", ["components", 0, "allocations", 0, "beforeMinor"], step.beforeMinor - 1],
    ["scalar after", ["components", 0, "allocations", 0, "afterMinor"], step.afterMinor - 1],
    ["before state total", ["components", 0, "allocations", 0, "before", "totalMinor"], step.before.totalMinor + 1],
    ["after state basis", ["components", 0, "allocations", 0, "after", "amountMinor"], step.after.amountMinor + 1],
    ["position identity", ["components", 0, "final", "taxPositions", 0, "positionRef"], "position-other"],
    ["position order", ["components", 0, "final", "taxPositions"], [...first.final.taxPositions].reverse()],
    ["position jurisdiction", ["components", 0, "final", "taxPositions", 0, "jurisdictionRef"], "district-other"],
    ["position taxable amount", ["components", 0, "final", "taxPositions", 0, "taxableMinor"], 0],
    ["position tax", ["components", 0, "final", "taxPositions", 0, "taxMinor"], 0],
    ["exact rate spelling", ["components", 0, "final", "taxPositions", 0, "rateDecimal"], "7.25"],
    ["absent rate", ["components", 0, "final", "taxPositions", 1, "rateDecimal"], "2"],
    ["fee key", ["fees", 0, "feeKey"], "fee-other"],
    ["fee amount", ["fees", 0, "amountMinor"], 1],
    ["fee order", ["fees"], [...money.fees].reverse()],
  ];
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    // Exercise every mismatch without recompiling the validator for each input.
    await db.query("SET LOCAL jit = off");
    for (const [label, path, value] of mutations) {
      expect(await validate(db, edit(money, path, value), pin, body), label).toBeNull();
    }
  } finally {
    try { await db.query("ROLLBACK"); }
    finally { db.release(); }
  }
});

it("refuses a duplicate in each keyed array and keeps repeated positions across states", async () => {
  const { result: { money }, pin, body } = sample;
  const quote = body.outcome.quote;
  const evidence = body.evidence.adapterEvidence;
  const [first, , shipping, handling] = money.components;
  const [one, two] = first!.allocations;
  const [fee, otherFee] = money.fees;
  const [quotedFee] = quote.feeLines;
  const feeDuplicate = { ...fee, amountMinor: 0 };
  const quoteFeeDuplicate = { ...quotedFee, amountMinor: 0 };
  const taxPositions = (positions: readonly { taxMinor: number }[]) => [...positions, { ...positions[0]!, taxMinor: 0 }];
  const paths = [
    ["initial and first before", ["initial"], ["allocations", 0, "before"], ["discountAllocations", 0, "before"]],
    ["an intermediate allocation state", ["allocations", 1, "before"], ["allocations", 0, "after"], ["discountAllocations", 0, "after"]],
    ["final and last after", ["final"], ["allocations", 1, "after"], ["discountAllocations", 1, "after"]],
  ] as const;
  const stateCases = paths.map(([label, firstState, secondState, projectedAllocation], index) => {
    const projectedStates: JsonPath[] = [[...projectedAllocation]];
    if (index === 1) projectedStates.push(["discountAllocations", 1, "before"]);
    if (index === 2) projectedStates.push([]);
    let candidate = structuredClone(money);
    let projection = structuredClone(body);
    type WithPositions = { taxPositions: readonly { taxMinor: number }[] };
    const positionsAt = (object: unknown, path: readonly (string | number)[]) => (path.reduce<unknown>((node, key) =>
      (node as Record<string | number, unknown>)[key], object) as WithPositions).taxPositions;
    for (const state of [firstState, secondState])
      candidate = edit(candidate, ["components", 0, ...state, "taxPositions"], taxPositions(positionsAt(first, state)));
    for (const state of projectedStates)
      projection = edit(projection, ["outcome", "quote", "lines", 0, ...state, "taxPositions"],
        taxPositions(positionsAt(quote.lines[0], state)));
    return ["tax position ID in " + label, candidate, pin, projection] as const;
  });
  const planPath = ["request", "input", "money"];
  const quotePath = ["outcome", "quote"];
  const withEvidence = (adapterEvidence: typeof evidence) => ({ ...body, evidence: { ...body.evidence, adapterEvidence,
    adapterDigest: evaluationDigest("evidence", adapterEvidence) } });
  const cases = [
    ["fee key with matched quote and unchanged totals", { ...money, fees: [fee, otherFee, feeDuplicate] }, pin,
      edit(body, [...quotePath, "feeLines"], [...quote.feeLines, quoteFeeDuplicate])],
    ["component reference", { ...money, components: [first, first, shipping, handling] }, pin, body],
    ["line key with distinct source ordinals", edit(money, ["components", 1, "ref", "lineKey"], "item-a"),
      edit(pin, [...planPath, "sources", pin.request.input.money.sources.findIndex(source => source.lineKey === "item-b"), "lineKey"], "item-a"), edit(body, [...quotePath, "lines", 1, "lineKey"], "item-a")],
    ["source ordinal with distinct line keys", edit(money, ["components", 1, "ref", "sourceOrdinal"], 1), pin, body],
    ["delivery bucket key", edit(money, ["components", 3, "ref", "bucketKey"], "shipping-a"), pin, body],
    ["allocation sequence", edit(money, ["components", 0, "allocations", 1, "sequence"], one!.sequence), pin, body],
    ["allocation adjustment key", edit(money, ["components", 0, "allocations", 1, "adjustmentRef"], one!.adjustmentRef), pin, body],
    ["projected allocation ID", money, pin, edit(body, [...quotePath, "lines", 0, "discountAllocations", 1, "allocationId"],
      quote.lines[0]!.discountAllocations[0]!.allocationId)],
    ["pinned adjustment key", money, edit(pin, [...planPath, "adjustments", 2, "adjustmentRef"], one!.adjustmentRef), body],
    ["pinned adjustment sequence", money, edit(pin, [...planPath, "adjustments", 2, "sequence"], two!.sequence), body],
    ["pinned adjustment target key", money, edit(pin, [...planPath, "adjustments", 0, "target", "lineKeys"], ["item-a", "item-a"]), body],
    ["required cell identity", money, edit(pin, ["request", "input", "required"], [...pin.request.input.required, pin.request.input.required[0]]), body],
    ["evidence tax position ID", money, pin, withEvidence(edit(evidence, ["positions", "tax"], [...evidence.positions.tax, evidence.positions.tax[0]]))],
    ["evidence fee key", money, pin, withEvidence(edit(evidence, ["positions", "fees"], [...evidence.positions.fees, evidence.positions.fees[0]]))],
    ...stateCases,
  ] as const;
  expect(await validate(store.owner, money, pin, body)).not.toBeNull();
  for (const [label, candidate, context, seal] of cases)
    expect(await validate(store.owner, candidate, context, seal), label).toBeNull();
});

it("binds ordered projections to pin targets and hashed evidence, and checks derived totals", async () => {
  const { result: { money }, pin, body } = sample;
  const quote = body.outcome.quote;
  const step = money.components[0]!.allocations[0]!;
  const cellIndex = pin.request.input.required.findIndex(row => row.target.kind === "line");
  expect(cellIndex).toBeGreaterThanOrEqual(0);
  const pinMutations: [JsonPath, unknown][] = [
    [["request", "input", "money", "adjustments", 0, "target", "lineKeys"], ["item-b"]],
    [["request", "input", "money", "adjustments", 2, "target", "bucketKey"], "handling-a"],
    [["request", "input", "required", cellIndex, "sourcing"], "ship_from"],
  ];
  for (const [path, value] of pinMutations) {
    expect(await validate(store.owner, money, edit(pin, path, value), body), JSON.stringify(path)).toBeNull();
  }
  const bodyMutations: [JsonPath, unknown][] = [
    [["outcome", "quote", "deliveryBuckets", 0, "parts"], [...quote.deliveryBuckets[0]!.parts, quote.deliveryBuckets[0]!.parts[0]]],
    [["outcome", "quote", "deliveryBuckets", 0, "parts", 0, "sourceOrdinal"], 1],
    [["outcome", "quote", "lines", 0, "discountAllocations", 0, "before", "taxPositions", 0, "taxableMinor"], 0],
    [["outcome", "quote", "lines", 0, "discountAllocations", 0, "after", "taxPositions", 0, "taxableMinor"], 0],
    [["evidence", "adapterDigest"], "0".repeat(64)],
  ];
  for (const [path, value] of bodyMutations) {
    expect(await validate(store.owner, money, pin, edit(body, path, value)), JSON.stringify(path)).toBeNull();
  }
  const index = quote.feeLines.findIndex(row => row.scope.kind === "delivery");
  expect(index).toBeGreaterThanOrEqual(0);
  for (const [feePath, feeValue, evidencePath, evidenceValue] of [
    ["scope", { kind: "delivery", bucketKey: "handling-a" }, "scope", { kind: "delivery", key: "handling-a" }],
    ["jurisdictionRef", "district-b", "jurisdiction", "district-b"], ["feeKind", "fee-other", "feeKind", "fee-other"],
  ] as const) {
    const evidenceIndex = body.evidence.adapterEvidence.positions.fees.findIndex(row => row.feeKey === quote.feeLines[index]!.feeKey);
    expect(evidenceIndex).toBeGreaterThanOrEqual(0);
    const adapterEvidence = edit(body.evidence.adapterEvidence, ["positions", "fees", evidenceIndex, evidencePath], evidenceValue);
    const edited = edit(body, ["outcome", "quote", "feeLines", index, feePath], feeValue);
    expect(await validate(store.owner, money, pin, { ...edited, evidence: { ...edited.evidence, adapterEvidence,
      adapterDigest: sha256(canonicalCatalogDraftJson(["platform.tax.evidence.v1", adapterEvidence])) } }), feePath).toBeNull();
  }
  const wrongDelta = step.netReductionMinor + 1;
  expect(await validate(store.owner, edit(money, ["components", 0, "allocations", 0, "netReductionMinor"], wrongDelta),
    pin, edit(body, ["outcome", "quote", "lines", 0, "discountAllocations", 0, "netReductionMinor"], wrongDelta))).toBeNull();
  const netTotal = money.netTotal + 1, payableMinor = money.payableMinor + 1;
  expect(await validate(store.owner, { ...money, netTotal, payableMinor }, pin,
    { ...body, outcome: { ...body.outcome, quote: { ...quote, netTotal, payableMinor } } })).toBeNull();
});

const catalog = (() => {
  const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (manifest?.schemaVersion !== 3) throw new Error("Adapter money witness requires all three installed migration plans");
  return manifest;
})();
const forwardIndex = catalog.forward.findIndex(unit => unit.file.endsWith("_tax_calculation_adapter_money_v1.sql"));
const unit = catalog.forward[forwardIndex];
const activation = catalog.forward.find(unit => unit.file.endsWith("_tax_calculation_adapter_money_activation.sql"))!;
const reader = "public.tax_calculation_read_adapter_money_v1(uuid)";
const schema = `SELECT jsonb_build_object(
  'relation', (SELECT to_jsonb(c)-'relpages'-'reltuples'-'relallvisible'-'relallfrozen' FROM pg_class c WHERE oid='public.tax_calculations'::regclass),
  'columns', (SELECT jsonb_agg(to_jsonb(a) ORDER BY attnum) FROM pg_attribute a WHERE attrelid='public.tax_calculations'::regclass AND attnum>0),
  'defaults', (SELECT jsonb_agg(pg_get_expr(adbin,adrelid) ORDER BY adnum) FROM pg_attrdef WHERE adrelid='public.tax_calculations'::regclass),
  'indexes', (SELECT jsonb_agg(pg_get_indexdef(indexrelid) ORDER BY indexrelid) FROM pg_index WHERE indrelid='public.tax_calculations'::regclass),
  'constraints', (SELECT jsonb_agg(pg_get_constraintdef(oid) ORDER BY conname) FROM pg_constraint WHERE conrelid='public.tax_calculations'::regclass),
  'triggers', (SELECT jsonb_agg(pg_get_triggerdef(oid) ORDER BY tgname) FROM pg_trigger WHERE tgrelid='public.tax_calculations'::regclass),
  'policies', (SELECT jsonb_agg(to_jsonb(p) ORDER BY polname) FROM pg_policy p WHERE polrelid='public.tax_calculations'::regclass),
  'routines', (SELECT jsonb_object_agg(oid::regprocedure::text,jsonb_build_array(pg_get_functiondef(oid),proacl,proowner))
    FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'tax_calculation_%')) AS value`;
const privateAcl = `SELECT p.provolatile AS volatility,p.prosecdef AS definer,p.proisstrict AS strict,p.proconfig AS settings,
  pg_get_userbyid(p.proowner)=current_user AS migration_owner,
  p.proowner=(SELECT proowner FROM pg_proc WHERE oid='public.tax_calculation_complete_v1(jsonb)'::regprocedure) AS completion_owner,
  p.proowner=(SELECT relowner FROM pg_class WHERE oid='public.tax_calculations'::regclass) AS table_owner,
  p.proowner=(SELECT proowner FROM pg_proc WHERE oid='public.tax_calculation_guard_v1()'::regprocedure) AS guard_owner,
  NOT EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee<>p.proowner) AS owner_only
  FROM pg_proc p WHERE oid=$1::regprocedure`;
const expectedAcl = { volatility: "s", definer: false, strict: false, settings: ["search_path=pg_catalog, pg_temp"],
  migration_owner: true, completion_owner: true, table_owner: true, guard_owner: true, owner_only: true };

it("isolates the dormant validator lifecycle and proves both forwards’ ACLs with optional roles present and absent", async () => {
  expect(unit).toBeDefined();
  let instance: PostgresContainer | undefined, owner: Pool | undefined, runtime: Pool | undefined;
  try {
    instance = await runPostgresContainer({ name: `adapter-money-prefix-${process.pid}`, password: "synthetic-adapter-money" });
    expect(await waitForPostgresTcpReady(instance.connectionString)).toBe(true);
    owner = new Pool({ connectionString: instance.connectionString });
    runtime = new Pool({ connectionString: instance.connectionString, options: "-c role=service_role" });
    await owner.query("CREATE ROLE service_role");
    for (const migration of [catalog.baseline, ...catalog.forward.slice(0, forwardIndex)]) {
      await owner.query(readFileSync(migration.file, "utf8"));
    }
    expect((await owner.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1) ORDER BY rolname", [roles])).rows)
      .toStrictEqual(roles.map(rolname => ({ rolname })));
    const value = await fixture({ owner, runtime });
    const input = value.begin(exclusiveKind, true);
    const grant = await claim(input, runtime);
    const command = seal(value, input, grant);
    const lookup = { operation: "lookup", identity: input.identity, invocation: input.invocation };
    const db = await owner.connect();
    try {
      await db.query("BEGIN");
      const predecessor = (await db.query(schema)).rows[0]!.value;
      const exercise = async () => {
        await db.query("SET LOCAL ROLE service_role");
        const pending = await invoke(db, beginSql, lookup);
        const complete = await invoke(db, completeSql, command);
        const beginReplay = await invoke(db, beginSql, input);
        const read = await invoke(db, beginSql, lookup);
        await db.query("RESET ROLE");
        const stored = (await db.query(`SELECT state, pin::text, pin_digest, locator, outcome_text, outcome_digest,
          provider_digest, contradiction FROM public.tax_calculations WHERE calculation_id=$1`, [grant.calculationId])).rows;
        return { pending, complete, beginReplay, read, stored };
      };
      await db.query("SAVEPOINT predecessor");
      const before = await exercise();
      expect(before.pending).toStrictEqual({ kind: "pending" });
      expect(before.complete).toStrictEqual({ kind: "terminal", outcome: command.seal.outcome, validUntil: command.seal.validUntil });
      expect(before.beginReplay).toStrictEqual(before.complete);
      expect(before.read).toStrictEqual(before.complete);
      expect(before.stored).toHaveLength(1);
      await db.query("ROLLBACK TO SAVEPOINT predecessor");

      const sql = readFileSync(unit!.file, "utf8");
      await db.query("SAVEPOINT optional_roles");
      await db.query("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role");
      await db.query(sql);
      expect((await db.query(privateAcl, [signature])).rows).toStrictEqual([expectedAcl]);
      expect(await validate(db, emptyMoney)).toStrictEqual({ moneyText: canonicalCatalogDraftJson(emptyMoney), resultDigest: null });
      const candidate = (await db.query(schema)).rows[0]!.value;
      const { ["tax_calculation_adapter_money_v1(jsonb,jsonb,jsonb)"]: added, ...routines } = candidate.routines;
      expect(added).toBeDefined();
      expect({ ...candidate, routines }).toStrictEqual(predecessor);
      expect(await exercise()).toStrictEqual(before);

      await db.query("CREATE ROLE adapter_money_observer");
      for (const role of [...roles, "adapter_money_observer"]) {
        await db.query("SAVEPOINT attempt");
        await db.query(`SET LOCAL ROLE ${role}`);
        await expect(validate(db, emptyMoney)).rejects.toMatchObject({ code: "42501" });
        await db.query("ROLLBACK TO SAVEPOINT attempt");
      }
      const activationSql = readFileSync(activation.file, "utf8");
      await db.query(activationSql);
      expect((await db.query(`SELECT rolname, has_function_privilege(oid,$1,'EXECUTE') AS execute
        FROM pg_roles WHERE rolname=ANY($2) ORDER BY rolname`, [reader, [...roles, "adapter_money_observer"]])).rows).toStrictEqual([
        { rolname: "adapter_money_observer", execute: false }, { rolname: "anon", execute: false },
        { rolname: "authenticated", execute: false }, { rolname: "service_role", execute: true },
      ]);
      await db.query("ROLLBACK TO SAVEPOINT optional_roles");
      await db.query("DROP OWNED BY anon,authenticated,service_role; DROP ROLE anon,authenticated,service_role");
      expect((await db.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1)", [roles])).rows).toEqual([]);
      await db.query(sql);
      expect((await db.query(privateAcl, [signature])).rows).toStrictEqual([expectedAcl]);
      expect(await validate(db, emptyMoney)).toStrictEqual({ moneyText: canonicalCatalogDraftJson(emptyMoney), resultDigest: null });
      await db.query(activationSql);
      expect((await db.query(`SELECT NOT EXISTS(SELECT FROM aclexplode(proacl) WHERE grantee<>proowner) AS owner_only
        FROM pg_proc WHERE oid=$1::regprocedure`, [reader])).rows).toStrictEqual([{ owner_only: true }]);
    } finally { await db.query("ROLLBACK"); db.release(); }
  } finally { await closePostgres(instance, [owner, runtime].filter((pool): pool is Pool => pool !== undefined)); }
}, postgresSetupTimeoutMs);
