// Starter source-only tests run file by file, each under its own bound, with a recorded duration.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proveNeutralStarterConsumer } from "./exact-set-qualification.mjs";
import starterProfile, { runStarterSourceTests, STARTER_PROOF_PARTS, STARTER_SOURCE_TEST_BOUND_MS, starterPartSourceTests } from "./starter-source-tests.mjs";

const output = () => vi.spyOn(process.stdout, "write").mockImplementation(() => true);

describe("starter source-only tests", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("runs each file as a separate command under the per-file bound", () => {
    const spawn = vi.fn((..._args: unknown[]) => "ok\n");
    output();
    runStarterSourceTests("/starter", ["test/a.test.ts", "test/b.test.ts"], { PATH: "/bin" }, { spawn: spawn as never });
    expect(spawn.mock.calls.map(call => call[1])).toEqual([
      ["--experimental-strip-types", "--test", "test/a.test.ts"],
      ["--experimental-strip-types", "--test", "test/b.test.ts"],
    ]);
    for (const call of spawn.mock.calls) expect(call[2]).toMatchObject({ cwd: "/starter", env: { PATH: "/bin" }, timeout: STARTER_SOURCE_TEST_BOUND_MS });
  });

  it("surfaces nested failure locations beyond the child output preview without copying assertion values", () => {
    const stdout = "✔ passed\n".repeat(1500) + "✖ failing tests:\n\ntest at test/extract.test.ts:1792:3\n"
      + "  AssertionError: report-example.test.ts:123:7\n"
      + "  actual: 'row.test.ts:1:2',\n"
      + "  test at test/catalogue-products.test.ts:80:1\n"
      + "      at TestContext.<anonymous> (file:///tmp/store/test/catalogue-products.test.ts:81:25)\n"
      + "  test at test/noise.test.ts:" + "1".repeat(25_000) + ":1\n";
    const failure = Object.assign(new Error("command failed"), { stdout });
    const spawn = () => { throw failure; };
    expect(() => runStarterSourceTests("/starter", ["test/extract.test.ts"], {}, { spawn }))
      .toThrow(/^Starter source test test\/extract\.test\.ts failed at extract\.test\.ts:1792:3, catalogue-products\.test\.ts:80:1, catalogue-products\.test\.ts:81:25$/);
  });

  it("names the file and its bound when one file times out", () => {
    const starter = mkdtempSync(join(tmpdir(), "starter-source-timeout-"));
    try {
      mkdirSync(join(starter, "test"));
      writeFileSync(join(starter, "test/fast.test.mjs"), 'import { test } from "node:test"; test("fast", () => {});');
      writeFileSync(join(starter, "test/slow.test.mjs"), 'import { test } from "node:test"; test("slow", () => new Promise(resolve => setTimeout(resolve, 60_000)));');
      output();
      expect(() => runStarterSourceTests(starter, ["test/fast.test.mjs", "test/slow.test.mjs"], {}, { bound: 3_000 }))
        .toThrow("Starter source test test/slow.test.mjs exceeded its 3 s bound");
    } finally { rmSync(starter, { recursive: true, force: true }); }
  });

  it("runs only source test files in separate commands and reports each duration", () => {
    const checkout = mkdtempSync(join(tmpdir(), "starter-source-qualification-")), starter = join(checkout, "examples/neutral-store");
    const parents = join(checkout, "parents.txt");
    try {
      mkdirSync(join(starter, "test/fixtures"), { recursive: true });
      mkdirSync(join(starter, "test/directory.test.ts"));
      writeFileSync(join(starter, "test/fixtures/fixture.test.ts"), 'throw new Error("fixture is not a source test");');
      writeFileSync(join(starter, "test/helper.ts"), 'throw new Error("helper is not a source test");');
      writeFileSync(join(starter, "ownership.json"), JSON.stringify({ owned: ["test/copied.test.mjs"], managed: [] }));
      for (const name of ["copied", "first", "second"]) {
        writeFileSync(join(starter, `test/${name}.test.mjs`), `import { appendFileSync } from "node:fs"; import { test } from "node:test";
test("${name}", () => { appendFileSync(${JSON.stringify(parents)}, "${name} " + process.ppid + "\\n"); });`);
      }
      writeFileSync(join(starter, "extract.mjs"), `import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { argv } from "node:process";
const target = argv[2]; mkdirSync(target); writeFileSync(target + "/package.json", "{}");
execFileSync("git", ["init", "--quiet", target]);`);
      const write = output();
      expect(() => proveNeutralStarterConsumer(checkout, new Map())).toThrow("Candidate starter needs locked dependency tarballs");
      const runs = readFileSync(parents, "utf8").trim().split("\n").map(line => line.split(" "));
      expect(runs.map(([name]) => name).sort()).toEqual(["first", "second"]);
      expect(runs[0]![1]).not.toBe(runs[1]![1]);
      const printed = write.mock.calls.map(call => String(call[0])).join("");
      for (const file of ["test/first.test.mjs", "test/second.test.mjs"]) {
        expect(printed).toMatch(new RegExp(`Starter source test ${file}: \\d+\\.\\d{3} s of ${STARTER_SOURCE_TEST_BOUND_MS / 1000} s bound\\n`));
      }
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });

  it("runs every source test file in exactly one part", () => {
    const files = ["test/a.test.ts", "test/changed-store.test.ts", "test/extract.test.ts", "test/skeleton-extract.test.ts"];
    expect(starterPartSourceTests(files)).toEqual(files);
    expect(starterPartSourceTests(files, "extract")).toEqual(["test/extract.test.ts"]);
    expect(STARTER_PROOF_PARTS.flatMap(part => starterPartSourceTests(files, part)).sort()).toEqual(files);
    expect(() => starterPartSourceTests(files, "unknown")).toThrow("Unknown starter proof part unknown; use extract, stores, application");
    for (const part of STARTER_PROOF_PARTS) expect(() => starterPartSourceTests(["test/a.test.ts"], part)).toThrow(`Starter proof part ${part} needs test/extract.test.ts`);
    expect(() => starterPartSourceTests(["test/extract.test.ts"], "application")).toThrow("Starter proof part application needs test/changed-store.test.ts");
  });

  it("runs only the selected part and installs an application only for the application part", () => {
    const checkout = mkdtempSync(join(tmpdir(), "starter-source-part-")), starter = join(checkout, "examples/neutral-store");
    const ran = join(checkout, "ran.txt");
    try {
      mkdirSync(join(starter, "test"), { recursive: true });
      writeFileSync(join(starter, "ownership.json"), JSON.stringify({ owned: [], managed: [] }));
      for (const name of ["changed-store", "extract", "other"]) {
        writeFileSync(join(starter, `test/${name}.test.ts`), `import { appendFileSync } from "node:fs"; import { test } from "node:test";
test("${name}", () => { appendFileSync(${JSON.stringify(ran)}, "${name}\\n"); });`);
      }
      writeFileSync(join(starter, "extract.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(ran)}, "application\\n"); throw new Error("stop after extraction");`);
      const taken = () => { const names = readFileSync(ran, "utf8").trim().split("\n"); rmSync(ran); return names; };
      output();
      proveNeutralStarterConsumer(checkout, new Map(), undefined, "extract");
      expect(taken()).toEqual(["extract"]);
      proveNeutralStarterConsumer(checkout, new Map(), undefined, "stores");
      expect(taken()).toEqual(["changed-store"]);
      expect(() => proveNeutralStarterConsumer(checkout, new Map(), undefined, "application")).toThrow("stop after extraction");
      expect(taken()).toEqual(["other", "application"]);
      expect(() => proveNeutralStarterConsumer(checkout, new Map())).toThrow("stop after extraction");
      expect(taken()).toEqual(["changed-store", "extract", "other", "application"]);
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });

  it("returns each file's measured duration", () => {
    output();
    expect(runStarterSourceTests("/starter", ["test/a.test.ts"], {}, { spawn: (() => "") as never }))
      .toEqual([{ file: "test/a.test.ts", seconds: expect.any(Number) }]);
  });
});

it("profiles file and aggregate summaries without leaking runner output", async () => {
  const events = [{ type: "test:fail", data: { name: "private" } },
    ...["/private/a.test.ts", undefined].map(file => ({ type: "test:summary",
      data: { file, duration_ms: 52, counts: { tests: 1, failed: 1, extra: "private" } } }))];
  const lines = [];
  for await (const line of starterProfile(events)) lines.push(line);
  expect(lines.join("")).not.toContain("private");
  expect(lines.map(line => JSON.parse(line))).toEqual([expect.objectContaining({ fileId: expect.stringMatching(/^[a-f0-9]{64}$/u) }),
    { event: "starterProfile", fileId: null, ms: 52, tests: 1, failed: 1 }]);
});
