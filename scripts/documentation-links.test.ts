import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertLocalDocumentationLinks } from "./documentation-routing.ts";

const roots: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "documentation-links-"));
  roots.push(root);
  mkdirSync(join(root, "docs", "folder name"), { recursive: true });
  writeFileSync(join(root, "docs", "source.md"), "# Source\n");
  writeFileSync(join(root, "docs", "folder name", "target.md"), "# Café\n\n## Repeated\n\n## Repeated\n\n<a id=\"html-section\"></a>\n");
  return root;
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("pairs each contributor skill with one discovery pointer and identical frontmatter", () => {
  const canonical = join(import.meta.dirname, "../.agents/skills");
  const discovery = join(import.meta.dirname, "../.claude/skills");
  const files = globSync("*/SKILL.md", { cwd: canonical }).sort();
  expect(files.length).toBeGreaterThan(0);
  expect(globSync("*/SKILL.md", { cwd: discovery }).sort()).toEqual(files);

  for (const file of files) {
    const name = dirname(file);
    const source = readFileSync(join(canonical, file));
    const [frontmatter, declaredName, description] =
      /^---\r?\nname: (.+)\r?\ndescription: (.+)\r?\n---\r?\n/u.exec(source.toString("utf8")) ?? ["", "", ""];
    expect(declaredName, file).toBe(name);
    expect(description.trim().length, file).toBeGreaterThan(0);
    expect([...description].length, file).toBeLessThanOrEqual(300);

    const body = Buffer.from(`\nCanonical instructions: read and follow \`.agents/skills/${name}/SKILL.md\`.\n`);
    const header = source.subarray(0, Buffer.byteLength(frontmatter));
    expect(readFileSync(join(discovery, file)), file).toEqual(Buffer.concat([header, body]));
  }
});

it("ignores root and nested local agent files while allowing the root skill pointer", () => {
  const root = mkdtempSync(join(tmpdir(), "documentation-skill-ignore-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), readFileSync(join(import.meta.dirname, "../.gitignore")));

  const paths = [
    [".claude/worktrees/x", 0],
    [".claude/settings.local.json", 0],
    ["examples/own-stack/.claude/settings.local.json", 0],
    ["packages/x/.claude/y", 0],
    [".claude/skills/openlup-deliver/SKILL.md", 1],
  ] as const;
  for (const [path, status] of paths) {
    const result = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-q", path], { cwd: root });
    expect(result.status, path).toBe(status);
  }
});

describe("local documentation links", () => {
  it("accepts encoded paths and fragments, duplicate heading slugs, HTML ids, and reference links", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), [
      "[encoded](folder%20name/target.md#caf%C3%A9)",
      "[duplicate](folder%20name/target.md#repeated-1)",
      "[html](folder%20name/target.md#html-section)",
      "[reference][target]",
      "[target]",
      "[target]: <folder%20name/target.md#café>",
    ].join("\n"));
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
  });

  it("rejects a local fragment whose heading was removed or never existed", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "[old section](folder%20name/target.md#removed-heading)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local fragment.*removed-heading/u);
  });

  it("rejects a missing local file target", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "[missing](folder%20name/missing.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*missing\.md/u);
  });

  it("accepts a directory backed by tracked descendants", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "[directory](folder%20name/)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
  });

  it("rejects a directory with no tracked descendants", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "[directory](missing/)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*missing\//u);
  });

  it("ignores broken link examples inside fenced code", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "```md\n[example](absent.md#not-real)\n```\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
  });

  it("ignores exact-run inline code spans, escaped brackets, and indented code", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), [
      "`` example ` [example](absent.md) ``",
      "",
      String.raw`\[example](absent.md)`,
      "",
      "    [example](absent.md)",
      "",
      "\t[example](absent.md)",
      "",
      "[label `code`](folder%20name/target.md)",
      "- parent",
      "    - [nested](folder%20name/target.md)",
    ].join("\n"));
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
  });

  it("still rejects a real broken link adjacent to code examples", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), [
      "`` example ` [example](absent.md) ``",
      "",
      String.raw`\[example](absent.md)`,
      "",
      "    [example](absent.md)",
      "",
      "[real](absent.md)",
    ].join("\n"));
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*absent\.md/u);
  });

  it("distinguishes an indented list example from an actual nested list", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "    - [example](absent.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
    writeFileSync(join(root, "docs", "source.md"), "- Parent\n\n    - [real](absent.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*absent\.md/u);
  });

  it("checks broken links inside indented nested-list items", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "- parent\n    - [nested](absent.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*absent\.md/u);
  });

  it("checks paragraph links continued inside a list item after a blank line", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "- Item\n\n    [real](absent.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*absent\.md/u);
  });

  it("does not treat an HTML id inside inline code as a fragment target", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "folder name", "target.md"), "# Target\n\n`<a id=\"code-example\"></a>`\n");
    writeFileSync(join(root, "docs", "source.md"), "[code example](folder%20name/target.md#code-example)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local fragment.*code-example/u);
  });

  it("does not carry list indentation context across a later block", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), [
      "- Item",
      "",
      "# Section",
      "",
      "    [heading example](absent.md)",
      "",
      "Outside paragraph.",
      "",
      "    [paragraph example](absent.md)",
    ].join("\n"));
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"])).not.toThrow();
  });

  it("checks an indented link that continues an open paragraph", () => {
    const root = fixture();
    writeFileSync(join(root, "docs", "source.md"), "Paragraph\n    [real](absent.md)\n");
    expect(() => assertLocalDocumentationLinks(root, ["docs/source.md", "docs/folder name/target.md"]))
      .toThrow(/missing local link target.*absent\.md/u);
  });
});
