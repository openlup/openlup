import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseStorefrontProofFile, storefrontProofFileJsonSchema, type StorefrontProofFile } from "../../src/lifecycle/index.js";

function completeProofFile(): StorefrontProofFile {
  return {
    formatVersion: 1,
    configurations: ["default", "subscription_only"],
    widths: [390, 1280],
    routes: {
      surfaces: { product: "/products/first", cart: "/cart", checkout: "/checkout", account: "/account" },
      selectionEntry: { one_time: "/start?mode=one_time", subscription: "/start?mode=subscription" },
    },
    autoProgress: ["continue_payment"],
    changedPayloadPolicy: "update_in_place",
    buyer: { first_name: "Ada", city: "Example City", address_region: "NY" },
    recheck: "npm run proof -- --scenario {scenario}",
    adapterModule: "proof/storefront-adapter.ts",
    host: { anything: [1] },
  };
}

function parse(value: unknown) {
  return parseStorefrontProofFile(JSON.stringify(value));
}

function refusalOf(value: unknown) {
  const result = typeof value === "string" ? parseStorefrontProofFile(value) : parse(value);
  if (result.ok) throw new Error(`expected a refusal for ${JSON.stringify(value)}`);
  return result.refusal;
}

const schemaParser = z.fromJSONSchema(storefrontProofFileJsonSchema as z.core.JSONSchema.JSONSchema);

describe("parseStorefrontProofFile", () => {
  it("P1 parses a complete and a minimal proof file", () => {
    const complete = completeProofFile();
    expect(parse(complete)).toEqual({ ok: true, proofFile: complete });
    const minimal = { formatVersion: 1, configurations: ["default"], widths: [390] };
    expect(parse(minimal)).toEqual({ ok: true, proofFile: minimal });
  });

  it("P2 drops an own __proto__ key inside host and unknown fields at any depth", () => {
    const text = JSON.stringify({ ...completeProofFile(), host: { x: { keep: 1 } }, extra: [{ keep: 2 }] })
      .replace('"x":{', '"x":{"__proto__":{"isAdmin":true},')
      .replace('[{"keep":2}', '[{"__proto__":{"isAdmin":true},"keep":2}');
    expect(text.match(/__proto__/g)).toHaveLength(2);
    const result = parseStorefrontProofFile(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const file = result.proofFile as unknown as { host: { x: object }; extra: object[] };
      for (const value of [file.host.x, file.extra[0]]) {
        expect(Object.prototype.hasOwnProperty.call(value, "__proto__")).toBe(false);
        expect((Object.assign({}, value) as Record<string, unknown>).isAdmin).toBeUndefined();
      }
    }
  });

  it("P2 keeps unknown fields", () => {
    const proofFile = { ...completeProofFile(), hostField: { kept: true } };
    expect(parse(proofFile)).toEqual({ ok: true, proofFile });
  });

  it("P3 refuses a missing or empty widths list with four parts", () => {
    const { widths: _widths, ...withoutWidths } = completeProofFile();
    for (const value of [withoutWidths, { ...completeProofFile(), widths: [] }]) {
      const refusal = refusalOf(value);
      expect(refusal.code).toBe("storefront_proof_file_invalid");
      expect(refusal.observed).toBe("widths");
      for (const part of [refusal.observed, refusal.cause, refusal.fix, refusal.recheck]) expect(part.length).toBeGreaterThan(0);
    }
  });

  it("P4 refuses a higher format version by name", () => {
    const refusal = refusalOf({ ...completeProofFile(), formatVersion: 2 });
    expect(refusal.code).toBe("storefront_proof_file_version_unsupported");
    expect(refusal.observed).toContain("2");
  });

  it("P5 accepts only local paths", () => {
    const routes = (surfaces: Record<string, string>, selectionEntry: Record<string, string> = {}) => ({ ...completeProofFile(), routes: { surfaces, selectionEntry } });
    const refused: [unknown, string][] = [
      [routes({ cart: "https://shop.example.test/cart" }), "routes.surfaces.cart"],
      [routes({ cart: "//host/cart" }), "routes.surfaces.cart"],
      [routes({ cart: "/cart\\x" }), "routes.surfaces.cart"],
      [routes({ cart: "/cart?x=1" }), "routes.surfaces.cart"],
      [routes({}, { one_time: "https://shop.example.test/start" }), "routes.selectionEntry.one_time"],
      [routes({}, { one_time: "/start#top" }), "routes.selectionEntry.one_time"],
    ];
    for (const adapterModule of ["/abs.ts", "https://x/a.ts", "file:a.ts", "a\\b.ts", "a.ts?x", "../x.ts", "./a.ts", "a//b.ts", "a/./b.ts"]) {
      refused.push([{ ...completeProofFile(), adapterModule }, "adapterModule"]);
    }
    for (const [value, path] of refused) {
      const refusal = refusalOf(value);
      expect(refusal.code, JSON.stringify(value)).toBe("storefront_proof_file_invalid");
      expect(refusal.observed, JSON.stringify(value)).toBe(path);
    }
    for (const accepted of [routes({ cart: "/" }, { one_time: "/start?mode=one_time&x=1" }), { ...completeProofFile(), adapterModule: "a/.hidden/..b/x.ts" }]) {
      expect(parse(accepted)).toEqual({ ok: true, proofFile: accepted });
    }
  });

  it("P8 refuses control characters and lone surrogates in local paths", () => {
    const bad = ["\u0000", "\n", "\r", "\t", "\u001f", "\u007f", "\ud800", "\udc00", "x\ud800"];
    for (const character of bad) {
      for (const [value, path] of [
        [{ ...completeProofFile(), routes: { surfaces: { cart: `/cart${character}` } } }, "routes.surfaces.cart"],
        [{ ...completeProofFile(), routes: { surfaces: { cart: `/${character}` } } }, "routes.surfaces.cart"],
        [{ ...completeProofFile(), routes: { selectionEntry: { one_time: `/start?x=${character}` } } }, "routes.selectionEntry.one_time"],
        [{ ...completeProofFile(), adapterModule: `a/b${character}.ts` }, "adapterModule"],
        [{ ...completeProofFile(), adapterModule: `${character}a.ts` }, "adapterModule"],
        [{ ...completeProofFile(), adapterModule: `.${character}` }, "adapterModule"],
      ] as [unknown, string][]) {
        const refusal = refusalOf(value);
        expect(refusal.observed, JSON.stringify(value)).toBe(path);
      }
    }
    const astral = { ...completeProofFile(), routes: { surfaces: { cart: "/\u00e9/\ud83d\ude00" }, selectionEntry: { one_time: "/\ud83d\ude00?x=\u00e9" } }, adapterModule: "\ud83d\ude00/\u00e9.ts" };
    expect(parse(astral)).toEqual({ ok: true, proofFile: astral });
  });

  it("P9 refuses each field outside its rule, naming the path", () => {
    const refused: [string, unknown][] = [
      ["configurations", []], ["configurations.0", ""], ["configurations.0", 1],
      ["widths.0", 0], ["widths.0", 1.5], ["widths.0", -390],
      ["changedPayloadPolicy", "Refuse Changed"], ["changedPayloadPolicy", ""],
      ["autoProgress.0", "Continue Payment"], ["recheck", ""],
      ["routes.surfaces.Cart", "/cart"], ["buyer.city", 1], ["buyer.address_region", 1], ["host", []],
    ];
    for (const [path, value] of refused) {
      const proofFile = completeProofFile() as unknown as Record<string, unknown>;
      const keys = path.split(".");
      let node = proofFile;
      for (const key of keys.slice(0, -1)) node = node[key] as Record<string, unknown>;
      node[keys.at(-1)!] = value;
      const refusal = refusalOf(proofFile);
      expect(refusal.code, `${path} = ${JSON.stringify(value)}`).toBe("storefront_proof_file_invalid");
      expect(path.startsWith(refusal.observed), `${path} = ${JSON.stringify(value)} -> ${refusal.observed}`).toBe(true);
    }
  });

  it("P7 keeps host fields verbatim and refuses buyer.email", () => {
    const hosted = { ...completeProofFile(), host: { anything: [1], nested: { deep: null } } };
    expect(parse(hosted)).toEqual({ ok: true, proofFile: hosted });
    const refusal = refusalOf({ ...completeProofFile(), buyer: { email: "x@example.test" } });
    expect(refusal.code).toBe("storefront_proof_file_invalid");
    expect(refusal.observed).toBe("buyer.email");
  });

  it("never throws on malformed input", () => {
    for (const text of ["{", "null", "[]", "1"]) expect(refusalOf(text).observed).toBe("(root)");
  });
});

describe("storefrontProofFileJsonSchema", () => {
  it("P6 agrees with the parser over P1–P7 and a generated corpus", () => {
    const base = completeProofFile() as Record<string, unknown>;
    const values: unknown[] = [base, { formatVersion: 1, configurations: ["default"], widths: [390] }, "{", null, [], 1, { ...base, formatVersion: 2 }];
    for (const key of Object.keys(base)) {
      const removed = { ...base };
      delete removed[key];
      values.push(removed);
      for (const value of [null, true, 0, 1.5, "text", "", [], {}, ["x"], [0], { a: "/x" }]) values.push({ ...base, [key]: value });
    }
    for (const adapterModule of ["/abs.ts", "https://x/a.ts", "file:a.ts", "a\\b.ts", "a.ts?x", "../x.ts", "./a.ts", "a/b.ts"]) values.push({ ...base, adapterModule });
    for (const path of ["/", "/a", "//a", "a", "/a?b", "/a#b", "/a\\b"]) {
      values.push({ ...base, routes: { surfaces: { cart: path } } }, { ...base, routes: { selectionEntry: { one_time: path } } });
    }
    values.push({ ...base, buyer: { email: "x@example.test" } }, { ...base, buyer: { phone: 1 } },
      { ...base, buyer: { address_region: 1 } }, { ...base, changedPayloadPolicy: "Refuse" });
    const disagreements: string[] = [];
    for (const value of values) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      let json: unknown;
      try { json = JSON.parse(text); } catch { json = Symbol("not json"); }
      if (schemaParser.safeParse(json).success !== parseStorefrontProofFile(text).ok) disagreements.push(text);
    }
    expect(disagreements).toEqual([]);
    expect(Object.isFrozen(storefrontProofFileJsonSchema)).toBe(true);
    expect(storefrontProofFileJsonSchema.$schema).toBe("http://json-schema.org/draft-07/schema#");
  });
});
