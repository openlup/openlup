import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { agentsFileCap, assertCatalogueRecipeReachability, catalogueRecipeLinks, assertCompiledFences, assertDocumentationContract, assertGuideContract, assertPackageDocumentation, assertPublishableReadmeContent, assertRefusalCodeReachability, declaredSymbolMaturities, listOpenRefusalTypes, planPackageDocumentationUpdates, providerSpecificKeys, README_MAX_BYTES, refusalTypeSuffixes, renderGeneratedRegion, syncGeneratedRegions } from "../scripts/documentation-contract.ts";
import { assertRequiredStarter, requiredStarterReleaseViolations } from "../scripts/documentation-guide-content.ts";
import { readManagedSqlRefusals, renderManagedSqlRefusals } from "../scripts/documentation-managed-sql-refusals.ts";

const roots: string[] = [];
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(readme: string): string {
  const root = mkdtempSync(join(tmpdir(), "core-doc-contract-"));
  roots.push(root);
  mkdirSync(join(root, "docs"));
  writeFileSync(
    join(root, "package.json"),
    [
      '{',
      '  "scripts": { "ci": "echo ok" },',
      '  "exports": { "./subscription": {} }',
      '}\n',
    ].join("\n"),
  );
  writeFileSync(
    join(root, "release-gates.json"),
    '{"kind":"kernel","packageSurface":{"./subscription":{"role":"kernel","maturity":"candidate","packageSmokeEvidence":["docs/guide.md"]}}}\n',
  );
  mkdirSync(join(root, "smoke"));
  writeFileSync(join(root, "smoke", "agentsWiringExample.ts"), wiringExample);
  writeFileSync(join(root, "smoke", "readmeExample.ts"), readmeExample);
  writeFileSync(join(root, "AGENTS.md"), agentGuide());
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- A change.\n");
  writeFileSync(join(root, ".gitignore"), "/coverage/\n/dist/\n/node_modules/\n/release/\n");
  writeFileSync(join(root, "README.md"), `\`\`\`ts\n${readmeExample}\`\`\`\n\n${readme}\n${surfaceTable()}`);
  writeFileSync(join(root, "MAINTAINERS.md"), "# Maintainers\n");
  writeFileSync(join(root, "docs", "SPLIT_AND_UPGRADE.md"), "# Split and Upgrade\n");
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n");
  return root;
}

const wiringExample = 'import { kernel } from "@scope/package";\n\nexport const wired = kernel;\n';
const readmeExample = 'import { kernel } from "@scope/package";\n';

function agentGuide(overrides: { kind?: string; row?: string; example?: string } = {}): string {
  return [
    "# Agent guide",
    "",
    "## Purpose and kind",
    "",
    `Kind: \`${overrides.kind ?? "kernel"}\`.`,
    "",
    "## Subpath maturity",
    "",
    "| Export | Role | Maturity |",
    "| --- | --- | --- |",
    overrides.row ?? "| `./subscription` | kernel | candidate |",
    "",
    "## Wiring example",
    "",
    "```ts",
    `${overrides.example ?? wiringExample}\`\`\``,
    "",
    "## Sources and declarations",
    "",
    "Sources ship under `src/`.",
    "",
    "## Readiness codes",
    "",
    "None.",
    "",
    "## Using this package in an application",
    "",
    "Do not edit the installed package.",
    "",
  ].join("\n");
}

// The fixture's packed file list stands in for `npm pack --dry-run`.
function check(root: string, packed = ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json", "docs/guide.md"]): void {
  assertDocumentationContract(root, () => packed);
}

// Non-README packed Markdown fixture (CHANGELOG.md sits at package root, so package-local links resolve identically).
function packedDocFixture(content: string): string {
  const root = fixture("# Fixture\n");
  writeFileSync(join(root, "CHANGELOG.md"), `# Changelog\n\n## [Unreleased]\n\n${content}\n`);
  return root;
}

function surfaceTable(): string {
  return [
    "## Package Surface Maturity",
    "",
    "| Export | Role | Maturity | Package smoke |",
    "| --- | --- | --- | --- |",
    "| `./subscription` | kernel | candidate | `docs/guide.md` |",
    "",
  ].join("\n");
}

describe("extracted-root documentation contract", () => {
  it("accepts the current package surface from release-gates.json", () => {
    expect(() => assertDocumentationContract(packageRoot)).not.toThrow();
  }, 90_000);

  it("keeps downstream documentation identifiers readable in the production contract", () => {
    const source = readFileSync(join(packageRoot, "scripts", "documentation-contract.ts"), "utf8");

    const content = readFileSync(join(packageRoot, "scripts", "documentation-guide-content.ts"), "utf8");
    expect(content).toContain('const downstreamRepositoryCommand = "veli";');
    expect(source).toContain('const retiredPackageScope = "veli";');
  });

  it("accepts package-local links in non-README packed docs and declared commands", () => {
    const root = packedDocFixture("[Guide](docs/guide.md)\n\n```sh\nnpm run ci\n```\n");
    expect(() => check(root)).not.toThrow();
  });

  it("refuses a documented npm script with an empty body", () => {
    const root = fixture("Run `npm run ci`.\n");
    const path = join(root, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...manifest, scripts: { ci: "" } }));
    expect(() => check(root)).toThrow("README.md: unknown npm script ci");
  });

  it("refuses a shipped link to documentation present in source but absent from the tarball", () => {
    const root = packedDocFixture("[Guide](docs/guide.md#setup)\n");
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md#setup targets a file missing from npm pack",
    );
  });

  it.each(['"Guide title"', "'Guide title'", "(Guide title)"])("checks packed inline links with the title %s", (title) => {
    const root = packedDocFixture(`[Guide](docs/guide.md ${title})\n[Website](https://example.invalid/guide ${title})\n[Section](#setup ${title})\n`);
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
    expect(() => check(root)).not.toThrow();
  });

  it.each([0, 1, 2, 3])("checks packed reference links with %s spaces before the definition", (indent) => {
    const spaces = " ".repeat(indent);
    const root = packedDocFixture(`[Guide][target]\n[Website][url]\n[Section][anchor]\n\n${spaces}[target]: docs/guide.md\n${spaces}[url]: https://example.invalid/guide\n${spaces}[anchor]: #setup\n`);
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
    expect(() => check(root)).not.toThrow();
  });

  it.each(["Guide [subscription]", "Guide \\] subscription", "Guide [nested [label]]"])("checks packed destinations with the inline label %s", (label) => {
    const root = packedDocFixture(`[${label}](docs/guide.md)\n[${label}](https://example.invalid/guide)\n[${label}](#setup)\n`);
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
    expect(() => check(root)).not.toThrow();
  });

  it.each(["> ", "- ", "1. ", "> - ", "- Parent\n\n    "])("checks packed reference destinations in the container %s", (prefix) => {
    const root = packedDocFixture(`[Guide][target]\n[Website][url]\n[Section][anchor]\n\n${prefix}[target]: docs/guide.md\n${prefix}[url]: https://example.invalid/guide\n${prefix}[anchor]: #setup\n`);
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
    expect(() => check(root)).not.toThrow();
  });

  it("checks packed reference destinations with an escaped bracket in the label", () => {
    const root = packedDocFixture("[Guide][tar\\]get]\n\n> [tar\\]get]: docs/guide.md\n");
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
    expect(() => check(root)).not.toThrow();
  });

  it.each(["```", "~~~"])("does not read index signatures as link definitions inside %s fences", (fence) => {
    const root = packedDocFixture(`${fence}ts nocheck\n// A declaration excerpt; MissingType is not declared.\nexport type Data = {\n    [key: string]: MissingType;\n};\n${fence}\n[Guide][target]\n\n> [target]: docs/guide.md\n`);
    expect(() => check(root)).not.toThrow();
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow(
      "CHANGELOG.md: local link docs/guide.md targets a file missing from npm pack",
    );
  });

  it.each(["docs/guide(extra).md", "docs/guide(extra(details)).md"])("preserves the balanced-parentheses destination %s", (target) => {
    const root = packedDocFixture(`[Guide](${target})\n`);
    writeFileSync(join(root, target), "# Guide\n");
    const packed = ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"];
    expect(() => check(root, packed)).toThrow(
      `CHANGELOG.md: local link ${target} targets a file missing from npm pack`,
    );
    expect(() => check(root, [...packed, target])).not.toThrow();
  });

  it("resolves escaped parentheses without treating them as destination nesting", () => {
    const target = "docs/guide(extra.md";
    const root = packedDocFixture("[Guide](docs/guide\\(extra.md 'Guide')\n");
    writeFileSync(join(root, target), "# Guide\n");
    const packed = ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"];
    expect(() => check(root, packed)).toThrow(`CHANGELOG.md: local link docs/guide\\(extra.md targets a file missing from npm pack`);
    expect(() => check(root, [...packed, target])).not.toThrow();
  });

  it.each([
    "<docs/guide\\>extra.md>",
    "docs/guide.md\u00a0'Title'",
    "docs/guide&#46;md",
    "docs/guide&period;md",
  ])("explicitly refuses the ambiguous destination %s even with a packed decoy", (destination) => {
    const root = packedDocFixture(`[Guide](${destination})\n[Guide][ref]\n\n> [ref]: ${destination}\n`);
    writeFileSync(join(root, "docs", "guide>extra.md"), "# Guide\n");
    writeFileSync(join(root, "docs", "guide&"), "# Decoy\n");
    const packed = ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json", "docs/guide.md", "docs/guide&"];
    expect(() => check(root, packed)).toThrow("unsupported local link destination");
  });

  it.each(["docs/guide.md", "<docs/guide.md>"])("checks inline and reference targets before optional titles for %s", (destination) => {
    const root = packedDocFixture(`[Guide](${destination} 'Title')\n[Guide][ref]\n\n[ref]: ${destination} "Title"\n`);
    expect(() => check(root)).not.toThrow();
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json"])).toThrow("targets a file missing from npm pack");
  });

  it.each(["<docs/guide.md", "docs/guide(unbalanced.md"])("explicitly refuses an unsupported destination boundary %s", (destination) => {
    const root = packedDocFixture(`[Guide](${destination} 'Title')\n`);
    expect(() => check(root)).toThrow("unsupported Markdown link destination boundary");
  });

  it("resolves encoded reserved filename characters before checking the packed inventory", () => {
    const root = packedDocFixture("[Guide](docs/a%23b%26c%3Ed.md#section)\n[Guide][ref]\n\n[ref]: docs/a%23b%26c%3Ed.md\n");
    const target = "docs/a#b&c>d.md";
    writeFileSync(join(root, target), "# Guide\n");
    expect(() => check(root)).toThrow("targets a file missing from npm pack");
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json", target])).not.toThrow();
  });

  it("reports malformed local percent encoding as an actionable contract violation", () => {
    const root = packedDocFixture("[Guide](docs/guide%ZZ.md)\n");
    expect(() => check(root)).toThrow("malformed percent encoding in local link");
  });

  it("checks nested shipped Markdown and resolves reference links relative to that file", () => {
    const root = packedDocFixture("[Guide](docs/guide.md)\n");
    writeFileSync(join(root, "docs", "guide.md"), "[Back][readme]\n\n[readme]: ../README.md#package-surface-maturity\n\n[Upgrade](SPLIT_AND_UPGRADE.md)\n");
    expect(() => check(root)).toThrow(
      "docs/guide.md: local link SPLIT_AND_UPGRADE.md targets a file missing from npm pack",
    );
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json", "docs/guide.md", "docs/SPLIT_AND_UPGRADE.md"])).not.toThrow();
  });

  it("accepts external URLs, anchors and encoded packed paths without requiring their targets in source", () => {
    const root = packedDocFixture("[Website](https://example.invalid/guide)\n[CDN](//example.invalid/guide)\n[Email](mailto:maintainer@example.invalid)\n[Section](#setup)\n[Guide](docs/a%20guide.md?view=full#setup)\n");
    writeFileSync(join(root, "docs", "a guide.md"), "# Guide\n");
    expect(() => check(root, ["AGENTS.md", "CHANGELOG.md", "README.md", "package.json", "docs/a guide.md"])).not.toThrow();
  });

  it("accepts a release-pinned source link in the packed README", () => {
    const repository = "https://github.com/openlup/openlup/blob/";
    const changelog = "/packages/core/CHANGELOG.md";
    expect(() => check(fixture(`[Changelog](${repository}openlup-core-v1.4.0${changelog})\n`))).not.toThrow();
    expect(() => check(fixture(`[Changelog](${repository}main${changelog})\n`))).toThrow("monorepo package path");
  });

  it("enforces npmjs README guardrails: 48 KiB size cap, no bare relative links, no CHANGELOG-HISTORY.md#100, and no leaked template variables", () => {
    const valid = "[Docs](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/packages/core/CHANGELOG.md)\n[Section](#install)\nCost: $100, env: `$OPENLUP_CONTEXT_BIN`\n```sh\necho \"$budgetOk\"\n```\n";
    const okViolations: string[] = [];
    assertPublishableReadmeContent("README.md", valid, okViolations);
    expect(okViolations).toEqual([]);

    // Exact 48 KiB boundary passes; 48 KiB + 1 byte refuses
    const exactViolations: string[] = [];
    assertPublishableReadmeContent("README.md", "a".repeat(README_MAX_BYTES), exactViolations);
    expect(exactViolations).toEqual([]);
    const overViolations: string[] = [];
    assertPublishableReadmeContent("README.md", "a".repeat(README_MAX_BYTES + 1), overViolations);
    expect(overViolations).toContain(
      `README.md: ${README_MAX_BYTES + 1} bytes exceeds the ${README_MAX_BYTES}-byte (48 KiB) npmjs README cap; move deep reference documentation to docs/platform/`,
    );

    // Bare relative links (inline, reference, HTML) refused
    const linkViolations: string[] = [];
    assertPublishableReadmeContent(
      "README.md",
      "[Agents](AGENTS.md)\n[Ref][r]\n<a href=\"CHANGELOG.md\">Log</a>\n\n[r]: docs/guide.md\n",
      linkViolations,
    );
    expect(linkViolations).toEqual([
      "README.md: bare relative link AGENTS.md breaks on npmjs.com; use a tag-pinned GitHub URL or in-page #anchor",
      "README.md: bare relative link docs/guide.md breaks on npmjs.com; use a tag-pinned GitHub URL or in-page #anchor",
      "README.md: bare relative link CHANGELOG.md breaks on npmjs.com; use a tag-pinned GitHub URL or in-page #anchor",
    ]);

    // Stale CHANGELOG-HISTORY.md#100 refused
    const historyRoot = fixture("[History](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/packages/core/CHANGELOG-HISTORY.md#100)\n");
    expect(() => check(historyRoot)).toThrow("README.md: stale CHANGELOG-HISTORY.md#100 link");

    // Leaked $budgetReason and camelCase template variables refused
    expect(() => check(fixture("Budget recorded by `$budgetReason`.\n"))).toThrow("README.md: leaked template variable $budgetReason");
    expect(() => check(fixture("Version is $releaseVersion.\n"))).toThrow("README.md: leaked template variable ($releaseVersion)");

    // Enforced in assertPackageDocumentation as well (for @openlup/outbox and @openlup/platform)
    const pkgRoot = fixture("Oversized " + "x".repeat(README_MAX_BYTES));
    expect(() => assertPackageDocumentation(pkgRoot, "smoke/agentsWiringExample.ts", () => ["AGENTS.md", "README.md", "package.json"])).toThrow(
      /48 KiB.*npmjs README cap/,
    );
  });

  it("rejects dangling links, unknown commands, and monorepo paths", () => {
    const root = fixture("[Missing](docs/missing.md)\n\nnpm run ghost\n\npackages/core\n");
    expect(() => check(root)).toThrow(
      /monorepo package path[\s\S]*dangling local link[\s\S]*unknown npm script/,
    );
  });

  it("rejects a stale command even inside historical evidence", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(
      join(root, "docs", "REPOSITORY_BOOTSTRAP.md"),
      "# Historical evidence\n\nnpm run release:policy-snapshot\n",
    );
    expect(() => check(root)).toThrow(
      /docs\/REPOSITORY_BOOTSTRAP\.md: unknown npm script release:policy-snapshot/,
    );
  });

  it("rejects links outside the package and inline downstream commands", () => {
    const downstreamCommand = "veli";
    const root = fixture(`[Outside](..)\n\nDo not run \`./${downstreamCommand} verify\`.\n`);
    expect(() => check(root)).toThrow(
      /downstream repository command[\s\S]*local link escapes package/,
    );
  });

  it("rejects stale downstream product references", () => {
    const root = fixture("Velipet downstream notes\n");
    const retiredPackageScope = "veli";
    mkdirSync(join(root, ".github", "ISSUE_TEMPLATE"), { recursive: true });
    writeFileSync(
      join(root, ".github", "ISSUE_TEMPLATE", "bug_report.yml"),
      `example: @${retiredPackageScope}-commerce/core/pricing\n`,
    );
    writeFileSync(
      join(root, "package.json"),
      '{"scripts":{"ci":"echo ok"},"exports":{"./subscription":{}}}\n',
    );

    expect(() => check(root)).toThrow(
      /downstream product reference[\s\S]*retired package identity/,
    );
  });

  it("allows stable API and explicit first-party evidence language", () => {
    const root = fixture("# Fixture\n");
    const target = join(root, ".github", "pull_request_template.md");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "Stable API changes to a public package subpath require review. First-party adopter evidence does not claim independent adoption.\n");

    expect(() => check(root)).not.toThrow();
  });

  it("rejects an extracted root that exposes generated release state", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, ".gitignore"), "/dist/\n/node_modules/\n");

    expect(() => check(root)).toThrow(
      /.gitignore: expected exactly \/coverage\/, \/dist\/, \/node_modules\/, \/release\//,
    );
  });

  it("rejects overbroad or negated extracted-root ignore rules", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(
      join(root, ".gitignore"),
      "/coverage/\n/dist/\n/node_modules/\n/release/\n*\n!/src/\n",
    );

    expect(() => check(root)).toThrow(
      /received \/coverage\/, \/dist\/, \/node_modules\/, \/release\/, \*, !\/src\//,
    );
  });

  it("refuses a tarball without AGENTS.md", () => {
    const root = fixture("# Fixture\n");
    expect(() => check(root, ["README.md", "package.json"])).toThrow(
      "npm pack: tarball is missing AGENTS.md",
    );
  });

  it("refuses a package without a kind", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(
      join(root, "release-gates.json"),
      '{"packageSurface":{"./subscription":{"role":"kernel","maturity":"candidate","packageSmokeEvidence":["docs/guide.md"]}}}\n',
    );
    expect(() => check(root)).toThrow(
      "release-gates.json: package kind must be one of kernel, rail, capability, implementation",
    );
  });

  it("refuses a package without an agent guide", () => {
    const root = fixture("# Fixture\n");
    rmSync(join(root, "AGENTS.md"));
    expect(() => check(root)).toThrow("AGENTS.md: missing agent guide");
  });

  it("refuses an agent guide whose kind differs from the release gates", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "AGENTS.md"), agentGuide({ kind: "rail" }));
    expect(() => check(root)).toThrow("AGENTS.md: kind differs from release gates");
  });

  it("refuses an agent guide without a required section", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "AGENTS.md"), agentGuide().replace("## Readiness codes", "## Codes"));
    expect(() => check(root)).toThrow("AGENTS.md: missing Readiness codes section");
  });

  it("refuses an agent guide without the application-use section", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "AGENTS.md"), agentGuide().replace("## Using this package in an application", "## Usage"));
    expect(() => check(root)).toThrow("AGENTS.md: missing Using this package in an application section");
  });

  it("refuses an agent guide whose maturity row differs from the release gates", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "AGENTS.md"), agentGuide({ row: "| `./subscription` | kernel | experimental |" }));
    expect(() => check(root)).toThrow("AGENTS.md: maturity row differs from release gates for ./subscription");
  });

  it("refuses a wiring example that differs from the type-checked source", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "AGENTS.md"), agentGuide({ example: wiringExample.replace("wired", "unwired") }));
    expect(() => check(root)).toThrow(
      "AGENTS.md: wiring example differs from smoke/agentsWiringExample.ts",
    );
  });

  it("refuses a README example that differs from the type-checked source", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(join(root, "smoke", "readmeExample.ts"), readmeExample.replace("kernel", "other"));
    expect(() => check(root)).toThrow("README.md: first TypeScript example differs from smoke/readmeExample.ts");
  });

  it("refuses a changelog with two Unreleased sections", () => {
    const root = fixture("# Fixture\n");
    writeFileSync(
      join(root, "CHANGELOG.md"),
      "# Changelog\n\n## Unreleased — one topic\n\n- A.\n\n## [Unreleased]\n\n- B.\n",
    );
    expect(() => check(root)).toThrow("CHANGELOG.md: 2 Unreleased sections; keep one");
  });
});

// The reader guide: a package fixture inside a repository fixture, so links and regions resolve.
const tag = "openlup-core-v1.2.3";
const repositoryLink = (path: string, ref = tag) => `https://github.com/openlup/openlup/blob/${ref}/${path}`;
const surface = '{"kind":"rail","packageSurface":{".":{"role":"rail","maturity":"experimental"}}}\n';

function guideFixture(index: string, pages: Record<string, string> = {}) {
  const repository = mkdtempSync(join(tmpdir(), "core-guide-contract-"));
  roots.push(repository);
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    writeFileSync(join(repository, path), contents);
  };
  write("config/openlup-packages.json", '{"packages":[]}\n');
  write("README.md", "# Repository\n");
  write("AGENTS.md", "# Agents\n");
  write("config/documentation-guide-allowlist.json", '{"schemaVersion":1,"terms":["S3"]}\n');
  write("config/environment-variables.json", JSON.stringify({ schemaVersion: 1, variables: [
    { name: "APP_BASE_URL", owner: "platform", category: "server-runtime", requiredIn: ["production"], secret: false },
    { name: "SESSION_KEY", owner: "platform", category: "server-runtime", requiredIn: [], secret: true },
  ] }));
  write("packages/platform/src/config.ts", "APP_BASE_URL SESSION_KEY\n");
  mkdirSync(join(repository, "packages/platform/api"), { recursive: true });
  write("packages/ui/smoke/neutrality.ts", readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../ui/smoke/neutrality.ts"), "utf8"));
  for (const name of ["outbox", "platform"]) write(`packages/${name}/release-gates.json`, surface);
  const packageRoot = fixture("# Fixture\n");
  const core = join(repository, "packages", "core");
  // Copy the package fixture into the repository fixture.
  mkdirSync(core, { recursive: true });
  for (const entry of ["package.json", "release-gates.json", "smoke", "AGENTS.md", "CHANGELOG.md", ".gitignore", "README.md", "MAINTAINERS.md", "docs"]) {
    cpSync(join(packageRoot, entry), join(core, entry), { recursive: true });
  }
  const manifest = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
  writeFileSync(join(core, "package.json"), JSON.stringify({ ...manifest, version: "1.2.3" }));
  write("packages/core/docs/guide/README.md", index);
  for (const [path, contents] of Object.entries(pages)) write(`packages/core/docs/guide/${path}`, contents);
  return { repository, core };
}

const cpDir = (from: string, to: string) => cpSync(from, to, { recursive: true });

describe("package release-link planning", () => {
  it("preserves package tag names and URL forms, changes only publishable entry points, and omits current files", () => {
    const { repository } = guideFixture("# Guide\n");
    writeFileSync(join(repository, "config/openlup-packages.json"), JSON.stringify({ packages: [
      { directory: "packages/core", publish: true }, { directory: "packages/outbox", publish: false },
    ] }));
    const source = "[Core](https://github.com/openlup/openlup/blob/openlup-core-v1.2.2/README.md)\n" +
      '<a href="https://github.com/openlup/openlup/tree/openlup-platform-v1.2.2/packages/platform#read">Platform</a>\n' +
      "[Branch](https://github.com/openlup/openlup/blob/main/README.md)\n";
    const files = ["packages/core/AGENTS.md", "packages/core/README.md", "packages/outbox/AGENTS.md"];
    for (const file of files) writeFileSync(join(repository, file), source);
    const planned = planPackageDocumentationUpdates(repository, "1.2.3");
    const expected = source.replaceAll("-v1.2.2/", "-v1.2.3/");
    expect(planned).toEqual(files.slice(0, 2).map((file) => [join(repository, file), expected]));
    for (const file of files) expect(readFileSync(join(repository, file), "utf8")).toBe(source);
    for (const [file, contents] of planned) writeFileSync(file, contents);
    expect(planPackageDocumentationUpdates(repository, "1.2.3")).toEqual([]);
  });
});

function checkGuide(fixtureRoots: { repository: string; core: string }, write = false): void {
  assertDocumentationContract(fixtureRoots.core, () => ["AGENTS.md", "README.md", "package.json", "docs/guide.md"], { repositoryRoot: fixtureRoots.repository, write });
}

const coreRegion = (body: string) => `<!-- generated:maturity:outbox -->\n${body}<!-- /generated:maturity:outbox -->\n`;
const freshMaturity = "| Export | Role | Maturity |\n| --- | --- | --- |\n| `.` | rail | experimental |\n";

describe("reader guide contract", { timeout: 60_000 }, () => {
  it.each(["how-to/build/customize-the-starter.md", "how-to/extend/catalogue-extension.md"])("refuses an empty starter npm script in %s", page => {
    const roots = guideFixture("# Guide\n", { [page]: "# Recipe\n\nRun `npm run typecheck`.\n" });
    const starter = join(roots.repository, "examples/neutral-store");
    mkdirSync(starter, { recursive: true });
    const manifest = join(starter, "package.json");
    writeFileSync(manifest, JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }));
    expect(() => checkGuide(roots)).not.toThrow();
    writeFileSync(manifest, JSON.stringify({ scripts: { typecheck: "" } }));
    expect(() => checkGuide(roots)).toThrow(`docs/guide/${page}: unknown npm script typecheck`);
  });

  it("accepts an exact generated Core report heading in an upgrade page", () => {
    const roots = guideFixture("# Guide\n", {
      "upgrade/v1-2-3.md": "# Upgrade\n\n### `packages/core/api/example-contracts.api.md`\n",
    });
    expect(() => checkGuide(roots)).not.toThrow();
  });

  const reportSummary = "Added declarations: 14; see `packages/core/api/catalog.api.md`.";

  it("accepts exact generated Core report summaries on a versioned upgrade page", () => {
    const roots = guideFixture("# Guide\n", {
      "upgrade/v1-2-3.md": [
        "# Upgrade",
        reportSummary,
        "Added declarations: 2; see `packages/core/api/pricing.api.md`.",
        "Added declarations: 1; see `packages/core/api/subscription.api.md`.",
        "",
      ].join("\n\n"),
    });
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each([
    ["upgrade/v1-2-3.md", "See `packages/core/api/catalog.api.md`."],
    ["upgrade/v1-2-3.md", reportSummary + " More details."],
    ["upgrade/v1-2-3.md", "```text\n" + reportSummary + "\n```"],
    ["upgrade/v1-2-3.md", "```text\n```\u00A0\n" + reportSummary + "\n```"],
    ["upgrade/version-notes.md", reportSummary],
    ["reference/report.md", reportSummary],
  ])("rejects a non-exempt Core report path in %s (%s)", (path, source) => {
    const roots = guideFixture("# Guide\n", { [path]: "# Guide page\n\n" + source + "\n" });
    expect(() => checkGuide(roots)).toThrow(`docs/guide/${path}: monorepo package path`);
  });

  it.each([
    ["inside a fence", "```text\n### `packages/core/api/example-contracts.api.md`\n```"],
    ["after a Unicode line separator", "Literal text\u2028### `packages/core/api/example-contracts.api.md`"],
  ])("rejects a heading-shaped Core report path %s", (_description, source) => {
    const roots = guideFixture("# Guide\n", {
      "upgrade/v1-2-3.md": "# Upgrade\n\n" + source + "\n",
    });
    expect(() => checkGuide(roots)).toThrow("docs/guide/upgrade/v1-2-3.md: monorepo package path");
  });

  it("rejects a Core report path in an annotated upgrade heading or a general guide page", () => {
    const heading = "### `packages/core/api/example-contracts.api.md`";
    const roots = guideFixture("# Guide\n", {
      "upgrade/v1-2-3.md": "# Upgrade\n\n" + heading + " extra text\n",
      "reference/report.md": "# Report\n\n" + heading + "\n",
    });
    expect(() => checkGuide(roots)).toThrow(/reference\/report\.md: monorepo package path[\s\S]*upgrade\/v1-2-3\.md: monorepo package path/);
  });

  it.each([
    [2, "# Title\n\n# Another title\n"],
    [2, "# Title\n\n # Other\n"],
    [2, "# Title\n\n#\tOther\n"],
    [2, "# Title\n\n#\n"],
    [0, "## Section\n\nA page without a title.\n"],
  ])("refuses a guide page with %i level-one headings", (count, source) => {
    const roots = guideFixture("# Guide\n", { "reference/page.md": source });
    expect(() => checkGuide(roots)).toThrow(`docs/guide/reference/page.md: a guide page has exactly one level-one heading, its title (found ${count})`);
  });

  it("does not count #hashtag text as a level-one heading", () => {
    const roots = guideFixture("# Guide\n", { "reference/page.md": "# Title\n\n#hashtag\n" });
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each(["```", "~~~", "````", "~~~~"])("ignores level-one headings inside a %s fence", (marker) => {
    const roots = guideFixture("# Guide\n", {
      "reference/page.md": `# Title\n\n${marker}text\n# Example heading\n${marker}\n\n## Section\n`,
    });
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it("plans pending absolute and package-relative pages through the CLI without writing", () => {
    const roots = guideFixture(`# Guide\n\n[README](${repositoryLink("README.md", "openlup-core-v1.0.0")})\n`);
    const file = join(roots.core, "docs/guide/upgrade/v1-2-3.md");
    const pending = `# Upgrading to 1.2.3\n\n[README](${repositoryLink("README.md", "openlup-core-v1.0.0")})\n\n${coreRegion("old body\n")}`;
    const original = readFileSync(join(roots.core, "docs/guide/README.md"), "utf8");
    const run = (files: Record<string, string>) => spawnSync(process.execPath, ["--experimental-strip-types", join(packageRoot, "scripts/documentation-contract.ts"), "--plan-guide", "1.2.3", roots.repository], { cwd: roots.repository, input: JSON.stringify(files), encoding: "utf8" });
    const absolute = run({ [file]: pending }), relative = run({ "docs/guide/upgrade/v1-2-3.md": pending });
    expect(absolute.status, absolute.stderr).toBe(0); expect(relative.status, relative.stderr).toBe(0);
    const planned = JSON.parse(absolute.stdout);
    expect(JSON.parse(relative.stdout)).toEqual(planned);
    expect(planned.violations).toEqual([]); expect(planned.pageViolations).toEqual({ [file]: [] });
    const updates = new Map<string, string>(planned.writes);
    expect(updates.get(file)).toContain(repositoryLink("README.md"));
    expect(updates.get(file)).toContain(coreRegion(freshMaturity));
    expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toBe(original);
    expect(() => readFileSync(file)).toThrow(/ENOENT/);
    for (const [path, source] of updates) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, source); }
    expect(() => checkGuide(roots)).not.toThrow();
    const current = run({ [file]: updates.get(file)! });
    expect(current.status).toBe(0);
    expect(JSON.parse(current.stdout)).toEqual({ writes: [], violations: [], pageViolations: { [file]: [] } });
  });

  it("reports pending-page reader and link violations as JSON, and refuses invalid pending input", () => {
    const roots = guideFixture("# Guide\n"), file = join(roots.core, "docs/guide/upgrade/v1-2-3.md");
    const run = (input: unknown) => spawnSync(process.execPath, ["--experimental-strip-types", join(packageRoot, "scripts/documentation-contract.ts"), "--plan-guide", "1.2.3", roots.repository], { cwd: roots.repository, input: JSON.stringify(input), encoding: "utf8" });
    const result = run({ [file]: "# Upgrade\n\nM19 [Changelog](../../../CHANGELOG.md)\n" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ writes: [], violations: [], pageViolations: { [file]: [expect.stringContaining("task or milestone ID): M19"), expect.stringContaining("leaves the guide")] } });
    for (const input of [[], { "../../outside.md": "# Outside\n" }, { [file]: 1 }]) {
      const refused = run(input); expect(refused.status).not.toBe(0); expect(refused.stdout).toBe("");
    }
    expect(() => readFileSync(file)).toThrow(/ENOENT/);
  });

  it("accepts relative links, pinned repository links, fresh regions, allowed terms and compiled fences", () => {
    const roots = guideFixture(
      `# Guide\n\n[Start](start/tutorial.md) and [the README](${repositoryLink("README.md")}) store files in S3.\n\n${coreRegion(freshMaturity)}\n\`\`\`ts\nconst total: number = 1 + 1;\nexport const doubled = total * 2;\n\`\`\`\n`,
      { "start/tutorial.md": "# Tutorial\n\n[Back](../README.md)\n" },
    );
    expect(() => checkGuide(roots)).not.toThrow();
  }, 30_000);

  it.each(["README.md", "AGENTS.md"])("checks and regenerates core's own %s regions", (file) => {
    const roots = guideFixture("# Guide\n");
    const path = join(roots.core, file);
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original + "\n## Generated facts\n\n" + coreRegion("stale\n"));
    expect(() => checkGuide(roots)).toThrow(`${file}: generated region maturity:outbox is stale`);
    checkGuide(roots, true);
    expect(readFileSync(path, "utf8")).toBe(original + "\n## Generated facts\n\n" + coreRegion(freshMaturity));
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each([false, true])("regenerates package regions through --package with example=%s", (withExample) => {
    const roots = guideFixture("# Guide\n");
    const outbox = join(roots.repository, "packages/outbox");
    for (const file of ["package.json", "release-gates.json", "README.md", "AGENTS.md", "smoke"]) cpDir(join(roots.core, file), join(outbox, file));
    const manifestPath = join(outbox, "package.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), name: "fixture", version: "1.2.3" }));
    // Use valid standalone examples for both the compiler and the optional source witness.
    for (const file of ["README.md", "AGENTS.md", "smoke/agentsWiringExample.ts"]) {
      const path = join(outbox, file);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(wiringExample, "export const wired = 1;\n").replaceAll(readmeExample, "export const value = 1;\n"));
    }
    const originals = ["README.md", "AGENTS.md"].map((file) => readFileSync(join(outbox, file), "utf8"));
    for (const [index, file] of ["README.md", "AGENTS.md"].entries()) writeFileSync(join(outbox, file), originals[index] + "\n" + coreRegion("stale\n"));
    const args = ["--experimental-strip-types", join(packageRoot, "scripts/documentation-contract.ts"), "--package", outbox, ...(withExample ? ["smoke/agentsWiringExample.ts"] : [])];
    const run = (extra: string[]) => spawnSync(process.execPath, [...args, ...extra], { encoding: "utf8", timeout: 30_000 });
    const packed = () => ["README.md", "AGENTS.md", "package.json"];
    expect(() => assertPackageDocumentation(outbox, withExample ? "smoke/agentsWiringExample.ts" : null, packed)).toThrow("generated region maturity:outbox is stale");
    const written = run(["--write"]);
    expect(written.status, written.stderr).toBe(0);
    const body = renderGeneratedRegion("maturity:outbox", roots.repository)!;
    for (const [index, file] of ["README.md", "AGENTS.md"].entries()) expect(readFileSync(join(outbox, file), "utf8")).toBe(originals[index] + "\n" + coreRegion(body));
    expect(() => assertPackageDocumentation(outbox, withExample ? "smoke/agentsWiringExample.ts" : null, packed)).not.toThrow();
  }, 60_000);

  it.each([
    ["--package"], ["--package", "--write"], ["--package", ".", "--unknown"],
    ["--package", ".", "--write", "--write"], ["--package", ".", "example.ts", "--unknown"],
    ["--package", ".", "example.ts", "--write", "extra"], ["--unknown"], ["--agent-guide", ".", "--unknown"],
  ])("refuses unknown or malformed command arguments %j", (...args) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", join(packageRoot, "scripts/documentation-contract.ts"), ...args], { encoding: "utf8", timeout: 10_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: documentation-contract.ts");
  });

  it.each([
    `https://raw.githubusercontent.com/openlup/openlup/${tag}/README.md`,
    `http://github.com/openlup/openlup/blob/${tag}/README.md`,
    `https://www.github.com/openlup/openlup/blob/${tag}/README.md`,
    `https://github.com/openlup/openlup/tree/${tag}/README.md`,
    `https://github.com/openlup/openlup/raw/main/README.md`,
    `https://github.com/openlup/openlup/blame/main/README.md`,
    `//github.com/openlup/openlup/blob/main/README.md`,
    `https://github.com/openlup/openlup/commits/main`,
  ])("refuses non-canonical repository URL %s in Markdown and HTML without rewriting it", (url) => {
    for (const link of [`[README](${url})`, `<a href="${url}">README</a>`]) {
      const roots = guideFixture(`# Guide\n\n${link}\n`);
      for (const write of [false, true]) expect(() => checkGuide(roots, write)).toThrow(`use https://github.com/openlup/openlup/blob/${tag}/<path>`);
      expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toContain(url);
    }
  });

  it.each(["github.com", "www.github.com", "raw.githubusercontent.com"].flatMap((host) =>
    ["a-fork/openlup", "openlup/openlup-core"].map((repository) => `https://${host}/${repository}/blob/${tag}/README.md`),
  ))("refuses another GitHub repository %s in every link form without rewriting it", (url) => {
    for (const link of [`[README](${url})`, `<${url}>`, `Read ${url}.`, `<a href="${url}">README</a>`]) {
      const roots = guideFixture(`# Guide\n\n${link}\n`);
      for (const write of [false, true]) {
        expect(() => checkGuide(roots, write)).toThrow(`non-canonical repository link ${url}; use https://github.com/openlup/openlup/blob/${tag}/<path>`);
      }
      expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toContain(url);
    }
  });

  it.each([
    ["an HTML decimal reference", '<a href="https://github.com/openlup/openlup&#47;blob/main/README.md">Read</a>'],
    ["an HTML hexadecimal reference", '<a href="https://github.com/openlup/openlup&#x2F;raw/main/README.md">Read</a>'],
    ["a protocol-relative HTML reference", '<a href="&#47;&#47;github.com/openlup/openlup/raw/main/README.md">Read</a>'],
    ["a named reference in Markdown", "[Read](https://github.com/openlup/openlup&sol;blob/main/README.md)"],
    ["a semicolonless decimal reference", '<a href="https://github.com/openlup/openlup&#47blob/main/README.md">Read</a>'],
    ["a semicolonless hexadecimal reference", '<a href="https://github.com/openlup/openlup&#x2fraw/main/README.md">Read</a>'],
    ["a semicolonless protocol-relative reference", '<a href="//github.com/openlup/openlup&#47raw/main/README.md">Read</a>'],
    ["a bare ampersand", "[Read](https://github.com/openlup/openlup/issues?q=a&b)"],
    ["a percent-encoded host", '<a href="https://%67ithub.com/openlup/openlup/blob/main/README.md">Read</a>'],
    ["a tab inside the host", '<a href="https://git\thub.com/openlup/openlup/blob/main/README.md">Read</a>'],
    ["a newline inside the host", '<a href="https://git\nhub.com/openlup/openlup/blob/main/README.md">Read</a>'],
    ["an encoded quote and angle in a title", '<a title="&quot;>" href="https://git\thub.com/openlup/openlup/blob/main/README.md">Read</a>'],
    ["a quoted angle before an image source", '<img alt=">" src="https://git\nhub.com/openlup/openlup/raw/main/logo.png">'],
    ["backslashes", '<a href="https:\\\\github.com\\openlup\\openlup\\blob\\main\\README.md">Read</a>'],
    ["an upper-case host", "[Read](https://GitHub.com/openlup/openlup/blob/main/README.md)"],
    ["a mixed-case repository path", "[Read](https://github.com/OpenLup/openlup/blob/main/README.md)"],
    ["an encoded repository segment", "[Read](https://github.com/openlup/open%6Cup/blob/main/README.md)"],
    // Assembled at runtime so the source holds no address-shaped literal.
    ["user info", `[Read](${["https://reader", "github.com/openlup/openlup/blob/main/README.md"].join("@")})`],
    ["a default port", "[Read](https://github.com:443/openlup/openlup/blob/main/README.md)"],
    ["a trailing-dot host", "[Read](https://github.com./openlup/openlup/blob/main/README.md)"],
    ["a Markdown escape in the host", "[Read](https://github\\.com/openlup/openlup/blob/main/README.md)"],
    ["a Markdown escape in the path", "[Read](https://github.com/openlup\\/openlup/blob/main/README.md)"],
    ["an autolink with an encoded host", "<https://%67ithub.com/openlup/openlup/blob/main/README.md>"],
    ["an autolink to a branch", "<https://github.com/openlup/openlup/blob/main/README.md>"],
    ["an autolink to raw content", "<https://github.com/openlup/openlup/raw/main/README.md>"],
    ["a bare www text link", "See www.github.com/openlup/openlup/blob/main/README.md for details."],
    ["a bare URL with a default port", "See https://github.com:443/openlup/openlup/blob/main/README.md for details."],
    ["a bare URL with dot segments", "See https://github.com/other/../openlup/openlup/blob/main/README.md for details."],
    ["a bare URL with an encoded path segment", "See https://github.com/openlup/open%6Cup/blob/main/README.md."],
    ["a bare URL to a branch", "See https://github.com/openlup/openlup/blob/main/README.md."],
    ["a bare www text link ending with a comma", "See www.github.com/openlup/openlup/blob/main/README.md,"],
    ["an attribute name joined by a no-break space", '<div><a data-x\u00a0href="https://github.com/openlup/openlup" href="https://%67ithub.com/openlup/openlup/blob/main/README.md">Read</a></div>'],
    ["a repository URL in another attribute", '<img alt="logo" src="https://github.com/openlup/openlup/raw/main/logo.png">'],
  ])("refuses a repository link hidden by %s", (_name, link) => {
    const roots = guideFixture(`# Guide\n\n${link}\n`);
    expect(() => checkGuide(roots)).toThrow(/character reference or a bare &|non-canonical repository link|must pin/);
  });

  it("checks a canonical autolink like any other repository link", () => {
    const pinned = guideFixture(`# Guide\n\n<${repositoryLink("README.md")}>\n`);
    expect(() => checkGuide(pinned)).not.toThrow();
    const missing = guideFixture(`# Guide\n\n<${repositoryLink("MISSING.md")}>\n`);
    expect(() => checkGuide(missing)).toThrow("targets a path missing from the repository");
  });

  it("admits a canonical repository link after an encoded quote and angle in a title", () => {
    const roots = guideFixture(`# Guide\n\n<a title="&quot;>" href="${repositoryLink("README.md")}">Read</a>\n`);
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each([
    `[Read](${repositoryLink("README.md")}#overview)`,
    `<${repositoryLink("README.md")}#overview>`,
    `Read ${repositoryLink("README.md")}#overview.`,
    `<a href="${repositoryLink("README.md")}#overview">Read</a>`,
  ])("admits a canonical repository link with an anchor: %s", (link) => {
    expect(() => checkGuide(guideFixture(`# Guide\n\n${link}\n`))).not.toThrow();
  });

  it.each([
    "See https://github.com/openlup/openlup.",
    `Read ${repositoryLink("README.md")}.`,
    "(see https://github.com/openlup/openlup)",
  ])("admits a canonical bare repository URL with prose punctuation: %s", (text) => {
    const roots = guideFixture(`# Guide\n\n${text}\n`);
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each([
    `[Read](${repositoryLink("README.md")}.)`,
    `<${repositoryLink("README.md")}.>`,
    `<a href="${repositoryLink("README.md")}.">Read</a>`,
    `<img src="${repositoryLink("README.md")}.">`,
  ])("keeps punctuation in an explicit repository destination: %s", (link) => {
    const roots = guideFixture(`# Guide\n\n${link}\n`);
    expect(() => checkGuide(roots)).toThrow("targets a path missing from the repository");
  });

  it("admits &amp; in an issue-tracker link", () => {
    const roots = guideFixture('# Guide\n\n<a href="https://github.com/openlup/openlup/issues/new?template=a.yml&amp;labels=docs">Report</a>\n');
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each([
    "https://github.com/openlup/openlup",
    "https://github.com/openlup/openlup/issues",
    "https://github.com/openlup/openlup/issues/new?template=documentation_problem.yml",
  ])("admits the repository and its issue tracker %s", (url) => {
    const roots = guideFixture(`# Guide\n\n[Repository](${url})\n`);
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each(['"', "'", ""])("checks HTML href local targets and release tags with delimiter %s", (quote) => {
    const link = (target: string) => `<A title="href='../../CHANGELOG.md' > text" HREF=${quote}${target}${quote}>Read</A>`;
    const outside = guideFixture(`# Guide\n${link("../../CHANGELOG.md")}\n`);
    expect(() => checkGuide(outside)).toThrow("leaves the guide");
    const missing = guideFixture(`# Guide\n${link("missing.md")}\n`);
    expect(() => checkGuide(missing)).toThrow("dangling local link missing.md");
    const stale = guideFixture(`# Guide\n${link(repositoryLink("README.md", "openlup-core-v0.1.0"))}\n`);
    expect(() => checkGuide(stale)).toThrow(`must pin ${tag}`);
    checkGuide(stale, true);
    expect(readFileSync(join(stale.core, "docs/guide/README.md"), "utf8")).toContain(link(repositoryLink("README.md")));
    const branch = guideFixture(`# Guide\n${link(repositoryLink("README.md", "main"))}\n`);
    expect(() => checkGuide(branch, true)).toThrow(`must pin ${tag}`);
  });

  it.each(["coordinator", "supervisor", "shard", "worktree", "self-check"])("keeps %s as repository process vocabulary", (word) => {
    expect(() => checkGuide(guideFixture(`# Guide\nAsk the ${word} before continuing.\n`))).toThrow(`CI or delivery-process vocabulary): ${word}`);
  });

  it("matches allow-list terms exactly and case-sensitively", () => {
    const roots = guideFixture("# Guide\nS3 and self-check are named here.\n");
    const path = join(roots.repository, "config/documentation-guide-allowlist.json");
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, terms: ["s3", "self"] }));
    expect(() => checkGuide(roots)).toThrow("task or milestone ID): S3");
    expect(() => checkGuide(roots)).toThrow("CI or delivery-process vocabulary): self-check");
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, terms: ["S3", "self-check"] }));
    expect(() => checkGuide(roots)).not.toThrow();
  });

  it.each(["file:///Users/someone/store", "file:///home/someone/store", "C:/Users/someone/store"])("refuses the filesystem path %s", (path) => {
    expect(() => checkGuide(guideFixture(`# Guide\nOpen ${path}.\n`))).toThrow(`absolute filesystem path): ${path.slice(0, path.lastIndexOf("/"))}`);
  });

  it("refuses a relative link that leaves the guide", () => {
    const roots = guideFixture("# Guide\n\n[Changelog](../../CHANGELOG.md)\n");
    expect(() => checkGuide(roots)).toThrow(`docs/guide/README.md: link ../../CHANGELOG.md leaves the guide; use https://github.com/openlup/openlup/blob/${tag}/<path>`);
  });

  it("refuses a repository link off the release tag, and --write pins it", () => {
    const roots = guideFixture(`# Guide\n\n[README](${repositoryLink("README.md", "openlup-core-v1.0.0")})\n`);
    expect(() => checkGuide(roots)).toThrow("must pin openlup-core-v1.2.3");
    expect(() => checkGuide(roots, true)).not.toThrow();
    expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toContain(repositoryLink("README.md"));
  });

  it("refuses a repository link at a branch", () => {
    const roots = guideFixture(`# Guide\n\n[README](${repositoryLink("README.md", "main")})\n`);
    expect(() => checkGuide(roots)).toThrow("must pin openlup-core-v1.2.3");
    expect(() => checkGuide(roots, true)).toThrow("must pin openlup-core-v1.2.3");
  });

  it("refuses a repository link to a missing path or back into the guide", () => {
    const missing = guideFixture(`# Guide\n\n[Gone](${repositoryLink("docs/missing.md")})\n`);
    expect(() => checkGuide(missing)).toThrow("targets a path missing from the repository");
    const inward = guideFixture(`# Guide\n\n[Self](${repositoryLink("packages/core/docs/guide/README.md")})\n`);
    expect(() => checkGuide(inward)).toThrow("points into the guide; use a relative link");
  });

  it("accepts pinned guide JSON assets while retaining tag and existence checks", () => {
    const path = "packages/core/docs/guide/fixtures/catalogue.json";
    const roots = guideFixture(`# Guide\n\n[Pack](${repositoryLink(path)})\n`, { "fixtures/catalogue.json": "{}\n" });
    expect(() => checkGuide(roots)).not.toThrow();
    const page = join(roots.core, "docs/guide/README.md");
    writeFileSync(page, `# Guide\n\n[Pack](${repositoryLink(path, "openlup-core-v1.0.0")})\n`);
    expect(() => checkGuide(roots)).toThrow("must pin openlup-core-v1.2.3");
    writeFileSync(page, `# Guide\n\n[Missing](${repositoryLink(path + ".missing")})\n`);
    expect(() => checkGuide(roots)).toThrow("targets a path missing from the repository");
  });

  it("refuses a stale generated region and --write regenerates it from release gates", () => {
    const roots = guideFixture(`# Guide\n\n${coreRegion("| Export | Role | Maturity |\n| --- | --- | --- |\n| `.` | rail | stable |\n")}`);
    expect(() => checkGuide(roots)).toThrow("generated region maturity:outbox is stale");
    expect(() => checkGuide(roots, true)).not.toThrow();
    expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toContain(coreRegion(freshMaturity));
  });

  it("generates configuration keys from the environment-variable catalogue", () => {
    const roots = guideFixture("# Guide\n\n<!-- generated:configuration-keys -->\n<!-- /generated:configuration-keys -->\n");
    expect(() => checkGuide(roots)).toThrow("generated region configuration-keys is stale");
    checkGuide(roots, true);
    expect(readFileSync(join(roots.core, "docs/guide/README.md"), "utf8")).toContain(
      "| `APP_BASE_URL` | platform | server-runtime | production | no |\n| `SESSION_KEY` | platform | server-runtime | none | yes |\n",
    );
  });

  it.each([
    ["<!-- generated:exports-count -->\n<!-- /generated:exports-count -->\n", "unknown generated region exports-count"],
    ["<!-- generated:maturity:ui -->\n<!-- /generated:maturity:ui -->\n", "unknown generated region maturity:ui"],
    ["<!-- generated:maturity-symbols:ui -->\n<!-- /generated:maturity-symbols:ui -->\n", "unknown generated region maturity-symbols:ui"],
    ["<!-- generated:configuration-keys -->\nno end marker\n", "a generated region is not closed"],
  ])("refuses the malformed region %#", (region, message) => {
    expect(() => checkGuide(guideFixture(`# Guide\n\n${region}`))).toThrow(message);
  });

  it.each([
    ["Delivered in M19 with G18.", "task or milestone ID): M19, G18"],
    ["See oss-m19-g18 for the reasons.", "plan name): oss-m19-g18"],
    ["The proof is in tests/postgres/ today.", "path into tests, plans or agent scratch): tests/"],
    ["Wait for the merge queue and install-proof.", "CI or delivery-process vocabulary): merge queue, install-proof"],
    ["Open /Users/someone/store first.", "absolute filesystem path): /Users/someone"],
  ])("refuses repository-internal language: %s", (line, message) => {
    expect(() => checkGuide(guideFixture(`# Guide\n\n${line}\n`))).toThrow(`docs/guide/README.md: repository-internal language (${message}`);
  });

  it("refuses a guide without its allow-list or outside a repository", () => {
    const roots = guideFixture("# Guide\n");
    rmSync(join(roots.repository, "config/documentation-guide-allowlist.json"));
    expect(() => checkGuide(roots)).toThrow("missing reader-language allow-list");
    expect(() => assertDocumentationContract(roots.core, () => ["AGENTS.md", "README.md", "package.json"], {})).toThrow("no repository root was found");
  });

  it("refuses a TypeScript fence that does not compile and a nocheck fence without a reason", () => {
    const broken = guideFixture("# Guide\n\n```ts\nconst total: number = \"two\";\n```\n");
    expect(() => checkGuide(broken)).toThrow(/docs\/guide\/README\.md:4: TypeScript fence does not compile: Type 'string' is not assignable to type 'number'/);
    const unexplained = guideFixture("# Guide\n\n```ts nocheck\nconst total: number = \"two\";\n```\n");
    expect(() => checkGuide(unexplained)).toThrow("docs/guide/README.md:4: a ts nocheck fence must open with a // reason line");
    const explained = guideFixture("# Guide\n\n```ts nocheck\n// Fragment: the host supplies the total.\nconst total: number = \"two\";\n```\n");
    expect(() => checkGuide(explained)).not.toThrow();
  }, 30_000);

  it("refuses a README fence that does not compile, beyond the smoke example", () => {
    const roots = guideFixture("# Guide\n");
    const readme = readFileSync(join(roots.core, "README.md"), "utf8");
    writeFileSync(join(roots.core, "README.md"), `${readme}\n\`\`\`ts\nundeclaredName();\n\`\`\`\n`);
    expect(() => checkGuide(roots)).toThrow("README.md:");
    expect(() => checkGuide(roots)).toThrow("Cannot find name 'undeclaredName'");
  }, 30_000);

  it("caps package and repository AGENTS.md by lines and bytes", () => {
    const roots = guideFixture("# Guide\n");
    const guide = readFileSync(join(roots.core, "AGENTS.md"), "utf8");
    writeFileSync(join(roots.core, "AGENTS.md"), guide + "line\n".repeat(agentsFileCap.lines));
    expect(() => checkGuide(roots)).toThrow(/AGENTS\.md: \d+ lines and \d+ bytes exceed the cap of 200 lines and 10240 bytes/);
    writeFileSync(join(roots.core, "AGENTS.md"), guide);
    writeFileSync(join(roots.repository, "AGENTS.md"), `# Agents\n\n${"x".repeat(agentsFileCap.bytes)}\n`);
    expect(() => checkGuide(roots)).toThrow("repository AGENTS.md: 3 lines");
  });

  it("checks another package's guide, size and fences without a separate example file", () => {
    const roots = guideFixture("# Guide\n");
    const outbox = join(roots.repository, "packages", "outbox");
    for (const file of ["AGENTS.md", "README.md", "package.json"]) cpDir(join(roots.core, file), join(outbox, file));
    writeFileSync(join(outbox, "release-gates.json"), '{"kind":"kernel","packageSurface":{"./subscription":{"role":"kernel","maturity":"candidate"}}}\n');
    const packed = () => ["AGENTS.md", "README.md", "package.json"];
    // The fixture's example imports a placeholder package, so without an example file it must compile and fails.
    expect(() => assertPackageDocumentation(outbox, null, packed)).toThrow("Cannot find module '@scope/package'");
    mkdirSync(join(outbox, "smoke"));
    cpDir(join(roots.core, "smoke/agentsWiringExample.ts"), join(outbox, "smoke/agentsWiringExample.ts"));
    cpDir(join(roots.core, "smoke/readmeExample.ts"), join(outbox, "smoke/readmeExample.ts"));
    expect(() => assertPackageDocumentation(outbox, "smoke/agentsWiringExample.ts", packed)).toThrow("README.md:2: TypeScript fence does not compile");
  }, 30_000);

  it("refuses an agent guide whose wiring example has no ts fence when no example file backs it", () => {
    const roots = guideFixture("# Guide\n");
    const outbox = join(roots.repository, "packages", "outbox");
    cpDir(join(roots.core, "package.json"), join(outbox, "package.json"));
    cpDir(join(roots.core, "README.md"), join(outbox, "README.md"));
    writeFileSync(join(outbox, "release-gates.json"), '{"kind":"kernel","packageSurface":{"./subscription":{"role":"kernel","maturity":"candidate"}}}\n');
    writeFileSync(join(outbox, "AGENTS.md"), readFileSync(join(roots.core, "AGENTS.md"), "utf8").replace(/```ts\n[\s\S]*?```\n/, "Wire the kernel.\n"));
    expect(() => assertPackageDocumentation(outbox, null, () => ["AGENTS.md", "README.md", "package.json"])).toThrow("AGENTS.md: wiring example has no ts fence");
    expect(() => assertPackageDocumentation(outbox, null, () => ["AGENTS.md", "package.json"])).toThrow("README.md: must be included in npm pack output");
    rmSync(join(outbox, "README.md"));
    expect(() => assertPackageDocumentation(outbox, null, () => ["AGENTS.md", "README.md", "package.json"])).toThrow("README.md: missing package README.md");
  });
});


describe("TypeScript fence compilation", () => {
  it.each(["TS", "TypeScript", "TYPESCRIPT", "tsx", "TSX", "mts", "MTS", "cts", "CTS", "ts {1,3}", 'ts title="x"', 'ts title="nocheck"', "ts {nocheck}", "ts attributes nocheck"])("compiles info string %s instead of skipping invalid code", (info) => {
    const root = fixture("# Fixture\n");
    const path = join(root, "example.md");
    writeFileSync(path, `# Example\n\`\`\`${info}\n// Intentionally invalid.\nconst value: number = "bad";\n\`\`\`\n`);
    const violations: string[] = [];
    assertCompiledFences(root, [path], violations);
    expect(violations.join("\n")).toContain("Type 'string' is not assignable to type 'number'");
  }, 15_000);

  it("compiles JSX with preserve and refreshes virtual and dependency source between calls", () => {
    const root = fixture("# Fixture\n");
    const path = join(root, "example.md");
    const declaration = join(root, "value.d.ts");
    writeFileSync(declaration, "export declare const value: number;\n");
    writeFileSync(path, '```tsx title="example"\nimport { value } from "./value.js";\nconst count: number = value;\nconst View = () => null;\nconst view = <View />;\n```\n');
    const check = () => { const violations: string[] = []; assertCompiledFences(root, [path], violations); return violations; };
    expect(check()).toEqual([]);
    writeFileSync(declaration, "export declare const value: string;\n");
    expect(check().join("\n")).toContain("Type 'string' is not assignable to type 'number'");
    writeFileSync(path, "```ts\nconst count: boolean = 1;\n```\n");
    expect(check().join("\n")).toContain("Type 'number' is not assignable to type 'boolean'");
  }, 30_000);

  it.each(["TS nocheck {1}", 'tsx nocheck title="x"', "mts nocheck", "cts nocheck"])("requires a reason only for leading nocheck in %s", (info) => {
    const root = fixture("# Fixture\n");
    const path = join(root, "example.md");
    writeFileSync(path, `\`\`\`${info}\nconst value: number = "bad";\n\`\`\`\n`);
    const violations: string[] = [];
    assertCompiledFences(root, [path], violations);
    expect(violations.join("\n")).toContain("must open with a // reason line");
    writeFileSync(path, `\`\`\`${info}\n// Deliberately invalid example.\nconst value: number = "bad";\n\`\`\`\n`);
    const explained: string[] = [];
    assertCompiledFences(root, [path], explained);
    expect(explained).toEqual([]);
  });
});


const referenceRegions = [
  "exports:core", "exports:outbox", "exports:platform", "sql:outbox", "sql:platform",
  "cli:openlup", "cli:openlup-context", "versioning", "configuration-keys", "refusal-codes", "refusal-codes-open",
  "compatibility-policies",
];

function referenceFixture() {
  const fixture = guideFixture("# Guide\n");
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(fixture.repository, path)), { recursive: true });
    writeFileSync(join(fixture.repository, path), contents);
  };
  const report = (pkg: string, name: string, code: string) => write(`packages/${pkg}/api/${name}.api.md`, `# API\n\n\`\`\`ts\n${code}\n\`\`\`\n`);
  for (const pkg of ["core", "outbox", "platform"]) {
    write(`packages/${pkg}/package.json`, JSON.stringify({ version: "1.2.3", exports: { "./z": {}, "./package.json": "./package.json", "./nested/a": {}, ".": {} } }));
    write(`packages/${pkg}/release-gates.json`, JSON.stringify({
      packageSurface: {
        "./z": { role: "testing", maturity: "testing", snapshot: "api/missing.api.md" },
        "./nested/a": { role: "kernel", maturity: "candidate", snapshot: "api/unexpected.api.md" },
        ".": { role: "rail", maturity: "experimental", snapshot: "api/root.api.md" },
      },
      packageRelease: { versionRule: "0.N.P", publicStability: "not-claimed" },
      compatibilityPolicies: { testing: "Synthetic protocol support.", candidate: "Preview API." },
    }));
    report(pkg, "unexpected", 'export type ParcelRefusal = "zebra" | null | "absent";');
    report(pkg, "root", 'export type ParcelRefusal = "absent" | "zebra";');
  }
  for (const pkg of ["outbox", "platform"]) {
    write(`packages/${pkg}/sql/manifest.json`, JSON.stringify({
      catalog: { baseline: { file: "do-not-render.sql" } },
      migrations: [{ file: "z.sql", sha256: "do-not-render" }, { file: "a.sql", sha256: "do-not-render" }],
    }));
    for (const file of ["z.sql", "m.sql", "a.sql"]) write(`packages/${pkg}/sql/${file}`, "select 1;\n");
    write(`packages/${pkg}/sql/README.md`, "SQL inventory fixture.\n");
  }
  write("packages/platform/src/lifecycle/openlup.mjs", 'const help = `openlup verify [--json]\n`; const a = "OPENLUP_E_CLI_INPUT"; const b = "OPENLUP_E_CLI_FAILURE"; const c = "OPENLUP_E_APP_UNKNOWN";');
  write("packages/core/src/openlup-context.js", 'import { runCli } from "../dist/agent-context-cli.js"; runCli();\n');
  write("packages/core/src/agent-context-cli.ts", 'const usage = "openlup-context search <task> [--code]\\nopenlup-context mcp\\n";');
  write("packages/core/scripts/public-api-config.ts", 'const compatibilityByMaturity: Record<string, string> = { testing: "test-policy", candidate: "preview-policy", experimental: "preview-policy" };');
  write(".github/VERSIONING_AND_EOL.md", "# Versioning\n");
  return { ...fixture, write, report };
}

const generatedRegion = (name: string, body: string) => `<!-- generated:${name} -->\n${body}<!-- /generated:${name} -->\n`;

describe("generated reference regions", () => {
  it.each(referenceRegions)("renders deterministic, fresh, valid Markdown for %s from its owner", (name) => {
    const fixture = referenceFixture();
    const body = renderGeneratedRegion(name, fixture.repository, "1.2.3")!;
    expect(body).toBeTypeOf("string");
    expect(body.endsWith("\n")).toBe(true);
    expect(renderGeneratedRegion(name, fixture.repository, "1.2.3")).toBe(body);
    fixture.write("packages/core/docs/guide/README.md", `# Guide\n\n${generatedRegion(name, body)}`);
    const violations: string[] = [];
    assertGuideContract(fixture.core, fixture.repository, false, violations);
    expect(violations).toEqual([]);
    const stale: string[] = [];
    syncGeneratedRegions(generatedRegion(name, "old\n"), "fixture", fixture.repository, false, stale);
    expect(stale).toContain(`fixture: generated region ${name} is stale; run docs:check -- --write`);
    const repaired: string[] = [];
    expect(syncGeneratedRegions(generatedRegion(name, "old\n"), "fixture", fixture.repository, true, repaired)).toBe(generatedRegion(name, body));
    expect(repaired).toEqual([]);
  });

  it.each(["core", "outbox", "platform"])("maps %s code exports through the declared report path", (pkg) => {
    const { repository } = referenceFixture();
    const body = renderGeneratedRegion(`exports:${pkg}`, repository, "9.8.7")!;
    expect(body).toContain(`| \`./nested/a\` | kernel | candidate | [API report](${repositoryLink(`packages/${pkg}/api/unexpected.api.md`, "openlup-core-v9.8.7")}) |`);
    expect(body).toContain("| `./z` | testing | testing | none |");
    expect(body.indexOf("| `.`")).toBeLessThan(body.indexOf("| `./nested/a`"));
    expect(body).not.toContain("package.json");
    expect(body).not.toContain("ParcelRefusal");
  });

  it.each(["exports", "maturity"])("omits and counts provider-named subpaths in %s regions", (kind) => {
    const fixture = referenceFixture();
    const provider = ["str", "ipe"].join("");
    const subpath = `./payments/${provider}`;
    const manifest = JSON.parse(readFileSync(join(fixture.repository, "packages/platform/package.json"), "utf8"));
    fixture.write("packages/platform/package.json", JSON.stringify({ ...manifest, exports: { ...manifest.exports, [subpath]: {} } }));
    const gates = JSON.parse(readFileSync(join(fixture.repository, "packages/platform/release-gates.json"), "utf8"));
    fixture.write("packages/platform/release-gates.json", JSON.stringify({ ...gates, packageSurface: { ...gates.packageSurface, [subpath]: { role: "implementation", maturity: "experimental" } } }));
    const body = renderGeneratedRegion(`${kind}:platform`, fixture.repository)!;
    expect(body).not.toContain(provider);
    expect(body).toContain("1 subpaths omitted because their names are provider-specific.");
    expect(body).toContain(repositoryLink("packages/platform/package.json"));
    expect(body).toContain(repositoryLink("packages/platform/AGENTS.md#subpath-maturity"));
    expect(body).toContain("| `./nested/a` |");
    expect(renderGeneratedRegion(`${kind}:core`, fixture.repository)).not.toContain("subpaths omitted");
  });

  it.each(["outbox", "platform"])("lists all %s SQL files in name order, including files outside the manifest, and omits non-SQL files and hashes", (pkg) => {
    const { repository } = referenceFixture();
    expect(renderGeneratedRegion(`sql:${pkg}`, repository)).toBe(`| File |\n| --- |\n| [\`a.sql\`](${repositoryLink(`packages/${pkg}/sql/a.sql`)}) |\n| [\`m.sql\`](${repositoryLink(`packages/${pkg}/sql/m.sql`)}) |\n| [\`z.sql\`](${repositoryLink(`packages/${pkg}/sql/z.sql`)}) |\n`);
  });

  it("reads CLI string and template constants without executing either bin", () => {
    const fixture = referenceFixture();
    expect(renderGeneratedRegion("cli:openlup", fixture.repository)).toBe("```text\nopenlup verify [--json]\n```\n");
    expect(renderGeneratedRegion("cli:openlup-context", fixture.repository)).toBe("```text\nopenlup-context search <task> [--code]\nopenlup-context mcp\n```\n");
    fixture.write("packages/platform/src/lifecycle/openlup.mjs", 'const help = `dynamic ${process.pid}`; throw new Error("must not execute");');
    expect(() => renderGeneratedRegion("cli:openlup", fixture.repository)).toThrow("expected a static help constant");
  });

  it("renders all release fields and compatibility policies, sorting fields from their owning sections", () => {
    const { repository } = referenceFixture();
    const body = renderGeneratedRegion("versioning", repository)!;
    for (const pkg of ["core", "outbox", "platform"]) {
      expect(body).toContain(`| \`@openlup/${pkg}\` | packageRelease | publicStability | not-claimed |\n| \`@openlup/${pkg}\` | packageRelease | versionRule | 0.N.P |`);
      expect(body).toContain(`| \`@openlup/${pkg}\` | compatibilityPolicies | candidate | Preview API. |\n| \`@openlup/${pkg}\` | compatibilityPolicies | testing | Synthetic protocol support. |`);
    }
    expect(body).toContain(repositoryLink(".github/VERSIONING_AND_EOL.md"));
  });

  it("reads the validator's maturity mapping, including changes absent from the release-gate surfaces", () => {
    const fixture = referenceFixture();
    const path = "packages/core/scripts/public-api-config.ts";
    const before = renderGeneratedRegion("compatibility-policies", fixture.repository)!;
    expect(before).toBe("| Maturity | Compatibility policy |\n| --- | --- |\n| `candidate` | `preview-policy` |\n| `experimental` | `preview-policy` |\n| `testing` | `test-policy` |\n\n" + `[Compatibility policy mapping](${repositoryLink(path)})\n`);
    // No module is executed, and neither gate entries nor renderer literals own the mapping.
    fixture.write(path, 'throw new Error("must not execute"); const compatibilityByMaturity = { "future-preview": "new-policy", candidate: "changed-policy" };');
    const after = renderGeneratedRegion("compatibility-policies", fixture.repository)!;
    expect(after).toContain("| `candidate` | `changed-policy` |\n| `future-preview` | `new-policy` |\n");
    expect(after).not.toContain("experimental");
    expect(after).not.toContain("testing");
    const stale: string[] = [];
    syncGeneratedRegions(generatedRegion("compatibility-policies", before), "fixture", fixture.repository, false, stale);
    expect(stale).toEqual(["fixture: generated region compatibility-policies is stale; run docs:check -- --write"]);
    const repaired: string[] = [];
    expect(syncGeneratedRegions(generatedRegion("compatibility-policies", before), "fixture", fixture.repository, true, repaired))
      .toBe(generatedRegion("compatibility-policies", after));
    expect(repaired).toEqual([]);
  });

  it.each([
    "const otherMapping = {};",
    "const compatibilityByMaturity = getPolicies();",
    "const compatibilityByMaturity = {};",
    "const compatibilityByMaturity = { candidate: policy };",
    "const compatibilityByMaturity = { ...policies };",
    'const compatibilityByMaturity = { [maturity]: "policy" };',
  ])("refuses an unreadable maturity mapping: %s", (source) => {
    const fixture = referenceFixture();
    fixture.write("packages/core/scripts/public-api-config.ts", source);
    expect(() => renderGeneratedRegion("compatibility-policies", fixture.repository))
      .toThrow("packages/core/scripts/public-api-config.ts: expected a nonempty static compatibilityByMaturity object with literal policies");
  });

  it("reports undeclared release fields without borrowing another package's policy", () => {
    const fixture = referenceFixture();
    fixture.write("packages/outbox/release-gates.json", JSON.stringify({ packageSurface: {}, compatibilityPolicies: { preview: "No compatibility promise." } }));
    const body = renderGeneratedRegion("versioning", fixture.repository)!;
    expect(body).toContain("| `@openlup/outbox` | packageRelease | none | not declared |");
    expect(body).toContain("| `@openlup/outbox` | compatibilityPolicies | preview | No compatibility promise. |");
  });

  it("selects exact package source words and excludes scanner-counted provider key names", () => {
    const fixture = referenceFixture();
    const vendor = ["SUPA", "BASE"].join("");
    const names = ["Z_KEY", "APP_BASE_URL", "UNREAD", `BLOB_${vendor}_BUCKET`, "ALMOST", "README_ONLY"];
    fixture.write("config/environment-variables.json", JSON.stringify({ variables: names.map((name) => ({ name, owner: "platform", category: "server-runtime", requiredIn: [], secret: false })) }));
    fixture.write("packages/outbox/src/config.ts", `Z_KEY APP_BASE_URL ${names[3]} ALMOST_LONGER`);
    fixture.write("packages/outbox/README.md", "README_ONLY");
    const body = renderGeneratedRegion("configuration-keys", fixture.repository)!;
    expect(body).toContain("| `APP_BASE_URL` | platform | server-runtime | none | no |\n| `Z_KEY` | platform | server-runtime | none | no |");
    for (const name of names.slice(2)) expect(body).not.toContain(`\`${name}\``);
    expect(body).toContain("1 package-read keys omitted because their names are provider-specific.");
    expect(body).toContain(repositoryLink("config/environment-variables.json"));
    expect(body).toContain(repositoryLink("packages/platform/api/"));
    expect(providerSpecificKeys(fixture.repository, names)).toEqual(new Set([names[3]]));
  });

  it.each(refusalTypeSuffixes)("selects the suffix %s and ignores nonexported aliases and suffix misses", (suffix) => {
    const fixture = referenceFixture();
    fixture.report("core", "selection", `export type Selected${suffix} = "selected";\ntype Hidden${suffix} = "hidden";\nexport type Wrong${suffix}Extra = "wrong";`);
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    expect(body).toContain(`\`Selected${suffix}\``);
    expect(body).toContain("`selected`");
    expect(body).not.toContain("`hidden`");
    expect(body).not.toContain("`wrong`");
  });

  it("resolves both typeof tuple syntaxes across report fences and drops null", () => {
    const fixture = referenceFixture();
    fixture.report("core", "tuple", 'export type TupleCode = (typeof VALUES)[number];\nexport type OtherCode = typeof VALUES[number];\nexport type NullableRefusal = ("z" | ("a" | null));');
    const path = "packages/core/api/tuple.api.md";
    fixture.write(path, `${readFileSync(join(fixture.repository, path), "utf8")}\n\`\`\`ts\nexport declare const VALUES: readonly ["z", "a", "a"];\n\`\`\`\n`);
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    for (const name of ["TupleCode", "OtherCode", "NullableRefusal"]) expect(body).toMatch(new RegExp(`\\x60${name}\\x60[^\\n]+\\x60a\\x60, \\x60z\\x60`));
    expect(body).not.toContain("`null`");
    expect(listOpenRefusalTypes(fixture.repository)).toEqual([]);
  });

  it("keeps multiline, escaped and punctuation-bearing string literals reachable in Markdown tables", () => {
    const fixture = referenceFixture();
    const codes = ["", "a|b", "tick`value", "line\nvalue", "quote\"value"];
    fixture.report("core", "punctuation", `export type LiteralCode =\n ${codes.map((code) => JSON.stringify(code)).join(" |\n ")} | null;`);
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    const violations: string[] = [];
    assertRefusalCodeReachability(body, fixture.repository, violations);
    expect(violations).toEqual([]);
    expect(body).toContain("<code>a&#124;b</code>");
    expect(body).toContain("<code>tick&#96;value</code>");
    expect(body).toContain("<code>line&#10;value</code>");
    expect(body).toContain("<code></code>");
  });

  it("leaves tuple element unions open and resolves constants the report declares without exporting", () => {
    const fixture = referenceFixture();
    fixture.report("core", "tuple-open", 'export declare const UNION: readonly ["a" | "b"];\nexport type UnionCode = typeof UNION[number];\ndeclare const PRIVATE: readonly ["private_a", "private_b"];\nexport type PrivateCode = typeof PRIVATE[number];');
    expect(listOpenRefusalTypes(fixture.repository).map(({ typeName }) => typeName)).toEqual(["UnionCode"]);
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    expect(body).toContain("`PrivateCode`");
    expect(body).toContain("`private_a`, `private_b`");
    const violations: string[] = [];
    assertRefusalCodeReachability(body.replace("`private_b`", "`other`"), fixture.repository, violations);
    expect(violations.join("\n")).toContain("private_b");
  });

  it("lists open intersections, objects, references, nonliteral tuples and missing constants with reasons", () => {
    const fixture = referenceFixture();
    fixture.report("core", "open", [
      'export type StringCode = "known" | (string & {});',
      'export type ObjectRefusal = { code: "inside_object" };',
      'export type AliasCode = OtherType;',
      'export type MissingCode = typeof MISSING[number];',
      'export declare const VALUES: readonly ["known", string];',
      'export type DynamicCode = (typeof VALUES)[number];',
    ].join("\n"));
    const open = listOpenRefusalTypes(fixture.repository);
    expect(open.map(({ typeName, reason }) => [typeName, reason])).toEqual([
      ["AliasCode", "reference to another type"], ["DynamicCode", "unresolved string-literal tuple VALUES"],
      ["MissingCode", "unresolved string-literal tuple MISSING"], ["ObjectRefusal", "object type"],
      ["StringCode", "intersection type permits values beyond string literals"],
    ]);
    const body = renderGeneratedRegion("refusal-codes-open", fixture.repository)!;
    for (const type of open) expect(body).toContain(`| \`@openlup/${type.packageName}\` | \`${type.typeName}\` | [open.api.md](${repositoryLink(type.report)}) | ${type.reason} |`);
    const closed = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    expect(closed).not.toContain("inside_object");
    expect(closed).not.toContain("StringCode");
  });

  it("deduplicates identical type/code pairs within a package and retains every report and differing definition", () => {
    const fixture = referenceFixture();
    fixture.report("core", "different", 'export type ParcelRefusal = "different";');
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    const rows = body.split("\n").filter((line) => line.startsWith("| `@openlup/core` | `ParcelRefusal`"));
    expect(rows).toHaveLength(2);
    const shared = rows.find((row) => row.includes("`absent`"))!;
    expect(shared).toContain(repositoryLink("packages/core/api/root.api.md"));
    expect(shared).toContain(repositoryLink("packages/core/api/unexpected.api.md"));
    expect(shared).toContain("[`.`]");
    expect(shared).toContain("[`./nested/a`]");
    expect(body).toContain("| `@openlup/platform` | `openlup` |");
    expect(body).toContain("`OPENLUP_E_CLI_FAILURE`, `OPENLUP_E_CLI_INPUT`");
    expect(body).not.toContain("OPENLUP_E_APP_UNKNOWN");
  });

  it("independently refuses a renderer missing reachable codes, including CLI codes", () => {
    const fixture = referenceFixture();
    const body = renderGeneratedRegion("refusal-codes", fixture.repository)!;
    const valid: string[] = [];
    assertRefusalCodeReachability(body, fixture.repository, valid);
    expect(valid).toEqual([]);
    const violations: string[] = [];
    assertRefusalCodeReachability(body.replaceAll("`absent`", "`absent_suffix`").replaceAll("`OPENLUP_E_CLI_INPUT`", ""), fixture.repository, violations);
    expect(violations).toEqual(["refusal-codes: refusal-codes is missing reachable codes: OPENLUP_E_CLI_INPUT, absent"]);
    const stale: string[] = [];
    syncGeneratedRegions(generatedRegion("refusal-codes", ""), "fixture", fixture.repository, false, stale);
    expect(stale.some((violation) => violation.includes("missing reachable codes"))).toBe(true);
  });

  it("refuses a selected type disappearing until its region is regenerated", () => {
    const fixture = referenceFixture();
    fixture.report("core", "removed", 'export type RemovedRefusal = "removed_code";');
    const before = generatedRegion("refusal-codes", renderGeneratedRegion("refusal-codes", fixture.repository)!);
    fixture.report("core", "removed", "export type NoLongerSelected = string;");
    const violations: string[] = [];
    syncGeneratedRegions(before, "fixture", fixture.repository, false, violations);
    expect(violations).toContain("fixture: generated region refusal-codes is stale; run docs:check -- --write");
    const repaired: string[] = [];
    expect(syncGeneratedRegions(before, "fixture", fixture.repository, true, repaired)).not.toContain("RemovedRefusal");
    expect(repaired).toEqual([]);
  });

  it.each(["exports:ui", "sql:core", "cli:unknown", "refusal-code", "versioning:core"])("refuses unknown region %s", (name) => {
    const { repository } = referenceFixture();
    const violations: string[] = [];
    syncGeneratedRegions(generatedRegion(name, ""), "fixture", repository, false, violations);
    expect(violations).toEqual([`fixture: unknown generated region ${name}`]);
  });

  const repositoryRoot = resolve(packageRoot, "../..");
  // These parse every published API report; coverage instrumentation makes that slow on hosted runners.
  const realRepositoryTimeout = 120_000;
  it.each([...referenceRegions, "refusal-codes-managed-sql"])("renders %s against the real repository without throwing", (name) => {
    const body = renderGeneratedRegion(name, repositoryRoot)!;
    expect(body).toBeTypeOf("string");
    expect(body.endsWith("\n")).toBe(true);
    const fixture = name === "refusal-codes" ? guideFixture("# Guide\n\n[Codes](reference/refusal-codes.md)\n[Recipes](how-to/extend/catalogue-extension.md)\n", {
      "reference/refusal-codes.md": `# Codes\n\n${generatedRegion(name, body)}`,
      "how-to/extend/catalogue-extension.md": readFileSync(join(repositoryRoot, "packages/core/docs/guide/how-to/extend/catalogue-extension.md"), "utf8").split("\n").filter(line => /^##? /.test(line)).join("\n") + "\n",
    }) : guideFixture(`# Guide\n\n${generatedRegion(name, body)}`);
    const version = JSON.parse(readFileSync(join(repositoryRoot, "packages/core/package.json"), "utf8")).version;
    writeFileSync(join(fixture.core, "package.json"), JSON.stringify({ version }));
    const violations: string[] = [];
    assertGuideContract(fixture.core, repositoryRoot, false, violations);
    expect(violations).toEqual([]);
  }, realRepositoryTimeout);

  it("omits provider-specific package-read configuration keys in the real repository", () => {
    const body = renderGeneratedRegion("configuration-keys", repositoryRoot)!;
    const names = [...body.matchAll(/^\| `([^`]+)`/gm)].map((match) => match[1]);
    expect(providerSpecificKeys(repositoryRoot, names).size).toBe(0);
    expect(Number(/(\d+) package-read keys omitted/.exec(body)?.[1])).toBeGreaterThan(0);
  }, realRepositoryTimeout);

  it.each(["exports", "maturity"])("renders real %s subpaths without scanner-counted vocabulary", (kind) => {
    for (const pkg of ["core", "outbox", "platform"]) {
      const body = renderGeneratedRegion(`${kind}:${pkg}`, repositoryRoot)!;
      expect(providerSpecificKeys(repositoryRoot, [body]).size).toBe(0);
      if (pkg === "platform") expect(body).toMatch(/[1-9]\d* subpaths omitted because their names are provider-specific/);
    }
  }, realRepositoryTimeout);

  it("lists every managed SQL code and refuses a code without a text or a text without a code", () => {
    const codes = readManagedSqlRefusals(repositoryRoot);
    expect(codes).toContain("invalid_pause_request_clock");
    expect(codes).toContain("invalid_pause_resume_window");
    const rows = renderGeneratedRegion("refusal-codes-managed-sql", repositoryRoot)!.trimEnd().split("\n").slice(2);
    expect(rows.map((row) => /^\| `customer_self_service_([a-z0-9_]+)` \| [^|]+ \| [^|]+ \|$/.exec(row)?.[1])).toEqual(codes);
    expect(() => renderManagedSqlRefusals([...codes, "new_code"])).toThrow("missing [new_code]");
    expect(() => renderManagedSqlRefusals(codes.slice(1))).toThrow(`unused [${codes[0]}]`);
  });

  it("reads a managed SQL code from the message, an argument or USING MESSAGE", () => {
    const root = mkdtempSync(join(tmpdir(), "core-managed-refusals-"));
    roots.push(root);
    mkdirSync(join(root, "supabase/migrations"), { recursive: true });
    writeFileSync(join(root, "supabase/migrations/1.sql"), [
      "RAISE EXCEPTION 'customer_self_service_plain';",
      "RAISE EXCEPTION 'customer_self_service_with_text: %', v_value;",
      "RAISE EXCEPTION USING ERRCODE = '22023',\n  MESSAGE = 'customer_self_service_message';",
      "RAISE EXCEPTION '%', 'customer_self_service_argument';",
      "PERFORM public.log('customer_self_service_delegate');",
    ].join("\n"));
    expect(readManagedSqlRefusals(root)).toEqual(["argument", "message", "plain", "with_text"]);
  });

  it("shows exactly the real open inventory and every reachable closed code", () => {
    const open = listOpenRefusalTypes(repositoryRoot);
    const body = renderGeneratedRegion("refusal-codes-open", repositoryRoot)!;
    const rows = body.split("\n").slice(2).filter(Boolean);
    expect(rows).toHaveLength(open.length);
    for (const [index, type] of open.entries()) {
      expect(rows[index]).toContain(`| \`@openlup/${type.packageName}\` | \`${type.typeName}\` |`);
      expect(rows[index]).toContain(type.report);
      expect(rows[index]).toContain(type.reason);
    }
    const violations: string[] = [];
    assertRefusalCodeReachability(renderGeneratedRegion("refusal-codes", repositoryRoot)!, repositoryRoot, violations);
    expect(violations).toEqual([]);
    expect(open.map(({ typeName }) => typeName)).not.toContain("PrivacyRefusalCode");
    expect(open).not.toContainEqual(expect.objectContaining({
      typeName: "Code", report: "packages/platform/api/pricing.api.md",
    }));
  }, realRepositoryTimeout);
});

const symbolHeader = "| Export | Symbol | Maturity | Deprecated |\n| --- | --- | --- | --- |\n";
const noSymbol = "No symbol of this package differs from its subpath's maturity or is deprecated.\n";

/** An API report in the format `api:update` writes: one `## dist/…` section per declaration file. */
const apiReport = (sections: Record<string, string>) => [
  "# ./feature API declaration snapshot", "", "Maturity: **stable**.", "", "Policy text.", "",
  "Generated by `npm run api:update`. Every change requires explicit review.",
  ...Object.entries(sections).map(([path, source]) => `## ${path}\n\n\`\`\`ts\n${source.trimEnd()}\n\`\`\``), "",
].join("\n");

/** Writes surfaces of `pkg` with their reports; every other package keeps its stock fixture. */
function symbolFixture(surfaces: Record<string, { maturity: string; sections: Record<string, string> }>, pkg = "core") {
  const fixture = referenceFixture();
  const packageSurface = Object.fromEntries(Object.entries(surfaces).map(([subpath, { maturity }]) => {
    const name = subpath === "." ? "index" : subpath.slice(2).replaceAll("/", "-");
    return [subpath, { role: "kernel", maturity, entrypoint: `dist/${name}/index.d.ts`, snapshot: `api/${name}.api.md` }];
  }));
  fixture.write(`packages/${pkg}/release-gates.json`, JSON.stringify({ packageSurface }));
  for (const [subpath, { sections }] of Object.entries(surfaces)) {
    fixture.write(`packages/${pkg}/${packageSurface[subpath]!.snapshot}`, apiReport(sections));
  }
  return { ...fixture, render: (name = pkg) => renderGeneratedRegion(`maturity-symbols:${name}`, fixture.repository)! };
}
const dist = (name: string, file = "index") => `dist/${name}/${file}.d.ts`;

describe("generated symbol maturity regions", { timeout: 60_000 }, () => {
  const mixed = {
    "./feature": { maturity: "stable", sections: {
      [dist("feature")]: 'export * from "./impl.js";',
      [dist("feature", "impl")]: "/** @experimental */\nexport declare const Tagged: number;\n/** @deprecated */\nexport declare const Retired: number;\nexport declare const Plain: number;",
    } },
    "./lab": { maturity: "experimental", sections: {
      [dist("lab")]: "/** @experimental */\nexport declare const LabTagged: number;\n/**\n * @experimental\n * @deprecated\n */\nexport declare const LabRetired: number;\nexport declare const LabPlain: number;",
    } },
  };

  it("lists a symbol whose tag differs from its subpath and nothing for a uniform subpath", () => {
    const fixture = symbolFixture(mixed);
    const body = fixture.render();
    expect(body).toBe(`${symbolHeader}| \`./feature\` | \`Retired\` | stable | yes |\n| \`./feature\` | \`Tagged\` | experimental | no |\n| \`./lab\` | \`LabRetired\` | experimental | yes |\n`);
    expect(renderGeneratedRegion("maturity-symbols:core", fixture.repository)).toBe(body);
    const clean: string[] = [];
    expect(syncGeneratedRegions(generatedRegion("maturity-symbols:core", body), "fixture", fixture.repository, false, clean)).toBe(generatedRegion("maturity-symbols:core", body));
    expect(clean).toEqual([]);
    // Control: one row deleted makes the region stale.
    const stale: string[] = [];
    syncGeneratedRegions(generatedRegion("maturity-symbols:core", body.replace(/^\| `.\/feature` \| `Tagged`.*\n/m, "")), "fixture", fixture.repository, false, stale);
    expect(stale).toEqual(["fixture: generated region maturity-symbols:core is stale; run docs:check -- --write"]);
    const repaired: string[] = [];
    expect(syncGeneratedRegions(generatedRegion("maturity-symbols:core", "old\n"), "fixture", fixture.repository, true, repaired)).toBe(generatedRegion("maturity-symbols:core", body));
    expect(repaired).toEqual([]);
  });

  it("drops a row when its tag is removed from the declaration, and says so when nothing differs", () => {
    const fixture = symbolFixture(mixed);
    const path = "packages/core/api/feature.api.md";
    const report = readFileSync(join(fixture.repository, path), "utf8");
    fixture.write(path, report.replace("/** @experimental */\nexport declare const Tagged", "/** @beta */\nexport declare const Tagged"));
    expect(fixture.render()).not.toContain("`Tagged`");
    fixture.write(path, report.replace("/** @experimental */\nexport declare const Tagged", "export declare const Tagged").replace("/** @deprecated */\n", ""));
    const body = fixture.render();
    expect(body).not.toContain("./feature");
    expect(body).toContain("`LabRetired`");
    const single = symbolFixture({ "./feature": mixed["./feature"] });
    single.write(path, report.replace("@experimental", "@beta").replace("@deprecated", "@beta"));
    expect(single.render()).toBe(noSymbol);
  });

  it("reads tags through star and named re-exports and ignores member and code-span tags", () => {
    const fixture = symbolFixture({ "./feature": { maturity: "stable", sections: {
      [dist("feature")]: 'export * from "./star.js";\nexport { Named, orig as Alias } from "./named.js";\nexport type { TypeOnly } from "./named.js";',
      [dist("feature", "star")]: "/** @experimental */\nexport declare const FromStar: number;\nexport interface Host {\n    /** @experimental */\n    member: number;\n}\n/** Use `@experimental` with care. */\nexport declare const SpanOnly: number;\nexport declare const Unlisted: number;",
      [dist("feature", "named")]: "/** @beta @experimental */ export declare const Named: number;\n/** @deprecated */\nexport declare const orig: number;\n/** @experimental */\nexport type TypeOnly = string;",
    } } });
    expect(fixture.render()).toBe(`${symbolHeader}| \`./feature\` | \`Alias\` | stable | yes |\n| \`./feature\` | \`FromStar\` | experimental | no |\n| \`./feature\` | \`Named\` | experimental | no |\n| \`./feature\` | \`TypeOnly\` | experimental | no |\n`);
  });

  it("applies a statement's tag to the names it exports, unless the declaration carries its own", () => {
    const fixture = symbolFixture({ "./feature": { maturity: "stable", sections: {
      [dist("feature")]: [
        "/** @deprecated Use Fresh. */", 'export { Old, Older as Oldest } from "./impl.js";',
        "/** @experimental */", 'export * from "./star.js";',
        'export { Own } from "./own.js";',
        "/** @deprecated */", 'export * as Space from "./star.js";',
        "/** @deprecated */", 'export { Override } from "./own.js";',
        "/** @experimental */", 'export type { Typed } from "./impl.js";',
      ].join("\n"),
      [dist("feature", "impl")]: "export declare const Old: number;\nexport declare const Older: number;\nexport type Typed = string;",
      [dist("feature", "star")]: "export declare const FromStar: number;",
      [dist("feature", "own")]: "export declare const Own: number;\n/** @experimental */\nexport declare const Override: number;",
    } } });
    expect(fixture.render()).toBe(`${symbolHeader}| \`./feature\` | \`FromStar\` | experimental | no |\n| \`./feature\` | \`Old\` | stable | yes |\n| \`./feature\` | \`Oldest\` | stable | yes |\n| \`./feature\` | \`Override\` | experimental | no |\n| \`./feature\` | \`Space\` | stable | yes |\n| \`./feature\` | \`Typed\` | experimental | no |\n`);
  });

  it("sorts rows by code point, not by locale", () => {
    const source = ["Zed", "alpha", "_under", "$dollar", "Ärger"].map((name) => `/** @experimental */\nexport declare const ${name}: number;`).join("\n");
    const fixture = symbolFixture({
      "./a": { maturity: "stable", sections: { [dist("a")]: source } },
      "./B": { maturity: "stable", sections: { [dist("B")]: source } },
    });
    const symbols = [...fixture.render().matchAll(/^\| `(\.\/[aB])` \| `([^`]+)`/gm)].map((match) => `${match[1]} ${match[2]}`);
    const names = ["$dollar", "Zed", "_under", "alpha", "Ärger"];
    expect(symbols).toEqual([...names.map((name) => `./B ${name}`), ...names.map((name) => `./a ${name}`)]);
  });

  it("omits provider-named symbols and subpaths and counts the symbols", () => {
    const vendor = ["Str", "ipe"].join("");
    const fixture = symbolFixture({
      "./feature": { maturity: "stable", sections: { [dist("feature")]: `/** @experimental */\nexport declare const ${vendor}: number;\n/** @experimental */\nexport declare const Neutral: number;` } },
      [`./${vendor.toLowerCase()}`]: { maturity: "stable", sections: { [dist(vendor.toLowerCase())]: "/** @experimental */\nexport declare const Hidden: number;" } },
    });
    const body = fixture.render();
    expect(body).not.toContain(vendor);
    expect(body).not.toContain("Hidden");
    expect(body).toContain("| `./feature` | `Neutral` | experimental | no |");
    expect(body).toContain("1 symbols omitted because their names are provider-specific.");
    expect(providerSpecificKeys(fixture.repository, [body]).size).toBe(0);
  });

  it("skips and counts a symbol re-exported from another package instead of throwing", () => {
    const fixture = symbolFixture({ "./feature": { maturity: "stable", sections: {
      [dist("feature")]: 'export { External, Other as Renamed } from "@openlup/core/pricing";\nexport { Gone } from "./gone.js";\nexport * from "./impl.js";',
      [dist("feature", "impl")]: "/** @experimental */\nexport declare const Tagged: number;",
    } } }, "platform");
    const body = fixture.render();
    expect(body).toContain("| `./feature` | `Tagged` | experimental | no |");
    expect(body).toContain("3 symbols are not listed because their declarations are not in this package's API reports.");
    expect(body).not.toContain("External");
  });

  it.each([
    ["has no snapshot", (gate: Record<string, unknown>) => { delete gate.snapshot; }, /packages\/core\/release-gates\.json: surface \.\/feature declares no snapshot or no entrypoint/],
    ["has no entrypoint", (gate: Record<string, unknown>) => { delete gate.entrypoint; }, /packages\/core\/release-gates\.json: surface \.\/feature declares no snapshot or no entrypoint/],
    ["points at a missing report", (gate: Record<string, unknown>) => { gate.snapshot = "api/missing.api.md"; }, /packages\/core\/api\/missing\.api\.md: missing API report for \.\/feature; run npm run api:update/],
    ["names an entry the report has no section for", (gate: Record<string, unknown>) => { gate.entrypoint = "dist/elsewhere/index.d.ts"; }, /packages\/core\/api\/feature\.api\.md: no section for dist\/elsewhere\/index\.d\.ts; run npm run api:update/],
  ])("refuses a surface that %s", (_label, change, message) => {
    const fixture = symbolFixture({ "./feature": mixed["./feature"] });
    const path = join(fixture.repository, "packages/core/release-gates.json");
    const gates = JSON.parse(readFileSync(path, "utf8"));
    change(gates.packageSurface["./feature"]);
    fixture.write("packages/core/release-gates.json", JSON.stringify(gates));
    expect(() => fixture.render()).toThrow(message);
    expect(() => renderGeneratedRegion("maturity-symbols:core", fixture.repository)).toThrow(message);
  });

  it("states that no symbol differs when a package has none", () => {
    const fixture = symbolFixture({ "./feature": { maturity: "stable", sections: { [dist("feature")]: "export declare const Plain: number;" } } }, "outbox");
    expect(fixture.render()).toBe(noSymbol);
  });

  it("refuses an unknown package", () => {
    expect(renderGeneratedRegion("maturity-symbols:ui", referenceFixture().repository)).toBeUndefined();
  });
});

describe("symbol maturity regions against the real repository", { timeout: 180_000 }, () => {
  const real = resolve(packageRoot, "../..");
  const gatesOf = (pkg: string) => JSON.parse(readFileSync(join(real, "packages", pkg, "release-gates.json"), "utf8")).packageSurface as Record<string, { maturity: string; entrypoint: string; snapshot: string }>;
  const sectionOf = (pkg: string, subpath: string, file: string) => {
    const report = readFileSync(join(real, "packages", pkg, gatesOf(pkg)[subpath]!.snapshot), "utf8");
    return report.split(/^## /m).find((section) => section.startsWith(`${file}\n`)) ?? "";
  };
  const symbolsOf = (pkg: string, subpath: string) => {
    const gates = gatesOf(pkg);
    const files = new Map<string, string>();
    for (const section of readFileSync(join(real, "packages", pkg, gates[subpath]!.snapshot), "utf8").split(/^## (?=dist\/)/m).slice(1)) {
      const file = section.slice(0, section.indexOf("\n"));
      files.set(file, section.slice(section.indexOf("```ts\n") + 6, section.lastIndexOf("\n```")));
    }
    return declaredSymbolMaturities(files, gates[subpath]!.entrypoint, gates[subpath]!.maturity).symbols;
  };

  it("keeps stable platform reads separate from experimental operations and test support", () => {
    const check = (path: string, stable: string[], experimental: string[] = []) => {
      const symbols = symbolsOf("platform", path);
      for (const name of stable) expect(symbols.get(name)?.maturity, path + " " + name).toBe("stable");
      for (const name of experimental) expect(symbols.get(name)?.maturity, path + " " + name).toBe("experimental");
    };
    check("./account-support/read-contracts", [
      "CLIENTS_PORTABLE_CONTRACT_VERSION", "SUPPORT_CUSTOMER_360_CONTRACT_VERSION",
      "adminClientsPortableLifecycleStageSchema", "adminClientsPortableSubjectSchema", "AdminClientsPortableSubject",
      "adminClientsPortableSearchRequestSchema", "AdminClientsPortableSearchRequest",
      "adminClientsPortableSearchResponseSchema", "AdminClientsPortableSearchResponse",
      "idSchema", "datetimeSchema", "nullableDatetimeSchema", "statusSchema",
      ...["LifecycleStage", "LookupRequest", "Subject", "ContactHealth", "Address", "SearchResponse", "SnapshotResponse"]
        .flatMap(name => ["customer360" + name + "Schema", "Customer360" + name]),
      ...["Order", "Subscription", "PaymentTruth", "DunningCase", "Recovery", "AuditEvent"]
        .map(name => "customer360" + name + "Schema"),
    ], [
      "ClientsPortableAdminReadPort",
      ...["SummaryRequest", "SummaryResponse", "DetailRequest", "DetailResponse"]
        .flatMap(name => ["adminClientsPortable" + name + "Schema", "AdminClientsPortable" + name]),
    ]);
    const projection = ["StockWaitReadState", "StockWaitReadNotice", "StockWaitReadProjection"];
    const admin = ["StockWaitAdminPage", "StockWaitOperatorSummary"];
    check("./subscriptions/contracts", projection, admin);
    check("./subscriptions", [...projection, "stockWaitHealth"], [...admin, "createPostgresStockWaitReads", "stockWaitTimeline"]);
    check("./pricing", ["createCommerceOfferPricingCache", "CommerceOfferPricingCache", "acquisitionProjectionFreshness"]);
    check("./storefront", ["decidePendingResume", "PendingResumeDecision"]);
    check("./communications", ["verifyStandardWebhookSignature", "StandardWebhookHeaders", "runCommunicationsAdapterConformance"]);
    expect(symbolsOf("platform", "./communications/testing").get("runCommunicationsAdapterConformance")?.maturity).toBe("testing");
  });

  const rowsOf = (body: string) => [...body.matchAll(/^\| `([^`]+)` \| `([^`]+)` \| ([a-z-]+) \| (yes|no) \|$/gm)].map((match) => ({ subpath: match[1]!, symbol: match[2]!, maturity: match[3]!, deprecated: match[4] === "yes" }));
  // Declarations written in the entry file itself are certainly exported by the subpath.
  const entryTags = (pkg: string, subpath: string) => {
    const section = sectionOf(pkg, subpath, gatesOf(pkg)[subpath]!.entrypoint);
    return [...section.matchAll(/\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*export (?:declare )?(?:function|const|class|interface|type|enum|namespace) ([A-Za-z_$][\w$]*)/g)]
      .map((match) => ({ symbol: match[2]!, experimental: /(?:^|[\s*])@experimental(?![\w$-])/.test(match[1]!), deprecated: /(?:^|[\s*])@deprecated(?![\w$-])/.test(match[1]!) }))
      .filter((tag) => tag.experimental || tag.deprecated);
  };

  it.each(["core", "outbox", "platform"])("renders the symbol maturity region of %s from its reports", (pkg) => {
    const body = renderGeneratedRegion(`maturity-symbols:${pkg}`, real)!;
    expect(body).toBeTypeOf("string");
    const rows = rowsOf(body);
    const gates = gatesOf(pkg);
    // Every row differs from its subpath's maturity, or is deprecated, and its report mentions the tag.
    for (const row of rows) {
      expect(row.maturity !== gates[row.subpath]!.maturity || row.deprecated, `${row.subpath} ${row.symbol}`).toBe(true);
      const report = readFileSync(join(real, "packages", pkg, gates[row.subpath]!.snapshot), "utf8");
      expect(report, `${row.subpath} ${row.symbol}`).toContain(row.deprecated ? "@deprecated" : "@experimental");
      expect(report).toContain(row.symbol);
    }
    if (rows.length === 0) expect(body.startsWith(noSymbol)).toBe(true);
    // A subpath whose reports carry neither tag has no row; a tagged symbol written in an entry file has one.
    const omittedSubpaths = providerSpecificKeys(real, Object.keys(gates));
    const tagsBySubpath = new Map(
      Object.keys(gates)
        .filter((subpath) => !omittedSubpaths.has(subpath))
        .map((subpath) => [subpath, entryTags(pkg, subpath)] as const),
    );
    const omittedSymbols = providerSpecificKeys(
      real,
      [...new Set([...tagsBySubpath.values()].flatMap((tags) => tags.map((tag) => tag.symbol)))],
    );
    for (const [subpath, contract] of Object.entries(gates)) {
      const report = readFileSync(join(real, "packages", pkg, contract.snapshot), "utf8");
      if (!/@(experimental|deprecated)\b/.test(report)) expect(rows.filter((row) => row.subpath === subpath)).toEqual([]);
      if (omittedSubpaths.has(subpath)) continue;
      for (const tag of tagsBySubpath.get(subpath) ?? []) {
        if (omittedSymbols.has(tag.symbol)) continue;
        const expected = tag.experimental ? "experimental" : contract.maturity;
        if (expected === contract.maturity && !tag.deprecated) continue;
        expect(rows, `${subpath} ${tag.symbol}`).toContainEqual({ subpath, symbol: tag.symbol, maturity: expected, deprecated: tag.deprecated });
      }
    }
    expect(providerSpecificKeys(real, [body]).size).toBe(0);
  });

  it("does not read a tagged statement's names as stable", () => {
    // Derived from the reports: any re-export statement in an entry file that carries a tag.
    const found: { pkg: string; subpath: string; names: string[]; tag: "experimental" | "deprecated" }[] = [];
    for (const pkg of ["core", "outbox", "platform"]) {
      for (const subpath of Object.keys(gatesOf(pkg))) {
        const section = sectionOf(pkg, subpath, gatesOf(pkg)[subpath]!.entrypoint);
        for (const match of section.matchAll(/\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*export (?:type )?\{([^}]*)\} from/g)) {
          const tag = /(?:^|[\s*])@deprecated(?![\w$-])/.test(match[1]!) ? "deprecated" : /(?:^|[\s*])@experimental(?![\w$-])/.test(match[1]!) ? "experimental" : undefined;
          const names = match[2]!.split(",").map((item) => item.trim().replace(/^type\s+/, "").split(/\s+as\s+/).at(-1)!).filter(Boolean);
          // Under an experimental subpath an experimental tag cannot differ from it.
          if (tag && names.length && !(tag === "experimental" && gatesOf(pkg)[subpath]!.maturity === "experimental")) found.push({ pkg, subpath, names, tag });
        }
      }
    }
    if (found.length === 0) return;
    for (const { pkg, subpath, names, tag } of found) {
      const gates = gatesOf(pkg);
      const symbols = symbolsOf(pkg, subpath);
      for (const name of names) {
        const read = symbols.get(name);
        if (read === undefined) continue; // declared in another package
        expect(read.maturity !== gates[subpath]!.maturity || read.deprecated, `${pkg} ${subpath} ${name} (${tag})`).toBe(true);
      }
    }
  });

  it("keeps the explanation once, as static prose on the page, and out of the generated regions", () => {
    const page = readFileSync(join(packageRoot, "docs/guide/reference/maturity.md"), "utf8");
    const sentence = "Every other symbol of a subpath has that subpath's maturity.";
    expect(page.split(sentence)).toHaveLength(2);
    for (const pkg of ["core", "outbox", "platform"]) {
      const region = new RegExp(`<!-- generated:maturity-symbols:${pkg} -->\\n([\\s\\S]*?)<!-- /generated:maturity-symbols:${pkg} -->`).exec(page);
      expect(region, pkg).not.toBeNull();
      expect(region![1]).not.toContain(sentence);
      expect(page.indexOf(`<!-- generated:maturity:${pkg} -->`)).toBeLessThan(page.indexOf(`<!-- generated:maturity-symbols:${pkg} -->`));
    }
  });
});

let cachedRealRefusalCodes: string | undefined;
function realRefusalCodes(repository: string): string {
  return (cachedRealRefusalCodes ??= renderGeneratedRegion("refusal-codes", repository)!);
}

it("catalogue_codes_link_existing_recipes", () => {
  const repository = resolve(packageRoot, "../..");
  const links = catalogueRecipeLinks(repository);
  const rendered = realRefusalCodes(repository);
  const issues: string[] = [];
  assertCatalogueRecipeReachability(rendered, repository, issues);
  expect(issues).toEqual([]);
  const [code, recipe] = [...links][0]!;
  assertCatalogueRecipeReachability(rendered.replaceAll(`[\`${code}\`](${recipe})`, "removed"), repository, issues);
  expect(issues).toContain(`catalogue code missing recipe link: ${code}`);
  const stale: string[] = [];
  assertCatalogueRecipeReachability(rendered + "[`unknown`](../how-to/extend/catalogue-extension.md#new-vertical)", repository, stale);
  expect(stale).toContain("catalogue recipe link has no matching owner code: `unknown`");
});

it("refusal_codes_page_contains_catalog_publication_tax_class_unavailable_with_fix", () => {
  const repository = resolve(packageRoot, "../..");
  const read = (path: string) => readFileSync(join(repository, path), "utf8");
  const rendered = realRefusalCodes(repository);
  const publication = read("packages/platform/src/catalog/publicationError.ts");
  const rows = rendered.split("\n");
  for (const [code, expectedCause] of [
    ["catalog_publication_tax_class_unavailable"],
    ["catalog_publication_gtin_conflict",
      "This GTIN is already assigned in the store, either to another SKU or to this SKU under a different issuer."],
  ] as const) {
    const owner = publication.split("\n").find(line => line.startsWith(`  ${code}: [`))!;
    const [reason, fix, cause] = JSON.parse(owner.slice(owner.indexOf("["), -1));
    if (expectedCause !== undefined) expect(cause, code).toBe(expectedCause);
    const row = rows.find(line => line.startsWith(`| \`${code}\` |`));
    expect(row).toBe(`| \`${code}\` | \`${reason}\` | ${expectedCause ?? cause} | ${fix} |`);
  }
  const price = rows.find(line => line.startsWith("| `catalog_publication_sku_price_not_ready` |"))!;
  expect(price).toContain("| `publication_sku_price_not_ready` | **Gross publication.** The SKU fails the effective price list's readiness checks.");
  expect(price).toContain("| **Gross publication.** Set a positive gross base price and check the subscription price for this SKU in the effective price list.");
  expect(price).toContain("**Exclusive activation readiness.** Set a positive net base price at minimum quantity 1 in the effective price list.");
  const violations: string[] = [];
  assertCatalogueRecipeReachability(rendered, repository, violations);
  expect(violations).toEqual([]);

  const owner = read("packages/platform/src/catalog/releaseDraftBuilder.ts")
    .match(/const releaseDraftRefusal = \{\n([\s\S]+?)\n\} as const/u)![1]!;
  const literal = (pattern: RegExp): string => JSON.parse(owner.match(pattern)![1]!);
  const code = literal(/code: ("[^"]+"),/u);
  expect(code).toBe("release_draft_invalid");
  expect(rendered.match(/`release_draft_invalid`/gu)).toHaveLength(1);
  const builder = rendered.split("### `release_draft_invalid`\n")[1]!;
  expect(builder).toContain("**Cause** " + literal(/cause: ("[^"]+"),/u));
  expect(builder).toContain("**Fix** " + literal(/shape: \{ fix: ("[^"]+") \},/u));
  const pairs = [...owner.matchAll(/when: ("(?:[^"\\]|\\.)+"), fix: ("(?:[^"\\]|\\.)+")/gu)];
  expect(pairs).toHaveLength(17);
  expect(builder.split("\n").filter(line => line.startsWith("| ")).slice(2))
    .toEqual(pairs.map(([, when, remedy]) => `| ${JSON.parse(when!)} | ${JSON.parse(remedy!)} |`));

  expect(builder).toContain("| A generated schemaId or sourceRef exceeds 240 characters and the refusal points to namespace, or a generated documentRef exceeds 240 characters and the refusal points to slug. | Shorten namespace or slug until every generated document reference is at most 240 characters. |");
  expect(builder).toContain("| The refusal points to skus.N.identifiers and the SKU has no unit GS1 GTIN after its supplied identifier records pass validation. | Add a valid unit GS1 GTIN for this SKU. If the product has no GS1 barcode, mint one with catalogInternalGtin using an unused store-local sequence. |");
  expect(builder).toContain("| The refusal points to skus.N.identifiers.M.value and the named GS1 identifier has a supported plain JSON string value that fails GTIN format or checksum validation. | Enter a valid GTIN for this identifier. |");

  const usage = renderGeneratedRegion("cli:openlup", repository)!;
  expect(usage).toContain("openlup catalogue schema [--json]\n");
  for (const page of ["refusal-codes", "cli"]) {
    syncGeneratedRegions(read(`packages/core/docs/guide/reference/${page}.md`), page, repository, false, violations);
  }
  expect(violations).toEqual([]);
});

it("ignores links and indexed calls inside fenced code blocks in publishable README checks while still catching prose relative links", () => {
  const fencedOnly = [
    "# @openlup/core",
    "",
    "```ts",
    "const out = handlers[kind](event);",
    "```",
    "",
    "```md",
    "[Guide](docs/guide.md)",
    "```",
    "",
    "```html",
    "<a href=\"checkout.html\">Pay</a>",
    "```",
    "",
  ].join("\n");
  const cleanViolations: string[] = [];
  assertPublishableReadmeContent("README.md", fencedOnly, cleanViolations);
  expect(cleanViolations).toEqual([]);

  const withProseLink = `${fencedOnly}\nRead [Guide](docs/guide.md) outside fences.\n`;
  const proseViolations: string[] = [];
  assertPublishableReadmeContent("README.md", withProseLink, proseViolations);
  expect(proseViolations).toEqual([
    "README.md: bare relative link docs/guide.md breaks on npmjs.com; use a tag-pinned GitHub URL or in-page #anchor",
  ]);
});

describe("required-starter line", () => {
  const line = (version: string) => `Requires starter ${version} or later; check \`.starter-origin.json\`.`;
  const page = (body: string) => `# Page\n\n${body}\n`;
  const fence = (body: string) => `\`\`\`text\n${body}\n\`\`\``;
  const recheck = "Recheck: npm run docs:check -w packages/core";
  // Starter history: 1.3.0 adds owned/settings-host.ts, 1.4.0 adds shared/storefront-bindings.ts, and
  // owned/storefront-proof.json is in no committed snapshot. owned/catalogue.json left after 1.1.0.
  const snapshotOwnership: Record<string, { owned: string[]; managed: string[] }> = {
    "1.1.0": { owned: ["owned/brand.ts", "owned/catalogue.json"], managed: ["host/server.ts"] },
    "1.3.0": { owned: ["owned/brand.ts", "owned/settings-host.ts"], managed: ["host/server.ts"] },
    "1.4.0": { owned: ["owned/brand.ts", "owned/settings-host.ts"], managed: ["host/server.ts", "shared/storefront-bindings.ts"] },
    "1.5.0": { owned: ["owned/brand.ts", "owned/settings-host.ts", "owned/storefront-proof.json"], managed: ["host/server.ts", "shared/storefront-bindings.ts"] },
  };

  function plantSnapshot(root: string, version: string, like = version): void {
    const directory = join(root, `examples/neutral-store/release-inputs/openlup-core-v${version}`);
    mkdirSync(directory, { recursive: true });
    const ownership = JSON.stringify({ ...snapshotOwnership[like], generated: [] });
    writeFileSync(join(directory, "snapshot.json"), JSON.stringify({ version, files: { "ownership.json": ownership } }));
  }

  function starterRoot({ snapshots = ["1.1.0", "1.3.0", "1.4.0"], current = true } = {}): string {
    const root = mkdtempSync(join(tmpdir(), "core-required-starter-"));
    roots.push(root);
    mkdirSync(join(root, "packages/core"), { recursive: true });
    writeFileSync(join(root, "packages/core/package.json"), JSON.stringify({ version: "1.4.0" }));
    mkdirSync(join(root, "examples/neutral-store"), { recursive: true });
    if (current) writeFileSync(join(root, "examples/neutral-store/ownership.json"), JSON.stringify({
      owned: ["owned/brand.ts", "owned/settings-host.ts", "owned/storefront-proof.json"],
      managed: ["host/server.ts", "shared/storefront-bindings.ts"],
      providerQualification: { managed: ["host/provider-transport.ts"] },
      generated: [],
    }));
    for (const version of snapshots) plantSnapshot(root, version);
    return root;
  }

  function verdict(source: string, { root = starterRoot(), label = "docs/guide/how-to/page.md", fragmentPath }: { root?: string; label?: string; fragmentPath?: string } = {}): string[] {
    const violations: string[] = [];
    assertRequiredStarter({ label, source, repositoryRoot: root, fragmentPath }, violations);
    return violations;
  }

  // T1: guide page x content -> verdict. Each row names its witness.
  it.each([
    { row: "1 upgrade page (R14)", label: "docs/guide/upgrade/README.md", source: page("Edit `owned/settings-host.ts`."), fails: [] },
    { row: "1 fragment (R15)", fragmentPath: "packages/core/changes/x.md", source: "- Edit `owned/settings-host.ts`.\n", fails: [] },
    { row: "2 no starter path", source: page("Plain prose."), fails: [] },
    { row: "2 no starter path, one line", source: page(`${line("1.3.0")}\n\nPlain prose.`), fails: [] },
    { row: "3 only 1.1.0 paths (R7)", source: page("Edit `owned/brand.ts` and `host/server.ts`."), fails: [] },
    { row: "4 missing line (R1)", source: page("Edit `owned/settings-host.ts`."), fails: ["owned/settings-host.ts", "add the line", line("1.3.0")] },
    { row: "5 correct line (R2)", source: page(`${line("1.3.0")}\n\nEdit \`owned/settings-host.ts\`.`), fails: [] },
    { row: "5 line at n", source: page(`${line("1.5.0")}\n\nEdit \`owned/settings-host.ts\`.`), fails: [] },
    { row: "5 newest path sets the minimum", source: page(`${line("1.4.0")}\n\nEdit \`owned/settings-host.ts\` and \`shared/storefront-bindings.ts\`.`), fails: [] },
    { row: "5 a path in no snapshot needs the next minor", source: page(`${line("1.5.0")}\n\nEdit \`owned/storefront-proof.json\`.`), fails: [] },
    { row: "6 X below min (R3)", source: page(`${line("1.1.0")}\n\nEdit \`owned/settings-host.ts\`.`), fails: ["raise X to 1.3.0"] },
    { row: "6 X below the next minor (R3)", source: page(`${line("1.4.0")}\n\nEdit \`owned/storefront-proof.json\`.`), fails: ["raise X to 1.5.0"] },
    { row: "7 X above n (R4)", source: page(`${line("1.6.0")}\n\nEdit \`owned/settings-host.ts\`.`), fails: ["no starter after 1.5.0 can be named yet"] },
    { row: "8 two lines (R5)", source: page(`${line("1.3.0")}\n\n${line("1.3.0")}\n\nEdit \`owned/settings-host.ts\`.`), fails: ["keep one line"] },
    { row: "8 two lines, N empty (R5)", source: page(`${line("1.3.0")}\n\n${line("1.4.0")}`), fails: ["keep one line"] },
    { row: "9 malformed line, N not empty (R6)", source: page("Requires starter 1.3 or later.\n\nEdit `owned/settings-host.ts`."), fails: ["correct the line to", line("1.3.0")] },
    { row: "9 malformed line, N empty (R6)", source: page("Requires starter 1.3.0 or later; check .starter-origin.json."), fails: ["correct the line to"] },
    { row: "10 repository-relative path (R8)", source: page("See `examples/neutral-store/owned/settings-host.ts`."), fails: [] },
    { row: "10 pinned repository URL (R8)", source: page("[Host](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/examples/neutral-store/owned/settings-host.ts)"), fails: [] },
    { row: "11 ./ prefix (R9)", source: page("Edit ./owned/settings-host.ts"), fails: ["add the line"] },
    { row: "11 sentence-final period (R9)", source: page("Edit owned/settings-host.ts."), fails: ["add the line"] },
    { row: "12 longer name .tsx (R10)", source: page("Edit `owned/settings-host.tsx`."), fails: [] },
    { row: "12 longer name .ts.bak (R10)", source: page("Edit `owned/settings-host.ts.bak`."), fails: [] },
    { row: "12 directory (R10)", source: page("Edit files under `owned/`."), fails: [] },
    { row: "12 two ./ prefixes", source: page("Edit ././owned/settings-host.ts"), fails: [] },
    { row: "13 provider-qualification path (R11)", source: page("Edit `host/provider-transport.ts`."), fails: [] },
    { row: "14 path no longer in the current ownership", source: page("Edit `owned/catalogue.json`."), fails: [] },
    { row: "15 path inside a fence (R13)", source: page(fence("owned/settings-host.ts")), fails: ["add the line"] },
    { row: "15 line inside a fence (R13)", source: page(`${fence(line("1.3.0"))}\n\nEdit \`owned/settings-host.ts\`.`), fails: ["add the line"] },
    { row: "15 unclosed backtick fence (R13)", source: page(`Edit \`owned/settings-host.ts\`.\n\n\`\`\`text\n${line("1.3.0")}`), fails: ["add the line"] },
    { row: "15 unclosed tilde fence (R13)", source: page(`Edit \`owned/settings-host.ts\`.\n\n~~~text\n${line("1.3.0")}`), fails: ["add the line"] },
    { row: "15 shorter closer stays open (R13)", source: page(`Edit \`owned/settings-host.ts\`.\n\n\`\`\`\`text\nx\n\`\`\`\n\n${line("1.3.0")}`), fails: ["add the line"] },
    { row: "15 line after closed fence (R13)", source: page(`${fence("owned/settings-host.ts")}\n\n${line("1.3.0")}`), fails: [] },
    { row: "15 lone CR line ending (R13)", source: `# Page\r${line("1.3.0")}\rEdit owned/settings-host.ts.`, fails: [] },
    { row: "15 CR before a fence opener (R13)", source: `# Page\nEdit owned/settings-host.ts.\r\`\`\`text\n${line("1.3.0")}`, fails: ["add the line"] },
  ])("T1 row $row", ({ label, fragmentPath, source, fails }) => {
    const violations = verdict(source, { label, fragmentPath });
    if (fails.length === 0) {
      expect(violations).toEqual([]);
      return;
    }
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/^docs\/guide\/how-to\/page\.md: /u);
    for (const text of [...fails, recheck]) expect(violations[0]).toContain(text);
  });

  it("names every new path and the minimum starter in a refusal", () => {
    const [violation] = verdict(page("Edit `owned/settings-host.ts` and `shared/storefront-bindings.ts`."));
    expect(violation).toContain("owned/settings-host.ts, shared/storefront-bindings.ts");
    expect(violation).toContain(line("1.4.0"));
  });

  it("T1 rows 16 and 17: skips a root without starter ownership and refuses one without the baseline snapshot (R16)", () => {
    expect(verdict(page("Edit `owned/settings-host.ts`."), { root: starterRoot({ current: false }) })).toEqual([]);
    const violations = verdict(page("Plain prose."), { root: starterRoot({ snapshots: ["1.3.0", "1.4.0"] }) });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("starter baseline snapshot missing");
    expect(violations[0]).toContain(recheck);
  });

  it("T1 row 18: a later snapshot keeps X = min green and a core bump alone changes no verdict (R17)", () => {
    const root = starterRoot();
    const pages = [
      page(`${line("1.5.0")}\n\nEdit \`owned/storefront-proof.json\`.`),
      page(`${line("1.6.0")}\n\nEdit \`owned/settings-host.ts\`.`),
      page("Edit `owned/settings-host.ts`."),
    ];
    const before = pages.map((source) => verdict(source, { root }));
    expect(before.map((violations) => violations.length)).toEqual([0, 1, 1]);
    writeFileSync(join(root, "packages/core/package.json"), JSON.stringify({ version: "1.5.0" }));
    expect(pages.map((source) => verdict(source, { root }))).toEqual(before);
    plantSnapshot(root, "1.5.0");
    expect(verdict(pages[0]!, { root })).toEqual([]);
    expect(verdict(pages[1]!, { root })).toEqual([]);
  });

  it("applies the line rule through the guide contract and exempts upgrade pages (R1, R2, R14)", () => {
    const fixtureRoots = guideFixture("# Guide\n", {
      "how-to/page.md": page("Edit `owned/settings-host.ts`."),
      "upgrade/README.md": page("Edit `owned/settings-host.ts`."),
    });
    cpDir(join(starterRoot(), "examples"), join(fixtureRoots.repository, "examples"));
    expect(() => checkGuide(fixtureRoots)).toThrow("docs/guide/how-to/page.md: names starter files");
    writeFileSync(join(fixtureRoots.core, "docs/guide/how-to/page.md"), page(`${line("1.3.0")}\n\nEdit \`owned/settings-host.ts\`.`));
    expect(() => checkGuide(fixtureRoots)).not.toThrow();
  });

  // T: page line x release version P -> release-preflight verdict. A snapshot "holds" owned/storefront-proof.json
  // when planted like 1.5.0, and "lacks" it when planted like 1.4.0.
  const releaseRecheck = "Recheck: node --experimental-strip-types scripts/packages/package-release.ts preflight";
  const recovery = "Fix: revert the starter or path change on main, or prepare the next set version whose snapshot holds the file";
  const proof = (version: string) => page(`${line(version)}\n\nEdit \`owned/storefront-proof.json\`.`);
  const host = (version: string) => page(`${line(version)}\n\nEdit \`owned/settings-host.ts\`.`);
  const releaseRoot = (planted: Record<string, string> = {}, snapshots?: string[]) => {
    const root = starterRoot(snapshots ? { snapshots } : {});
    for (const [version, like] of Object.entries(planted)) plantSnapshot(root, version, like);
    return root;
  };
  function releaseVerdict(source: string, release: string, { root = releaseRoot(), label = "docs/guide/how-to/page.md", fragmentPath }: { root?: string; label?: string; fragmentPath?: string } = {}): string[] {
    const violations: string[] = [];
    assertRequiredStarter({ label, source, repositoryRoot: root, fragmentPath, release }, violations);
    return violations;
  }

  type ReleaseRow = { row: string; source: string; release: string; planted?: Record<string, string>; label?: string; fragmentPath?: string; fails: string[] };
  it.each<ReleaseRow>([
    { row: "P1", source: proof("1.5.0"), release: "1.5.0", fails: [] },
    { row: "P2", source: proof("1.5.0"), release: "1.5.0", planted: { "1.5.0": "1.5.0" }, fails: [] },
    { row: "P3", source: proof("1.6.0"), release: "1.5.0", planted: { "1.5.0": "1.5.0" }, fails: ["claims starter 1.6.0, above release 1.5.0", "earliest starter with all of them is 1.5.0", `correct the line to "${line("1.5.0")}"`] },
    { row: "P4", source: proof("1.5.0"), release: "1.4.1", planted: { "1.4.1": "1.5.0" }, fails: ["claims starter 1.5.0, above release 1.4.1", `correct the line to "${line("1.4.1")}"`] },
    { row: "P5", source: proof("1.5.0"), release: "1.4.1", fails: ["claims starter 1.5.0, above release 1.4.1", `correct the line to "${line("1.4.1")}"`] },
    { row: "P6", source: host("1.3.0"), release: "1.4.1", fails: [] },
    { row: "P7", source: host("1.4.0"), release: "1.4.1", fails: [] },
    { row: "P8 unreleased P", source: host("1.1.0"), release: "1.4.1", fails: ["claims starter 1.1.0", "raise X to 1.3.0", "release 1.4.1"] },
    { row: "P8 committed P", source: host("1.1.0"), release: "1.5.0", planted: { "1.5.0": "1.5.0" }, fails: ["claims starter 1.1.0", "raise X to 1.3.0", "release 1.5.0"] },
    { row: "P9", source: page(`${line("1.5.0")}\n\nPlain prose.`), release: "1.4.1", fails: ["names no starter file newer than the 1.1.0 starter", "claims starter 1.5.0, above release 1.4.1", "correct the line to"] },
    { row: "P10 no line", source: page("Plain prose."), release: "1.3.1", fails: ["release version is below committed starter snapshot 1.4.0", "1.3.1"] },
    { row: "P10 correct line", source: host("1.3.0"), release: "1.3.1", fails: ["release version is below committed starter snapshot 1.4.0"] },
    { row: "P11", source: proof("1.4.1"), release: "1.4.1", planted: { "1.4.1": "1.4.0" }, fails: ["claims starter 1.4.1", `starter snapshot 1.4.1 lacks owned/storefront-proof.json. ${recovery}`] },
    { row: "P12 upgrade page", label: "docs/guide/upgrade/v1-5-0.md", source: page("Edit `owned/storefront-proof.json`."), release: "1.4.1", fails: [] },
    { row: "P12 fragment", fragmentPath: "packages/core/changes/x.md", source: "- Edit `owned/storefront-proof.json`.\n", release: "1.4.1", fails: [] },
    { row: "P14", source: proof("1.6.0"), release: "1.5.0", planted: { "1.5.0": "1.4.0" }, fails: ["claims starter 1.6.0", `starter snapshot 1.5.0 lacks owned/storefront-proof.json. ${recovery}`] },
  ])("T row $row", ({ source, release, planted, label, fragmentPath, fails }) => {
    const violations = releaseVerdict(source, release, { root: releaseRoot(planted), label, fragmentPath });
    if (fails.length === 0) {
      expect(violations).toEqual([]);
      return;
    }
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/^docs\/guide\/how-to\/page\.md: /u);
    for (const text of [...fails, releaseRecheck]) expect(violations[0]).toContain(text);
  });

  it("T rows P3 and P14 controls: the ordinary rule passes what the release form refuses", () => {
    expect(verdict(proof("1.6.0"), { root: releaseRoot({ "1.5.0": "1.5.0" }) })).toEqual([]);
    expect(verdict(proof("1.6.0"), { root: releaseRoot({ "1.5.0": "1.4.0" }) })).toEqual([]);
  });

  it("T row P13: a missing baseline gives the existing refusal, whatever the release version", () => {
    for (const release of ["1.3.1", "1.4.1", "1.5.0"]) {
      const violations = releaseVerdict(page("Plain prose."), release, { root: releaseRoot({}, ["1.3.0", "1.4.0"]) });
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain("starter baseline snapshot missing");
    }
  });

  function releaseGuide(pages: Record<string, string>, planted: Record<string, string> = {}): string {
    const root = releaseRoot(planted);
    for (const [path, source] of Object.entries(pages)) {
      mkdirSync(dirname(join(root, "packages/core/docs/guide", path)), { recursive: true });
      writeFileSync(join(root, "packages/core/docs/guide", path), source);
    }
    return root;
  }

  it("P9b: a well-formed line above the release version refuses on a page that names no starter file", () => {
    const source = page(`${line("1.5.0")}\n\nPlain prose.`);
    const root = releaseGuide({ "how-to/page.md": source, "upgrade/v1-5-0.md": proof("1.6.0") });
    const violations = requiredStarterReleaseViolations(root, "1.4.1");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/^docs\/guide\/how-to\/page\.md: .*claims starter 1\.5\.0, above release 1\.4\.1/u);
    expect(verdict(source, { root })).toEqual([]);
    expect(requiredStarterReleaseViolations(root, "1.5.0")).toEqual([]);
  });

  it("P10b: a release version below the newest committed snapshot refuses once, before any page verdict", () => {
    const root = releaseGuide({ "how-to/a.md": page("Plain prose."), "how-to/b.md": page("More prose."), "concepts/c.md": host("1.1.0") });
    const violations = requiredStarterReleaseViolations(root, "1.3.1");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("release version is below committed starter snapshot 1.4.0");
    expect(violations[0]).toContain(releaseRecheck);
    const control = releaseGuide({ "how-to/a.md": page("Plain prose."), "how-to/b.md": page("More prose.") });
    expect(requiredStarterReleaseViolations(control, "1.4.1")).toEqual([]);
  });

  // C: published starter versions x guide lines x release P -> carrier verdict. The fixture commits carriers for
  // 1.1.0, 1.3.0 and 1.4.0 only. A published Q counts when baseline <= Q < P and Q is at or below the highest
  // version a non-upgrade page's line names outside fences: a missing Q below that line shifts the earliest
  // starter holding a file to a later one, so the line's minimum is computed wrong.
  const published = ["1.1.0", "1.3.0", "1.4.0"];
  type CarrierRow = { row: string; release: string; pages: Record<string, string>; published: string[]; planted?: Record<string, string>; fails: string[] };
  it.each<CarrierRow>([
    { row: "C1 named Q without carrier", release: "1.6.0", pages: { "how-to/a.md": host("1.5.0"), "how-to/b.md": host("1.5.0") }, published: [...published, "1.5.0"],
      fails: ["published starter 1.5.0 has no committed carrier", "starter-carrier artifact of the registry-tutorial exact-set qualification run for the published 1.5.0 set", "examples/neutral-store/release-inputs/openlup-core-v1.5.0/", "or, once that artifact has expired, commit the output of node --experimental-strip-types scripts/packages/starter-carrier.ts snapshot --tag openlup-core-v1.5.0 --out examples/neutral-store/release-inputs/openlup-core-v1.5.0/snapshot.json"] },
    { row: "C2 named Q with carrier", release: "1.6.0", pages: { "how-to/a.md": host("1.5.0") }, published: [...published, "1.5.0"], planted: { "1.5.0": "1.5.0" }, fails: [] },
    { row: "C3 Q = P still substitutes", release: "1.5.0", pages: { "how-to/a.md": host("1.5.0") }, published: [...published, "1.5.0"], fails: [] },
    { row: "C4 Q below the baseline", release: "1.5.0", pages: { "how-to/a.md": host("1.3.0") }, published: ["1.0.0", ...published], fails: [] },
    { row: "C5 Q below a named line", release: "1.5.0", pages: { "how-to/a.md": host("1.4.0") }, published: [...published, "1.2.0"],
      fails: ["published starter 1.2.0 has no committed carrier, so required-starter lines up to 1.4.0", "examples/neutral-store/release-inputs/openlup-core-v1.2.0/"] },
    { row: "C6 Q above every named line", release: "1.6.0", pages: { "how-to/a.md": host("1.3.0") }, published: [...published, "1.5.0"], fails: [] },
    { row: "C7 line on an upgrade page", release: "1.6.0", pages: { "how-to/a.md": host("1.3.0"), "upgrade/v1-5-0.md": host("1.5.0") }, published: [...published, "1.5.0"], fails: [] },
    { row: "C8 line inside a fence", release: "1.6.0", pages: { "how-to/a.md": page(fence(line("1.5.0"))) }, published: [...published, "1.5.0"], fails: [] },
    { row: "C9 every missing Q in one message", release: "1.6.0", pages: { "how-to/a.md": host("1.5.0") }, published: [...published, "1.2.0", "1.5.0"],
      fails: ["published starters 1.2.0, 1.5.0 have no committed carrier", "openlup-core-v1.2.0/", "openlup-core-v1.5.0/"] },
  ])("C row $row", ({ release, pages, published: versions, planted, fails }) => {
    const violations = requiredStarterReleaseViolations(releaseGuide(pages, planted), release, versions);
    if (fails.length === 0) {
      expect(violations).toEqual([]);
      return;
    }
    expect(violations).toHaveLength(1);
    for (const text of fails) expect(violations[0]).toContain(text);
    expect(violations[0]).toMatch(/Recheck: node --experimental-strip-types scripts\/packages\/package-release\.ts preflight on the target$/u);
  });

  it("C row C10: outside the release form a missing published carrier never refuses", () => {
    const root = releaseGuide({ "how-to/a.md": host("1.5.0") });
    expect(verdict(host("1.5.0"), { root })).toEqual([]);
    expect(requiredStarterReleaseViolations(root, "1.6.0")).toEqual([]);
    expect(requiredStarterReleaseViolations(root, "1.6.0", [...published, "1.5.0"])).toHaveLength(1);
  });

  const guideRoot = join(packageRoot, "docs/guide");
  const repositoryRoot = resolve(packageRoot, "../..");

  it("passes the real guide against the prepared release", () => {
    const prepared = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version as string;
    expect(requiredStarterReleaseViolations(repositoryRoot, prepared)).toEqual([]);
  });
  const guidePages = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? guidePages(join(directory, entry.name)) : entry.name.endsWith(".md") ? [join(directory, entry.name)] : []);

  it("passes the real guide (R12)", () => {
    const violations: string[] = [];
    for (const file of guidePages(guideRoot)) {
      const label = `docs/guide/${relative(guideRoot, file).split(sep).join("/")}`;
      assertRequiredStarter({ label, source: readFileSync(file, "utf8"), repositoryRoot }, violations);
    }
    expect(violations).toEqual([]);
  });

  it.each([
    "concepts/starter-ownership.md",
    "how-to/build/customize-the-starter.md",
    "how-to/extend/catalogue-extension.md",
    "how-to/operate/configure-settings.md",
  ])("fails the real %s without its line (R12)", (path) => {
    const source = readFileSync(join(guideRoot, path), "utf8");
    const lines = source.split("\n").filter((text) => text.startsWith("Requires starter "));
    expect(lines).toHaveLength(1);
    const violations: string[] = [];
    assertRequiredStarter({ label: `docs/guide/${path}`, source: source.replace(`${lines[0]}\n`, ""), repositoryRoot }, violations);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("add the line");
  });
});
