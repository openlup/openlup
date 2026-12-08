import { afterAll, beforeAll, describe, it } from "vitest";

import {
  createPreflightIntegrationFixture,
  stageStaleSettings,
  verifyStaleSettingsRefusal,
} from "./fixtures/preflight-integration-fixture.ts";

describe("real fast preflight (settings catalogue, warm-seeded cache)", () => {
  const fixture = createPreflightIntegrationFixture();

  beforeAll(() => fixture.setup(), 180000);
  afterAll(() => fixture.teardown());

  it("refuses stale settings with a warm-seeded cache", () => {
    stageStaleSettings(fixture, true);
    verifyStaleSettingsRefusal(fixture, "warm-seeded");
  }, 360000);

  it("accepts the owner's repaired settings with a warm-seeded cache", () => {
    stageStaleSettings(fixture, true);
    fixture.run(process.execPath, "scripts/settings-catalogue.ts", "--write");
    fixture.commit("Regenerate the settings carriers");
    fixture.fast("settings repaired (warm-seeded)", []);
  }, 360000);
});
