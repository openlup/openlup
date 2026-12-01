import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SYSTEM_GIT } from "./system-git.ts";

describe("system Git for release and admission checks", () => {
  it.skipIf(process.platform === "win32")("does not run a Git executable planted first on PATH", () => {
    const scratch = mkdtempSync(join(tmpdir(), "openlup-git-path-"));
    const marker = join(scratch, "planted-ran");
    const planted = join(scratch, "git");
    writeFileSync(planted, `#!/bin/sh\ntouch '${marker}'\nexit 77\n`);
    chmodSync(planted, 0o755);
    try {
      const version = execFileSync(SYSTEM_GIT, ["--version"], {
        encoding: "utf8",
        env: { PATH: scratch },
      });
      expect(version).toMatch(/^git version /u);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
