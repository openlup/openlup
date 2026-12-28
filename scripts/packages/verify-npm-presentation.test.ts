import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyNpmWebReadmeHtml,
  verifyPublishedSetPresentation,
  verifyRegistryPackagePresentation,
} from "./verify-npm-presentation.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRepo(readmeText: string): string {
  const root = mkdtempSync(join(tmpdir(), "verify-npm-pres-"));
  roots.push(root);
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "packages/core"), { recursive: true });
  writeFileSync(
    join(root, "config/openlup-packages.json"),
    JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/core", directory: "packages/core", publish: true }], unreleased: [] }),
  );
  writeFileSync(join(root, "packages/core/README.md"), readmeText);
  return root;
}

describe("verifyRegistryPackagePresentation", () => {
  const readme = `# @openlup/core\n\n${"Documentation line. ".repeat(12)}\n`;
  const description = "Contracts and pure TypeScript engines of OpenLup commerce.";
  const validPackument = {
    name: "@openlup/core",
    "dist-tags": { latest: "1.23.0" },
    description,
    readmeFilename: "README.md",
    readme,
    versions: {
      "1.23.0": {
        description,
        dist: { tarball: "https://registry.npmjs.org/@openlup/core/-/core-1.23.0.tgz" },
      },
    },
  };

  it("accepts a matching packument and refuses missing latest, missing readme, or short description", () => {
    expect(verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, validPackument)).toEqual({
      tarballUrl: "https://registry.npmjs.org/@openlup/core/-/core-1.23.0.tgz",
    });
    expect(() => verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, { ...validPackument, "dist-tags": { latest: "1.22.0" } })).toThrow(/dist-tags\.latest/);
    expect(() => verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, { ...validPackument, readme: "" })).toThrow(/top-level registry readme/);
    expect(() => verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, { ...validPackument, readmeFilename: undefined })).toThrow(/readmeFilename/);
    expect(() => verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, {
      ...validPackument,
      description: "short",
      versions: { "1.23.0": { description: "short", dist: { tarball: "https://registry.npmjs.org/@openlup/core/-/core-1.23.0.tgz" } } },
    })).toThrow(/description is missing or too short/);
    expect(() => verifyRegistryPackagePresentation("@openlup/core", "1.23.0", readme, {
      ...validPackument,
      "dist-tags": { latest: "1.24.0" },
    }, false)).not.toThrow();
  });
});

describe("classifyNpmWebReadmeHtml", () => {
  const desc = "Contracts and pure TypeScript engines of OpenLup.";
  it("distinguishes populated README, missing README, transient errors, and bot challenges", () => {
    expect(classifyNpmWebReadmeHtml("@openlup/core", "1.23.0", 200, "<html>@openlup/core<h2>What's new in 1.23.0</h2></html>", desc)).toBe("ok");
    expect(classifyNpmWebReadmeHtml("@openlup/core", "1.23.0", 200, "<html>@openlup/core This package does not have a README.</html>", desc)).toBe("missing-readme");
    expect(classifyNpmWebReadmeHtml("@openlup/core", "1.23.0", 403, "<html>Just a moment...</html>", desc)).toBe("unverifiable-bot-gate");
    expect(classifyNpmWebReadmeHtml("@openlup/core", "1.23.0", 200, "<html>Just a moment...</html>", desc)).toBe("unverifiable-bot-gate");
    expect(classifyNpmWebReadmeHtml("@openlup/core", "1.23.0", 503, "<html>retry</html>", desc)).toBe("retry");
  });
});

describe("verifyPublishedSetPresentation", () => {
  it("fails hard when npmjs.com returns HTTP 200 with missing README and retries once resolved", async () => {
    const readme = `# @openlup/core\n\n## What's new in 1.23.0\n\n${"Contracts line. ".repeat(10)}\n`;
    const description = "Contracts and pure TypeScript engines of OpenLup commerce.";
    const root = fixtureRepo(readme);
    const packument = {
      name: "@openlup/core",
      "dist-tags": { latest: "1.23.0" },
      description,
      readmeFilename: "README.md",
      readme,
      versions: { "1.23.0": { description, dist: { tarball: "https://registry.example.test/core-1.23.0.tgz" } } },
    };

    const failFetcher = async (url: string) => {
      if (url.includes("registry.npmjs.org")) return Response.json(packument);
      if (url.endsWith(".tgz")) return new Response("tar-bytes", { status: 200 });
      return new Response("<html>@openlup/core This package does not have a README.</html>", { status: 200 });
    };
    await expect(
      verifyPublishedSetPresentation(root, { version: "1.23.0", localReadme: true, timeoutSeconds: 0 }, failFetcher, () => readme, async () => undefined),
    ).rejects.toThrow(/This package does not have a README/);

    let webCalls = 0;
    const retryFetcher = async (url: string) => {
      if (url.includes("registry.npmjs.org")) return Response.json(packument);
      if (url.endsWith(".tgz")) return new Response("tar-bytes", { status: 200 });
      webCalls += 1;
      if (webCalls === 1) return new Response("<html>@openlup/core This package does not have a README.</html>", { status: 200 });
      return new Response("<html>@openlup/core What's new in 1.23.0</html>", { status: 200 });
    };
    const results = await verifyPublishedSetPresentation(root, { version: "1.23.0", localReadme: true, timeoutSeconds: 5 }, retryFetcher, () => readme, async () => undefined);
    expect(results).toEqual([{
      name: "@openlup/core",
      version: "1.23.0",
      tarballUrl: "https://registry.example.test/core-1.23.0.tgz",
      webStatus: "ok",
    }]);
    expect(webCalls).toBe(3);
  });

  it("extracts package/README.md from a real tarball archive", async () => {
    const readme = `# @openlup/core\n\n## What's new in 1.23.0\n\n${"Contracts line. ".repeat(10)}\n`;
    const description = "Contracts and pure TypeScript engines of OpenLup commerce.";
    const root = fixtureRepo(readme);
    const scratch = mkdtempSync(join(tmpdir(), "real-tgz-"));
    roots.push(scratch);
    mkdirSync(join(scratch, "package"));
    writeFileSync(join(scratch, "package/README.md"), readme);
    const archivePath = join(scratch, "core-1.23.0.tgz");
    execFileSync("tar", ["-czf", archivePath, "-C", scratch, "package"]);
    const archiveBytes = execFileSync("cat", [archivePath]);
    const packument = {
      name: "@openlup/core",
      "dist-tags": { latest: "1.23.0" },
      description,
      readmeFilename: "README.md",
      readme,
      versions: { "1.23.0": { description, dist: { tarball: "https://registry.example.test/core-1.23.0.tgz" } } },
    };
    const results = await verifyPublishedSetPresentation(root, { version: "1.23.0", localReadme: true, skipWeb: true }, async (url) => {
      if (url.includes("registry.npmjs.org")) return Response.json(packument);
      return new Response(archiveBytes, { status: 200 });
    });
    expect(results[0]?.webStatus).toBe("skipped");
  });
});
