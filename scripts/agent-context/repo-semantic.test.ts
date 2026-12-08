import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as processEnvironment } from "node:process";
import { afterEach, expect, it, vi } from "vitest";
import { createRepositoryCorpus } from "./repo-corpus.mjs";
import { loadPotion } from "./repo-potion.mjs";
import { createRepositorySemantic, prepareRepository } from "./repo-semantic.mjs";
import { createRepositorySearch } from "./repo-search.mjs";

const roots: string[] = [];
const writeFixture = (root: string, path: string, text: string) => writeFileSync(join(root, path), text);
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const assetsDir = processEnvironment.OPENLUP_TEST_POTION_ASSETS_DIR;

afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openlup-semantic-")));
  roots.push(root);
  git(root, "init", "--quiet");
  writeFixture(root, "arrival", "The parcel is in transit.\n");
  writeFixture(root, "theme.md", "Color settings control the theme.\n");
  git(root, "add", ".");
  const corpus = createRepositoryCorpus(root);
  return { root, corpus, cache: join(root, ".git/openlup-context") };
}

it("reports missing and invalid vector state without downloading or persisting", () => {
  const { root, corpus, cache } = fixture();
  const search = createRepositorySemantic(root);
  const remote = vi.fn(() => { throw new Error("unexpected network"); });
  vi.stubGlobal("fetch", remote);
  expect(search.reconcile(corpus.snapshot(), { query: "shipment" })).toMatchObject({
    hits: [], coverage: { eligibleSpans: 2, indexedSpans: 0, pendingSpans: 2, fallbackReason: "vector-cache-missing" },
  });
  expect(existsSync(cache)).toBe(false);
  mkdirSync(cache);
  writeFixture(cache, "vectors.bin", "corrupt generation");
  expect(search.reconcile(corpus.snapshot(), { query: "shipment" })).toMatchObject({
    hits: [], coverage: { eligibleSpans: 2, indexedSpans: 0, pendingSpans: 2, fallbackReason: "vector-cache-corrupt-or-incompatible" },
  });
  expect(readFileSync(join(cache, "vectors.bin"), "utf8")).toBe("corrupt generation");
  expect(remote).not.toHaveBeenCalled();
});

it("retains lexical results when the cache path has become a regular file", async () => {
  const { root, cache } = fixture();
  writeFileSync(cache, "cannot contain a vector generation");
  const result = await createRepositorySearch(root).search("parcel in transit", { hybrid: true });
  expect(result).toMatchObject({
    mode: "lexical", coverage: { vector: { fallbackReason: "invalid-cache-location" } },
    hits: [expect.objectContaining({ path: "arrival" })],
  });
});

it("serializes explicit preparations and leaves interrupted staging out of reads", async () => {
  const { root, corpus, cache } = fixture();
  mkdirSync(join(cache, "prepare.lock"), { recursive: true });
  mkdirSync(join(cache, "prepare-interrupted"));
  writeFixture(join(cache, "prepare-interrupted"), "vectors.bin", "partially built state");
  await expect(prepareRepository(root)).rejects.toThrow("Repository preparation is locked");
  expect(createRepositorySemantic(root).reconcile(corpus.snapshot()).coverage.fallbackReason).toBe("vector-cache-missing");
  expect(existsSync(join(cache, "prepare-interrupted/vectors.bin"))).toBe(true);
});

it.skipIf(!assetsDir)("matches Model2Vec 0.8.1 and tokenizers 0.23.3 on the pinned model", () => {
  const model = loadPotion(assetsDir);
  const examples = [
    ["The weather is lovely today.", [1002, 3639, 1009, 7409, 1657, 18], [-0.009144098, -0.047038395, 0.035368156, 0.14682217]],
    ["Café\u0000 test\n\t漢字 [MASK]", [6674, 2237, 910, 4], [0.04122312, -0.011185691, -0.14300245, -0.117242895]],
    ["subscription_delivery_alignment_confirm_replacement", [14008, 41, 5965, 41, 11145, 41, 11216, 41, 5116], [-0.14464366, 0.26147705, -0.23562947, -0.10130849]],
    ["create function delivery_is_confirmed() returns boolean", [2449, 2859, 5965, 41, 1009, 41, 3490, 12, 13, 4657, 21023, 19904], [-0.10131275, 0.006857642, -0.13942969, -0.20422341]],
    ['expect(alignment).toEqual({ status: "undelivered" });', [4993, 12, 11145, 13, 18, 10762, 25432, 12, 69, 2576, 30, 6, 5157, 19812, 24902, 6, 71, 13, 31], [-0.21751919, 0.06136153, -0.36601308, -0.07071190]],
    ["PRZEŁÓŻ następny cykl po dostawie", [9981, 3377, 17824, 17159, 16241, 1624, 1367, 3896, 21336, 1249, 1146, 12439, 9004, 1702, 8154, 1069], [0.056659218, -0.17107148, -0.21576808, -0.31848332]],
  ] as const;
  for (const [text, ids, expected] of examples) {
    expect(model.tokenize(text)).toEqual(ids);
    const vector = model.embed(text);
    expect(vector).toHaveLength(256);
    for (const [index, value] of expected.entries()) expect(vector[index]).toBeCloseTo(value, 6);
  }
  expect(model.embed("[UNK]")).toBeNull();
});

it.skipIf(!assetsDir)("prepares offline and reconciles renamed, edited, and removed spans in a running session", async () => {
  const { root, corpus, cache } = fixture();
  const search = createRepositorySemantic(root);
  const remote = vi.fn(() => { throw new Error("unexpected network"); });
  vi.stubGlobal("fetch", remote);
  const query = "A replacement package is still on its way.";
  expect(search.reconcile(corpus.snapshot(), { query }).hits).toEqual([]);
  const prepared = await prepareRepository(root, { assetsDir });
  expect(prepared).toMatchObject({ root, eligibleSpans: 2, indexedSpans: 2, failedSpans: 0 });
  const result = search.reconcile(corpus.snapshot(), { query });
  expect(JSON.parse(result.hits[0].id)[0]).toBe("arrival");
  expect(result.hits[0].score).toBeCloseTo(0.23699093, 6);
  const previous = readFileSync(join(cache, "vectors.bin"));

  renameSync(join(root, "arrival"), join(root, "renamed"));
  git(root, "add", "-A");
  writeFixture(root, "renamed", "The shipment has left the depot.\n");
  rmSync(join(root, "theme.md"));
  writeFixture(root, "local-only", "The replacement package is still on its way.\n");
  const incremental = search.reconcile(corpus.snapshot({ includeWorkingFiles: true }), { query });
  expect(incremental.hits.map(hit => JSON.parse(hit.id)[0])).toEqual(["renamed"]);
  expect(incremental.coverage).toMatchObject({ indexedSpans: 1, eligibleSpans: 1, pendingSpans: 0, generation: prepared.generation });
  expect(readFileSync(join(cache, "vectors.bin"))).toEqual(previous);

  const rebuilt = await prepareRepository(root, { assetsDir });
  expect(rebuilt.generation).not.toBe(prepared.generation);
  const adopted = search.reconcile(corpus.snapshot(), { query });
  expect(adopted).toMatchObject({ hits: incremental.hits, coverage: { generation: rebuilt.generation } });

  writeFixture(join(cache, "potion"), "tokenizer.json", "bad data");
  expect(search.reconcile(corpus.snapshot(), { query }).coverage.fallbackReason).toBe("potion-assets-missing-or-invalid");
  expect(remote).not.toHaveBeenCalled();
});

it.skipIf(!assetsDir)("retains distinct candidate files when one file has many matching spans", async () => {
  const { root, corpus } = fixture();
  writeFixture(root, "arrival", Array.from({ length: 240 }, () => "same delivery shipment parcel").join("\n"));
  writeFixture(root, "other-implementation", "same delivery shipment parcel is pending");
  git(root, "add", ".");
  await prepareRepository(root, { assetsDir });
  const result = createRepositorySemantic(root).reconcile(corpus.snapshot(), { query: "same delivery shipment parcel", limit: 2 });
  expect(result.hits.map(hit => JSON.parse(hit.id)[0])).toEqual(["arrival", "other-implementation"]);
});
