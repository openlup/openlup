import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { endianness } from "node:os";
import { join } from "node:path";
import { createRepositoryCorpus, runRepositoryGit } from "./repo-corpus.mjs";
import { digest, floatsFromLittleEndian, loadPotion, potionAsset, potionAssets, potionDimension, potionIdentity, potionUrl, verifyPotionAsset } from "./repo-potion.mjs";

const schema = 1;
const cacheFile = "vectors.bin";
const assetFiles = Object.keys(potionAssets);
const maxCacheBytes = 512 * 1024 * 1024;
const batchSpans = 64;
const batchMilliseconds = 75;
const vectorBytes = potionDimension * Float32Array.BYTES_PER_ELEMENT;
const checksumBytes = 32;

function cacheDirectory(root) {
  const gitDir = realpathSync(runRepositoryGit(root, ["rev-parse", "--absolute-git-dir"]).replace(/\r?\n$/u, ""));
  return join(gitDir, "openlup-context");
}

function stamp(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) return null;
    return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function cacheIdentity(root, corpusPolicyVersion) {
  return JSON.stringify({ schema, root, corpusPolicyVersion, model: potionIdentity, dimension: potionDimension });
}

function readGeneration(path, identity) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maxCacheBytes || stat.size < 8 + checksumBytes) throw new Error("Invalid vector cache size");
  const file = readFileSync(path);
  const bytes = file.readUInt32LE();
  const vectorsAt = 4 + Math.ceil(bytes / 4) * 4;
  const checksumAt = file.length - checksumBytes;
  if (vectorsAt > checksumAt) throw new Error("Truncated vector cache");
  const generation = digest(file.subarray(0, checksumAt));
  if (generation !== file.toString("hex", checksumAt)) throw new Error("Corrupt vector cache");
  const header = JSON.parse(file.toString("utf8", 4, 4 + bytes));
  if (header.identity !== identity || !Array.isArray(header.keys)) throw new Error("Incompatible vector cache");
  const vectors = floatsFromLittleEndian(file.subarray(vectorsAt, checksumAt));
  const values = new Map();
  let offset = 0;
  for (const row of header.keys) {
    if (!Array.isArray(row) || row.length !== 2 || !/^[0-9a-f]{64}$/u.test(row[0]) ||
        typeof row[1] !== "boolean" || values.has(row[0])) throw new Error("Invalid vector cache entry");
    values.set(row[0], row[1] ? vectors.subarray(offset, offset + potionDimension) : null);
    if (row[1]) offset += potionDimension;
  }
  if (offset !== vectors.length) throw new Error("Vector cache coverage does not match the payload");
  return { values, generation };
}

function writeGeneration(path, identity, values) {
  const keys = Array.from(values, ([key, value]) => [key, value !== null]);
  const header = Buffer.from(JSON.stringify({ identity, keys }));
  const vectorsAt = 4 + Math.ceil(header.length / 4) * 4;
  const checksumAt = vectorsAt + keys.filter(([, valid]) => valid).length * vectorBytes;
  if (checksumAt + checksumBytes > maxCacheBytes) throw new Error("Vector cache exceeds the supported size");
  const file = Buffer.alloc(checksumAt + checksumBytes);
  file.writeUInt32LE(header.length);
  header.copy(file, 4);
  let offset = vectorsAt;
  for (const value of values.values()) {
    if (!value) continue;
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    (endianness() === "LE" ? bytes : Buffer.from(bytes).swap32()).copy(file, offset);
    offset += vectorBytes;
  }
  const generation = digest(file.subarray(0, checksumAt));
  file.write(generation, checksumAt, "hex");
  writeFileSync(path, file, { flag: "wx" });
  return generation;
}

async function downloadPotionAsset(name) {
  const response = await fetch(new URL(name, potionUrl), { signal: AbortSignal.timeout(90_000) });
  if (!response.ok || !response.body) throw new Error(`Downloading Potion asset ${name} failed (HTTP ${response.status})`);
  const buffer = Buffer.alloc(potionAssets[name].bytes);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > buffer.length) throw new Error(`Potion download exceeds the pinned size for ${name}`);
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return verifyPotionAsset(name, buffer.subarray(0, offset));
}

async function prepareAssets(directory, staging, assetsDir) {
  const assets = join(directory, "potion");
  try {
    if (realpathSync(assets) === assets && assetFiles.every(name => stamp(join(assets, name)))) return loadPotion(assets);
  } catch {
    // Replace invalid assets after both new files have passed digest checks.
  }
  const next = join(staging, "potion");
  mkdirSync(next);
  for (const name of assetFiles) {
    const bytes = assetsDir ? potionAsset(assetsDir, name) : await downloadPotionAsset(name);
    writeFileSync(join(next, name), bytes, { flag: "wx" });
  }
  const model = loadPotion(next);
  if (existsSync(assets)) renameSync(assets, join(staging, "discarded-potion"));
  renameSync(next, assets);
  return model;
}

function trackedSpans(snapshot) {
  return snapshot.entries.flatMap(entry => entry.tracked ? entry.spans : []);
}

export async function prepareRepository(root, { assetsDir } = {}) {
  const corpus = createRepositoryCorpus(root);
  const directory = cacheDirectory(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (realpathSync(directory) !== directory) throw new Error("Repository cache directory must be inside Git worktree metadata");
  const lock = join(directory, "prepare.lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Repository preparation is locked at ${lock}. Remove this empty directory only after confirming its preparer is no longer running.`);
  }
  try {
    const staging = mkdtempSync(join(directory, "prepare-"));
    try {
      const model = await prepareAssets(directory, staging, assetsDir);
      const snapshot = corpus.snapshot();
      const spans = trackedSpans(snapshot);
      const identity = cacheIdentity(root, snapshot.corpusPolicyVersion);
      const path = join(directory, cacheFile);
      let previous;
      try { previous = readGeneration(path, identity).values; } catch { previous = new Map(); }
      const values = new Map();
      let indexedSpans = 0;
      for (const span of spans) {
        const key = digest(span.text);
        if (!values.has(key)) values.set(key, previous.has(key) ? previous.get(key) : model.embed(span.text));
        if (values.get(key)) indexedSpans++;
      }
      const current = corpus.snapshot();
      const currentSpans = trackedSpans(current);
      if (current.revision !== snapshot.revision || currentSpans.length !== spans.length ||
          currentSpans.some((span, index) => span.id !== spans[index].id)) {
        throw new Error("Worktree changed during repository preparation. Run repo prepare again against the current tree.");
      }
      const prepared = join(staging, cacheFile);
      const generation = writeGeneration(prepared, identity, values);
      renameSync(prepared, path);
      return { root, generation, model: potionIdentity, eligibleSpans: spans.length, indexedSpans, failedSpans: spans.length - indexedSpans };
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } finally { rmdirSync(lock); }
}

function cosine(left, right) {
  let score = 0;
  for (let dimension = 0; dimension < potionDimension; dimension++) score += left[dimension] * right[dimension];
  return score;
}

export function createRepositorySemantic(root) {
  let directory;
  try { directory = cacheDirectory(root); } catch { /* Reconcile without a cache. */ }
  const path = directory && join(directory, cacheFile);
  const assets = directory && join(directory, "potion");
  const keys = new WeakMap();
  let loadedStamp;
  let loadedIdentity;
  let prepared;
  let fallbackReason;
  let modelStamp;
  let model;
  let overlay = new Map();

  function reconcile(snapshot, { query, limit = 8, refresh = Boolean(query) } = {}) {
    if (snapshot.root !== root) throw new Error("Repository vector snapshot belongs to another worktree");
    const spans = trackedSpans(snapshot);
    const coverage = { model: potionIdentity, generation: null, eligibleSpans: spans.length, indexedSpans: 0, pendingSpans: spans.length, failedSpans: 0, fallbackReason: null };
    let currentStamp;
    try {
      if (!directory || (existsSync(directory) && realpathSync(directory) !== directory) ||
          (existsSync(assets) && realpathSync(assets) !== assets)) throw new Error("Untrusted cache directory");
      currentStamp = stamp(path);
    } catch {
      return { hits: [], coverage: { ...coverage, fallbackReason: "invalid-cache-location" } };
    }
    const identity = cacheIdentity(root, snapshot.corpusPolicyVersion);
    if (currentStamp !== loadedStamp || identity !== loadedIdentity) {
      loadedStamp = currentStamp;
      if (identity !== loadedIdentity) overlay.clear();
      loadedIdentity = identity;
      prepared = undefined;
      fallbackReason = "vector-cache-missing";
      if (currentStamp) {
        try {
          prepared = readGeneration(path, identity);
          fallbackReason = null;
        } catch { fallbackReason = "vector-cache-corrupt-or-incompatible"; }
      }
    }
    if (!prepared) return { hits: [], coverage: { ...coverage, fallbackReason } };
    coverage.generation = prepared.generation;
    let assetStamps;
    try { assetStamps = assetFiles.map(name => stamp(join(assets, name))); }
    catch {
      return { hits: [], coverage: { ...coverage, fallbackReason: "potion-assets-missing-or-invalid" } };
    }
    const currentModelStamp = assetStamps.join("/");
    if (currentModelStamp !== modelStamp) {
      modelStamp = currentModelStamp;
      model = undefined;
      if (assetStamps.every(Boolean)) {
        try { model = loadPotion(assets); } catch { /* Report degraded coverage below. */ }
      }
    }
    if (!model) return { hits: [], coverage: { ...coverage, fallbackReason: "potion-assets-missing-or-invalid" } };
    const queryVector = query ? model.embed(query) : null;
    const bestByPath = new Map();
    const retained = new Map();
    const deadline = performance.now() + batchMilliseconds;
    let budget = batchSpans;
    for (const span of spans) {
      let key = keys.get(span);
      if (!key) { key = digest(span.text); keys.set(span, key); }
      let vector = prepared.values.get(key);
      if (vector === undefined) {
        vector = retained.has(key) ? retained.get(key) : overlay.get(key);
        if (vector === undefined && refresh && budget > 0 && performance.now() < deadline) {
          vector = model.embed(span.text);
          budget--;
        }
        if (vector !== undefined) retained.set(key, vector);
      }
      if (vector) {
        coverage.indexedSpans++;
        if (queryVector) {
          const candidate = { id: span.id, score: cosine(queryVector, vector) };
          const previous = bestByPath.get(span.path);
          if (!previous || candidate.score > previous.score ||
              (candidate.score === previous.score && candidate.id < previous.id)) bestByPath.set(span.path, candidate);
        }
      } else if (vector === null) coverage.failedSpans++;
    }
    coverage.pendingSpans -= coverage.indexedSpans + coverage.failedSpans;
    overlay = retained;
    if (query && !queryVector) coverage.fallbackReason = "query-has-no-potion-tokens";
    const hits = [...bestByPath.values()];
    hits.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : Number(left.id > right.id)));
    return { hits: hits.slice(0, limit), coverage };
  }
  return { reconcile };
}
