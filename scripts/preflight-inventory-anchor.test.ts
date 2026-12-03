import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { detectInventoryTailAnchor } from "./preflight.ts";

const PROFILES = ["legacy", "bootstrap", "separate", "admin-managed", "admin-operator"] as const;

const makeProfile = (files: readonly string[], exactTailCount: number) => ({
  count: files.length,
  exactTailCount,
  objectInventorySha256: "a".repeat(64),
  tail: files.map((file, index) => ({
    file,
    sha256: `${index}`.padStart(64, "0"),
  })),
});

describe("dynamic inventory tail anchor detection", () => {
  it("detects an arbitrary consensus anchor from current.profiles without any hardcoded migration name", () => {
    const anchorFile = "db/platform/migrations/20990615120000_example_dynamic_anchor.sql";
    const legacyTail = [
      "db/platform/migrations/20990620120000_example_latest.sql",
      anchorFile,
      "db/platform/migrations/20990101000000_example_baseline.sql",
    ];
    const qualifiedTail = [
      "db/platform/migrations/20990620120000_example_latest.sql",
      "db/platform/migrations/20990618120000_example_qualified_only.sql",
      anchorFile,
      "db/platform/migrations/20990101000000_example_baseline.sql",
    ];
    const profiles = {
      legacy: makeProfile(legacyTail, 1),
      bootstrap: makeProfile(qualifiedTail, 2),
      separate: makeProfile(qualifiedTail, 2),
      "admin-managed": makeProfile(legacyTail, 1),
      "admin-operator": makeProfile(legacyTail, 1),
    };

    expect(detectInventoryTailAnchor(profiles, PROFILES)).toBe(anchorFile);
  });

  it("keeps the consensus anchor when one profile drifts its exactTailCount", () => {
    const anchorFile = "db/platform/migrations/20990615120000_example_dynamic_anchor.sql";
    const tail = [
      "db/platform/migrations/20990620120000_example_latest.sql",
      "db/platform/migrations/20990618120000_example_mid.sql",
      anchorFile,
      "db/platform/migrations/20990101000000_example_baseline.sql",
    ];
    const profiles = {
      legacy: makeProfile(tail, 2),
      bootstrap: makeProfile(tail, 3), // drifted by +1
      separate: makeProfile(tail, 2),
      "admin-managed": makeProfile(tail, 2),
      "admin-operator": makeProfile(tail, 2),
    };

    expect(detectInventoryTailAnchor(profiles, PROFILES)).toBe(anchorFile);
  });

  it("returns null when no profile supplies a valid in-bounds exactTailCount entry", () => {
    const tail = ["db/platform/migrations/20990101000000_example_baseline.sql"];
    const profiles = {
      legacy: makeProfile(tail, 99),
      bootstrap: makeProfile(tail, -1),
      separate: { count: 1, exactTailCount: "0", tail: [] },
      "admin-managed": { count: 1, exactTailCount: 0, tail: [{ file: "", sha256: "0".repeat(64) }] },
      "admin-operator": { count: 1, exactTailCount: 0, tail: [{ file: 123 }] },
    };

    expect(detectInventoryTailAnchor(profiles, PROFILES)).toBeNull();
  });

  it("does not hardcode INVENTORY_TAIL_ANCHOR in scripts/preflight.ts or scripts/preflight/*.ts", () => {
    const preflightDir = join(process.cwd(), "scripts", "preflight");
    const files = [
      join(process.cwd(), "scripts", "preflight.ts"),
      ...readdirSync(preflightDir)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => join(preflightDir, name)),
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toContain("INVENTORY_TAIL_ANCHOR");
      expect(content).not.toContain("20261109150000_subscription_auto_resume_paid_history.sql");
    }
  });
});
