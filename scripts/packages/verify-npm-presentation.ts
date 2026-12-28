/**
 * Post-publish verifier for npm registry metadata, packed tarballs, and npmjs web pages.
 *
 * Uses only built-in Node APIs and local `.ts` helpers so CI jobs without `npm ci`
 * can run it directly via `node --experimental-strip-types`.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PACKAGES_CONFIG_PATH, parsePackageReleaseTag, parsePackagesConfig, RELEASE_VERSION } from "./package-manifest-policy.ts";
import { SYSTEM_GIT } from "./system-git.ts";

const SYSTEM_TAR = process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "/usr/bin/tar";

export type PresentationFetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;
export type PresentationOptions = {
  version: string;
  releaseTag?: string;
  registry?: string;
  webBase?: string;
  timeoutSeconds?: number;
  requireLatest?: boolean;
  skipWeb?: boolean;
  localReadme?: boolean;
};
export type PackagePresentationResult = {
  name: string;
  version: string;
  tarballUrl: string;
  webStatus: "ok" | "skipped" | "unverifiable-bot-gate";
};

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_WEB_BASE = "https://www.npmjs.com";
const MISSING_README_MARKER = "This package does not have a README";
const BOT_GATE_MARKERS = ["Just a moment...", "Enable JavaScript and cookies to continue", "cf-mitigated", "Attention Required!"];
const normalizeNewlines = (text: string): string => text.replaceAll("\r\n", "\n");
const sleepMs = (ms: number): Promise<void> => new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });

function expectedReadmeText(root: string, directory: string, options: PresentationOptions): string {
  const path = `${directory}/README.md`;
  if (!options.localReadme && options.releaseTag) {
    return execFileSync(SYSTEM_GIT, ["show", `refs/tags/${options.releaseTag}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  }
  return readFileSync(join(root, path), "utf8");
}

function readTarballReadme(archiveBytes: Buffer): string {
  const scratch = mkdtempSync(join(tmpdir(), "openlup-verify-readme-"));
  try {
    const archivePath = join(scratch, "package.tgz");
    writeFileSync(archivePath, archiveBytes);
    return execFileSync(SYSTEM_TAR, ["-xOzf", archivePath, "package/README.md"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function verifyRegistryPackagePresentation(
  name: string,
  version: string,
  expectedReadme: string,
  packument: unknown,
  requireLatest = true,
): { tarballUrl: string } {
  if (packument === null || typeof packument !== "object" || Array.isArray(packument)) {
    throw new Error(`${name}@${version}: registry response is not a JSON object`);
  }
  const doc = packument as Record<string, unknown>;
  if (doc.name !== name) throw new Error(`${name}@${version}: registry returned packument for ${String(doc.name)}`);
  const distTags = doc["dist-tags"];
  if (requireLatest && (distTags === null || typeof distTags !== "object" || (distTags as Record<string, unknown>).latest !== version)) {
    throw new Error(`${name}@${version}: expected dist-tags.latest=${version}, got ${String((distTags as Record<string, unknown> | undefined)?.latest)}`);
  }
  const versions = doc.versions;
  if (versions === null || typeof versions !== "object" || Array.isArray(versions)) {
    throw new Error(`${name}@${version}: registry packument has no versions map`);
  }
  const versionObj = (versions as Record<string, unknown>)[version];
  if (versionObj === null || typeof versionObj !== "object" || Array.isArray(versionObj)) {
    throw new Error(`${name}@${version}: version metadata missing on registry`);
  }
  const ver = versionObj as Record<string, unknown>;
  if (typeof ver.description !== "string" || ver.description.trim().length < 20) {
    throw new Error(`${name}@${version}: version description is missing or too short on registry`);
  }
  const dist = ver.dist as Record<string, unknown> | undefined;
  const tarballUrl = dist?.tarball;
  if (typeof tarballUrl !== "string" || !tarballUrl.startsWith("https://")) {
    throw new Error(`${name}@${version}: expected HTTPS dist.tarball, got ${String(tarballUrl)}`);
  }
  if (requireLatest) {
    if (doc.description !== ver.description) {
      throw new Error(`${name}@${version}: top-level description differs from version description`);
    }
    if (doc.readmeFilename !== "README.md") {
      throw new Error(`${name}@${version}: expected top-level readmeFilename="README.md", got ${String(doc.readmeFilename)}`);
    }
    if (typeof doc.readme !== "string" || normalizeNewlines(doc.readme) !== normalizeNewlines(expectedReadme)) {
      throw new Error(`${name}@${version}: top-level registry readme is empty or differs from tagged README.md`);
    }
  }
  return { tarballUrl };
}

export function classifyNpmWebReadmeHtml(
  name: string,
  version: string,
  status: number,
  html: string,
  description: string,
): "ok" | "missing-readme" | "unverifiable-bot-gate" | "retry" {
  if (status === 403 || status === 429) return "unverifiable-bot-gate";
  if (status >= 500 || status === 404) return "retry";
  if (status !== 200) return "unverifiable-bot-gate";
  if (html.includes(MISSING_README_MARKER)) return "missing-readme";
  if (BOT_GATE_MARKERS.some((marker) => html.includes(marker))) return "unverifiable-bot-gate";
  const shortDesc = description.trim().slice(0, 40);
  if (html.includes(name) && (html.includes("What&#x27;s new") || html.includes("What's new") || (shortDesc.length > 0 && html.includes(shortDesc)))) {
    return "ok";
  }
  return "retry";
}

async function verifyWebPageWithRetry(
  name: string,
  version: string,
  webUrl: string,
  description: string,
  timeoutSeconds: number,
  fetcher: PresentationFetch,
  sleep: (ms: number) => Promise<void>,
): Promise<"ok" | "unverifiable-bot-gate"> {
  const deadline = Date.now() + Math.max(0, timeoutSeconds) * 1000;
  let lastState: "missing-readme" | "retry" = "retry";
  let lastStatus = 0;
  let delayMs = 2000;
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetcher(webUrl, { headers: { Accept: "text/html,application/xhtml+xml", "Cache-Control": "no-cache" } });
    lastStatus = response.status;
    const html = await response.text();
    const verdict = classifyNpmWebReadmeHtml(name, version, response.status, html, description);
    if (verdict === "ok" || verdict === "unverifiable-bot-gate") return verdict;
    lastState = verdict;
    if (Date.now() >= deadline) break;
    await sleep(Math.min(delayMs, Math.max(0, deadline - Date.now())));
    delayMs = Math.min(15_000, delayMs + 3000);
    if (attempt > 30) break;
  }
  if (lastState === "missing-readme") {
    throw new Error(`${name}@${version}: ${webUrl} still displays "${MISSING_README_MARKER}"`);
  }
  throw new Error(`${name}@${version}: ${webUrl} did not render expected package presentation (HTTP ${lastStatus})`);
}

export async function verifyPublishedSetPresentation(
  root: string,
  options: PresentationOptions,
  fetcher: PresentationFetch = (url, init) => fetch(url, init),
  readArchiveReadme: (bytes: Buffer) => string = readTarballReadme,
  sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<PackagePresentationResult[]> {
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/u, "");
  const webBase = (options.webBase ?? DEFAULT_WEB_BASE).replace(/\/+$/u, "");
  const requireLatest = options.requireLatest ?? true;
  const timeoutSeconds = options.timeoutSeconds ?? 120;
  const config = parsePackagesConfig(readFileSync(join(root, PACKAGES_CONFIG_PATH), "utf8"));
  const publishable = config.packages.filter((entry) => entry.publish);
  if (publishable.length === 0) throw new Error(`${PACKAGES_CONFIG_PATH} lists no publishable package`);

  const results: PackagePresentationResult[] = [];
  for (const entry of publishable) {
    const expectedReadme = expectedReadmeText(root, entry.directory, options);
    const registryUrl = `${registry}/${encodeURIComponent(entry.name)}?cache-bypass=${randomUUID()}`;
    const regResponse = await fetcher(registryUrl, { headers: { Accept: "application/json" } });
    if (!regResponse.ok) throw new Error(`${entry.name}@${options.version}: registry returned HTTP ${regResponse.status}`);
    const packument = await regResponse.json() as { versions: Record<string, { description: string }> };
    const { tarballUrl } = verifyRegistryPackagePresentation(entry.name, options.version, expectedReadme, packument, requireLatest);

    const tgzResponse = await fetcher(tarballUrl);
    if (!tgzResponse.ok) throw new Error(`${entry.name}@${options.version}: tarball download returned HTTP ${tgzResponse.status}`);
    const packedReadme = readArchiveReadme(Buffer.from(await tgzResponse.arrayBuffer()));
    if (normalizeNewlines(packedReadme) !== normalizeNewlines(expectedReadme)) {
      throw new Error(`${entry.name}@${options.version}: packed package/README.md differs from expected README.md`);
    }

    let webStatus: PackagePresentationResult["webStatus"] = "skipped";
    if (!options.skipWeb) {
      const urls = [`${webBase}/package/${entry.name}/v/${options.version}`];
      if (requireLatest) urls.push(`${webBase}/package/${entry.name}`);
      const statuses: Array<"ok" | "unverifiable-bot-gate"> = [];
      for (const webUrl of urls) {
        statuses.push(
          await verifyWebPageWithRetry(
            entry.name,
            options.version,
            webUrl,
            packument.versions[options.version]!.description,
            timeoutSeconds,
            fetcher,
            sleep,
          ),
        );
      }
      webStatus = statuses.includes("unverifiable-bot-gate") ? "unverifiable-bot-gate" : "ok";
    }
    results.push({ name: entry.name, version: options.version, tarballUrl, webStatus });
  }
  return results;
}

function parseCliArgs(args: readonly string[]): PresentationOptions {
  let version = "";
  let releaseTag: string | undefined;
  let registry: string | undefined;
  let webBase: string | undefined;
  let timeoutSeconds = 120;
  let requireLatest = true;
  let skipWeb = false;
  let localReadme = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--version" && args[i + 1]) { version = args[++i]!; }
    else if (arg === "--release-tag" && args[i + 1]) { releaseTag = args[++i]!; }
    else if (arg === "--registry" && args[i + 1]) { registry = args[++i]!; }
    else if (arg === "--web-base" && args[i + 1]) { webBase = args[++i]!; }
    else if (arg === "--timeout-seconds" && args[i + 1]) { timeoutSeconds = Number(args[++i]!); }
    else if (arg === "--allow-historical") { requireLatest = false; }
    else if (arg === "--skip-web") { skipWeb = true; }
    else if (arg === "--local-readme") { localReadme = true; }
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  if (releaseTag) {
    const parsed = parsePackageReleaseTag(releaseTag);
    if (!parsed) throw new Error(`Invalid release tag: ${releaseTag}`);
    if (!version) version = parsed.version;
  }
  if (!RELEASE_VERSION.test(version)) throw new Error(`Expected --version MAJOR.MINOR.PATCH or --release-tag, got ${JSON.stringify(version)}`);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) throw new Error(`Invalid --timeout-seconds: ${timeoutSeconds}`);
  return { version, releaseTag, registry, webBase, timeoutSeconds, requireLatest, skipWeb, localReadme };
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  verifyPublishedSetPresentation(process.cwd(), parseCliArgs(process.argv.slice(2)))
    .then((results) => {
      for (const result of results) {
        if (result.webStatus === "unverifiable-bot-gate") {
          console.log(`::warning title=npm web presentation (${result.name})::https://www.npmjs.com returned a bot/rate-limit challenge; registry + tarball README verified, inspect browser page manually.`);
        }
        console.log(`verified ${result.name}@${result.version}: registry+tarball OK, web=${result.webStatus}`);
      }
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
