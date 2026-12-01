import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { canonicalCatalogPriceSetupCommand } from "@openlup/platform/pricing";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { captureStoreJourney, journeyCensus, journeySelection, storeJourneyResources, type JourneyInstallation } from "../helpers/storeJourney.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { actorId, fixture, graph, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";

const resources = storeJourneyResources();
const publication = fixture(), list = randomUUID();
let target: JourneyInstallation;
let original: Awaited<ReturnType<typeof journeyCensus>>;
let packet: Awaited<ReturnType<typeof captureStoreJourney>>, pristine: typeof packet;
let bytes: string, fingerprint: string, replay: Buffer, receipt: Buffer;

const readPrice = (store: JourneyInstallation) => transaction(store.owner, async db => {
  await db.query("SET LOCAL ROLE authenticated");
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actorId, role: "authenticated" })]);
  return Buffer.from((await db.query("SELECT public.catalog_price_setup_apply($1,$2)::text AS result", [bytes, fingerprint])).rows[0].result, "utf8");
});
const publicationReceipt = async (store: JourneyInstallation) => Buffer.from((await store.owner.query(
  "SELECT result FROM public.catalog_operator_receipts WHERE kind='publish' AND scope_id=$1", [publication.productId])).rows[0].result, "utf8");
const effectCounts = (census: typeof original) => Object.fromEntries(
  ["price_entries", "catalog_price_setup_receipts", "catalog_operator_receipts", "catalog_publications", "catalog_publication_heads"]
    .map(table => [table, census[table]!.length]));

beforeAll(async () => {
  const predecessor = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")) as Parameters<typeof withPlatformCatalog>[0];
  const boundary = /_catalog_price_readiness_v2\.sql$/u;
  const forward = predecessor.qualified.forward.find(unit => boundary.test(unit.file))!.file;
  const replayBinding = predecessor.qualified.forward.find(unit => /_catalog_price_setup_replay_binding\.sql$/u.test(unit.file))!.file;
  for (const plan of [predecessor, predecessor.qualified, predecessor.qualifiedAdmin]) {
    const index = plan.forward.findIndex(unit => boundary.test(unit.file));
    expect(index).toBeGreaterThanOrEqual(0);
    plan.forward = plan.forward.slice(0, index);
  }
  await withPlatformCatalog(predecessor, async root => {
    const old = storeJourneyResources({ catalogueRoot: root });
    try {
      const source = await old.installation("price-source");
      await installPublicationActors(source.owner);
      await transaction(source.owner, async db => insertGraph(db, await graph(db, publication)));
      await source.owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Synthetic','ZZ','XXX',statement_timestamp()-interval '1 hour')", [list]);
      const previous = randomUUID();
      await source.owner.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,unit_price_minor,valid_from)
        VALUES($3,$1,$2,'one_time',1000,statement_timestamp()-interval '1 hour'),
        (gen_random_uuid(),$1,$2,'subscription',900,statement_timestamp()-interval '1 hour')`, [list, publication.skuId, previous]);
      await source.owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency','XXX')
        ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text`);
      await source.runtime.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
      bytes = canonicalCatalogPriceSetupCommand({ schemaVersion: 1, commandKey: "example:transfer-price", variantId: publication.skuId, priceListId: list,
        mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1200, expected: { entryId: previous, unitPriceMinor: 1000 } });
      fingerprint = createHash("sha256").update(bytes).digest("hex");
      expect(JSON.parse((await readPrice(source)).toString())).toMatchObject({ outcome: "committed" });
      const effects = effectCounts(await journeyCensus(source.owner));
      replay = await readPrice(source);
      expect(JSON.parse(replay.toString())).toMatchObject({ outcome: "replayed" });
      receipt = await publicationReceipt(source);
      await source.owner.query("UPDATE public.price_entries SET unit_price_minor=1250 WHERE price_list_id=$1 AND mode='one_time' AND active", [list]);
      expect(await readPrice(source)).toEqual(replay);
      expect(await publicationReceipt(source)).toEqual(receipt);
      expect(effectCounts(await journeyCensus(source.owner))).toEqual(effects);

      const runner = createPostgresMigrationRunner({ connectionString: source.owner.options.connectionString! }, {
        installation: journeySelection, poolFactory: () => source.owner,
      });
      const upgrade = await runner.apply();
      expect(upgrade.applied[0]).toBe(forward);
      expect(upgrade.applied).toContain(replayBinding);
      expect(await runner.apply()).toEqual({ applied: [] });
      expect(await readPrice(source)).toEqual(replay);
      expect(await publicationReceipt(source)).toEqual(receipt);
      original = await journeyCensus(source.owner);
      expect(effectCounts(original)).toEqual(effects);
      packet = await captureStoreJourney(source.owner, "price-source");
    } finally { await old.close(); }
  });
  target = await resources.installation("price-target");
  pristine = await captureStoreJourney(target.owner, "price-pristine");
}, postgresSetupTimeoutMs);
afterAll(() => resources.close(), postgresTeardownTimeoutMs);

it("preserves raw replay, publication receipt and durable effects after same-profile exact-current restore", async () => {
  expect(await restoreConnectedNativeStore({ owner: target.owner, installation: journeySelection, packet, freshTarget: pristine }))
    .toEqual({ captureSha256: packet.sha256, replayed: false, neutralizedHistoricalHoldNotifications: 0 });
  expect(await journeyCensus(target.owner)).toEqual(original);
  expect(effectCounts(original)).toEqual({
    price_entries: 3, catalog_price_setup_receipts: 1, catalog_operator_receipts: 2, catalog_publications: 1, catalog_publication_heads: 1,
  });
  expect(await readPrice(target)).toEqual(replay);
  expect(await publicationReceipt(target)).toEqual(receipt);
  expect(await journeyCensus(target.owner)).toEqual(original);
});
