import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matrixExitCode } from "./matrix-exit.mjs";

const row = (pass: boolean, exploratory = false) => ({ id: "row", pass, exploratory });

describe("lookup matrix exit code", () => {
  it("fails when a gated row fails, even beside a failed exploratory row", () => {
    expect(matrixExitCode([row(true), row(false)])).toBe(1);
    expect(matrixExitCode([row(false, true), row(false)])).toBe(1);
  });

  it("passes when only exploratory rows fail", () => {
    expect(matrixExitCode([row(true), row(false, true)])).toBe(0);
    expect(matrixExitCode([row(true), { id: "skipped", pass: true, exploratory: false, skipped: "reason" }])).toBe(0);
  });

  it("is the exit code the matrix script sets", () => {
    const script = readFileSync(new URL("./evaluate.mjs", import.meta.url), "utf8");
    expect(script).toContain("process.exitCode = matrixExitCode(results);");
    expect(script).not.toMatch(/process\.exit(?:Code)?\s*=?\s*\(?\s*1/u);
  });
});
