import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PREFLIGHT_INTEGRATION_OWNERS,
  createPreflightIntegrationFixture,
  stageStaleSettings,
  verifyStaleSettingsRefusal,
} from "./fixtures/preflight-integration-fixture.ts";

describe("real fast preflight (settings catalogue, cold cache)", () => {
  const fixture = createPreflightIntegrationFixture();

  beforeAll(() => fixture.setup(), 180000);
  afterAll(() => fixture.teardown());

  it("refuses stale settings with a cold cache", () => {
    stageStaleSettings(fixture, false);
    verifyStaleSettingsRefusal(fixture, "cold");
  }, 360000);

  it("accepts the owner's repaired settings with a cold cache", () => {
    stageStaleSettings(fixture, true);
    fixture.run(process.execPath, "scripts/settings-catalogue.ts", "--write");
    fixture.cold();
    for (const owner of PREFLIGHT_INTEGRATION_OWNERS) {
      expect(existsSync(fixture.path(`packages/${owner}/dist`))).toBe(false);
    }
    fixture.commit("Regenerate the settings carriers");
    fixture.fast("settings repaired (cold)", []);
  }, 360000);
});
