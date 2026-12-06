import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, expectTypeOf, it } from "vitest";
import { resolveCancelOffers as serverOffers, slideTarget as serverSlide } from "@openlup/platform/subscriptions";
import type {
  ManagedDatedPausePreset, ManagedPauseResumeDateAction, ManagedRetentionOfferKind, SubscriptionPauseResumeDate,
} from "@openlup/platform/subscriptions/contracts";
import {
  MANAGED_DATED_PAUSE_PRESETS, MANAGED_PAUSE_PRESETS, MANAGED_PAUSE_PRESET_DURATIONS,
  MANAGED_PAUSE_RESUME_DATE_MODES, MANAGED_RETENTION_OFFER_KINDS,
  isManagedDatedPausePreset, isManagedPausePreset, isManagedPauseResumeDateMode, isManagedRetentionOfferKind,
  parseAccountRetentionFacts, resolveCancelOffers, slideTarget,
  type ManagedPausePreset,
} from "@openlup/platform/subscriptions/retention";

const migration = new URL("../../../../supabase/migrations/20261202180001_subscription_retention.sql", import.meta.url);

it("re-exports the same cancellation policy functions from the published entry", () => {
  expect(resolveCancelOffers).toBe(serverOffers);
  expect(slideTarget).toBe(serverSlide);
});

it("walks the built retention entry as a browser bundle with no server imports", async () => {
  const { exports } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const root = new URL("../../", import.meta.url);
  const entry = exports["./subscriptions/retention"].import;
  const { metafile } = await build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: [entry],
    platform: "browser",
    bundle: true,
    format: "esm",
    metafile: true,
    write: false,
    logLevel: "silent",
  });
  const paths = Object.keys(metafile.inputs);
  expect(paths).toContain(entry.slice(2));
  expect(paths).toContain("dist/subscriptions/cancelOfferPolicy.js");
  for (const [path, { imports }] of Object.entries(metafile.inputs)) {
    expect(path).toMatch(/^(?:dist\/subscriptions\/(?:retention\/|cancelOfferPolicy\.js$)|(?:\.\.\/)*node_modules\/zod\/)/u);
    for (const edge of imports) {
      expect(edge.external).toBeFalsy();
      expect(edge.original ?? edge.path).not.toMatch(/^(?:node:|pg(?:\/|$))/u);
    }
  }
});

it("keeps the vocabulary tuples and command types equal in both directions", () => {
  expectTypeOf<typeof MANAGED_DATED_PAUSE_PRESETS[number]>().toEqualTypeOf<ManagedDatedPausePreset>();
  expectTypeOf<typeof MANAGED_PAUSE_PRESETS[number]>().toEqualTypeOf<ManagedDatedPausePreset | "indefinite">();
  expectTypeOf<typeof MANAGED_PAUSE_PRESETS[number]>().toEqualTypeOf<ManagedPausePreset>();
  expectTypeOf<typeof MANAGED_PAUSE_RESUME_DATE_MODES[number]>().toEqualTypeOf<ManagedPauseResumeDateAction["mode"]>();
  expectTypeOf<typeof MANAGED_PAUSE_RESUME_DATE_MODES[number]>().toEqualTypeOf<SubscriptionPauseResumeDate["mode"]>();
  expectTypeOf<typeof MANAGED_RETENTION_OFFER_KINDS[number]>().toEqualTypeOf<ManagedRetentionOfferKind>();
});

it("pins preset order and every duration descriptor to the managed CHECK and CASE", () => {
  const sql = readFileSync(migration, "utf8");
  const check = sql.match(/CHECK \(pause_preset IN \(([^)]+)\)\)/u)?.[1];
  const durationCase = sql.match(/SELECT CASE preset\n([\s\S]+?)\s+END;/u)?.[1];
  expect(check).toBe(MANAGED_PAUSE_PRESETS.map(preset => `'${preset}'`).join(", "));
  expect(durationCase?.trim()).toBe(MANAGED_DATED_PAUSE_PRESETS.map(preset => {
    const { unit, value } = MANAGED_PAUSE_PRESET_DURATIONS[preset];
    return `WHEN '${preset}' THEN interval '${value} ${unit}${value === 1 ? "" : "s"}'`;
  }).join("\n    "));
  expect(Object.keys(MANAGED_PAUSE_PRESET_DURATIONS)).toEqual([...MANAGED_PAUSE_PRESETS]);
  // The CASE has no indefinite branch or ELSE, so an indefinite pause has no end.
  expect(MANAGED_PAUSE_PRESET_DURATIONS.indefinite).toBeNull();
});

it("recognizes the exact literals and refuses nonmembers without coercion", () => {
  expect(MANAGED_PAUSE_RESUME_DATE_MODES).toEqual(["set", "extend"]);
  expect(MANAGED_RETENTION_OFFER_KINDS).toEqual([
    "pause", "skip", "reschedule", "plan_length", "recipe_mix", "support_callback",
    "slide", "package_edit", "address", "support_contact", "retention_discount",
  ]);
  expect(MANAGED_DATED_PAUSE_PRESETS.every(isManagedDatedPausePreset)).toBe(true);
  expect(MANAGED_PAUSE_PRESETS.every(isManagedPausePreset)).toBe(true);
  expect(MANAGED_PAUSE_RESUME_DATE_MODES.every(isManagedPauseResumeDateMode)).toBe(true);
  expect(MANAGED_RETENTION_OFFER_KINDS.every(isManagedRetentionOfferKind)).toBe(true);
  expect(isManagedDatedPausePreset("indefinite")).toBe(false);
  expect(isManagedPauseResumeDateMode("set_pause_resume_date")).toBe(false);
  for (const value of ["unknown", null, 2, ["pause"]]) {
    expect(isManagedDatedPausePreset(value)).toBe(false);
    expect(isManagedPausePreset(value)).toBe(false);
    expect(isManagedPauseResumeDateMode(value)).toBe(false);
    expect(isManagedRetentionOfferKind(value)).toBe(false);
  }
});

const forecast = {
  "2_weeks": { resumesAt: "2030-02-14T00:00:00.123456+00:00", nextCycleAt: "2030-02-19T00:00:00+00:00" },
  "1_month": { resumesAt: "2030-02-28T00:00:00.123456+00:00", nextCycleAt: "2030-03-05T00:00:00+00:00" },
  "2_months": { resumesAt: "2030-04-02T00:00:00.123456+00:00", nextCycleAt: "2030-04-07T00:00:00+00:00" },
};
const nudges = { onSkip: true, onReschedule: true };
const active = {
  subscription_id: "b5a20000-0000-4000-8000-000000000001",
  retention: { nudges },
  pause_resume_preview: forecast,
};
const empty = {
  subscription_id: "b5a20000-0000-4000-8000-000000000002",
  retention: { nudges: { onSkip: false, onReschedule: false } },
  pause_resume_preview: null,
};
const indefinite = {
  subscription_id: "b5a20000-0000-4000-8000-000000000003",
  retention: { nudges: { onSkip: false, onReschedule: false } },
  pause_resume_preview: {
    "2_weeks": { resumesAt: "2030-02-14T00:00:00+00:00", nextCycleAt: "2030-03-07T00:00:00+00:00" },
    "1_month": { resumesAt: "2030-02-28T00:00:00+00:00", nextCycleAt: "2030-03-21T00:00:00+00:00" },
    "2_months": { resumesAt: "2030-04-02T00:00:00+00:00", nextCycleAt: "2030-04-23T00:00:00+00:00" },
  },
};

it.each([["active with both nudges", active], ["empty facts", empty], ["indefinite pause", indefinite]])(
  "accepts the SQL row for %s", (_name, row) => {
    expect(parseAccountRetentionFacts(row)).toEqual({ ok: true, value: row });
  },
);

const withNudges = (value: unknown) => ({ ...active, retention: { nudges: value } });
const withForecast = (value: unknown) => ({ ...active, pause_resume_preview: value });
const withFirstPreset = (value: unknown) => withForecast({ ...forecast, "2_weeks": value });

it("accepts the first and last finite PostgreSQL instants in their session offsets", () => {
  const row = withFirstPreset({
    resumesAt: "4714-11-23T23:59:59-00:00:01 BC",
    nextCycleAt: "294277-01-01T00:00:00.999999+00:00:01",
  });
  expect(parseAccountRetentionFacts(row)).toEqual({ ok: true, value: row });
});

it.each([
  ["non-object row", null],
  ["array of rows", [active]],
  ["missing row columns", {}],
  ["unknown row key", { ...active, extra: true }],
  ["non-string ID", { ...active, subscription_id: 123 }],
  ["malformed ID", { ...active, subscription_id: "example" }],
  ["null retention", { ...active, retention: null }],
  ["missing nudge object", { ...active, retention: {} }],
  ["unknown retention key", { ...active, retention: { nudges, extra: true } }],
  ["non-object nudges", withNudges([])],
  ["missing nudge flag", withNudges({ onSkip: true })],
  ["non-boolean skip flag", withNudges({ ...nudges, onSkip: "true" })],
  ["null reschedule flag", withNudges({ ...nudges, onReschedule: null })],
  ["unknown nudge key", withNudges({ ...nudges, extra: false })],
  ["omitted preview", { subscription_id: active.subscription_id, retention: active.retention }],
  ["non-object preview", withForecast([])],
  ["missing forecast preset", withForecast({ "2_weeks": forecast["2_weeks"], "1_month": forecast["1_month"] })],
  ["unknown forecast preset", withForecast({ ...forecast, indefinite: null })],
  ["null preset forecast", withFirstPreset(null)],
  ["missing forecast timestamp", withFirstPreset({ resumesAt: forecast["2_weeks"].resumesAt })],
  ["unknown forecast key", withFirstPreset({ ...forecast["2_weeks"], extra: true })],
  ["null forecast instant", withFirstPreset({ ...forecast["2_weeks"], resumesAt: null })],
  ["numeric forecast instant", withFirstPreset({ ...forecast["2_weeks"], nextCycleAt: 123 })],
  ["date without time", withFirstPreset({ ...forecast["2_weeks"], resumesAt: "2030-02-14" })],
  ["time without zone", withFirstPreset({ ...forecast["2_weeks"], resumesAt: "2030-02-14T00:00:00" })],
])("refuses %s", (_name, input) => {
  expect(parseAccountRetentionFacts(input)).toEqual({ ok: false, error: expect.stringMatching(/\S/u) });
});

it.each([
  ["seven fractional digits", "2030-02-14T00:00:00.1234567+00:00"],
  ["a trailing fractional zero", "2030-02-14T00:00:00.120+00:00"],
  ["a Z suffix", "2030-02-14T00:00:00Z"],
  ["missing seconds", "2030-02-14T00:00+00:00"],
  ["month 13", "2030-13-14T00:00:00+00:00"],
  ["an invalid calendar date", "2030-02-30T00:00:00+00:00"],
  ["hour 24", "2030-02-14T24:00:00+00:00"],
  ["minute 60", "2030-02-14T00:60:00+00:00"],
  ["second 60", "2030-02-14T00:00:60+00:00"],
  ["an hour-only offset", "2030-02-14T00:00:00+00"],
  ["offset minute 60", "2030-02-14T00:00:00+00:60"],
  ["offset second 60", "2030-02-14T00:00:00+00:00:60"],
  ["an explicit zero offset second", "2030-02-14T00:00:00+00:00:00"],
  ["a negative zero offset", "2030-02-14T00:00:00-00:00"],
  ["an out-of-range POSIX offset", "2030-02-14T00:00:00+169:01"],
  ["year zero", "0000-02-14T00:00:00+00:00"],
  ["a padded five-digit year", "02030-02-14T00:00:00+00:00"],
  ["a signed BC year", "-0001-02-14T00:00:00+00:00"],
  ["an instant before the finite range", "4714-11-23T23:59:58.999999-00:00:01 BC"],
  ["an instant after the finite range", "294277-01-01T00:00:00+00:00"],
  ["trailing garbage", "2030-02-14T00:00:00+00:00junk"],
  ["a trailing newline", "2030-02-14T00:00:00+00:00\n"],
  ["a lowercase t", "2030-02-14t00:00:00+00:00"],
  ["an empty string", ""],
])("refuses %s in either forecast timestamp", (_name, timestamp) => {
  for (const field of ["resumesAt", "nextCycleAt"]) {
    const row = withFirstPreset({ ...forecast["2_weeks"], [field]: timestamp });
    expect(parseAccountRetentionFacts(row)).toEqual({ ok: false, error: expect.stringContaining(field) });
  }
});
