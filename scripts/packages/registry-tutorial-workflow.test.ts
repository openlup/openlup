// The blocking tutorial and exact-set qualification follow publication independently of PR CI.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { assertQualifiedImageBase, assertReleaseProvenance, assertSbomPackages, auditInstalledRelease, buildQualifiedImage, prepareReleasedStarter, prepareStarterCandidate, proveNeutralStarterConsumer, qualificationReceipt, qualifyReleasedSet, verifiedReleasePackages } from "./exact-set-qualification.mjs";
import { waitForPublishedSet } from "./wait-npm-release-set.mjs";
import { parsePackagesConfig } from "./package-manifest-policy.ts";
import * as browserRunner from "../starter-browser-ci.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = readFileSync(join(ROOT, ".github/workflows/registry-tutorial.yml"), "utf8");
const job = (source: string, name: string) => source.split(`\n  ${name}:\n`)[1]?.split(/^ {2}[a-z][a-z-]*:\n/mu)[0] ?? "";
const step = (source: string, name: string) => source.split(`      - name: ${name}\n`)[1]?.split(/^ {6}- /mu)[0] ?? "";
const script = (stepText: string) => (stepText.split("        run: |\n")[1] ?? "").replace(/^ {10}/gmu, "");
const triggers = (source: string) => [...(source.split("\non:\n")[1]?.split("\npermissions:")[0] ?? "").matchAll(/^ {2}([a-z_]+):/gmu)].map((match) => match[1]);
const stepList = (jobText: string) => jobText.split(/^ {6}- /mu).slice(1).map((text) => text.slice(text.startsWith("name: ") ? 6 : 0, text.indexOf("\n")));
const stepTexts = (jobText: string) => jobText.split(/^ {6}- /mu).slice(1).map((text) => text.replace(/\n+$/u, "\n").replace(/(?: {6}#[^\n]*\n)+$/u, ""));
const permissionBlocks = (source: string) => [...source.matchAll(/^( *)permissions:(.*)\n((?:\1 {2}\S.*\n)*)/gmu)].map((match) => `${match[1]}permissions:${match[2]}\n${match[3]}`);
const conditions = (source: string) => [...source.matchAll(/^ *if:.*$/gmu)].map((match) => match[0]);
const CHECKOUT = "uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\n        with:\n          persist-credentials: false\n          fetch-depth: 1\n";
const SETUP_NODE = "uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n        with:\n          node-version: 24.24.0\n          package-manager-cache: false\n";
// Only this repository's successful release runs, with this repository as the head repository.
// A release has no pull-request context; checkout keeps the trusted default branch.
const REGISTRY_GATE = "if: ${{ github.repository == 'openlup/openlup' && ((github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)) || (github.event_name == 'workflow_run' && github.event.workflow_run.repository.full_name == 'openlup/openlup' && github.event.workflow_run.head_repository.full_name == 'openlup/openlup' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'release' && startsWith(github.event.workflow_run.head_branch, 'openlup-core-v'))) }}";
const readiness = "for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -U postgres -t 1 && exit 0; sleep 1; done; exit 1";
const REGISTRY_READY = "        if: steps.registry.outputs.ready == 'true'";
const REGISTRY_CLEANUP = "        if: always() && steps.postgres.outcome != 'skipped'";
const REGISTRY_STEP = "Guide tutorial against the npm registry";
const REGISTRY_WAIT = "Wait for the published set on npm";
const PRESENTATION_STEP = "Verify published npm package presentation";
const RELEASE_PAGE = "Read the release's tutorial page";

describe("starter inputs after qualification", () => {
  it("prepares a patch from the qualified artifact with repository read access", () => {
    const preparation = job(workflow, "prepare-starter-inputs");
    expect(preparation).toContain("needs: exact-set-qualification");
    expect(preparation).toContain("if: github.event_name == 'workflow_run'");
    expect(preparation).toContain("permissions: {contents: read}");
    expect(stepTexts(preparation)[0]).toBe(CHECKOUT);
    expect(preparation).toContain("name: starter-carrier");
    expect(preparation).toContain("starter-carrier.ts prepare-release-inputs");
    expect(preparation).toContain('"$RUNNER_TEMP/qualified-starter-carrier/$RELEASE_TAG"');
    expect(preparation).toContain("git diff --binary HEAD");
    expect(preparation).toContain("name: starter-inputs-patch");
    expect(preparation).not.toMatch(/git push|gh pr|secrets\./u);
  });
});

describe("the blocking registry tutorial after publication", () => {
  const tutorial = job(workflow, "registry-tutorial");

  it("runs separately after successful core release publication with only read access and a trusted default-branch checkout", () => {
    const publisher = readFileSync(join(ROOT, ".github/workflows/publish-packages.yml"), "utf8");
    expect(publisher).toContain("name: Publish Packages\n");
    expect(publisher).toContain("on:\n  release:\n    types: [published]\n");
    expect(workflow).toContain("name: Guide tutorial against the npm registry\n");
    expect(triggers(workflow)).toEqual(["workflow_run", "workflow_dispatch"]);
    expect(workflow).toContain("  workflow_run:\n    workflows: [Publish Packages]\n    types: [completed]\n");
    expect(workflow).toContain("# workflow_run executes trusted default-branch workflow and runner code.");
    expect(workflow).toContain("concurrency:\n  group: registry-tutorial-${{ inputs.release_tag || github.event.workflow_run.head_branch }}\n  cancel-in-progress: false\n");
    expect(conditions(tutorial)).toEqual([`    ${REGISTRY_GATE}`, REGISTRY_READY, REGISTRY_READY, REGISTRY_READY, REGISTRY_CLEANUP]);
    expect(permissionBlocks(tutorial)).toEqual(["    permissions:\n      contents: read\n"]);
    expect(tutorial).not.toMatch(/secrets\.|github\.token|id-token|environment:|strategy:|needs:|continue-on-error|npm (?:ci|install)\b/u);
    expect([...workflow.split("\njobs:\n")[1]!.matchAll(/^ {2}([a-z][a-z-]*):$/gmu)].map(match => match[1])).toEqual(["registry-tutorial", "exact-set-qualification", "prepare-starter-inputs", "publish-qualified-image"]);
    expect(tutorial).toContain("    timeout-minutes: 40\n");
    expect(stepTexts(tutorial)[1]).toBe(CHECKOUT);
    expect(stepTexts(tutorial)[2]).toBe(SETUP_NODE);
    expect(stepList(tutorial)).toEqual([
      "Validate the core release tag", CHECKOUT.split("\n")[0], SETUP_NODE.split("\n")[0], RELEASE_PAGE, REGISTRY_WAIT,
      PRESENTATION_STEP, "Start the pinned package-proof PostgreSQL service", REGISTRY_STEP, "Remove the package-proof PostgreSQL service",
    ]);
    expect(step(tutorial, PRESENTATION_STEP)).toContain("scripts/packages/verify-npm-presentation.ts --release-tag \"$RELEASE_TAG\"");
  });

  it("never checks out a fork or pull-request ref", () => {
    expect(conditions(tutorial)[0]).toContain("github.event.workflow_run.head_repository.full_name == 'openlup/openlup'");
    expect(workflow).not.toMatch(/pull_request|head_ref|head\.ref/u);
    expect(workflow).not.toMatch(/^\s*ref:/mu);
    for (const text of stepTexts(tutorial)) expect(text.split("        run: ")[1] ?? "").not.toContain("${{ github.event.");
  });

  it("reads only the release tag's page after verifying its commit against the completed run", () => {
    const page = step(tutorial, RELEASE_PAGE);
    expect(page).toContain("RELEASE_TAG: ${{ inputs.release_tag || github.event.workflow_run.head_branch }}");
    expect(page).toContain("HEAD_SHA: ${{ github.event.workflow_run.head_sha }}");
    expect(script(page)).toContain('git fetch --no-tags --depth=1 origin "refs/tags/$RELEASE_TAG:refs/tags/$RELEASE_TAG"');
    expect(script(page)).toContain('if [ -n "$HEAD_SHA" ] && [ "$commit" != "$HEAD_SHA" ]; then');
    expect(script(page)).toContain('git show "refs/tags/$RELEASE_TAG:packages/core/docs/guide/start/tutorial.md" > "$RUNNER_TEMP/tutorial.md"');
  });

  function releasePage(matches: boolean | "manual") {
    const directory = mkdtempSync(join(tmpdir(), "openlup-release-page-"));
    try {
      const origin = join(directory, "origin"), workspace = join(directory, "workspace"), temporary = join(directory, "runner-temp");
      mkdirSync(origin); mkdirSync(temporary);
      const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
      const env = { ...inherited, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
      const git = (cwd: string, args: string[], input?: string) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      git(origin, ["init", "--quiet", "--initial-branch=main"]);
      const pagePath = "packages/core/docs/guide/start/tutorial.md";
      // Build disposable fixture commits directly, without staging or committing this worktree.
      const commit = (page: string, parent?: string) => {
        const blob = git(origin, ["hash-object", "-w", "--stdin"], page);
        git(origin, ["update-index", "--add", "--cacheinfo", "100644", blob, pagePath]);
        const tree = git(origin, ["write-tree"]);
        const sha = git(origin, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Tutorial fixture"]);
        git(origin, ["update-ref", "refs/heads/main", sha]);
        return sha;
      };
      const released = "# Released tutorial\n", trusted = "# Default-branch tutorial\n";
      const published = commit(released), main = commit(trusted, published);
      const tag = "openlup-core-v0.13.1";
      git(origin, ["tag", "-a", tag, published, "-m", "Release fixture"]);
      git(directory, ["clone", "--quiet", "--no-tags", origin, workspace]);
      expect(git(workspace, ["tag", "--list"])).toBe("");
      const result = spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", script(step(tutorial, RELEASE_PAGE))], {
        cwd: workspace, env: { ...env, RELEASE_TAG: tag, HEAD_SHA: matches === "manual" ? "" : matches ? published : main, RUNNER_TEMP: temporary, GITHUB_OUTPUT: join(temporary, "output") }, encoding: "utf8", timeout: 5000,
      });
      const page = join(temporary, "tutorial.md");
      expect(git(workspace, ["rev-list", "-n", "1", `refs/tags/${tag}`])).toBe(published);
      expect(git(workspace, ["rev-parse", "HEAD"])).toBe(main);
      expect(readFileSync(join(workspace, pagePath), "utf8")).toBe(trusted);
      return { ...result, page: existsSync(page) ? readFileSync(page, "utf8") : undefined, released };
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }

  it("fetches a matching release tag and writes its page without changing the trusted checkout", () => {
    const result = releasePage(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.page).toBe(result.released);
  });

  it("reads an existing tag for manual qualification without requiring a completed run SHA", () => {
    const result = releasePage("manual");
    expect(result.status, result.stderr).toBe(0);
    expect(result.page).toBe(result.released);
  });

  it("refuses a release tag whose commit differs from HEAD_SHA without writing a page", () => {
    const result = releasePage(false);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("::error::Release tag commit does not match the completed publication run");
    expect(result.page).toBeUndefined();
  });

  it("refuses malformed or non-core tags before checkout or any registry request", () => {
    const validation = step(tutorial, "Validate the core release tag");
    expect(validation).toContain("RELEASE_TAG: ${{ inputs.release_tag || github.event.workflow_run.head_branch }}");
    const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
    for (const tag of ["openlup-core-v0.13.1", "openlup-core-v1.0.0", "", "main", "refs/tags/openlup-core-v0.13.1", "openlup-platform-v0.13.1", "openlup-core-v", "openlup-core-v01.13.1", "openlup-core-v0.013.1", "openlup-core-v0.13.01", "openlup-core-v0.13.1-preview.1", "openlup-core-v0.13.1+build", "openlup-core-v0.13.1\necho unexpected"]) {
      const result = spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", script(validation)], { env: { ...inherited, RELEASE_TAG: tag }, encoding: "utf8", timeout: 5000 });
      const valid = ["openlup-core-v0.13.1", "openlup-core-v1.0.0"].includes(tag);
      expect(result.status, tag).toBe(valid ? 0 : 1);
      expect(result.stdout, tag).toBe(valid ? "" : "::error::Expected an openlup-core-vMAJOR.MINOR.PATCH release tag\n");
    }
  });

  it("uses the existing PostgreSQL pin, readiness probe and cleanup around the verbatim blocking runner", () => {
    const candidateWorkflow = readFileSync(join(ROOT, ".github/workflows/published-tree-ci.yml"), "utf8");
    const startName = "Start the pinned package-proof PostgreSQL service";
    const start = step(tutorial, startName);
    expect(start).toContain('pullWithRetry(readCiImage("install-proof-postgres"))');
    // The database lifecycle is the candidate's, with public pull fallback because this job has no credentials.
    for (const line of script(step(candidateWorkflow, startName)).split("\n").filter(line => /^(?:container=|echo )/u.test(line))) expect(start).toContain(line);
    expect(readFileSync(join(ROOT, "scripts/packages/platform-cold-consumer.ts"), "utf8")).toContain(readiness);
    expect(start).toContain(`docker exec "$container" sh -c '${readiness}'`);
    expect(step(tutorial, "Remove the package-proof PostgreSQL service").trimEnd()).toBe(`${REGISTRY_CLEANUP}\n        run: docker rm -f install-proof-postgres`);
    expect(step(tutorial, REGISTRY_STEP)).toBe(`${REGISTRY_READY}\n        timeout-minutes: 4\n        env:\n          OPENLUP_PROOF_SERVICE_PORT: \${{ steps.postgres.outputs.port }}\n        run: node --experimental-strip-types scripts/packages/guide-tutorial.ts --registry --page "$RUNNER_TEMP/tutorial.md" --database-url "postgresql://postgres@127.0.0.1:$OPENLUP_PROOF_SERVICE_PORT/postgres"\n`);
    const advisoryComment = "      # --advisory reports a failed tutorial as a warning and exits 0. Remove it after two green\n      # merge-group runs on main to make the step blocking (documentation programme, decision D4).\n";
    expect(candidateWorkflow).not.toContain(advisoryComment);
    expect(tutorial).not.toContain(advisoryComment);
    expect(tutorial).not.toContain("--advisory");
    expect(workflow).not.toContain("(advisory)");
    expect(tutorial).toContain(`    name: ${REGISTRY_STEP}\n`);
    const candidate = step(candidateWorkflow, "Guide tutorial against the packed candidate");
    expect(candidate).toContain("run: node --experimental-strip-types scripts/packages/guide-tutorial.ts --page");
    expect(candidate).not.toContain("--advisory");
    expect(candidateWorkflow).not.toContain("Guide tutorial against the packed candidate (advisory)");
  });

  const tarball = "https://registry.example.test/package.tgz";
  const count = JSON.parse(readFileSync(join(ROOT, "config/openlup-packages.json"), "utf8")).packages.filter((entry: { publish: boolean }) => entry.publish).length;
  const packages = JSON.parse(readFileSync(join(ROOT, "config/openlup-packages.json"), "utf8")).packages
    .filter((entry: { publish: boolean }) => entry.publish)
    .map((entry: { name: string }) => entry.name);

  it("retries registry errors, stale versions, non-HTTPS redirects and unavailable tarballs via Node fetch before reporting readiness", async () => {
    const waitStep = step(tutorial, REGISTRY_WAIT);
    expect(waitStep).toContain("RELEASE_TAG: ${{ inputs.release_tag || github.event.workflow_run.head_branch }}");
    expect(waitStep).toContain("EVENT_NAME: ${{ github.event_name }}");
    expect(waitStep).toContain("        timeout-minutes: 31\n");
    expect(waitStep).toContain("        run: node scripts/packages/wait-npm-release-set.mjs --warm-postgres\n");

    const directory = mkdtempSync(join(tmpdir(), "openlup-registry-wait-"));
    try {
      const output = join(directory, "output"), summary = join(directory, "summary");
      writeFileSync(output, ""); writeFileSync(summary, "");
      const requests: Array<{ url: string; method: string }> = [];
      const sleeps: number[] = [];
      let clock = 1_000_000;
      let attempt = 0;

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        requests.push({ url, method });
        if (url === "https://registry.npmjs.org/%40openlup%2Fcore") {
          attempt++;
          if (attempt === 1) throw new Error("transient network error");
          if (attempt === 2) return new Response("unavailable", { status: 503 });
          if (attempt === 3) {
            return Response.json({ "dist-tags": { latest: "0.12.0" }, versions: { "0.12.0": { version: "0.12.0", dist: { tarball } } } });
          }
          const latest = attempt <= 6 ? "0.12.0" : "0.13.1";
          return Response.json({ "dist-tags": { latest }, versions: { "0.13.1": { version: "0.13.1", dist: { tarball } } } });
        }
        if (url.startsWith("https://registry.npmjs.org/")) {
          return Response.json({ "dist-tags": { latest: "0.13.1" }, versions: { "0.13.1": { version: "0.13.1", dist: { tarball } } } });
        }
        if (url === tarball) {
          if (attempt === 4) return new Response(null, { status: 302, headers: { location: "http://insecure.example.test/pkg.tgz" } });
          if (attempt === 5) return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/pkg.tgz" } });
          return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/ok.tgz" } });
        }
        if (url === "https://cdn.example.test/pkg.tgz") return new Response(null, { status: 404 });
        if (url === "https://cdn.example.test/ok.tgz") return new Response(null, { status: 200 });
        throw new Error(`unexpected fetch url: ${url}`);
      };

      const result = await waitForPublishedSet({
        releaseTag: "openlup-core-v0.13.1",
        eventName: "workflow_run",
        packages,
        githubOutput: output,
        githubStepSummary: summary,
        fetchImpl,
        sleep: async (ms) => { sleeps.push(ms); clock += ms; },
        now: () => clock,
      });
      expect(result).toEqual({ ready: true, version: "0.13.1" });
      expect(readFileSync(output, "utf8")).toBe("ready=true\n");
      expect(readFileSync(summary, "utf8")).toBe("");
      expect(sleeps).toEqual([5000, 10000, 15000, 20000, 25000, 30000]);
      expect(requests.some((r) => r.method === "HEAD" && r.url === "https://cdn.example.test/ok.tgz")).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("qualifies historical dispatch versions without waiting for latest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-registry-dispatch-"));
    try {
      const output = join(directory, "output"), summary = join(directory, "summary");
      writeFileSync(output, ""); writeFileSync(summary, "");
      const result = await waitForPublishedSet({
        releaseTag: "openlup-core-v0.13.1",
        eventName: "workflow_dispatch",
        packages,
        githubOutput: output,
        githubStepSummary: summary,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.startsWith("https://registry.npmjs.org/")) {
            return Response.json({ "dist-tags": { latest: "0.99.0" }, versions: { "0.13.1": { version: "0.13.1", dist: { tarball } } } });
          }
          return new Response(null, { status: 200 });
        },
        now: () => 1_000,
      });
      expect(result).toEqual({ ready: true, version: "0.13.1" });
      expect(readFileSync(output, "utf8")).toBe("ready=true\n");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("warns and defers when the final successful probe reaches the deadline exactly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-registry-expire-"));
    try {
      const output = join(directory, "output"), summary = join(directory, "summary");
      writeFileSync(output, ""); writeFileSync(summary, "");
      const warnings: string[] = [];
      let clock = 0;
      let calls = 0;
      const result = await waitForPublishedSet({
        releaseTag: "openlup-core-v0.13.1",
        eventName: "workflow_dispatch",
        packages,
        visibilitySeconds: 1800,
        githubOutput: output,
        githubStepSummary: summary,
        fetchImpl: async (input) => {
          calls++;
          if (calls >= count * 2) clock = 1800 * 1000;
          const url = String(input);
          if (url.startsWith("https://registry.npmjs.org/")) {
            return Response.json({ versions: { "0.13.1": { version: "0.13.1", dist: { tarball } } } });
          }
          return new Response(null, { status: 200 });
        },
        now: () => clock,
        log: (line) => { warnings.push(line); },
      });
      expect(result).toEqual({ ready: false, version: "0.13.1" });
      expect(readFileSync(output, "utf8")).toBe("");
      expect(warnings.join("\n")).toContain("::warning title=Guide tutorial::");
      const summaryText = readFileSync(summary, "utf8");
      expect(summaryText).toContain("Guide tutorial: deferred");
      expect(summaryText).not.toContain("(advisory)");
      expect(summaryText).toContain("0.13.1 was not visible on npm within 30 minutes.");
      expect(step(tutorial, "Start the pinned package-proof PostgreSQL service")).toContain(REGISTRY_READY);
      expect(step(tutorial, REGISTRY_STEP)).toContain(REGISTRY_READY);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("reads default inventory and env variables when invoked as a standalone CLI script", () => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-registry-cli-"));
    try {
      const output = join(directory, "output"), summary = join(directory, "summary"), stub = join(directory, "fetch-stub.mjs");
      writeFileSync(output, ""); writeFileSync(summary, "");
      writeFileSync(stub, `const tarball = ${JSON.stringify(tarball)};
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.startsWith("https://registry.npmjs.org/")) {
    return Response.json({ "dist-tags": { latest: "0.13.1" }, versions: { "0.13.1": { version: "0.13.1", dist: { tarball } } } });
  }
  return new Response(null, { status: 200 });
};
`);
      const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
      const result = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, join(ROOT, "scripts/packages/wait-npm-release-set.mjs")], {
        cwd: ROOT,
        env: { ...inherited, RELEASE_TAG: "openlup-core-v0.13.1", EVENT_NAME: "workflow_run", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("ready=true\n");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});


describe("candidate preparation diagnostics", () => {
  it.each([
    ["archive", "candidate_git_archive exit=31 reason=git_archive_failed"],
    ["extract", "candidate_tar_extract exit=31 reason=tar_extract_failed"],
    ["source_inputs", "candidate_inputs exit=none reason=source_input_validation_failed"],
    ["starter_inputs", "candidate_starter_inputs exit=none reason=starter_input_preparation_failed"],
    ["generated_lockfile", "candidate_lockfile_validation exit=none reason=generated_lockfile_validation_failed"],
    ["extracted_lockfile", "candidate_extracted_lockfile exit=none reason=extracted_lockfile_validation_failed"],
    ["lockfile_generation", "candidate_lockfile exit=27 reason=lockfile_generation_failed"],
    ["dependency_install", "candidate_install exit=28 reason=npm_install_failed"],
  ])("reports %s with fixed diagnostics", (fault, expected) => {
    const directory = mkdtempSync(join(tmpdir(), "candidate-preparation-test-"));
    const commit = "a".repeat(40);
    const save = (path: string, value: unknown) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    };
    const commandError = (status: number) => Object.assign(Error("command output"), { status, stderr: "child diagnostic" });
    try {
      const inventory = parsePackagesConfig(readFileSync(join(ROOT, "config/openlup-packages.json"), "utf8"));
      const manifest = join(directory, "packs", "manifest.json");
      mkdirSync(dirname(manifest), { recursive: true });
      const packages = inventory.packages.filter(entry => entry.publish).map(({ name, directory: source }) => {
        const metadata = JSON.parse(readFileSync(join(ROOT, source, "package.json"), "utf8"));
        const filename = name.slice(9) + ".tgz", bytes = Buffer.from(name);
        writeFileSync(join(dirname(manifest), filename), bytes);
        return { name, version: metadata.version, filename, sha256: createHash("sha256").update(bytes).digest("hex"),
          integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") };
      });
      save(manifest, { schemaVersion: 2, commit, packages });

      const archiveError = commandError(31);
      const run = (file: string, args: string[], cwd = ROOT) => {
        if (fault === "archive" && file === "git" && args[0] === "archive") throw archiveError;
        if (fault === "extract" && file === "tar") throw commandError(31);
        if (file === "git") return args[0] === "rev-parse" ? commit : "";
        if (file === "tar") {
          const source = args.at(-1)!;
          save(join(source, "config/openlup-packages.json"), fault === "source_inputs" ? { ...inventory, packages: [null] } : inventory);
          for (const { name, version } of packages) save(join(source, "packages", name.slice(9), "package.json"), { name, version });
          save(join(source, "examples/neutral-store/package.json"), fault === "starter_inputs" ? null : {});
        } else if (file === "npm" && args[0] === "install") {
          if (fault === "lockfile_generation") throw commandError(27);
          const entries = packages.map(({ name, version, integrity }) => [`node_modules/${name}`, { version, integrity }]);
          save(join(cwd, "package-lock.json"), { lockfileVersion: 3, packages: fault === "generated_lockfile" ? {} : { "": {}, ...Object.fromEntries(entries) } });
        } else if (file === process.execPath) {
          const application = args[1]!, lockfile = args[args.indexOf("--lockfile") + 1]!;
          save(join(application, ".starter-origin.json"), {});
          writeFileSync(join(application, "package-lock.json"), fault === "extracted_lockfile" ? "{}" : readFileSync(lockfile, "utf8"));
        } else if (file === "npm" && args[0] === "ci") {
          throw commandError(28);
        } else throw new Error("unexpected fixture command");
        return "";
      };
      expect(() => prepareStarterCandidate(commit, manifest, join(directory, "candidate"), run)).toThrow(expect.objectContaining({ message: expected }));
      if (fault === "archive") {
        const receipt = qualificationReceipt("openlup-core-v" + packages[0]!.version, commit);
        try { prepareReleasedStarter(receipt, directory, run, manifest); expect.unreachable(); }
        catch (error) { expect(error).toBe(archiveError); }
        expect(receipt).toMatchObject({ result: "FAIL", extraction: null });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("exact published-set qualification", () => {
  const qualification = job(workflow, "exact-set-qualification");
  const commit = "a".repeat(40), version = "0.41.0", name = "@openlup/core";
  const tag = "openlup-core-v0.41.0", integrity = "sha512-" + Buffer.alloc(64).toString("base64");
  const signer = `URI:https://github.com/openlup/openlup/.github/workflows/publish-packages.yml@refs/tags/${tag}`;
  const statement = () => ({ predicateType: "https://slsa.dev/provenance/v1",
    subject: [{ name: "pkg:npm/%40openlup/core@0.41.0", digest: { sha512: "00".repeat(64) } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository: "https://github.com/openlup/openlup", ref: `refs/tags/${tag}`, path: ".github/workflows/publish-packages.yml" } },
      resolvedDependencies: [{ uri: `git+https://github.com/openlup/openlup@refs/tags/${tag}`, digest: { gitCommit: commit } }] } } });

  it("shares the trust gates, refuses absent visibility, authenticates mirror-only pulls and retains one receipt for 90 days", () => {
    expect(qualification).toContain("needs: registry-tutorial");
    expect(qualification).toContain(REGISTRY_GATE.replace("if: ${{ ", "if: ${{ always() && (").replace(" }}", ") }}"));
    expect(qualification).toContain('if [ "$OPENLUP_REGISTRY_READY" != true ]; then');
    expect(qualification).toContain('image.sources = image.sources.slice(0, 1)');
    expect(qualification.indexOf('docker login ghcr.io')).toBeLessThan(qualification.indexOf('pullWithRetry(image)'));
    expect(qualification).toContain('docker run --pull=never');
    expect(qualification).toContain('retention-days: 90');
    expect(step(qualification, "Qualify the exact published set")).toContain("timeout-minutes: 38\n");
    expect(step(qualification, "Qualify the exact published set")).toContain('"$RUNNER_TEMP/exact-set-qualification.json" --published-upgrade');
    const schema = step(qualification, "Qualify released-pair schema compatibility and code rollback");
    const probe = `          docker exec "$container" sh -c '${readiness}'\n`;
    expect(schema).toContain(probe);
    // Only the pinned schema readiness probe may wait. No retries of qualification itself.
    expect(qualification.replace(probe, "")).not.toMatch(/secrets\.|continue-on-error|sleep|while|npm publish|release upload/);
    expect(step(qualification, "Retain the qualification receipt")).toContain('if: always()');
    const cleanup = step(qualification, 'Remove qualification PostgreSQL');
    expect(cleanup).toContain('if: always()\n');
    for (const [list, field, remove] of [['ps -a', 'ID', 'rm -fv'], ['volume ls', 'Name', 'volume rm']])
      expect(script(cleanup)).toContain(`docker ${list} --filter label=com.docker.compose.project --format '{{.${field}}} {{.Label "com.docker.compose.project"}}' | awk '$2 ~ /^canary-/ {print $1}' | xargs -r docker ${remove}`);
  });

  it("retains the qualified starter carrier only after complete qualification, with the receipt's retention", () => {
    const carrier = step(qualification, "Retain the qualified starter carrier");
    const receipt = step(qualification, "Retain the qualification receipt");
    expect(carrier).toBe([
      "        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        with:\n          name: starter-carrier\n",
      "          path: ${{ runner.temp }}/exact-set-qualification.json.starter-carrier/\n",
      "          if-no-files-found: error\n          retention-days: 90\n",
    ].join(""));
    expect(receipt.match(/retention-days: \d+/u)?.[0]).toBe("retention-days: 90");
    const order = ["Exercise the BOM-bound archive before publication", "Retain the qualified starter carrier", "Seal an incomplete qualification receipt"]
      .map((name) => qualification.indexOf(`      - name: ${name}\n`));
    expect(order.every((index, position) => index > 0 && (position === 0 || index > order[position - 1]!))).toBe(true);
  });

  it("records a failed-by-default receipt and refuses malformed released inputs", () => {
    const receipt = qualificationReceipt(tag, commit, { image: "fixture" });
    expect(receipt).toMatchObject({ schemaVersion: 1, setVersion: version, tag, tagCommit: commit, result: "FAIL", packages: [], checks: [], extraction: null, endedAt: null, runnerImage: { image: "fixture" } });
    expect(Number.isFinite(Date.parse(receipt.startedAt))).toBe(true);
    for (const invalid of ["main", "openlup-core-v01.41.0", tag + "-preview.1", tag + "\n"]) expect(() => qualificationReceipt(invalid, commit, {})).toThrow("invalid core release tag");
    expect(() => qualificationReceipt(tag, "short", {})).toThrow("full SHA");
    const initialization = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { registerHooks } from 'node:module';
      registerHooks({resolve(specifier, context, next) {
        if (!['node:', 'file:', '.', '/'].some(prefix => specifier.startsWith(prefix))) throw Error('dependency required before root npm ci');
        return next(specifier, context);
      }});
      const { qualificationReceipt } = await import(${JSON.stringify(new URL('./exact-set-qualification.mjs', import.meta.url).href)});
      if (qualificationReceipt(${JSON.stringify(tag)}, ${JSON.stringify(commit)}).result !== 'FAIL') throw Error('receipt missing');
    `], { cwd: ROOT, encoding: 'utf8' });
    expect(initialization.status, initialization.stderr).toBe(0);
  });

  it.each([1, 3, 31])("waits for schema PostgreSQL before proof, ready on probe %i", readyOn => {
    const directory = mkdtempSync(join(tmpdir(), "schema-ready-"));
    const path = join(directory, "exact-set-qualification.json");
    const schema = step(qualification, "Qualify released-pair schema compatibility and code rollback");
    const setup = script(schema).replace(/^image=.*$/mu, "image=fixture");
    const commands = `
      docker() {
        case "$1" in
          run) echo fixture ;;
          port) echo 127.0.0.1:5432 ;;
          exec)
            [[ "$2 $3 $4" == "fixture sh -c" ]] || return 2
            sh -c 'n=0
              pg_isready() {
                echo probe
                n=$((n+1))
                [ "$*" = "-h 127.0.0.1 -U postgres -t 1" ] && [ "$n" -ge ${readyOn} ]
              }
              sleep() { :; }
            '"$5" ;;
          rm) [[ "$2 $3" == "-fv fixture" ]] && echo cleanup ;;
          *) return 2 ;;
        esac
      }
      node() {
        if [[ "$*" == *--schema-upgrade ]]; then echo proof; else command node "$@"; fi
      }
    `;
    try {
      writeFileSync(path, JSON.stringify({ result: "PASS" }));
      const run = spawnSync("bash", ["-e", "-c", commands + setup], {
        env: { ...Reflect.get(process, "env"), RUNNER_TEMP: directory }, encoding: "utf8", timeout: 5000,
      });
      const ready = readyOn <= 30;
      expect(run.status, run.stderr).toBe(ready ? 0 : 1);
      expect(run.stdout.trim().split("\n")).toEqual([
        ...Array(Math.min(readyOn, 30)).fill("probe"), ...(ready ? ["proof"] : []), "cleanup",
      ]);
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ result: "FAIL", schemaUpgrade: { result: "FAIL" } });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each([
    ["image=", undefined, "failure"], ["container=", undefined, "failure"],
    ["", undefined, "skipped"], ["", undefined, "success"], ["", "FAIL", "success"], ["", "PASS", "failure"],
    ["", "PASS", "cancelled"], ["", "PASS", "success"],
  ])("seals schema setup %s / result %s / outcome %s without retaining an earlier PASS", async (stop, result, outcome) => {
    const directory = mkdtempSync(join(tmpdir(), "qualification-schema-")), path = join(directory, "exact-set-qualification.json");
    const env = { ...Reflect.get(process, "env"), RUNNER_TEMP: directory, SCHEMA_OUTCOME: outcome, CANARY_OUTCOME: "success" };
    const schema = step(qualification, "Qualify released-pair schema compatibility and code rollback");
    const seal = step(qualification, "Seal an incomplete qualification receipt");
    try {
      writeFileSync(path, JSON.stringify({ ...qualificationReceipt(tag, commit), result: "PASS", endedAt: new Date(0).toISOString(), upgrade: { result: "PASS" }, canary: { result: "PASS" }, ...(result ? { schemaUpgrade: { result } } : {}) }));
      expect(schema).toContain("id: schema"); expect(seal).toContain("SCHEMA_OUTCOME: ${{ steps.schema.outcome }}");
      if (stop) {
        const prefix = script(schema).split(stop)[0]!.replace(/^image=.*$/mu, "image=fixture");
        expect(spawnSync("bash", ["-e", "-c", prefix + "\nexit 23"], { cwd: ROOT, env }).status).toBe(23);
        expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ result: "FAIL", endedAt: null, schemaUpgrade: { result: "FAIL", startedAt: expect.any(String) } });
        if (stop === "image=") {
          vi.stubEnv("OPENLUP_QUALIFICATION_DATABASE_URL", undefined);
          try { await expect(qualifyReleasedSet(tag, commit, path, false, true)).rejects.toThrow("qualification PostgreSQL connection required"); }
          finally { vi.unstubAllEnvs(); }
        }
      }
      const sealed = spawnSync("bash", ["-e", "-c", seal.split("        run: ")[1]!], { cwd: ROOT, env, encoding: "utf8" });
      expect(sealed.status, sealed.stderr).toBe(0);
      const receipt = JSON.parse(readFileSync(path, "utf8"));
      expect(receipt.result).toBe(result === "PASS" && outcome === "success" ? "PASS" : "FAIL");
      expect(receipt.endedAt).toBeTruthy();
      if (receipt.schemaUpgrade) expect(receipt.schemaUpgrade.result).toBe(receipt.result);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each(['PASS', 'failure', 'wrong-bom', 'wrong-image', 'missing-upgrade'])("retains canary %s, referencing completed upgrade evidence without rerunning it", async mode => {
    const directory = mkdtempSync(join(tmpdir(), 'qualification-canary-')), path = join(directory, 'receipt.json');
    const digest = 'sha256:' + 'c'.repeat(64), bytes = JSON.stringify({ image: { manifestDigest: digest } });
    const upgrade = { result: 'PASS', checks: ['retained'] }, schemaUpgrade = { result: 'PASS', checks: ['retained'] };
    const runner = vi.spyOn(browserRunner, 'runStarterImageCanary').mockImplementation(async (_app, _archive, _image, evidence) => {
      if (mode === 'failure') throw new Error('purchase failed');
      evidence.result = 'PASS';
    });
    try {
      writeFileSync(path + '.bom.json', bytes);
      writeFileSync(path, JSON.stringify({ ...qualificationReceipt(tag, commit), result: 'PASS', upgrade: mode === 'missing-upgrade' ? null : upgrade, schemaUpgrade,
        image: { manifestDigest: mode === 'wrong-image' ? 'wrong' : digest }, bom: { sha256: mode === 'wrong-bom' ? 'wrong' : createHash('sha256').update(bytes).digest('hex') } }));
      const work = qualifyReleasedSet(tag, commit, path, false, false, false, true);
      if (mode === 'PASS') await work; else await expect(work).rejects.toThrow();
      const receipt = JSON.parse(readFileSync(path, 'utf8'));
      expect(receipt).toMatchObject({ result: mode === 'PASS' ? 'PASS' : 'FAIL', canary: { result: mode === 'PASS' ? 'PASS' : 'FAIL', upgradeEvidence: ['upgrade', 'schemaUpgrade'], endedAt: expect.any(String) }, schemaUpgrade });
      if (mode !== 'missing-upgrade') expect(receipt.upgrade).toEqual(upgrade);
      expect(runner).toHaveBeenCalledTimes(['PASS', 'failure'].includes(mode) ? 1 : 0);
      const canary = step(qualification, 'Exercise the BOM-bound archive before publication');
      expect(canary).toContain('--canary');
      expect(qualification.indexOf('--canary')).toBeGreaterThan(qualification.indexOf('--bom'));
      expect(qualification.indexOf('--canary')).toBeLessThan(qualification.indexOf('name: Hand off the qualified image'));
    } finally { runner.mockRestore(); rmSync(directory, { recursive: true, force: true }); }
  });

  it.each([false, true])('resolves CLI recovery imports and refuses unfinished work (pending: %s)', pending => {
    const directory = mkdtempSync(join(tmpdir(), 'qualification-canary-cli-')), path = join(directory, 'receipt.json');
    const digest = 'sha256:' + 'c'.repeat(64), bytes = JSON.stringify({ image: { manifestDigest: digest } });
    try {
      writeFileSync(path + '.bom.json', bytes);
      writeFileSync(path, JSON.stringify({ ...qualificationReceipt(tag, commit), result: 'PASS', upgrade: { result: 'PASS' }, schemaUpgrade: { result: 'PASS' },
        image: { manifestDigest: digest }, bom: { sha256: createHash('sha256').update(bytes).digest('hex') } }));
      // Keep the real import graph and CLI; replace only the external Docker/browser work.
      const hook = join(directory, 'external-work.mjs');
      writeFileSync(hook, `import { registerHooks } from 'node:module';
registerHooks({load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/scripts/starter-browser-ci.mjs')) return result;
  const source = String(result.source), start = source.indexOf('export async function runStarterImageCanary('), end = source.indexOf('export function parseArguments(');
  return {...result, source: source.slice(0, start) + "export async function runStarterImageCanary(_app, _archive, _image, evidence) { ${pending ? 'await new Promise(() => {});' : ''} const { PORTABILITY_CONSUMER_PROOF } = await import('./packages/portability-consumer-proof.ts'); if (!PORTABILITY_CONSUMER_PROOF.includes('selected-row recovery PASS')) throw Error('missing recovery'); evidence.result = 'PASS'; }\\n" + source.slice(end)};
}});`);
      const result = spawnSync(process.execPath, ['--import', hook, join(ROOT, 'scripts/packages/exact-set-qualification.mjs'), tag, commit, path, '--canary'],
        { cwd: ROOT, encoding: 'utf8', env: Reflect.get(process, 'env') });
      expect(result.status, result.stderr).toBe(pending ? 1 : 0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ result: pending ? 'FAIL' : 'PASS', canary: { result: pending ? 'FAIL' : 'PASS' } });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each(['failure', 'cancelled', 'skipped'])("seals an interrupted canary (%s) without erasing completed schema evidence", outcome => {
    const directory = mkdtempSync(join(tmpdir(), 'qualification-canary-seal-')), path = join(directory, 'exact-set-qualification.json');
    try {
      writeFileSync(path, JSON.stringify({ result: 'PASS', endedAt: new Date(0).toISOString(), schemaUpgrade: { result: 'PASS' }, canary: { result: 'PASS' } }));
      const result = spawnSync('node', ['--input-type=module', '-e', step(qualification, 'Seal an incomplete qualification receipt').split("        run: node --input-type=module -e '")[1]!.trim().slice(0, -1)],
        { env: { ...Reflect.get(process, 'env'), RUNNER_TEMP: directory, SCHEMA_OUTCOME: 'success', CANARY_OUTCOME: outcome } });
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ result: 'FAIL', schemaUpgrade: { result: 'PASS' }, canary: { result: 'FAIL' } });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("refuses invisible sets before any command and retains the failed receipt", () => {
    const directory = mkdtempSync(join(tmpdir(), "qualification-receipt-")), path = join(directory, "receipt.json");
    vi.stubEnv("OPENLUP_REGISTRY_READY", "false");
    try {
      expect(() => qualifyReleasedSet(tag, commit, path)).toThrow("published set not visible on npm");
      const receipt = JSON.parse(readFileSync(path, "utf8"));
      expect(receipt).toMatchObject({ result: "FAIL", checks: [], packages: [], tag, tagCommit: commit });
      expect(Date.parse(receipt.endedAt)).toBeGreaterThanOrEqual(Date.parse(receipt.startedAt));
    } finally { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("extracts a candidate from an existing working directory before requiring package tarballs", () => {
    const checkout = mkdtempSync(join(tmpdir(), "qualification-candidate-")), starter = join(checkout, "examples/neutral-store");
    try {
      mkdirSync(join(starter, "test"), { recursive: true });
      writeFileSync(join(starter, "ownership.json"), JSON.stringify({ owned: [], managed: [] }));
      writeFileSync(join(starter, "test/source.test.mjs"), 'import { test } from "node:test"; test("source fixture", () => {});');
      writeFileSync(join(starter, "extract.mjs"), `import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { argv } from "node:process";
const target = argv[2]; mkdirSync(target); writeFileSync(target + "/package.json", "{}");
execFileSync("git", ["init", "--quiet", target]);`);
      expect(() => proveNeutralStarterConsumer(checkout, new Map())).toThrow("Candidate starter needs locked dependency tarballs");
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });

  it("refuses a changed released lock or unknown input mode before installing or executing the application", () => {
    const application = realpathSync(mkdtempSync(join(tmpdir(), "qualification-lock-"))), run = vi.fn((_name: string, _args: string[], _cwd: string) => application), verifyInstalled = vi.fn();
    try {
      writeFileSync(join(application, "package.json"), "{}");
      writeFileSync(join(application, "package-lock.json"), "{}");
      const input = { mode: "released", application, environment: {}, run, verifyInstalled, packages: [name], lockfileSha256: "unverified" };
      expect(() => proveNeutralStarterConsumer(ROOT, input)).toThrow("lock changed before installation");
      expect(run.mock.calls.every(call => call[0] !== "npm")).toBe(true);
      expect(() => proveNeutralStarterConsumer(ROOT, { ...input, mode: "unknown" })).toThrow("Unknown starter consumer input mode");
      expect(verifyInstalled).not.toHaveBeenCalled();
    } finally { rmSync(application, { recursive: true, force: true }); }
  });

  it("requires the settings script when the qualified release source includes discovery", () => {
    const application = realpathSync(mkdtempSync(join(tmpdir(), "qualification-settings-")));
    const lock = "{}";
    try {
      writeFileSync(join(application, "package.json"), "{}");
      writeFileSync(join(application, "package-lock.json"), lock);
      mkdirSync(join(application, "node_modules", name), { recursive: true });
      const verifyInstalled = vi.fn();
      expect(() => proveNeutralStarterConsumer(ROOT, {
        mode: "candidate", application, environment: {},
        run: (command, args) => command === "git" && args[0] === "rev-parse" ? application : "",
        lockfileSha256: createHash("sha256").update(lock).digest("hex"), packages: [name], verifyInstalled,
        settingsDiscovery: true,
      })).toThrow("extracted starter settings script missing");
      expect(verifyInstalled).toHaveBeenCalledOnce();
    } finally { rmSync(application, { recursive: true, force: true }); }
  });

  it("parses successful npm audit bundles with each publishable package's own certificate and tag", () => {
    const directory = mkdtempSync(join(tmpdir(), "qualification-certificates-"));
    try {
      const packages = JSON.parse(readFileSync(join(ROOT, "config/openlup-packages.json"), "utf8")).packages.filter((entry: { publish: boolean }) => entry.publish);
      const verified = packages.map(({ name }: { name: string }, index: number) => {
        const packageTag = `openlup-${name.slice(9)}-v${version}`, identity = signer.replace(tag, packageTag);
        // Synthetic self-signed certificates exercise parsing/identity; npm owns cryptographic verification.
        const certificate = execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(directory, "key.pem"), "-subj", "/CN=fixture", "-addext", `subjectAltName=${identity}`, "-outform", "DER"], { stdio: ["ignore", "pipe", "ignore"] }).toString("base64");
        const payload = JSON.stringify(statement()).replaceAll("openlup-core-v", `openlup-${name.slice(9)}-v`).replaceAll("%40openlup/core@", `%40openlup/${name.slice(9)}@`);
        return { name, version, attestationBundles: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { verificationMaterial: index % 2 ? { x509CertificateChain: { certificates: [{ rawBytes: certificate }] } } : { certificate: { rawBytes: certificate } }, dsseEnvelope: { payload: Buffer.from(payload).toString("base64") } } }] };
      });
      // Recorded 0.41.0/0.42.0 failing audit, projected to release packages with synthetic bundles.
      const filtered = { invalid: [], missing: [], verified: verified.filter(entry => entry.name === "@openlup/core") };
      expect(() => verifiedReleasePackages(filtered, packages.map(({ name }: { name: string }) => ({ name, integrity })), version, commit)).toThrow("@openlup/outbox@0.41.0: missing or duplicated verified provenance");
      writeFileSync(join(directory, ".npmrc"), "workspaces=false\n");
      const audit = auditInstalledRelease(directory, (command: string, args: string[], cwd: string) => {
        const scope = execFileSync(command, ["config", "get", "workspaces", ...args.slice(4)], { cwd, encoding: "utf8" }).trim();
        return JSON.stringify(scope === "null" ? { invalid: [], missing: [], verified } : filtered);
      });
      expect(verifiedReleasePackages(audit, packages.map(({ name }: { name: string }) => ({ name, integrity })), version, commit)).toEqual(packages.map(({ name }: { name: string }) => ({ name, version, integrity, verificationSource: "npm audit signatures --json --include-attestations", provenanceSha256: expect.stringMatching(/^[a-f0-9]{64}$/) })));
      audit.verified[1].attestationBundles[0].bundle.verificationMaterial = audit.verified[0].attestationBundles[0].bundle.verificationMaterial;
      expect(() => verifiedReleasePackages(audit, packages.map(({ name }: { name: string }) => ({ name, integrity })), version, commit)).toThrow("signer mismatch");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("accepts only the exact release subject, signer, repository, workflow, tag and commit", () => {
    expect(() => assertReleaseProvenance(statement(), signer, name, integrity, version, commit)).not.toThrow();
    for (const mutate of [
      (s: ReturnType<typeof statement>) => { s.subject[0]!.digest.sha512 = "ff".repeat(64); },
      (s: ReturnType<typeof statement>) => { s.subject[0]!.name = "pkg:npm/other@0.41.0"; },
      (s: ReturnType<typeof statement>) => { s.predicate.buildDefinition.externalParameters.workflow.repository += "-fork"; },
      (s: ReturnType<typeof statement>) => { s.predicate.buildDefinition.externalParameters.workflow.ref = "refs/heads/main"; },
      (s: ReturnType<typeof statement>) => { s.predicate.buildDefinition.externalParameters.workflow.path = ".github/workflows/other.yml"; },
      (s: ReturnType<typeof statement>) => { s.predicate.buildDefinition.resolvedDependencies[0]!.digest.gitCommit = "b".repeat(40); },
    ]) { const next = statement(); mutate(next); expect(() => assertReleaseProvenance(next, signer, name, integrity, version, commit)).toThrow(name + "@" + version); }
    expect(() => assertReleaseProvenance(statement(), signer.replace("openlup/openlup", "other/fork"), name, integrity, version, commit)).toThrow("signer mismatch");
    for (const audit of [{ invalid: [], missing: [], verified: [] }, { invalid: [], missing: [], verified: [{ name, version }, { name, version }] }, { invalid: [], missing: [], verified: [{ name, version, attestationBundles: [{ predicateType: "https://slsa.dev/provenance/v1" }] }] }, { invalid: [{ name }], missing: [] }, { invalid: [], missing: [{ name }] }]) {
      expect(() => verifiedReleasePackages(audit, [{ name, integrity }], version, commit)).toThrow(name);
    }
  });
});

describe("qualified image publication", () => {
  const publish = job(workflow, "publish-qualified-image"), body = script(step(publish, "Verify and publish the qualified archive"));
  it("enables the same OCI export store as qualification before publishing", () => {
    expect([step(publish, "Enable OCI export with the bundled Docker builder"), publish.indexOf("Enable OCI export with the bundled Docker builder") < publish.indexOf("Verify and publish the qualified archive")]).toEqual([step(job(workflow, "exact-set-qualification"), "Enable OCI export with the bundled Docker builder"), true]);
  });
  it("isolates writes from candidate execution and skips the publisher on non-publishing dispatches", () => {
    expect(publish).toContain("needs: exact-set-qualification");
    expect(publish).toContain("if: ${{ needs.exact-set-qualification.result == 'success' && (github.event_name == 'workflow_run' || inputs.publish_image) }}");
    expect(permissionBlocks(publish)).toEqual(["    permissions: {packages: write, attestations: write, id-token: write}\n"]);
    // The job-level limit bounds the runner; no step may add a wait, retry or its own deadline.
    expect(publish).toContain("    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n");
    expect(publish.replace("    timeout-minutes: 5\n", "")).not.toMatch(/checkout@|setup-node@|npm |timeout|sleep|retry/u);
    expect(workflow).toContain("type: boolean\n        default: false");
    expect(publish).toContain("github.event_name == 'workflow_run' || inputs.publish_image == true");
    expect(body).toContain('skopeo copy --preserve-digests');
  });
  it.each(["FROM node:latest\n", "FROM node:24.24.0-bookworm-slim AS application\nFROM alpine:latest\n", "FROM node:24.21.0-bookworm-slim AS application\nFROM alpine:latest\n"])("refuses unqualified bases before building", dockerfile => {
    const application = mkdtempSync(join(tmpdir(), "qualified-base-"));
    try { writeFileSync(join(application, "Dockerfile"), dockerfile); expect(() => buildQualifiedImage(application, "unused", "unused")).toThrow("qualified_image_base_unexpected"); }
    finally { rmSync(application, { recursive: true, force: true }); }
  });
  it.each(["FROM node:24.21.0-bookworm-slim AS application\n", "FROM node:24.24.0-bookworm-slim AS application\n"])("accepts approved historical and current single-stage image headers", header => {
    expect(() => assertQualifiedImageBase(`${header}WORKDIR /app\n`)).not.toThrow();
  });
  it("pins the canonical set-version rule and refuses zero minors and leading zeros", () => {
    const rule = "^(0\\.[1-9][0-9]*|[1-9][0-9]*\\.(0|[1-9][0-9]*))\\.(0|[1-9][0-9]*)$";
    expect(body).toContain(JSON.stringify(rule));
    for (const v of ["0.1.0", "1.0.0", "1.2.3", "10.0.0", "0.0.1", "01.0.0", "1.01.0", "1.0.01", "1.0.0-rc.1"]) expect(new RegExp(rule).test(v), v).toBe(["0.1.0", "1.0.0", "1.2.3", "10.0.0"].includes(v));
  });
  it.each(["published", "existing", "skipped-dispatch", "archive-mismatch", "tag-move", "readback-mismatch", "denied", "bom-mismatch", "evidence-tag-move", "evidence-readback-mismatch", "evidence-denied"])("checks the defensive shell guard, archive, immutable tag and registry equality: %s", mode => {
    const directory = mkdtempSync(join(tmpdir(), "qualified-image-")), input = join(directory, "qualified-image"); mkdirSync(input);
    const manifest = '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}', digest = "sha256:" + createHash("sha256").update(manifest).digest("hex");
    const evidenceManifest = manifest.replace("schemaVersion\":2", "schemaVersion\":2,\"evidence\":true"), evidenceDigest = "sha256:" + createHash("sha256").update(evidenceManifest).digest("hex");
    const bom = JSON.stringify({ formatVersion: 4, kind: "openlup-exact-set-bom", setVersion: "1.0.0", image: { name: "ghcr.io/openlup/neutral-store-starter", platform: "linux/amd64", manifestDigest: digest } });
    writeFileSync(join(input, "exact-set-qualification.json.bom.json"), bom);
    for (const kind of ["packages", "image"]) writeFileSync(join(input, `exact-set-qualification.json.${kind}.cdx.json`), kind);
    const qualificationBytes = JSON.stringify({ result: "PASS", image: { manifestDigest: digest }, bom: { sha256: mode === "bom-mismatch" ? "wrong" : createHash("sha256").update(bom).digest("hex") } });
    writeFileSync(join(input, "exact-set-qualification.json"), qualificationBytes);
    writeFileSync(join(directory, "skopeo"), `#!/bin/bash
printf '%s\\n' "$@" >> "$RUNNER_TEMP/skopeo-arguments"
case "$1" in
  login) cat >/dev/null;;
  copy) [[ "$2" != --format ]] || exit 0; touch "$RUNNER_TEMP/pushed"; [[ "$3" != oci:* ]] || touch "$RUNNER_TEMP/evidence-pushed";;
  inspect)
    if [[ "$3" == oci:* ]]; then printf '%s' "$EVIDENCE_MANIFEST";
    elif [[ "$3" == *-evidence ]]; then
      if [ -f "$RUNNER_TEMP/evidence-pushed" ]; then [[ "$MODE" != evidence-readback-mismatch ]] && printf '%s' "$EVIDENCE_MANIFEST" || printf altered;
      elif [ "$MODE" = evidence-tag-move ]; then printf altered;
      elif [ "$MODE" = evidence-denied ]; then echo unauthorized >&2; exit 1;
      else echo 'manifest unknown' >&2; exit 1; fi;
    elif [[ "$3" == oci-archive:* ]]; then printf '%s' "$ARCHIVE_MANIFEST";
    elif [ -f "$RUNNER_TEMP/pushed" ]; then printf '%s' "$READBACK_MANIFEST";
    elif [ "$MODE" = denied ]; then echo unauthorized >&2; exit 1;
    elif [[ "$MODE" == existing || "$MODE" == tag-move ]]; then printf '%s' "$REGISTRY_MANIFEST";
    else echo 'manifest unknown' >&2; exit 1; fi;;
esac
`); chmodSync(join(directory, "skopeo"), 0o700);
    writeFileSync(join(directory, "docker"), '#!/bin/bash\nprintf "%s\\n" "$@" >> "$RUNNER_TEMP/docker-arguments"\ncat >/dev/null\n'); chmodSync(join(directory, "docker"), 0o700);
    try {
      const env = { ...Reflect.get(process, "env"), PATH: directory + ":" + Reflect.get(process, "env").PATH, RUNNER_TEMP: directory, RELEASE_TAG: "openlup-core-v1.0.0", PUBLISH_IMAGE: String(mode !== "skipped-dispatch"), GHCR_TOKEN: "synthetic", GHCR_ACTOR: "fixture", GITHUB_OUTPUT: join(directory, "output"), MODE: mode,
        EVIDENCE_MANIFEST: evidenceManifest, ARCHIVE_MANIFEST: mode === "archive-mismatch" ? "altered" : manifest, READBACK_MANIFEST: mode === "readback-mismatch" ? "altered" : manifest, REGISTRY_MANIFEST: mode === "tag-move" ? "altered" : manifest };
      const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", body], { env, encoding: "utf8" });
      const success = ["published", "existing", "skipped-dispatch"].includes(mode), receipt = JSON.parse(readFileSync(join(input, "exact-set-qualification.json"), "utf8"));
      expect(run.status, run.stderr).toBe(success ? 0 : 1);
      expect(receipt.image.publishResult).toBe(success ? mode === "skipped-dispatch" ? mode : "published" : "refused");
      expect(receipt.result).toBe(mode === "skipped-dispatch" ? "PASS" : "FAIL");
      expect(receipt.image.attestation.result).toBe(mode === "skipped-dispatch" ? mode : "FAIL");
      expect(existsSync(join(directory, "pushed"))).toBe(["published", "existing", "readback-mismatch", "evidence-tag-move", "evidence-readback-mismatch", "evidence-denied"].includes(mode));
      if (success && mode !== "skipped-dispatch") expect(receipt.image.registryReadback).toBe(digest);
      if (mode === "skipped-dispatch") { expect(receipt.evidence).toBeUndefined(); expect(existsSync(join(directory, "evidence"))).toBe(false); }
      if (["published", "existing"].includes(mode)) {
        expect(readFileSync(join(directory, "docker-arguments"), "utf8")).toContain("--provenance=false\n--sbom=false\n--build-arg\nSOURCE_DATE_EPOCH=0\n");
        expect(receipt.evidence).toMatchObject({ manifestDigest: evidenceDigest, registryReadback: evidenceDigest, attestation: { result: "FAIL" } });
        for (const suffix of ["", ".bom.json", ".packages.cdx.json", ".image.cdx.json"]) expect(readFileSync(join(directory, "evidence/exact-set-qualification.json" + suffix), "utf8")).toBe(suffix ? readFileSync(join(input, "exact-set-qualification.json" + suffix), "utf8") : qualificationBytes);
        expect(readFileSync(join(directory, "evidence/exact-set-qualification.json"), "utf8")).toContain('"result":"PASS"');
        expect(readFileSync(join(directory, "skopeo-arguments"), "utf8")).toContain("docker://ghcr.io/openlup/neutral-store-starter:1.0.0-evidence\n");
        expect(readFileSync(join(directory, "evidence.Dockerfile"), "utf8")).toBe("FROM scratch\nCOPY . /\n");
      }
      if (mode === "tag-move") expect(run.stdout).toContain("qualified_image_tag_move_refused");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

// npm 11 CycloneDX response shape; fixture values are synthetic.
describe("locked package SBOM identity", () => {
  const pkg = { name: "@openlup/core", version: "0.41.0", integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64") };
  it.each(["valid", "version", "integrity", "hash-missing", "extra", "missing"])("checks %s OpenLup components by name", kind => {
    const component = { name: pkg.name, version: kind === "version" ? "0.40.0" : pkg.version, hashes: kind === "hash-missing" ? [] : [{ alg: "SHA-512", content: Buffer.alloc(64, kind === "integrity" ? 2 : 1).toString("hex") }] };
    const sbom = { components: kind === "missing" ? [] : [component, ...(kind === "extra" ? [{ ...component, name: "@openlup/extra" }] : [])] };
    if (kind === "valid") expect(() => assertSbomPackages(sbom, [pkg])).not.toThrow();
    else expect(() => assertSbomPackages(sbom, [pkg])).toThrow(kind === "extra" ? "@openlup/extra" : "@openlup/core");
  });
});

// Projection of gh 2.103.3 verifying sigstore@2.1.0 with the CLI repository bundle fixture.
// Subject, source and signer values are replaced with synthetic qualification identities.
describe("image attestation verification", () => {
  it.each(["valid", "subject", "signer", "source", "unverified", "evidence-subject", "evidence-unverified"])("refuses %s verification mismatches and retains the detached bundle hash", kind => {
    const directory = mkdtempSync(join(tmpdir(), "image-attestation-")), input = join(directory, "qualified-image"); mkdirSync(input);
    const digest = "a".repeat(64), receipt = join(input, "exact-set-qualification.json"), bundle = join(directory, "bundle.json");
    writeFileSync(receipt, JSON.stringify({ result: "FAIL", image: {}, evidence: { manifestDigest: "sha256:" + "c".repeat(64) } })); writeFileSync(bundle, "synthetic bundle");
    writeFileSync(receipt + ".bom.json", JSON.stringify({ image: { manifestDigest: "sha256:" + digest } }));
    const fixture = [{ verificationResult: { statement: { predicateType: "https://slsa.dev/provenance/v1", subject: [{ name: "ghcr.io/openlup/neutral-store-starter", digest: { sha256: kind === "subject" ? "b".repeat(64) : digest } }] }, signature: { certificate: {
      sourceRepositoryURI: kind === "source" ? "https://github.com/other/repository" : "https://github.com/openlup/openlup",
      buildSignerURI: "https://github.com/openlup/openlup/.github/workflows/" + (kind === "signer" ? "other.yml" : "registry-tutorial.yml") + "@refs/heads/main",
    } } } }];
    writeFileSync(join(directory, "response.json"), JSON.stringify(fixture));
    writeFileSync(join(directory, "evidence-response.json"), JSON.stringify(fixture).replace(digest, "c".repeat(64)));
    writeFileSync(join(directory, "gh"), '#!/bin/bash\n[ "$1 $2" = "attestation verify" ] || exit 1\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/arguments"\n[ "$MODE" != unverified ] || exit 1\nif [[ "$*" == *evidence.attestation.json* ]]; then [ "$MODE" != evidence-unverified ] || exit 1; [ "$MODE" != evidence-subject ] || { echo "[]"; exit 0; }; cat "$RUNNER_TEMP/evidence-response.json"; exit 0; fi\ncat "$RUNNER_TEMP/response.json"\n'); chmodSync(join(directory, "gh"), 0o700);
    try {
      const env = { ...Reflect.get(process, "env"), PATH: directory + ":" + Reflect.get(process, "env").PATH, RUNNER_TEMP: directory, BUNDLE_PATH: bundle, EVIDENCE_BUNDLE_PATH: bundle, MODE: kind };
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script(step(job(workflow, "publish-qualified-image"), "Verify the issued image and evidence attestations"))], { env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(kind === "valid" ? 0 : 1);
      expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ result: kind === "valid" ? "PASS" : "FAIL", image: { attestation: { result: kind === "valid" || kind.startsWith("evidence-") ? "PASS" : "FAIL", bundleSha256: createHash("sha256").update("synthetic bundle").digest("hex") } } });
      if (kind === "valid" || kind.startsWith("evidence-")) expect(JSON.parse(readFileSync(receipt, "utf8")).evidence.attestation).toEqual({ result: kind === "valid" ? "PASS" : "FAIL", bundleSha256: createHash("sha256").update("synthetic bundle").digest("hex") });
      expect(readFileSync(join(directory, "arguments"), "utf8")).toContain("--owner\nopenlup\n--bundle\n");
      expect(readFileSync(join(directory, "arguments"), "utf8")).toContain("--signer-workflow\nopenlup/openlup/.github/workflows/registry-tutorial.yml\n");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

it("reports visibility by predicate, observes retry-after and never combines passes", async () => {
  const traces: string[] = [];
  let time = 0, calls = 0, active = 0, peak = 0;
  const version = "1.26.0";
  const result = await waitForPublishedSet({
    releaseTag: "openlup-core-v" + version, packages: ["@openlup/core", "@openlup/platform", "@openlup/outbox"],
    now: () => time, sleep: async ms => { time += ms; }, log: line => traces.push(line),
    fetchImpl: async (url, init) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      if (init?.method === "HEAD") return new Response(null, { status: time === 12000 ? 404 : 200 });
      if (String(url).endsWith("core") && !calls++) return new Response(null, { status: 429, headers: { "retry-after": "12" } });
      return Response.json({ "dist-tags": { latest: time === 22000 || !String(url).endsWith("core") ? "old" : version },
        versions: { [version]: { version, dist: { tarball: "https://example.test/hidden" } } } });
    },
  });
  expect(result.ready).toBe(true);
  expect([time, peak]).toEqual([37000, 3]);
  expect(traces.join("")).not.toContain("hidden");
  const rows = traces.map(line => JSON.parse(line));
  for (const pkg of ["@openlup/platform", "@openlup/outbox"]) {
    expect(rows).toContainEqual(expect.objectContaining({ pkg, probe: "latest", result: "wrong-tag", elapsedMs: 37000 }));
  }
  expect(rows).toContainEqual(expect.objectContaining({ probe: "tarball", result: "http-404" }));
  expect(rows).toContainEqual(expect.objectContaining({ probe: "latest", result: "wrong-tag" }));
  expect(rows).toContainEqual(expect.objectContaining({ probe: "version", lastFailureMs: 0, firstSuccessMs: 12000 }));
});
