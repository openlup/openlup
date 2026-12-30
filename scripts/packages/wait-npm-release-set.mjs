/** Poll npm until every publishable package version and tarball URL (and core latest tag on releases) is visible. */
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

function remainingSignal(deadlineMs, now) {
  const remaining = Math.floor(deadlineMs - now());
  if (remaining <= 0) return undefined;
  return AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining));
}

async function fetchJson(url, deadlineMs, fetchImpl, now) {
  const signal = remainingSignal(deadlineMs, now);
  if (!signal) return undefined;
  try {
    const response = await fetchImpl(url, { headers: { accept: "application/json" }, signal });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}

async function verifyHttpsTarball(tarballUrl, deadlineMs, fetchImpl, now) {
  let current;
  try {
    current = new URL(tarballUrl);
  } catch {
    return false;
  }
  if (current.protocol !== "https:") return false;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const signal = remainingSignal(deadlineMs, now);
    if (!signal) return false;
    let response;
    try {
      response = await fetchImpl(current.toString(), { method: "HEAD", redirect: "manual", signal });
    } catch {
      return false;
    }
    if (response.status >= 200 && response.status < 300) return true;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) return false;
      try {
        current = new URL(location, current);
      } catch {
        return false;
      }
      if (current.protocol !== "https:") return false;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Poll the npm registry until the entire set (and `@openlup/core` `latest` dist-tag for release events) is visible.
 * @param {{
 *   releaseTag: string,
 *   eventName?: string,
 *   packages?: string[],
 *   visibilitySeconds?: number,
 *   githubOutput?: string,
 *   githubStepSummary?: string,
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} input
 */
export async function waitForPublishedSet({
  releaseTag,
  eventName = "workflow_run",
  packages = JSON.parse(readFileSync(join(root, "config/openlup-packages.json"), "utf8"))
    .packages.filter((entry) => entry.publish)
    .map((entry) => entry.name),
  visibilitySeconds = 1800,
  githubOutput = "",
  githubStepSummary = "",
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  now = () => Date.now(),
  log = (line) => console.log(line),
}) {
  const version = releaseTag.slice(releaseTag.lastIndexOf("-v") + 2);
  const deadlineMs = now() + visibilitySeconds * 1000;
  let delaySeconds = 5;
  while (now() < deadlineMs) {
    let ready = true;
    let coreLatest;
    for (const pkg of packages) {
      const doc = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkg)}`, deadlineMs, fetchImpl, now);
      const versionDoc = doc?.versions && typeof doc.versions === "object" ? doc.versions[version] : undefined;
      const tarball = versionDoc?.dist?.tarball;
      if (versionDoc?.version !== version || typeof tarball !== "string") {
        ready = false;
        break;
      }
      if (!(await verifyHttpsTarball(tarball, deadlineMs, fetchImpl, now))) {
        ready = false;
        break;
      }
      if (pkg === "@openlup/core") {
        coreLatest = doc?.["dist-tags"]?.latest;
      }
    }
    if (ready && eventName !== "workflow_dispatch" && coreLatest !== version) {
      ready = false;
    }
    if (ready && now() < deadlineMs) {
      if (githubOutput) appendFileSync(githubOutput, "ready=true\n");
      return { ready: true, version };
    }
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(delaySeconds * 1000, remainingMs));
    if (delaySeconds < 30) delaySeconds += 5;
  }
  const minutes = Math.floor(visibilitySeconds / 60);
  log(`::warning title=Guide tutorial::Published set not visible on npm within ${minutes} minutes; registry tutorial deferred.`);
  if (githubStepSummary) {
    appendFileSync(
      githubStepSummary,
      `### Guide tutorial: deferred\nThe published set ${version} was not visible on npm within ${minutes} minutes.\n`,
    );
  }
  return { ready: false, version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await waitForPublishedSet({
    releaseTag: env.RELEASE_TAG ?? "",
    eventName: env.EVENT_NAME ?? "workflow_run",
    githubOutput: env.GITHUB_OUTPUT ?? "",
    githubStepSummary: env.GITHUB_STEP_SUMMARY ?? "",
  });
}
