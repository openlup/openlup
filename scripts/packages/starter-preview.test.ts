import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectContext, pinDocker, previewHandle } from "./starter-preview.ts";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const app = mkdtempSync(join(tmpdir(), "openlup-preview-"));
  roots.push(app);
  mkdirSync(join(app, "artifacts"));
  const dependencies: Record<string, string> = {};
  const packages: Record<string, Record<string, unknown>> = { "": { dependencies } };
  const packs = new Map();
  const artifacts = ["core", "outbox", "platform"].map(part => {
    const name = "@openlup/" + part, version = "1.2.3", target = "artifacts/openlup-" + part + ".tgz";
    writeFileSync(join(app, target), name);
    const sha256 = createHash("sha256").update(name).digest("hex");
    const integrity = "sha512-" + createHash("sha512").update(name).digest("base64");
    packs.set(name, { name, version, path: target, sha256, integrity });
    dependencies[name] = "file:" + target;
    packages["node_modules/" + name] = { resolved: dependencies[name], version, integrity };
    return { name, version, target, sha256 };
  });
  const save = () => writeFileSync(join(app, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  save();
  writeFileSync(join(app, "package.json"), JSON.stringify({ dependencies }));
  writeFileSync(join(app, "artifacts/identity.json"), JSON.stringify({ kind: "local-candidate", artifacts }));
  return { app, packages, save, inspect: () => inspectContext(app, packs) };
}

it("binds starter edits and ignored same-version archives to the original handle", () => {
  const { app, inspect } = fixture();
  const first = previewHandle(app);
  expect(inspect().archives).toHaveLength(3);
  writeFileSync(join(app, "Dockerfile"), "changed");
  expect(previewHandle(app)).not.toBe(first);
  const second = previewHandle(app);
  writeFileSync(join(app, "artifacts/openlup-core.tgz"), "other commit");
  expect(previewHandle(app)).not.toBe(second);
  expect(inspect).toThrow(/wrong archive/);
  symlinkSync("package.json", join(app, "link"));
  expect(() => previewHandle(app)).toThrow(/unexpected context/);
});

it.each(["registry", "integrity", "nested", "alias"])("refuses a %s substitution in the lock", kind => {
  const { app, packages, save, inspect } = fixture();
  const first = previewHandle(app);
  const core = packages["node_modules/@openlup/core"];
  if (kind === "registry") core.resolved = "https://registry.npmjs.org/@openlup/core/-/core-1.2.3.tgz";
  if (kind === "integrity") core.integrity = "sha512-other";
  if (kind === "nested") packages["node_modules/lib/node_modules/@openlup/core"] = core;
  if (kind === "alias") packages["node_modules/alias"] = { name: "@openlup/core" };
  save();
  expect(previewHandle(app)).not.toBe(first);
  expect(inspect).toThrow(/matching local lock|unexpected platform dependency/);
});

it("pins both daemon and builder before starting the disposable project", () => {
  const env = { DOCKER_CONTEXT: "desktop-linux" };
  pinDocker(env, "unix:///var/run/docker.sock", "/scratch/buildx");
  expect(env).toEqual({ DOCKER_HOST: "unix:///var/run/docker.sock", BUILDX_CONFIG: "/scratch/buildx", BUILDX_BUILDER: "default" });
  expect(() => pinDocker({}, "tcp://example.invalid", "/scratch/buildx")).toThrow(/local Docker context/);
});

it.each(["BUILDX_BUILDER", "BUILDKIT_HOST", "DOCKER_HOST", "BUILDX_CONFIG"])("refuses a %s override even on a local socket", key => {
  expect(() => pinDocker({ [key]: "other" }, "unix:///var/run/docker.sock", "/scratch/buildx")).toThrow(/unset/);
});
