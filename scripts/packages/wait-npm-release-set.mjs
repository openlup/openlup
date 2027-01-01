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

function networkReason(error) {
  return ["TimeoutError", "AbortError"].includes(error?.name) ? "timeout" : "network";
}

function httpFailure(response, now, backoff) {
  const hint = response.headers.get("retry-after");
  if (hint !== null) {
    const until = /^\d+$/u.test(hint) ? now() + Number(hint) * 1000 : Date.parse(hint);
    if (!Number.isNaN(until)) backoff(until);
  }
  return "http-" + response.status;
}

async function archive(url, deadline, fetchImpl, now, backoff) {
  let current;
  try { current = new URL(url); } catch { return "invalid-url"; }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== "https:") return "redirect-refused";
    const signal = remainingSignal(deadline, now);
    if (!signal) return "timeout";
    let response;
    try {
      response = await fetchImpl(current.toString(), { method: "HEAD", redirect: "manual", signal });
    } catch (error) { return networkReason(error); }
    if (response.ok) return "ok";
    if (response.status < 300 || response.status >= 400) return httpFailure(response, now, backoff);
    const location = response.headers.get("location");
    if (!location) return "redirect-refused";
    try { current = new URL(location, current); } catch { return "redirect-refused"; }
  }
  return "redirect-refused";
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
  const start = now(), deadlineMs = start + visibilitySeconds * 1000;
  let delaySeconds = 5, attempt = 0, retryAt = 0;
  const backoff = until => { retryAt = Math.max(retryAt, until); };
  const observations = new Map();
  function observe(pkg, probe, result, began) {
    const elapsedMs = now() - start;
    const key = pkg + "/" + probe;
    const prior = observations.get(key) ?? {};
    if (prior.firstSuccessMs === undefined) {
      if (result === "ok") prior.firstSuccessMs = elapsedMs;
      else prior.lastFailureMs = elapsedMs;
    }
    observations.set(key, prior);
    log(JSON.stringify({ event: "npmVisibility", eventName, pkg, probe, result, attempt, elapsedMs,
      latencyMs: elapsedMs - (began - start), ...prior }));
    return result === "ok";
  }
  async function check(pkg) {
    const began = now(), signal = remainingSignal(deadlineMs, now);
    if (!signal) return false;
    let response;
    try {
      response = await fetchImpl("https://registry.npmjs.org/" + encodeURIComponent(pkg), { headers: { accept: "application/json" }, signal });
    } catch (error) { return observe(pkg, "version", networkReason(error), began); }
    if (!response.ok) return observe(pkg, "version", httpFailure(response, now, backoff), began);
    let doc;
    try { doc = await response.json(); } catch (error) {
      return observe(pkg, "version", signal.aborted ? "timeout" : "invalid-metadata", began);
    }
    const exact = doc?.versions?.[version];
    const visible = observe(pkg, "version", exact?.version === version ? "ok" : "missing", began);
    // Observe all tags in the same response. Only Core gates automatic tutorial readiness.
    const latest = eventName === "workflow_dispatch"
      || observe(pkg, "latest", doc?.["dist-tags"]?.latest === version ? "ok" : "wrong-tag", began);
    const current = pkg !== "@openlup/core" || latest;
    if (!visible || retryAt > now()) return false;
    const head = now();
    const url = exact.dist?.tarball;
    const result = typeof url === "string" ? await archive(url, deadlineMs, fetchImpl, now, backoff) : "missing-url";
    return observe(pkg, "tarball", result, head) && current;
  }
  while (now() < deadlineMs) {
    attempt++;
    const results = [];
    for (let index = 0; index < packages.length && retryAt <= now(); index += 3) {
      results.push(...await Promise.all(packages.slice(index, index + 3).map(check)));
    }
    const ready = packages.length > 0 && results.length === packages.length && results.every(Boolean)
      && (eventName === "workflow_dispatch" || packages.includes("@openlup/core"));
    if (ready && now() < deadlineMs) {
      if (githubOutput) appendFileSync(githubOutput, "ready=true\n");
      return { ready: true, version };
    }
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(Math.max(delaySeconds * 1000, retryAt - now()), remainingMs));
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
  const started = performance.now();
  // Only warm the pinned public image. The gated service step rechecks its digest.
  const warm = process.argv[2] === "--warm-postgres"
    ? import("../ci-image-pull.mjs").then(({ pullWithRetry, readCiImage }) => pullWithRetry(readCiImage("install-proof-postgres")))
        .then(() => "ready", () => "unavailable").then(result => ({ result, ms: Math.round(performance.now() - started) }))
    : undefined;
  await waitForPublishedSet({
    releaseTag: env.RELEASE_TAG ?? "",
    eventName: env.EVENT_NAME ?? "workflow_run",
    githubOutput: env.GITHUB_OUTPUT ?? "",
    githubStepSummary: env.GITHUB_STEP_SUMMARY ?? "",
  });
  const visibilityMs = Math.round(performance.now() - started);
  if (warm) console.log(JSON.stringify({ event: "registrySetup", visibilityMs, postgres: await warm }));
}
