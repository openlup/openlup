import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_ESLINT_CONCURRENCY,
  SYNTAX_CACHE_LOCATION,
  TYPE_AWARE_LINT_TARGETS,
  eslintInvocation,
  eslintInvocations,
  resolveEslintConcurrency,
} from "./run-eslint.mjs";

describe("run-eslint", () => {
  it("keeps --concurrency auto on hosted CI", () => {
    expect(resolveEslintConcurrency(["."], { CI: "true" })).toBe("auto");
  });

  it("caps local concurrency and enables content caching by default", () => {
    expect(resolveEslintConcurrency(["."], {})).toBe(DEFAULT_LOCAL_ESLINT_CONCURRENCY);
    const invocation = eslintInvocation(["."], {});
    expect(invocation.args).toEqual(["--concurrency", "4", "--cache", "--cache-strategy", "content", "."]);
    expect(eslintInvocation(["."], { CI: "true" }).args).toEqual(["--concurrency", "auto", "."]);
    expect(eslintInvocation(["--no-cache", "."], {}).args).toEqual(["--concurrency", "4", "--no-cache", "."]);
  });

  it("honours explicit OPENLUP_ESLINT_CONCURRENCY locally", () => {
    expect(resolveEslintConcurrency(["."], { OPENLUP_ESLINT_CONCURRENCY: "3" })).toBe("3");
    expect(resolveEslintConcurrency(["."], { OPENLUP_ESLINT_CONCURRENCY: "off" })).toBe("off");
    expect(resolveEslintConcurrency(["."], { OPENLUP_ESLINT_CONCURRENCY: "0" })).toBe("4");
  });

  it("derives local concurrency from broker CPU tokens up to the cap", () => {
    expect(resolveEslintConcurrency(["."], { AI_RESOURCE_GATE_CPU_TOKENS: "3" })).toBe("3");
    expect(resolveEslintConcurrency(["."], { AI_RESOURCE_GATE_CPU_TOKENS: "12" })).toBe("4");
  });

  it("preserves caller-supplied --concurrency flags", () => {
    expect(resolveEslintConcurrency(["--concurrency", "1", "."], {})).toBeNull();
    expect(resolveEslintConcurrency(["--concurrency=auto", "."], {})).toBeNull();
    expect(eslintInvocation(["--concurrency=1", "."], {}).args).toEqual([
      "--cache", "--cache-strategy", "content", "--concurrency=1", ".",
    ]);
  });

  it("splits whole-repository '.' runs into a cached syntax pass and a single-process uncached type-aware pass", () => {
    const localPasses = eslintInvocations(["."], {});
    expect(localPasses).toHaveLength(2);
    expect(localPasses[0]!.env.OPENLUP_ESLINT_MODE).toBe("syntax");
    expect(localPasses[0]!.args).toEqual([
      "--concurrency", "4", "--cache", "--cache-strategy", "content", "--cache-location", SYNTAX_CACHE_LOCATION, ".",
    ]);
    expect(localPasses[1]!.env.OPENLUP_ESLINT_MODE).toBe("type-aware");
    expect(localPasses[1]!.args).toEqual(["--concurrency", "off", ...TYPE_AWARE_LINT_TARGETS]);

    const ciUncached = eslintInvocations(["."], { CI: "true" });
    expect(ciUncached[0]!.args).toEqual(["--concurrency", "auto", "."]);
    expect(ciUncached[1]!.args).toEqual(["--concurrency", "off", ...TYPE_AWARE_LINT_TARGETS]);

    const ciCached = eslintInvocations(["."], { CI: "true", OPENLUP_ESLINT_SYNTAX_CACHE: "1" });
    expect(ciCached[0]!.args).toEqual([
      "--concurrency", "auto", "--cache", "--cache-strategy", "content", "--cache-location", SYNTAX_CACHE_LOCATION, ".",
    ]);
    expect(ciCached[1]!.args).toEqual(["--concurrency", "off", ...TYPE_AWARE_LINT_TARGETS]);
  });

  it("keeps single-pass invocation for targeted files, non-whitelisted flags, and explicit OPENLUP_ESLINT_MODE", () => {
    expect(eslintInvocations(["scripts/run-eslint.mjs"], {})).toHaveLength(1);
    for (const unsafe of [
      ["--fix", "."],
      ["--output-file", "out.txt", "."],
      ["--output-file=out.txt", "."],
      ["--format", "json", "."],
      ["-f", "json", "."],
      ["--format=json", "."],
      ["--max-warnings", "5", "."],
      ["--max-warnings=5", "."],
      ["--report-unused-disable-directives", "."],
      ["--no-ignore", "."],
      ["--rule", "no-console:error", "."],
    ]) {
      expect(eslintInvocations(unsafe, {}), unsafe.join(" ")).toHaveLength(1);
    }
    const quietSplit = eslintInvocations(["--quiet", "--no-warn-ignored", "--max-warnings", "0", "."], {});
    expect(quietSplit).toHaveLength(2);
    expect(quietSplit[1]!.args).toEqual(["--concurrency", "off", "--quiet", "--no-warn-ignored", "--max-warnings", "0", ...TYPE_AWARE_LINT_TARGETS]);
    const pinned = eslintInvocations(["."], { OPENLUP_ESLINT_MODE: "syntax" });
    expect(pinned).toHaveLength(1);
    expect(pinned[0]!.env.OPENLUP_ESLINT_MODE).toBe("syntax");
  });
});
