import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { storefrontVerdictFields, storefrontVerdictProvenance } from "../../scripts/storefront-verdict-fields.js";
import { storefrontVerdictJsonSchema } from "../../src/lifecycle/storefrontVerdict.js";
import { knownFindingCodes, resultMeanings } from "../../src/lifecycle/storefrontVerdictSchema.js";

const fields = storefrontVerdictFields(readFileSync(new URL("../../src/lifecycle/storefrontVerdict.ts", import.meta.url), "utf8"));

type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; anyOf?: Schema[] };
type Shape = { path: string; optional: boolean; nullable: boolean; keyed: boolean };

/** Every property path of a JSON Schema object, parents before members, as the walker writes paths. */
function schemaShapes(object: Schema, prefix: string): Shape[] {
  return Object.entries(object.properties ?? {}).flatMap(([name, declared]) => {
    const path = `${prefix}${name}`;
    const nullable = declared.anyOf?.some((branch) => branch.type === "null") ?? false;
    const schema = declared.anyOf?.find((branch) => branch.type !== "null") ?? declared;
    const shape = { path, optional: !(object.required ?? []).includes(name), nullable, keyed: schema.type === "object" && schema.properties === undefined };
    if (schema.type === "object" && schema.properties !== undefined) return [shape, ...schemaShapes(schema, `${path}.`)];
    if (schema.type === "array" && schema.items?.properties !== undefined) return [shape, ...schemaShapes(schema.items, `${path}[].`)];
    return [shape];
  });
}

it("W1 walks every property of the verdict at every depth, as the JSON Schema lists them", () => {
  const [browser, other] = storefrontVerdictJsonSchema.anyOf as [Schema, Schema];
  expect(browser.properties?.channel).toMatchObject({ const: "browser_ui" });
  const byPath = (a: Shape, b: Shape) => a.path.localeCompare(b.path);
  const browserShapes = schemaShapes(browser, "").toSorted(byPath);
  const otherShapes = schemaShapes(other, "").toSorted(byPath);
  expect(otherShapes.map((shape) => shape.path)).toEqual(browserShapes.map((shape) => shape.path));
  // The browser_ui branch requires `width`; the type declares it optional, as the other branch does.
  const schema = browserShapes.map((shape, index) => ({ ...shape, optional: shape.optional || otherShapes[index]!.optional }));
  const walked = fields.map(({ path, optional, nullable, keyed }) => ({ path, optional, nullable, keyed }));
  expect(walked.toSorted(byPath)).toEqual(schema);
  expect(fields.filter((field) => field.keyed).map((field) => field.path)).toEqual(["stimulus", "durations.byPhase"]);
});

it("M1 gives every verdict field, at every depth, its own meaning", () => {
  expect(fields.filter((field) => field.doc === "").map((field) => field.path)).toEqual([]);
});

it("M3 keeps the result-meaning map the one owner of what not_run means", () => {
  const result = fields.find((field) => field.path === "result")!;
  const meaning = `\`not_run\` is ${resultMeanings.not_run.charAt(0).toLowerCase()}${resultMeanings.not_run.slice(1)}`;
  expect(result.doc.split(/(?<=\.) /u)).toContain(meaning);
});

/**
 * A `caller` meaning, one sentence: what the field holds, the copy note, and at most the default written when
 * nothing is supplied. Neither part may hold a further sentence or clause (`. `, `;`), nor the default a comma.
 */
const CALLER_MEANING = /^(?:(?!\. )[^;])+, as supplied by the caller; not verified(?:, else (?:(?!\. )[^;,])+)?\.$/u;
/** Words of runner behaviour a `caller` meaning may not use: every known finding code and the runner's verbs. */
const CALLER_DENIED = new RegExp(`\\b(?:${[...knownFindingCodes, "runner", "acts", "finds", "refuses", "sorted", "replaced"].join("|")})\\b`, "iu");

it("M4 tags every verdict field with one provenance, and an unverified copy says so and nothing more", () => {
  expect(Object.keys(storefrontVerdictProvenance)).toEqual(fields.map((field) => field.path));
  const unsaid = fields.filter(({ path, doc }) => {
    const [provenance] = storefrontVerdictProvenance[path]!;
    if (provenance === "caller") return !CALLER_MEANING.test(doc) || CALLER_DENIED.test(doc);
    if (provenance === "observer") return !(doc.includes("as the observer reports") && doc.includes("not verified"));
    return false;
  });
  expect(unsaid.map((field) => field.path)).toEqual([]);
});
