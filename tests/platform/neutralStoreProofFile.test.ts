/**
 * The neutral starter ships `owned/storefront-proof.json`, and its proof kit carries the same values for a store
 * extracted before the file existed. This repository-only test pins the two together and proves the shipped file is
 * a proof file the package accepts, by its parser and by its JSON Schema.
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { parseStorefrontProofFile, storefrontProofFileJsonSchema } from "@openlup/platform/lifecycle";
import { proofPath, readStorefrontProof, shippedStorefrontProof } from "../../examples/neutral-store/browser/storefront-proof-kit.ts";
import { createFixtureHost } from "../../examples/neutral-store/host/fixture-mode.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";

const shippedText = readFileSync(new URL("../../examples/neutral-store/owned/storefront-proof.json", import.meta.url), "utf8");

it("the shipped proof file equals the kit's shipped values", () => {
  expect(JSON.parse(shippedText)).toStrictEqual(JSON.parse(JSON.stringify(shippedStorefrontProof)));
});

it("the package parser and the proof file's JSON Schema accept the shipped file", () => {
  const parsed = parseStorefrontProofFile(shippedText);
  expect(parsed).toEqual({ ok: true, proofFile: JSON.parse(shippedText) });
  expect(z.fromJSONSchema(storefrontProofFileJsonSchema as z.core.JSONSchema.JSONSchema).safeParse(JSON.parse(shippedText)).success).toBe(true);
});

it("the shipped file declares no adapter module, buyer or host fields", () => {
  const value = JSON.parse(shippedText) as Record<string, unknown>;
  for (const field of ["adapterModule", "buyer", "host"]) expect(Object.hasOwn(value, field), field).toBe(false);
});

it("the published JSON fence works with the stock starter's fixture proof reader", async () => {
  const guide = readFileSync(new URL("../../packages/core/docs/guide/how-to/build/resume-checkout-in-the-browser.md", import.meta.url), "utf8");
  const section = guide.split(/^## /mu).find((part) => part.startsWith("The proof file\n"));
  const [fence] = section?.matchAll(/^```json\n([\s\S]*?)^```$/gmu) ?? [];
  expect(fence).toBeDefined();
  const directory = await mkdtemp(join(tmpdir(), "guide-published-proof-"));
  await mkdir(join(directory, "owned"));
  await writeFile(join(directory, proofPath), fence![1]!);
  const proof = await readStorefrontProof(directory, "fixture_preview");
  expect(proof.source).toBe("file");
  expect(proof.configuration).toBe(shippedStorefrontProof.configurations[0]);
  expect(proof.proofFile.routes).toEqual(shippedStorefrontProof.routes);
});

it("requires a real file and fixture routes where PostgreSQL can use shipped defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "guide-fixture-proof-"));
  try {
    const file = join(directory, "storefront-proof.json");
    const proofUrl = pathToFileURL(file);
    const config = configurations[shippedStorefrontProof.configurations[0]!]!;
    await expect(readStorefrontProof(directory, "postgres_sandbox")).resolves.toMatchObject({ source: "shipped", digest: null });
    await expect(createFixtureHost(config, undefined, proofUrl)).rejects.toThrow(/starter_fixture_proof_unreadable\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
    await writeFile(file, JSON.stringify({ ...shippedStorefrontProof, routes: undefined }));
    await expect(createFixtureHost(config, undefined, proofUrl)).rejects.toThrow(/starter_fixture_proof_routes_required\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
    await writeFile(file, shippedText);
    await expect(createFixtureHost(config, undefined, proofUrl)).resolves.toHaveProperty("route", expect.any(Function));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
