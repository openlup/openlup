import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SYSTEM_GIT } from "./system-git.ts";

describe("system Git for release and admission checks", () => {
  it.skipIf(process.platform === "win32")("runs when PATH contains no Git executable", () => {
    const scratch = mkdtempSync(join(tmpdir(), "openlup-git-path-"));
    try {
      const version = execFileSync(SYSTEM_GIT, ["--version"], {
        encoding: "utf8",
        env: { PATH: scratch },
      });
      expect(version).toMatch(/^git version /u);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
