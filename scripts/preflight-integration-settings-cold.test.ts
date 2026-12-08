import { afterAll, beforeAll, describe, it } from "vitest";

import {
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
    stageStaleSettings(fixture, false);
    fixture.run(process.execPath, fixture.npmCli, "run", "build", "--workspace=@openlup/core");
    fixture.run(process.execPath, fixture.npmCli, "run", "build", "--workspace=@openlup/platform");
    fixture.run(process.execPath, "scripts/settings-catalogue.ts", "--write");
    fixture.cold();
    fixture.commit("Regenerate the settings carriers");
    fixture.fast("settings repaired (cold)", []);
  }, 360000);
});
