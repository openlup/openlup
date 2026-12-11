import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  PREFLIGHT_INTEGRATION_OWNERS,
  createPreflightIntegrationFixture,
  stageStaleApiReport,
  verifyStaleApiReportRefusal,
} from "./fixtures/preflight-integration-fixture.ts";

describe("real fast preflight (cold API and publication path)", () => {
  const fixture = createPreflightIntegrationFixture();
  const extra = "packages/platform/api/fixture-freshness.md";
  let startingInvocations: number;

  beforeAll(() => fixture.setup(), 180000);
  afterAll(() => fixture.teardown());
  beforeEach(() => { startingInvocations = fixture.fastInvocations; });
  afterEach(() => { expect(fixture.fastInvocations - startingInvocations).toBe(1); });

  it("refuses a stale API report with a cold cache", () => {
    stageStaleApiReport(fixture);
    verifyStaleApiReportRefusal(fixture, "cold", false);
  }, 360000);

  it("accepts the API owner's repaired report", () => {
    stageStaleApiReport(fixture, true);
    fixture.run(process.execPath, fixture.npmCli, "run", "api:update", "--workspace=@openlup/platform");
    fixture.cold();
    for (const owner of PREFLIGHT_INTEGRATION_OWNERS) {
      expect(existsSync(fixture.path(`packages/${owner}/dist`))).toBe(false);
    }
    fixture.commit("Regenerate the API report");
    fixture.fast("API repaired (cold)", []);
  }, 360000);

  function stagePublicPath() {
    fixture.reset();
    fixture.put(extra, "# Fixture freshness\n");
    fixture.commit("Add a public path before classification");
  }

  it("names the unregistered public path", () => {
    stagePublicPath();
    fixture.fast("unregistered path", ["publication"], `extra ${extra}`, "Add the reviewed classification in config/openlup-publication-catalog.json.");
  }, 300000);

  it("accepts the reviewed classification of the public path", () => {
    stagePublicPath();
    const catalogue = "config/openlup-publication-catalog.json";
    const registration: { publicPaths: { path: string; class: string }[] } = JSON.parse(fixture.get(catalogue));
    registration.publicPaths.push({ path: extra, class: "public-output" });
    registration.publicPaths.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    fixture.put(catalogue, JSON.stringify(registration, null, 2) + "\n");
    fixture.commit("Register the fixture path");
    fixture.fast("path registered", []);
    for (const owner of PREFLIGHT_INTEGRATION_OWNERS) {
      expect(existsSync(fixture.path(`packages/${owner}/dist`))).toBe(false);
    }
  }, 300000);
});
