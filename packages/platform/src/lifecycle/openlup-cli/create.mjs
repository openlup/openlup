import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { env as runtimeEnv } from "node:process";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";

const REPOSITORY = "openlup/openlup";
const INPUTS = `https://raw.githubusercontent.com/${REPOSITORY}/main/examples/neutral-store/release-inputs`;
const REGISTRY_ORIGIN = "https://registry.npmjs.org";
const REGISTRY = `${REGISTRY_ORIGIN}/@openlup/core`;
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
// `create` first shipped after 1.17.1, so an older release is created by a newer command through --release.
const OLDER_RELEASES_TO_TRY = 5;
const REQUIRED_PACKAGES = ["@openlup/core", "@openlup/outbox", "@openlup/platform"];
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const ROOT_MANIFEST_KEYS = ["name", "version", ...DEP_SECTIONS, "peerDependenciesMeta", "overrides", "engines", "os", "cpu", "license"];
const ALLOWED_TOP_KEYS = new Set(["name", "version", "lockfileVersion", "requires", "packages"]);
const ALLOWED_ROOT_KEYS = new Set([...ROOT_MANIFEST_KEYS, "private"]);
const ALLOWED_LOCK_ENTRY_KEYS = new Set(["name", "version", "resolved", "integrity", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bin", "cpu", "os", "libc", "engines", "hasInstallScript", "bundleDependencies", "bundledDependencies", "dev", "optional", "devOptional", "peer", "license", "funding"]);
const LOCK_PATH = /^(?:node_modules\/(?:@[^/@]+\/)?[^/@]+)(?:\/node_modules\/(?:@[^/@]+\/)?[^/@]+)*$/u;
const NPM_ERROR_LINE = /npm (?:ERR!|error) /u;
const NPM_OPERATIONAL_ERROR = /npm (?:ERR!|error) code (?:EACCES|EPERM|ENOSPC|ENOMEM|EMFILE|ENFILE|EROFS|EIO|ENOENT|EBUSY|EAGAIN)\b|Exit prior to config file resolving|FATAL ERROR:/u;
const TARGET_ARCHIVE_MANIFESTS = ["examples/neutral-store/package.json", "config/openlup-packages.json", "packages/core/package.json", "packages/outbox/package.json", "packages/platform/package.json"];
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const COMMIT_SHA = /^[a-f0-9]{40}$/u;
const AGENT_RULES_BLOCK = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
const EXTRACTOR_HELPER_PATHS = ["scripts/packages/pack-manifest-input.ts", "scripts/packages/package-manifest-policy.ts", "config/openlup-packages.json"];
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_UNCOMPRESSED_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_TAR_META_BYTES = 1024 * 1024;
const ALLOWED_TAR_TYPES = new Set(["\0", "0", "5"]);

class ReleaseVerificationError extends Error {}
const failVerify = message => { throw new ReleaseVerificationError(message); };
const parseJson = (bytes, message) => { try { return JSON.parse(String(bytes)); } catch { failVerify(message); } };

const isPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const sha256Hex = bytes => createHash("sha256").update(bytes).digest("hex");
const sha512Sri = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const expectedTarballUrl = (name, version) => `${REGISTRY_ORIGIN}/${name}/-/${name.includes("/") ? name.slice(name.indexOf("/") + 1) : name}-${version}.tgz`;
const sortPairs = pairs => pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
const canon = (v, sort = true) => isPlainObject(v)
  ? `{${(sort ? Object.keys(v).sort() : Object.keys(v)).map(k => `${JSON.stringify(k)}:${canon(v[k], sort)}`).join(",")}}`
  : Array.isArray(v) ? `[${v.map(x => canon(x, sort)).join(",")}]` : JSON.stringify(v);

async function download(url, fetchImpl, signal) {
  const timeout = AbortSignal.timeout(120_000);
  const response = await fetchImpl(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

/** Both files are committed after a release is qualified, so npm can be ahead of them. */
async function releaseInputs(release, fetchImpl) {
  const base = `${INPUTS}/openlup-core-v${release}`;
  const [manifest, lockfile] = await Promise.all([
    download(`${base}/manifest.json`, fetchImpl), download(`${base}/package-lock.json`, fetchImpl),
  ]);
  return manifest && lockfile ? { manifest, lockfile } : undefined;
}

function compareReleases(left, right) {
  const [a, b] = [left, right].map(value => value.split(".").map(Number));
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function newestCreatable(release, installedPins, work, fetchImpl) {
  const { versions = {} } = JSON.parse(String(await download(REGISTRY, fetchImpl) ?? "{}"));
  const older = Object.keys(versions).filter(value => RELEASE.test(value) && compareReleases(value, release) < 0)
    .sort(compareReleases).reverse().slice(0, OLDER_RELEASES_TO_TRY);
  for (const candidate of older) {
    const inputs = await releaseInputs(candidate, fetchImpl);
    if (!inputs) continue;
    let probeDir;
    try {
      const { commit, pin, lock } = await admitReleaseInputs(candidate, inputs, installedPins, work, fetchImpl);
      probeDir = await fs.mkdtemp(join(work, "probe-"));
      await downloadAndVerifyArchive(candidate, commit, pin, lock, probeDir, fetchImpl);
      return candidate;
    } catch (error) { if (!(error instanceof ReleaseVerificationError)) throw error; }
    finally { if (probeDir) await fs.rm(probeDir, { recursive: true, force: true }); }
  }
  return undefined;
}

function validateReleaseManifest(rawBytes, release) {
  const manifest = parseJson(rawBytes, `The release manifest for OpenLup ${release} is not valid JSON.`), badMsg = `The release manifest is invalid or does not match OpenLup ${release}.`;
  if (!isPlainObject(manifest) || manifest.schemaVersion !== 2 || typeof manifest.commit !== "string"
    || !COMMIT_SHA.test(manifest.commit) || !Array.isArray(manifest.packages) || Object.keys(manifest).some(key => !["schemaVersion", "commit", "packages"].includes(key))) failVerify(badMsg);
  const expected = new Set(REQUIRED_PACKAGES), integrities = new Map();
  for (const entry of manifest.packages) {
    if (!isPlainObject(entry) || typeof entry.name !== "string" || !expected.has(entry.name) || integrities.has(entry.name)
      || entry.version !== release || typeof entry.integrity !== "string" || !SHA512_SRI.test(entry.integrity)) failVerify(badMsg);
    integrities.set(entry.name, entry.integrity);
  }
  if (integrities.size !== REQUIRED_PACKAGES.length) failVerify(badMsg);
  return { commit: manifest.commit, integrities };
}

function validateReleaseLockfile(rawBytes, release, integrities) {
  const errMsg = `The release lockfile does not match the release manifest for OpenLup ${release}.`;
  const lock = parseJson(rawBytes, `The release lockfile for OpenLup ${release} is not valid JSON.`);
  if (!isPlainObject(lock) || lock.lockfileVersion !== 3 || !isPlainObject(lock.packages) || !Object.keys(lock).every(k => ALLOWED_TOP_KEYS.has(k))) failVerify(errMsg);
  const seen = new Set();
  for (const path of Object.keys(lock.packages)) {
    if (path && (path.startsWith("/") || path.includes("\\") || path.includes("%") || !LOCK_PATH.test(path) || path.split("/").some(p => !p || p === "." || p === ".."))) failVerify(errMsg);
    if (seen.has(path.toLowerCase())) failVerify(errMsg);
    seen.add(path.toLowerCase());
  }
  const rootEntry = lock.packages[""];
  if (!isPlainObject(rootEntry) || !isPlainObject(rootEntry.dependencies) || !Object.keys(rootEntry).every(k => ALLOWED_ROOT_KEYS.has(k))
    || lock.name !== rootEntry.name || lock.version !== rootEntry.version || (lock.requires !== undefined && lock.requires !== true)) failVerify(errMsg);
  for (const name of REQUIRED_PACKAGES) if (rootEntry.dependencies[name] !== release) failVerify(errMsg);
  for (const section of DEP_SECTIONS) {
    const deps = rootEntry[section];
    if (deps === undefined) continue;
    if (!isPlainObject(deps)) failVerify(errMsg);
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version !== "string" || !version) failVerify(errMsg);
      if (name.startsWith("@openlup/") && (section !== "dependencies" || !integrities.has(name) || version !== release)) failVerify(errMsg);
    }
  }
  const allowed = new Set();
  for (const [name, integrity] of integrities) {
    const pkgPath = `node_modules/${name}`, entry = lock.packages[pkgPath];
    if (!isPlainObject(entry) || entry.link || !Object.keys(entry).every(k => ALLOWED_LOCK_ENTRY_KEYS.has(k))
      || (entry.name !== undefined && entry.name !== name) || entry.version !== release
      || entry.integrity !== integrity || entry.resolved !== expectedTarballUrl(name, release)) failVerify(errMsg);
    allowed.add(pkgPath);
  }
  for (const [pkgPath, entry] of Object.entries(lock.packages)) {
    if (!pkgPath || allowed.has(pkgPath)) continue;
    const pkgName = pkgPath.slice(pkgPath.lastIndexOf("node_modules/") + 13);
    if (!isPlainObject(entry) || entry.link || !Object.keys(entry).every(k => ALLOWED_LOCK_ENTRY_KEYS.has(k))
      || typeof entry.version !== "string" || !entry.version || typeof entry.resolved !== "string"
      || typeof entry.integrity !== "string" || !SHA512_SRI.test(entry.integrity)
      || (entry.name !== undefined && entry.name !== pkgName) || entry.resolved !== expectedTarballUrl(pkgName, entry.version)) failVerify(errMsg);
    let decoded;
    try { decoded = decodeURIComponent(entry.resolved); } catch { failVerify(errMsg); }
    const refs = [pkgPath, entry.name, entry.resolved, decoded, ...DEP_SECTIONS.flatMap(s => Object.entries(entry[s] ?? {}).flat())];
    if (refs.some(v => typeof v === "string" && /@openlup\/|%40openlup/iu.test(v))) failVerify(errMsg);
  }
  verifyLockfileReachability(lock.packages, release, errMsg);
  return lock;
}

function verifyLockfileReachability(pkgs, release, errMsg) {
  const parentOf = p => (p.includes("/node_modules/") ? p.slice(0, p.lastIndexOf("/node_modules/")) : "");
  const resolvePath = (from, name) => {
    for (let cur = from; ; cur = parentOf(cur)) {
      const c = cur ? `${cur}/node_modules/${name}` : `node_modules/${name}`;
      if (Object.hasOwn(pkgs, c)) return c;
      if (!cur) return null;
    }
  };
  const mask = new Map(), q = [], mark = (p, b) => { const prev = mask.get(p) ?? 0; if ((prev & b) !== b) { mask.set(p, prev | b); q.push([p, b]); return true; } return false; };
  const walk = (from, deps, opt, bit) => { for (const n of Object.keys(deps ?? {})) { const t = resolvePath(from, n); if (t) mark(t, opt ? ((bit & 3) ? 2 : 8) : bit); } };
  const root = pkgs[""], v1 = compareReleases(release, "1.0.0") >= 0;
  walk("", root.dependencies, false, 1); walk("", root.optionalDependencies, true, 1); walk("", root.devDependencies, false, 4);
  for (const n of Object.keys(root.peerDependencies ?? {})) if (!root.peerDependenciesMeta?.[n]?.optional) walk("", { [n]: 1 }, false, 1);
  for (let changed = true; changed;) {
    changed = false;
    while (q.length) {
      const [p, b] = q.shift(), e = pkgs[p], up = parentOf(p);
      walk(p, e.dependencies, false, b); walk(p, e.optionalDependencies, true, b);
      for (const n of Object.keys(e.peerDependencies ?? {})) if (!e.peerDependenciesMeta?.[n]?.optional) walk(up, { [n]: 1 }, false, b);
      changed = true;
    }
    for (const [p, b] of [["", 1], ...mask.entries()]) for (const n of Object.keys(pkgs[p].peerDependencies ?? {})) if (pkgs[p].peerDependenciesMeta?.[n]?.optional) {
      const t = resolvePath(p ? parentOf(p) : "", n);
      if (t && mask.has(t) && mark(t, (b & 3) ? 2 : 8)) changed = true;
    }
  }
  for (const [p, e] of Object.entries(pkgs)) {
    if (!p) continue;
    if (["dev", "optional", "devOptional", "peer"].some(k => e[k] !== undefined && typeof e[k] !== "boolean")) failVerify(errMsg);
    const m = mask.get(p) ?? 0, dev = Boolean(e.dev), opt = Boolean(e.optional), devOpt = Boolean(e.devOptional);
    if (!m || ((m & 1) ? (dev || opt || devOpt) : (m & 6) === 4 ? (!dev || opt || devOpt)
      : (m & 6) === 2 ? (dev || !opt || devOpt) : m === 8 ? (!dev || !opt || devOpt) : (v1 ? (dev || opt || !devOpt) : (opt || devOpt === dev)))) failVerify(errMsg);
  }
}

async function verifyLockfileGraph(lock, rawLockBytes, release, work) {
  const dir = await fs.mkdtemp(join(work, "lockcheck-")), cacheDir = join(dir, "cache"), userRc = join(dir, "user.npmrc"), globalRc = join(dir, "global.npmrc");
  const rootEntry = lock.packages[""], manifest = Object.fromEntries(ROOT_MANIFEST_KEYS.filter(k => rootEntry[k] !== undefined).map(k => [k, rootEntry[k]]));
  const env = Object.fromEntries(Object.entries(runtimeEnv).filter(([k]) => !/^(?:npm_|node_env$)/iu.test(k)));
  const runNpm = args => new Promise((done, fail) => {
    const child = spawn("npm", [...args, "--include=dev", "--offline", "--cache", cacheDir, "--userconfig", userRc, "--globalconfig", globalRc], { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { if (stderr.length < 65536) stderr += chunk; });
    child.on("error", () => fail(new Error("npm could not be started.")));
    child.on("close", code => code === 0 ? done()
      : code !== null && NPM_ERROR_LINE.test(stderr) && !NPM_OPERATIONAL_ERROR.test(stderr) ? fail(new ReleaseVerificationError(`The release lockfile for OpenLup ${release} failed consistency verification.`))
        : (stderr && process.stderr.write(stderr), fail(new Error(`npm ${args[0]} ended with ${code}.`))));
  });
  try {
    await Promise.all([fs.mkdir(cacheDir), fs.writeFile(userRc, ""), fs.writeFile(globalRc, ""), fs.writeFile(join(dir, "package.json"), JSON.stringify(manifest)), fs.writeFile(join(dir, "package-lock.json"), rawLockBytes)]);
    await runNpm(["ci", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps=false", "--force=false"]);
    await runNpm(["ls", "--all", "--package-lock-only"]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function normBin(bin, pkgName) {
  if (bin === undefined) return undefined;
  const map = typeof bin === "string" ? { [pkgName.includes("/") ? pkgName.slice(pkgName.indexOf("/") + 1) : pkgName]: bin } : bin;
  if (!isPlainObject(map)) return map;
  const out = {};
  for (const [k, v] of Object.entries(map)) { if (typeof v !== "string" || !v || v.startsWith("/") || v.includes("\\") || v.split("/").includes("..")) return null; out[k] = v.replace(/^\.\//u, ""); }
  return out;
}

function matchesRegistryMeta(entry, meta, pkgName) {
  const norm = v => (v === undefined || (isPlainObject(v) && Object.keys(v).length === 0) ? undefined : v);
  const isStrArr = v => Array.isArray(v) && v.every(x => typeof x === "string" && x.length > 0);
  const normFund = f => (typeof f === "string" ? { url: f } : Array.isArray(f) ? f.map(normFund) : f);
  const metaOpt = isPlainObject(meta.optionalDependencies) ? meta.optionalDependencies : undefined;
  const metaDeps = isPlainObject(meta.dependencies) ? Object.fromEntries(Object.entries(meta.dependencies).filter(([k, v]) => !metaOpt || metaOpt[k] !== v)) : meta.dependencies;
  const metaInstall = Boolean(meta.hasInstallScript || (isPlainObject(meta.scripts) && (meta.scripts.preinstall || meta.scripts.install || meta.scripts.postinstall)));
  const eBin = normBin(entry.bin, pkgName), mBin = normBin(meta.bin, pkgName);
  if (eBin === null || mBin === null || canon(eBin) !== canon(mBin)) return false;
  return canon(norm(entry.dependencies)) === canon(norm(metaDeps))
    && (entry.hasInstallScript === undefined || typeof entry.hasInstallScript === "boolean") && Boolean(entry.hasInstallScript) === metaInstall
    && canon(entry.bundleDependencies ?? entry.bundledDependencies) === canon(meta.bundleDependencies ?? meta.bundledDependencies)
    && canon(entry.license) === canon(meta.license) && canon(normFund(entry.funding)) === canon(normFund(meta.funding))
    && ["cpu", "os", "libc"].every(k => (entry[k] === undefined || isStrArr(entry[k])) && canon(entry[k]) === canon(meta[k]))
    && ["optionalDependencies", "peerDependencies", "peerDependenciesMeta", "engines"].every(k => canon(norm(entry[k])) === canon(norm(meta[k])));
}

async function verifyRegistryPackages(lock, release, integrities, fetchImpl) {
  const items = new Map([...integrities].map(([name, integrity]) => [`${name}@${release}`, { name, version: release, integrity, entries: [] }]));
  for (const [pkgPath, entry] of Object.entries(lock.packages)) {
    if (!pkgPath) continue;
    const name = pkgPath.slice(pkgPath.lastIndexOf("node_modules/") + 13), key = `${name}@${entry.version}`, cur = items.get(key);
    if (cur && cur.integrity !== entry.integrity) failVerify(`The release lockfile has conflicting integrity values for ${key}.`);
    if (cur) cur.entries.push(entry); else items.set(key, { name, version: entry.version, integrity: entry.integrity, entries: [entry] });
  }
  const queue = [...items.values()], ac = new AbortController();
  let verifyError, opError;
  await Promise.allSettled(Array.from({ length: Math.min(12, queue.length) }, async () => {
    while (!ac.signal.aborted && queue.length) {
      const { name, version, integrity, entries } = queue.shift();
      try {
        const raw = await download(`${REGISTRY_ORIGIN}/${encodeURIComponent(name)}/${version}`, fetchImpl, ac.signal);
        if (!raw) failVerify(`Registry metadata for ${name}@${version} was not found.`);
        const meta = parseJson(raw, `Registry integrity check failed for ${name}@${version}.`);
        if (!isPlainObject(meta) || meta.name !== name || meta.version !== version || !isPlainObject(meta.dist)
          || meta.dist.integrity !== integrity || meta.dist.tarball !== expectedTarballUrl(name, version)
          || !entries.every(entry => matchesRegistryMeta(entry, meta, name))) failVerify(`Registry integrity check failed for ${name}@${version}.`);
      } catch (error) {
        if (error instanceof ReleaseVerificationError) verifyError ??= error;
        else if (!(ac.signal.aborted && (error === ac.signal.reason || error?.name === "AbortError"))) opError ??= error;
        ac.abort(); return;
      }
    }
  }));
  if (opError) throw opError;
  if (verifyError) throw verifyError;
}

async function admitReleaseInputs(release, inputs, installedPins, work, fetchImpl) {
  const { commit, integrities } = validateReleaseManifest(inputs.manifest, release);
  const lock = validateReleaseLockfile(inputs.lockfile, release, integrities);
  await verifyLockfileGraph(lock, inputs.lockfile, release, work);
  await verifyRegistryPackages(lock, release, integrities, fetchImpl);
  const pin = await resolveTrustedPin(release, installedPins, integrities.get("@openlup/platform"), fetchImpl);
  return { commit, pin, lock };
}

function readCString(buffer, start, end) {
  const nul = buffer.indexOf(0, start);
  return buffer.toString("utf8", start, nul !== -1 && nul < end ? nul : end);
}

function verifyTarChecksum(header) {
  const raw = header.toString("utf8", 148, 156).replace(/\0.*$/u, "").trim();
  if (!/^[0-7]+$/u.test(raw)) failVerify("The downloaded source archive header is malformed.");
  const expected = Number.parseInt(raw, 8);
  let unsignedSum = 0, signedSum = 0;
  for (let i = 0; i < 512; i += 1) { const b = i >= 148 && i < 156 ? 0x20 : header[i]; unsignedSum += b; signedSum += b < 128 ? b : b - 256; }
  if (expected !== unsignedSum && expected !== signedSum) failVerify("The downloaded source archive header is malformed.");
}

function parseTarSize(header) {
  if ((header[124] & 0x80) !== 0) {
    if (header[124] === 0xff) failVerify("The downloaded source archive header is malformed.");
    let value = BigInt(header[124] & 0x7f);
    for (let i = 125; i < 136; i += 1) value = (value << 8n) | BigInt(header[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) failVerify("The downloaded source archive header is malformed.");
    return Number(value);
  }
  const raw = header.toString("utf8", 124, 136).replace(/\0.*$/u, "").trim();
  if (raw && !/^[0-7]+$/u.test(raw)) failVerify("The downloaded source archive header is malformed.");
  return raw ? Number.parseInt(raw, 8) : 0;
}

function parsePaxPath(payload) {
  let pos = 0, paxPath;
  while (pos < payload.length) {
    const space = payload.indexOf(0x20, pos), length = space === -1 ? -1 : Number(payload.toString("utf8", pos, space));
    if (!Number.isSafeInteger(length) || length <= 0 || pos + length > payload.length) failVerify("The downloaded source archive header is malformed.");
    const record = payload.toString("utf8", space + 1, pos + length).replace(/\n$/u, ""), eq = record.indexOf("=");
    if (eq !== -1 && record.slice(0, eq) === "path") paxPath = record.slice(eq + 1);
    pos += length;
  }
  return paxPath;
}

/** Streams and validates every tar.gz entry before disk extraction, returning file payloads when requested. */
export async function inspectTarGz(archiveBytes, expectedPrefix, { collectPath, collectPaths } = {}) {
  if (archiveBytes.length > MAX_ARCHIVE_BYTES) failVerify("The downloaded source archive exceeds the size limit.");
  const targets = collectPaths ? new Set(collectPaths) : (collectPath ? new Set([collectPath]) : null), gunzip = createGunzip();
  gunzip.on("error", () => {}); gunzip.end(archiveBytes);
  const iter = gunzip[Symbol.asyncIterator](), queue = [];
  let available = 0, totalUncompressed = 0, done = false;
  const pull = async () => {
    if (done) return false;
    let next;
    try { next = await iter.next(); } catch { failVerify("The downloaded source archive is corrupted or truncated."); }
    if (next.done) { done = true; return false; }
    totalUncompressed += next.value.length;
    if (totalUncompressed > MAX_UNCOMPRESSED_ARCHIVE_BYTES) failVerify("The downloaded source archive exceeds the size limit.");
    if (next.value.length > 0) { queue.push(next.value); available += next.value.length; }
    return true;
  };
  const readExact = async (bytes, allowEof = false) => {
    if (bytes === 0) return Buffer.alloc(0);
    while (available < bytes) if (!await pull()) { if (allowEof && available === 0) return null; failVerify("The downloaded source archive is truncated."); }
    const out = Buffer.allocUnsafe(bytes);
    for (let written = 0; written < bytes;) {
      const head = queue[0], take = Math.min(head.length, bytes - written);
      head.copy(out, written, 0, take); written += take; available -= take;
      if (take === head.length) queue.shift(); else queue[0] = head.subarray(take);
    }
    return out;
  };
  const skipExact = async bytes => {
    for (let rem = bytes; rem > 0;) {
      while (available === 0) if (!await pull()) failVerify("The downloaded source archive is truncated.");
      const head = queue[0], drop = Math.min(head.length, rem);
      rem -= drop; available -= drop;
      if (drop === head.length) queue.shift(); else queue[0] = head.subarray(drop);
    }
  };
  let paxPath, gnuLongName, sawEnd = false;
  const collected = new Map();
  try {
    for (;;) {
      const header = await readExact(512, true);
      if (!header) break;
      if (header.every(byte => byte === 0)) { paxPath = gnuLongName = undefined; sawEnd = true; continue; }
      if (sawEnd) failVerify("The downloaded source archive header is malformed.");
      verifyTarChecksum(header);
      const size = parseTarSize(header), padded = Math.ceil(size / 512) * 512, typeflag = String.fromCharCode(header[156]);
      if (typeflag === "g") { await skipExact(padded); paxPath = gnuLongName = undefined; continue; }
      if (typeflag === "x" || typeflag === "L") {
        if (size > MAX_TAR_META_BYTES) failVerify("The downloaded source archive header is malformed.");
        const payload = await readExact(size); await skipExact(padded - size);
        if (typeflag === "x") { const nextPath = parsePaxPath(payload); if (nextPath !== undefined) paxPath = nextPath; }
        else gnuLongName = readCString(payload, 0, payload.length);
        continue;
      }
      const rawName = paxPath ?? gnuLongName ?? (() => { const n = readCString(header, 0, 100), p = readCString(header, 345, 500); return p ? `${p}/${n}` : n; })();
      paxPath = gnuLongName = undefined;
      const rawMode = header.toString("utf8", 100, 108).replace(/\0.*$/u, "").trim(), mode = /^[0-7]+$/u.test(rawMode) ? Number.parseInt(rawMode, 8) : -1;
      if (!ALLOWED_TAR_TYPES.has(typeflag) || readCString(header, 157, 257).length > 0 || mode < 0 || (mode & 0o7000) !== 0) failVerify("The downloaded source archive contains an unsafe entry.");
      if (!rawName || rawName.startsWith("/") || rawName.includes("\\") || rawName.includes("\0")) failVerify("The downloaded source archive contains an unsafe path.");
      const normalized = rawName.replace(/\/+$/u, ""), parts = normalized.split("/");
      if (!normalized || parts.some(part => part === "" || part === "." || part === "..") || parts[0] !== expectedPrefix) failVerify("The downloaded source archive contains an unsafe path.");
      const starterFile = normalized.startsWith(`${expectedPrefix}/examples/neutral-store/`) && !normalized.startsWith(`${expectedPrefix}/examples/neutral-store/release-inputs/`);
      if (typeflag === "5" ? (mode & 0o700) !== 0o700 : ((mode & (starterFile ? 0o600 : 0o400)) !== (starterFile ? 0o600 : 0o400))) failVerify("The downloaded source archive contains an unsafe entry.");
      if (targets?.has(normalized) && (typeflag === "0" || typeflag === "\0")) {
        if (size > 16 * 1024 * 1024) failVerify("The downloaded package manifest exceeds the size limit.");
        if (collected.has(normalized)) failVerify("The downloaded source archive contains a duplicate entry.");
        collected.set(normalized, await readExact(size)); await skipExact(padded - size);
      } else await skipExact(padded);
    }
    return collectPaths ? collected : collected.get(collectPath);
  } finally { gunzip.destroy(); }
}

async function resolveTrustedPin(release, installedPins, platformIntegrity, fetchImpl) {
  const errMsg = `No trusted starter digest is pinned for OpenLup ${release}.`;
  let pin = isPlainObject(installedPins) && Object.hasOwn(installedPins, release) ? installedPins[release] : undefined;
  if (!pin) {
    const tgzBytes = await download(expectedTarballUrl("@openlup/platform", release), fetchImpl);
    if (!tgzBytes || sha512Sri(tgzBytes) !== platformIntegrity) failVerify(errMsg);
    const manifestBytes = await inspectTarGz(tgzBytes, "package", { collectPath: "package/package.json" });
    const pkg = parseJson(manifestBytes ?? failVerify(errMsg), errMsg);
    if (!isPlainObject(pkg) || pkg.name !== "@openlup/platform" || pkg.version !== release || !isPlainObject(pkg.openlupStarterSnapshots)) failVerify(errMsg);
    pin = Object.hasOwn(pkg.openlupStarterSnapshots, release) ? pkg.openlupStarterSnapshots[release] : undefined;
  }
  if (!isPlainObject(pin) || typeof pin.extractor !== "string" || !SHA256_HEX.test(pin.extractor)
    || typeof pin.rules !== "string" || !SHA256_HEX.test(pin.rules)
    || (pin.snapshot !== undefined && (typeof pin.snapshot !== "string" || !SHA256_HEX.test(pin.snapshot)))) failVerify(errMsg);
  return pin;
}

async function safeLstat(target, optional = false) {
  try { return await fs.lstat(target); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") { if (optional) return null; failVerify("The downloaded source archive is incomplete or failed integrity verification."); }
    throw error;
  }
}

async function lstatNoSymlinkPath(root, relPath, { optional = false } = {}) {
  let current = root;
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    const stat = await safeLstat(current = join(current, parts[i]), optional);
    if (!stat) return null;
    if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) failVerify("The downloaded source archive contains an unsafe entry.");
  }
  return current;
}

async function assertOrdinaryDirectory(dir) {
  const stat = await safeLstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o700) !== 0o700) failVerify("The downloaded source archive contains an unsafe entry.");
}

async function collectStarterTree(extractedRoot, relDir, pairs) {
  const absDir = join(extractedRoot, relDir);
  await assertOrdinaryDirectory(absDir);
  for (const name of (await fs.readdir(absDir)).sort()) {
    const relPath = `${relDir}/${name}`;
    if (relPath === "examples/neutral-store/release-inputs") continue;
    const absPath = join(absDir, name), stat = await fs.lstat(absPath);
    if (stat.isSymbolicLink()) failVerify("The downloaded source archive contains an unsafe entry.");
    if (stat.isDirectory()) await collectStarterTree(extractedRoot, relPath, pairs);
    else if (stat.isFile() && (stat.mode & 0o600) === 0o600) pairs.push([relPath, (stat.mode & 0o100) ? "100755" : "100644", sha256Hex(await fs.readFile(absPath))]);
    else failVerify("The downloaded source archive contains an unsafe entry.");
  }
}

function verifyArchiveManifests(collected, prefix, release, lock) {
  const errMsg = `The downloaded source archive for OpenLup ${release} is incomplete or failed integrity verification.`;
  const app = parseJson(collected.get(`${prefix}/examples/neutral-store/package.json`) ?? failVerify(errMsg), `The starter package manifest for OpenLup ${release} is invalid.`);
  if (!isPlainObject(app)) failVerify(`The starter package manifest for OpenLup ${release} is invalid.`);
  delete app.providerQualification;
  const expected = new Set(REQUIRED_PACKAGES);
  for (const s of DEP_SECTIONS) for (const k of Object.keys(app[s] ?? {})) if (k.startsWith("@openlup/")) {
    if (!expected.has(k)) failVerify(`The starter package manifest for OpenLup ${release} references an unexpected package.`);
    app[s][k] = release;
  }
  const rootPkg = lock?.packages[""];
  if (rootPkg && ROOT_MANIFEST_KEYS.some(k => canon(rootPkg[k], k !== "overrides") !== canon(app[k], k !== "overrides"))) failVerify(`The release lockfile does not match the starter package manifest for OpenLup ${release}.`);
  const inv = parseJson(collected.get(`${prefix}/config/openlup-packages.json`) ?? failVerify(errMsg), errMsg);
  const published = isPlainObject(inv) && Array.isArray(inv.packages) ? inv.packages.filter(item => isPlainObject(item) && item.publish) : [];
  const seenPkg = new Set();
  if (published.length !== REQUIRED_PACKAGES.length) failVerify(errMsg);
  for (const item of published) {
    if (typeof item.name !== "string" || !expected.has(item.name) || seenPkg.has(item.name) || typeof item.directory !== "string") failVerify(errMsg);
    seenPkg.add(item.name);
    const pkg = parseJson(collected.get(`${prefix}/${item.directory}/package.json`) ?? failVerify(errMsg), errMsg);
    if (!isPlainObject(pkg) || pkg.name !== item.name || pkg.version !== release) failVerify(errMsg);
  }
}

export async function verifyExtractedArchive(extractedRoot, release, pin, _lock) {
  const failMsg = `The downloaded source archive for OpenLup ${release} failed integrity verification.`;
  await assertOrdinaryDirectory(extractedRoot); await assertOrdinaryDirectory(join(extractedRoot, "examples"));
  const pairs = [];
  await collectStarterTree(extractedRoot, "examples/neutral-store", pairs);
  for (const relPath of EXTRACTOR_HELPER_PATHS) {
    const full = await lstatNoSymlinkPath(extractedRoot, relPath, { optional: true });
    if (!full) continue;
    if (((await fs.lstat(full)).mode & 0o400) !== 0o400) failVerify(failMsg);
    pairs.push([relPath, ((await fs.lstat(full)).mode & 0o100) ? "100755" : "100644", sha256Hex(await fs.readFile(full))]);
  }
  if (!pairs.some(([path]) => path === "examples/neutral-store/extract.mjs") || sha256Hex(JSON.stringify(sortPairs(pairs))) !== pin.extractor) failVerify(failMsg);
  const rules = AGENT_RULES_BLOCK.exec(await fs.readFile(await lstatNoSymlinkPath(extractedRoot, "examples/neutral-store/AGENTS.template.md"), "utf8"))?.[0];
  if (!rules || sha256Hex(rules) !== pin.rules) failVerify(failMsg);
  const snapshotPath = await lstatNoSymlinkPath(extractedRoot, `examples/neutral-store/release-inputs/openlup-core-v${release}/snapshot.json`, { optional: true });
  if (snapshotPath && (!pin.snapshot || sha256Hex(await fs.readFile(snapshotPath)) !== pin.snapshot)) failVerify(failMsg);
}

async function downloadAndVerifyArchive(release, commit, pin, lock, workDir, fetchImpl) {
  const archive = await download(`https://github.com/${REPOSITORY}/archive/${commit}.tar.gz`, fetchImpl);
  if (!archive) failVerify(`The source archive of ${commit} was not found.`);
  if (archive.length > MAX_ARCHIVE_BYTES) failVerify("The downloaded source archive exceeds the size limit.");
  const prefix = `openlup-${commit}`, source = join(workDir, "source.tar.gz"), extractedRoot = join(workDir, prefix);
  verifyArchiveManifests(await inspectTarGz(archive, prefix, { collectPaths: TARGET_ARCHIVE_MANIFESTS.map(p => `${prefix}/${p}`) }), prefix, release, lock);
  await fs.writeFile(source, archive);
  await run("tar", ["-xzf", source, "-C", workDir], workDir);
  await verifyExtractedArchive(extractedRoot, release, pin, lock);
  return extractedRoot;
}

/** Child output goes to stderr: stdout holds only the result. */
function run(command, args, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", 2, 2] });
    child.on("error", () => fail(new Error(`${command} could not be started.`)));
    child.on("close", code => code === 0 ? done() : fail(new Error(`${command} ${basename(args[0])} ended with ${code}.`)));
  });
}

async function isFree(target) {
  try { return (await fs.readdir(target)).length === 0; }
  catch (error) { return error.code === "ENOENT"; }
}

/** Quotes one POSIX shell word, only when it holds a character the shell could interpret. */
function shellWord(value) {
  return /^[\w./@%+,:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function formatBriefFinding(finding) {
  const { file, row, column, pointer } = finding.location;
  const where = [file, row === null ? "" : `row ${row}`, column === null ? "" : `column ${column}`, pointer].filter(Boolean).join(", ");
  return `${finding.code}${where ? ` (${where})` : ""}\nObserved: ${finding.observed}\nCause: ${finding.cause}\nFix: ${finding.fix}\nRecheck: ${finding.recheck}`;
}

/** Downloads one release of the starter store and hands it to that release's own extractor. */
export async function runCreate(args, { emit, refuse, renderFinding, cliFinding, setJson, fetchImpl = fetch, starterPins, checkBrief }) {
  const usage = "openlup create <directory> [--release X.Y.Z] [--brief <file>] [--json]";
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      release: { type: "string" }, brief: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    return refuse(64, "OPENLUP_E_CLI_INPUT", "create received an unknown option or an option with a wrong value.", `Run ${usage}`);
  }
  const { values, positionals } = parsed;
  setJson(values.json === true);
  if (values.help) return emit({ command: "create", state: "complete", exitCode: 0, help: usage }, usage);
  const installedPkg = JSON.parse(await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8"));
  const installed = installedPkg.version;
  const release = values.release ?? installed;
  if (positionals.length !== 1 || !RELEASE.test(release) || values.brief === "") {
    return refuse(64, "OPENLUP_E_CLI_INPUT", "create takes one directory, an optional exact stable release, and an optional brief path.", `Run ${usage}`);
  }
  const directory = positionals[0];
  const target = resolve(directory);
  const briefArg = values.brief !== undefined ? ` --brief ${shellWord(values.brief)}` : "";
  const command = version => `npx @openlup/platform create ${shellWord(directory)}${version ? ` --release ${version}` : ""}${briefArg}`;
  const fail = (observed, cause, fix, recheck = command(values.release)) => {
    const finding = cliFinding("OPENLUP_E_CLI_FAILURE", observed, cause, fix, recheck);
    emit({ command: "create", state: "failed", exitCode: 74, findings: [finding] }, renderFinding(finding));
  };
  let validatedBrief;
  if (values.brief !== undefined) {
    const briefPath = resolve(values.brief);
    const briefRecheck = `openlup create ${shellWord(directory)}${values.release ? ` --release ${values.release}` : ""}${briefArg}${values.json ? " --json" : ""}`;
    // eslint-disable-next-line openlup/import-boundaries -- tool entry, not a platform module: it loads the installed package's published entry by name, exactly as an adopter's process would; the module graph forbids this for modules, and the file lives in lifecycle only because src holds module directories only
    const checkBriefImpl = checkBrief ?? (await import("@openlup/platform/lifecycle")).checkStoreBrief;
    const report = await checkBriefImpl({ briefPath, recheck: briefRecheck });
    if (report.status === "refused") {
      const lines = [
        "The brief was refused before creating the store. The target directory was left untouched.",
        ...report.findings.map(formatBriefFinding),
        ...(report.omittedFindings ? [`${report.omittedFindings} more findings are not shown.`] : []),
      ];
      return emit({ command: "create", state: "refused", exitCode: 1, briefPath, findings: report.findings, omittedFindings: report.omittedFindings }, lines.join("\n\n"));
    }
    validatedBrief = { path: briefPath, brief: report.brief };
  }
  if (!await isFree(target)) {
    return fail(`${target} is not an empty directory.`, "create never writes over existing files.", "Name a new or empty directory.");
  }

  const installedPins = starterPins ?? installedPkg.openlupStarterSnapshots;
  // The random part keeps a store apart from another directory of this name and from the data of a removed store.
  const composeProject = [...(basename(target).toLowerCase().slice(0, 30).match(/[a-z0-9]+/gu) ?? ["store"]), randomBytes(4).toString("hex")].join("-");
  const progress = text => process.stderr.write(`${text}\n`);
  const work = await fs.mkdtemp(join(tmpdir(), "openlup-create-"));
  try {
    progress(`Downloading the starter store of OpenLup ${release}.`);
    const inputs = await releaseInputs(release, fetchImpl);
    if (!inputs) {
      const older = await newestCreatable(release, installedPins, work, fetchImpl);
      return fail(`The starter store of ${release} is not available yet.`,
        "Its manifest and lockfile are published after the npm packages, once the release is qualified.",
        older ? `Create the newest available store, ${older}: ${command(older)}` : "Name an earlier stable release with --release.",
        older ? command(older) : undefined);
    }
    const { commit, pin, lock } = await admitReleaseInputs(release, inputs, installedPins, work, fetchImpl);
    const extractedRoot = await downloadAndVerifyArchive(release, commit, pin, lock, work, fetchImpl);
    const [manifest, lockfile] = ["manifest.json", "package-lock.json"].map(name => join(work, name));
    await Promise.all([fs.writeFile(manifest, inputs.manifest), fs.writeFile(lockfile, inputs.lockfile)]);
    await run(process.execPath, [join(extractedRoot, "examples/neutral-store/extract.mjs"), target,
      "--mode", "released", "--set-version", release, "--source-revision", commit, "--manifest", manifest, "--lockfile", lockfile], work);
    // Compose and every lifecycle command read this file, so the store keeps its own containers and data after each stop.
    await fs.writeFile(join(target, ".env"), `COMPOSE_PROJECT_NAME=${composeProject}\n`);
    progress("Installing the packages from the release lockfile.");
    await run("npm", ["ci"], target);
  } catch (error) {
    if (error instanceof ReleaseVerificationError) return fail(`The store was not created: ${error.message}`,
      "Release verification stopped before writing or running the starter; the target directory was left untouched.",
      `Leave ${target} untouched, wait for corrected release inputs or verified npm metadata, or retry with --release <X.Y.Z> for another verified release.`);
    return fail(`The store was not created: ${error.message}`, "A download, the extraction or the package installation stopped. Its own message is above.",
      `Check network access, Node 24, npm, Git and tar. Remove ${target} if it now holds files, then repeat the command.`);
  } finally { await fs.rm(work, { recursive: true, force: true }); }

  // The command names the project too, because a name that the shell exports for another store wins over the file.
  const start = `cd ${shellWord(directory)} && COMPOSE_PROJECT_NAME=${composeProject} ./lifecycle up`;
  const origin = "http://127.0.0.1:4319";
  // An older release creates its administrator through the guide, not through a lifecycle command.
  const operatorCommands = await fs.access(join(target, "installation/operator-roster.ts")).then(() => true, () => false);
  const operator = operatorCommands
    ? { create: "./lifecycle operator <e-mail>", signInCode: "./lifecycle sign-in-code <e-mail>" } : undefined;
  // An older release has no start from a brief. `start` keeps its meaning for existing callers, so `recommendedStart` has the command to run.
  const fromBrief = await fs.access(join(target, "installation/brief.ts")).then(() => true, () => false);
  const brief = fromBrief ? {
    start: `${start} --brief ${validatedBrief ? shellWord(validatedBrief.path) : "brief.json"}`,
    guide: "node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md",
    ...(validatedBrief ? {
      path: validatedBrief.path,
      storeId: validatedBrief.brief.store.id,
      profile: validatedBrief.brief.offer.profile,
      leadingMode: validatedBrief.brief.offer.leadingMode,
      taxMode: validatedBrief.brief.tax.mode,
    } : {}),
  } : undefined;
  const addresses = { shop: `${origin}/`, customer: `${origin}/account`, operator: `${origin}/admin` };
  emit({ command: "create", state: "complete", exitCode: 0, release, directory: target, recommendedStart: brief?.start ?? start, ...(brief && { brief }), start, composeProject, addresses, ...(operator && { operator }) }, [
    `Created an OpenLup ${release} store in ${target}.`,
    ...brief ? validatedBrief ? [
      "Start it with your validated brief (needs Docker):",
      `  ${brief.start}`,
      `  Brief: ${validatedBrief.path} (${validatedBrief.brief.offer.profile}, tax: ${validatedBrief.brief.tax.mode}).`,
      "  The example store, only to look at it. Your own store then needs another directory:",
      `    ${start}`,
    ] : [
      "Start it with one of these commands (needs Docker):",
      "  Your own store: describe your brand, products and prices in brief.json in its directory, then run",
      `    ${brief.start}`,
      `    Example file: ${brief.guide} in its directory.`,
      "  The example store, only to look at it. Your own store then needs another directory:",
      `    ${start}`,
    ] : [`Start it (needs Docker): ${start}`],
    `Shop: ${addresses.shop}`,
    `Customer panel: ${addresses.customer}`,
    `Operator panel: ${addresses.operator}`,
    `Its containers and data belong to the Docker Compose project ${composeProject}. The file .env in its directory keeps that name.`,
    "If port 4319 is taken, for example by another store, set OPENLUP_STARTER_PORT to a free port before each start.",
    ...operator ? [
      "While the store runs, in its directory:",
      `  ${operator.create} creates the first operator.`,
      `  ${operator.signInCode} shows the sign-in code that the operator or a customer requested.`,
      ...(validatedBrief?.brief.operator ? [
        "  The operator named in the brief identifies the intended initial operator only; run the operator command above to create it.",
      ] : []),
    ] : [
      "Sign-in email is captured locally. The operator panel first needs an administrator:",
      "  see bootstrapFirstAdministrator in node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md.",
    ],
    brief ? "AGENTS.md in the store has the rules for later changes."
      : "Then read AGENTS.md in the store. Your brand, products and prices go in owned/.",
  ].join("\n"));
}
