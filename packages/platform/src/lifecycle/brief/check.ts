import { basename, dirname } from "node:path";
import { z } from "zod";
import { isInternalGtinRange } from "../../_internal/gtinRange.js";
import type { StoreBrief, StoreBriefFinding, StoreBriefReport } from "./contracts.js";
import { parseCsv } from "./csv.js";
import { decode, readInput, type FileProblem } from "./files.js";
import { readImageFacts } from "./image.js";
import { BRIEF_FORMAT, briefSchema, describeField, hundredths, productColumns, productFile } from "./schema.js";

const MAX_FINDINGS = 100;
const MAX_IMAGE_SIDE = 6000;
type Path = readonly PropertyKey[];
type Json = Record<string, unknown>;
type Place = { row: number; column: string | null };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const pointerOf = (path: Path) => path.map(part => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
const valueAt = (root: unknown, path: Path) => path.reduce<unknown>((value, key) => (value as Json | undefined)?.[key as string], root);

/** Tells whether a word looks like a key: a known prefix, a UUID, or a long run of mixed characters. */
function looksLikeKey(word: string): boolean {
  if (/(?:^|[^a-z])(?:(?:sk|pk|rk|whsec)[_-]|re_)|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/iu.test(word)) return true;
  // Slashes and underscores also join the ordinary words of a file name, so such a run needs more evidence.
  const isFileName = /\.[a-z]{3,4}"?$/iu.test(word);
  return (word.match(/[A-Za-z0-9+/_=]{20,}/gu) ?? []).some(run => run.split(/[/_]/u).some(part => part.length >= 20 && /[0-9]/u.test(part))
    || (!isFileName && /[a-z]/u.test(run) && /[A-Z]/u.test(run) && /[A-Za-z][0-9]+[A-Za-z]/u.test(run)));
}
const hideKeys = (text: string) => text.replace(/\S+/gu, word => looksLikeKey(word) ? "[looks like a key, not shown]" : word);

/** Shows a refused value. Keys are hidden before the cut, because part of a key no longer looks like one. */
function show(value: unknown): string {
  if (Array.isArray(value)) return `A list of length ${value.length}`;
  if (isObject(value)) return "This object";
  if (typeof value !== "string") return String(value);
  const safe = hideKeys(value);
  return JSON.stringify(safe.length > 60 ? `${safe.slice(0, 60)}…` : safe);
}

function distance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next.push(Math.min(previous[j]! + 1, next[j - 1]! + 1, previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1)));
    }
    previous = next;
  }
  return previous[right.length]!;
}

/** Names the closest known field, or lists them all when none is close. */
function suggest(unknown: string, known: readonly string[]): string {
  const plain = (name: string) => name.slice(0, 80).toLowerCase().replace(/[^a-z0-9]/gu, "");
  const [best] = known.map(name => ({ name, far: distance(plain(unknown), plain(name)) })).sort((a, b) => a.far - b.far);
  return best && best.far <= Math.max(1, Math.floor(best.name.length / 3)) ? `Rename it to ${best.name}` : `Remove it. Known names: ${known.join(", ")}`;
}

function contrast(left: string, right: string): number {
  const light = (color: string) => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16) / 255)
    .map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index]!, 0);
  const [dark, bright] = [light(left), light(right)].sort((a, b) => a - b);
  return (bright! + 0.05) / (dark! + 0.05);
}

/**
 * Checks an `openlup.brief/v1` file and every file it names. Works offline,
 * writes nothing and reports all problems together. It does not throw for a
 * bad brief. `recheck` is the command or step that repeats this check; each
 * finding carries it.
 *
 * @experimental
 */
export async function checkStoreBrief({ briefPath, recheck }: { briefPath: string; recheck: string }): Promise<StoreBriefReport> {
  const folder = dirname(briefPath);
  const briefFile = basename(briefPath);
  let productsFile = briefFile;
  let csvRows: number[] | undefined;
  const findings: StoreBriefFinding[] = [];
  const failed = new Set<string>();

  /** The only way to report a problem, so that no finding can show a key. */
  function add(path: Path, problem: FileProblem, place?: Place) {
    failed.add(pointerOf(path));
    const pointer = pointerOf(looksLikeKey(String(path.at(-1))) ? path.slice(0, -1) : path);
    const row = csvRows && path[0] === "products" ? csvRows[path[1] as number] : undefined;
    const at = place ?? (row === undefined ? undefined
      : { row, column: productColumns.find(column => column.key === path[2])?.name ?? null });
    const where = at ? ` in row ${at.row}${at.column === null ? "" : `, column ${at.column}`}` : pointer && ` at ${pointer}`;
    findings.push({
      code: problem.code, severity: "error",
      location: { file: hideKeys(path[0] === "products" ? productsFile : briefFile), row: at?.row ?? null, column: at?.column == null ? null : hideKeys(at.column), pointer },
      observed: hideKeys(problem.observed), cause: problem.cause, fix: `${hideKeys(problem.fix + where)}.`, recheck,
    });
  }

  function addIssues(schema: z.ZodType, error: z.ZodError, root: unknown, prefix: Path = []) {
    for (const issue of error.issues) {
      const path = [...prefix, ...issue.path];
      const { rule, keys } = describeField(schema, issue.path);
      if (issue.code === "unrecognized_keys") {
        for (const key of issue.keys) {
          add([...path, key], { code: "brief_field_unknown", observed: `${show(key)} is not a known field.`, cause: "Unknown fields are refused, so a typing error cannot be ignored.", fix: suggest(key, keys) });
        }
        continue;
      }
      if (failed.has(pointerOf(path))) continue;
      const value = valueAt(root, path);
      const name = String(path.at(-1) ?? "The brief");
      const quote = csvRows && path[0] === "products" ? "" : '"';
      const fix = rule?.fix(value, quote) ?? `Write ${name} as an object with ${keys.join(", ")}`;
      if (value === undefined) add(path, { code: "brief_field_required", observed: `${name} is missing.`, cause: rule?.cause ?? "This part of the brief is required.", fix });
      else if (!rule) add(path, { code: "brief_type_invalid", observed: `${show(value)} is not an object.`, cause: "This part of the brief is an object.", fix });
      else {
        const unsupported = typeof value === "string" && rule.later?.test(value);
        const observed = rule.code === "brief_provider_invalid" ? "The value is not a provider name. It is not shown, because it could be a key." : `${show(value)} is not ${rule.subject}.`;
        add(path, { code: unsupported ? "brief_unsupported" : rule.code, observed, cause: rule.cause, fix });
      }
    }
  }

  async function readText(name: string, path: Path, followLinks = false): Promise<string | undefined> {
    const input = await readInput(folder, name, followLinks);
    if ("problem" in input) { add(path, input.problem); return undefined; }
    const text = decode(input.bytes);
    if (text === undefined) add(path, { code: "brief_encoding_invalid", observed: `${name} is not UTF-8 text.`, cause: "Text files use UTF-8.", fix: "Save the file as UTF-8" });
    return text;
  }

  function parseJson(text: string, name: string, path: Path): unknown {
    try { return JSON.parse(text) as unknown; } catch (error) {
      // The engine's message can quote the text, which could hold a secret. Only the position or one character is used.
      const { message } = error as Error;
      const at = /position (\d+)/u.exec(message)?.[1];
      const token = /^Unexpected token '(.)'/su.exec(message)?.[1];
      const lines = at === undefined ? undefined : text.slice(0, Number(at)).split("\n");
      const where = lines ? ` at line ${lines.length}, character ${lines.at(-1)!.length + 1}`
        : token ? `: ${JSON.stringify(token)} is not expected where it stands` : ": it ends too early";
      add(path, { code: "brief_json_invalid", observed: `${name} is not valid JSON${where}.`,
        cause: "The file does not follow JSON syntax.", fix: "Correct the JSON syntax" });
      return undefined;
    }
  }

  function productsFromCsv(text: string): Json[] | undefined {
    const csv = (observed: string, fix: string, row: number, column: string | null = null) => {
      add(["products"], { code: "brief_csv_invalid", observed, cause: "The file is CSV: commas, RFC 4180 quotes, one header row with exact names.", fix }, { row, column });
    };
    const parsed = parseCsv(text);
    if ("problem" in parsed) { csv(parsed.problem.observed, parsed.problem.fix, parsed.problem.row); return undefined; }
    const [header, ...records] = parsed.records;
    if (!header) { csv("The file is empty.", "Add the header row", 1); return undefined; }
    const before = findings.length;
    const names = productColumns.map(column => column.name);
    if (header.cells.length === 1 && header.cells[0]!.includes(";")) csv("The header uses semicolons.", "Export the file with commas", header.row);
    else {
      header.cells.forEach((name, index) => {
        if (!names.includes(name)) csv(`${show(name)} is not a known column.`, suggest(name, names), header.row, name);
        else if (header.cells.indexOf(name) !== index) csv(`Column ${name} appears twice.`, "Keep one of the two columns", header.row, name);
      });
      for (const { name, required } of productColumns) if (required && !header.cells.includes(name)) csv(`Column ${name} is missing.`, "Add the column", header.row, name);
    }
    for (const { row, cells } of records) {
      if (cells.length !== header.cells.length) csv(`Row ${row} has ${cells.length} values for ${header.cells.length} columns.`, "Give one value for each column, and quote a value that holds a comma", row);
    }
    if (findings.length > before) return undefined;
    csvRows = records.map(record => record.row);
    return records.map(({ cells }) => Object.fromEntries(productColumns.flatMap(({ key, name }): [string, unknown][] => {
      const cell = cells[header.cells.indexOf(name)] ?? "";
      if (cell === "") return [];
      // A value that does not convert stays text, and the schema refuses it with its original spelling.
      if (key === "subscribable" && /^(?:true|false)$/iu.test(cell)) return [[key, cell.toLowerCase() === "true"]];
      return [[key, (key === "stock" || key === "netWeightG") && /^[0-9]{1,15}$/u.test(cell) ? Number(cell) : cell]];
    })));
  }

  async function loadProducts(reference: Json): Promise<unknown[] | undefined> {
    const parsed = productFile.safeParse(reference);
    if (!parsed.success) { addIssues(productFile, parsed.error, { products: reference }, ["products"]); return undefined; }
    const name = parsed.data.file;
    if (!/\.(?:csv|json)$/iu.test(name)) {
      add(["products", "file"], { code: "brief_unsupported", observed: `${show(name)} is not a CSV or JSON file.`, cause: "Products come from a .csv or .json file.", fix: "Export the products as CSV" });
      return undefined;
    }
    const text = await readText(name, ["products", "file"]);
    if (text === undefined) return undefined;
    productsFile = name;
    if (/\.csv$/iu.test(name)) return productsFromCsv(text);
    const list = parseJson(text, name, ["products", "file"]);
    if (list !== undefined && !Array.isArray(list)) {
      add(["products", "file"], { code: "brief_type_invalid", observed: `${name} does not hold a list.`, cause: "A JSON product file is one array of products.", fix: "Put the products in [ ]" });
    }
    return Array.isArray(list) ? list : undefined;
  }

  async function checkImage(path: Path, name: unknown) {
    if (typeof name !== "string" || failed.has(pointerOf(path))) return;
    const input = await readInput(folder, name);
    if ("problem" in input) { add(path, input.problem); return; }
    const facts = readImageFacts(input.bytes);
    const image = (observed: string, fix: string) => add(path, { code: "brief_image_invalid", observed,
      cause: `An image is a JPEG, PNG, WebP or AVIF file of at most ${MAX_IMAGE_SIDE} pixels on a side. SVG is refused because it can hold scripts.`, fix });
    if (!facts) image(`${name} is not a readable JPEG, PNG, WebP or AVIF image.`, "Export the image as JPEG, PNG, WebP or AVIF");
    else if (Math.max(facts.width, facts.height) > MAX_IMAGE_SIDE) image(`${name} is ${facts.width} by ${facts.height} pixels.`, "Make the image smaller");
  }

  /** Rules between fields. Each one runs only on values that passed their own rule. */
  async function checkTogether(brief: Json) {
    const get = <T>(...path: PropertyKey[]): T | undefined => {
      for (let length = 1; length <= path.length; length += 1) if (failed.has(pointerOf(path.slice(0, length)))) return undefined;
      return valueAt(brief, path) as T | undefined;
    };
    for (const [front, back] of [["ink", "paper"], ["accent", "paper"], ["accentInk", "accent"]] as const) {
      const [text, ground] = [get<string>("brand", "colors", front), get<string>("brand", "colors", back)];
      if (text && ground && contrast(text, ground) < 4.5) {
        add(["brand", "colors", front], { code: "brief_contrast_low", observed: `${front} on ${back} has a contrast of ${(Math.floor(contrast(text, ground) * 100) / 100).toFixed(2)}:1.`,
          cause: "Text needs a contrast of at least 4.5:1 to be readable.", fix: `Choose a color further from ${back}` });
      }
    }
    await checkImage(["brand", "hero", "image"], valueAt(brief, ["brand", "hero", "image"]));

    const plans = get<Json>("plans");
    const days = get<number[]>("plans", "cadencesDays");
    const usual = get<number>("plans", "defaultCadenceDays");
    if (days?.every((_, index) => get("plans", "cadencesDays", index) !== undefined) && usual !== undefined && !days.includes(usual)) {
      add(["plans", "defaultCadenceDays"], { code: "brief_plan_invalid", observed: `${usual} is not in cadencesDays.`, cause: "The default interval is one of the offered intervals.", fix: `Write one of ${days.join(", ")}` });
    }
    const kind = get<string>("target", "kind");
    const origin = get<string>("target", "publicOrigin");
    if (kind === "server" && origin === undefined && !failed.has("/target/publicOrigin")) {
      add(["target", "publicOrigin"], { code: "brief_field_required", observed: "publicOrigin is missing.", cause: "A store on a server needs its public HTTPS origin.", fix: "Write an origin such as https://shop.example" });
    } else if (kind === "local" && origin !== undefined) {
      add(["target", "publicOrigin"], { code: "brief_origin_invalid", observed: "A local store has a public origin.", cause: "Only a store on a server has a public origin.", fix: "Set target.kind to server, or remove the origin" });
    }

    const products = get<unknown[]>("products") ?? [];
    const seen = new Map<string, number>();
    for (const index of products.keys()) {
      const value = <T>(key: string) => get<T>("products", index, key);
      for (const key of ["slug", "sku", "gtin"]) {
        const found = value<string>(key);
        if (found === undefined) continue;
        const identity = `${key} ${key === "gtin" ? found.padStart(14, "0") : found}`;
        const first = seen.get(identity);
        if (first === undefined) seen.set(identity, index);
        else {
          add(["products", index, key], { code: "brief_duplicate", observed: `${show(found)} is already used by ${csvRows ? `row ${csvRows[first]}` : `/products/${first}`}.`,
            cause: `Each product has its own ${key}.`, fix: `Give this product its own ${key}` });
        }
      }
      const gtin = value<string>("gtin");
      if (gtin !== undefined && !failed.has(pointerOf(["products", index, "gtin"])) && isInternalGtinRange(gtin.padStart(14, "0"))) {
        add(["products", index, "gtin"], { code: "brief_gtin_internal", observed: `${show(gtin)} is in a range for internal use.`, cause: "GS1 does not give this range to products for sale, so it is not a GS1 GTIN.",
          fix: "Leave the GTIN out, or copy the GS1 number from the product's barcode" });
      }
      if (value("image") !== undefined && value("imageAlt") === undefined && !failed.has(pointerOf(["products", index, "imageAlt"]))) {
        add(["products", index, "imageAlt"], { code: "brief_field_required", observed: "The image has no alternative text.", cause: "People who cannot see the image need its description.", fix: "Describe the image" });
      }
      await checkImage(["products", index, "image"], value("image"));
      if (value("subscribable") !== true) continue;
      const price = value<string>("price");
      const discount = get<string>("plans", "discountPercent");
      if (brief["plans"] === undefined) {
        add(["products", index, "subscribable"], { code: "brief_plan_invalid", observed: "The product has subscriptions, but the brief has no plans.", cause: "Subscriptions need at least one delivery interval.", fix: "Add plans to the brief, or write false" });
      } else if (price !== undefined && discount !== undefined && hundredths(price) * (10_000 - hundredths(discount)) < 10_000) {
        add(["products", index, "price"], { code: "brief_price_invalid", observed: `${show(price)} with the subscription discount is below 0.01.`, cause: "Each payment is at least 0.01.", fix: "Raise the price or lower plans.discountPercent" });
      }
    }
    const flags = products.map((_, index) => get("products", index, "subscribable"));
    if (plans && flags.length > 0 && flags.every(flag => flag === false)) {
      add(["plans"], { code: "brief_plan_invalid", observed: "No product has subscriptions.", cause: "Plans apply to products with subscribable set to true.", fix: "Set subscribable to true for a product, or remove plans" });
    }
  }

  const refused = (): StoreBriefReport => ({ formatVersion: 1, status: "refused", brief: null, findings: findings.slice(0, MAX_FINDINGS), omittedFindings: Math.max(0, findings.length - MAX_FINDINGS) });
  const text = await readText(briefFile, [], true);
  const raw = text === undefined ? undefined : parseJson(text, briefFile, []);
  if (findings.length > 0) return refused();
  if (!isObject(raw)) {
    add([], { code: "brief_type_invalid", observed: "The brief is not a JSON object.", cause: `A brief is one object with "format": "${BRIEF_FORMAT}".`, fix: "Put the brief in { }" });
    return refused();
  }
  // Another version can give the other fields another meaning, so nothing else is judged.
  const format = briefSchema.pick({ format: true }).safeParse({ format: raw["format"] });
  if (!format.success && raw["format"] !== undefined) {
    addIssues(briefSchema, format.error, raw);
    return refused();
  }
  const products = isObject(raw["products"]) ? await loadProducts(raw["products"]) : raw["products"];
  const { products: _, ...others } = raw;
  const skipProducts = isObject(raw["products"]) && products === undefined;
  const brief = skipProducts || products === undefined ? others : { ...others, products };
  const result = (skipProducts ? briefSchema.omit({ products: true }) : briefSchema).safeParse(brief);
  if (!result.success) addIssues(briefSchema, result.error, brief);
  await checkTogether(brief);
  if (findings.length > 0 || !result.success) return refused();
  return { formatVersion: 1, status: "valid", brief: result.data as StoreBrief, findings: [], omittedFindings: 0 };
}
