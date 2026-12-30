import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { isInternalGtinRange } from "../../_internal/gtinRange.js";
import type { StoreBrief, StoreBriefCommercialProfile, StoreBriefFinding, StoreBriefImage, StoreBriefPurchaseMode, StoreBriefReport } from "../contracts/brief.js";
import { parseCsv } from "./csv.js";
import { decode, MAX_IMAGE_BYTES, MAX_TEXT_BYTES, readInput, type FileProblem } from "./files.js";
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

/** Describes a refused value without repeating it, because it could be a secret. A number is shown only where a number belongs. */
function describe(value: unknown, numeric = false): string {
  if (typeof value === "string") return `Text of ${value.length} character${value.length === 1 ? "" : "s"}`;
  if (Array.isArray(value)) return `A list of length ${value.length}`;
  if (isObject(value)) return "An object";
  if (typeof value === "number") return numeric ? String(value) : "A number";
  return value === null ? "null" : "A true or false value";
}

/** Finds the first character that JSON does not allow. The engine's own message can quote the text and often gives no position. */
function jsonErrorAt(text: string): number | undefined {
  /** The first `length` characters are correct, or only end too early. */
  const correct = (length: number) => {
    try { JSON.parse(text.slice(0, length)); return true; } catch (error) {
      const { message } = error as Error;
      return message.startsWith("Unexpected end") || Number(/at position (\d+)(?: \(line \d+ column \d+\))?$/u.exec(message)?.[1]) === length;
    }
  };
  if (correct(text.length)) return undefined;
  let [good, bad] = [0, text.length];
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    if (correct(middle)) good = middle; else bad = middle;
  }
  return good;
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

/** Names the closest known field that is not in use yet, or lists them all when none is close. */
function suggest(unknown: string, known: readonly string[], isUsed: (name: string) => boolean): string {
  const plain = (name: string) => name.slice(0, 80).toLowerCase().replace(/[^a-z0-9]/gu, "");
  const [best] = known.filter(name => !isUsed(name)).map(name => ({ name, far: distance(plain(unknown), plain(name)) })).sort((a, b) => a.far - b.far);
  return best && best.far <= Math.max(1, Math.floor(best.name.length / 3)) ? `Rename it to ${best.name}` : `Remove it. Known names: ${known.join(", ")}`;
}

function contrast(left: string, right: string): number {
  const light = (color: string) => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16) / 255)
    .map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index]!, 0);
  const [dark, bright] = [light(left), light(right)].sort((a, b) => a - b);
  return (bright! + 0.05) / (dark! + 0.05);
}

function normalizeOffer(parsed: z.infer<typeof briefSchema>): StoreBrief["offer"] {
  const hasOneTime = parsed.products.some(item => item.oneTime);
  const allOneTime = parsed.products.every(item => item.oneTime);
  const hasSubscription = parsed.products.some(item => item.subscribable);
  const leadingMode: StoreBriefPurchaseMode = parsed.offer?.leadingMode ?? (allOneTime ? "one_time" : "subscription");
  const permittedPurchaseModes: StoreBriefPurchaseMode[] = [
    ...(hasOneTime ? ["one_time" as const] : []),
    ...(hasSubscription ? ["subscription" as const] : []),
  ];
  const profile: StoreBriefCommercialProfile = !hasSubscription
    ? "one_time_only"
    : leadingMode === "subscription"
      ? "subscription_first"
      : "one_time_with_subscriptions";
  return { profile, leadingMode, permittedPurchaseModes };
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
  let omitted = 0;
  /** Values that broke their own rule. A rule between fields does not judge them, and its own findings do not belong here. */
  const failed = new Set<string>();
  /** What is wrong with each image file, by path. Many products can name one image, and it is read once. */
  const images = new Map<string, FileProblem | undefined>();
  const accepted = new Map<string, StoreBriefImage>();

  /** The only way to report a problem. `path` and `place` hold known names and positions only, never text from the input. */
  function add(path: Path, problem: FileProblem, place?: Place) {
    const pointer = pointerOf(path);
    if (findings.length === MAX_FINDINGS) { omitted += 1; return; }
    const row = csvRows && path[0] === "products" ? csvRows[path[1] as number] : undefined;
    const at = place ?? (row === undefined ? undefined
      : { row, column: productColumns.find(column => column.key === path[2])?.name ?? null });
    const where = at ? `row ${at.row}${at.column === null ? "" : `, column ${at.column}`}` : pointer;
    findings.push({
      code: problem.code, severity: "error",
      location: { file: path[0] === "products" ? productsFile : briefFile, row: at?.row ?? null, column: at?.column ?? null, pointer },
      observed: problem.observed, cause: problem.cause, fix: `${problem.fix}.${where && ` Place: ${where}.`}`, recheck,
    });
  }

  function addIssues(schema: z.ZodType, error: z.ZodError, root: unknown, prefix: Path = []) {
    for (const issue of error.issues) {
      const path = [...prefix, ...issue.path];
      const { rule, keys, numeric } = describeField(schema, issue.path);
      if (issue.code === "unrecognized_keys") {
        // The object that holds an unknown field can still be checked.
        // `root` can hold the products in another place, so the fields of the brief itself are counted as written.
        const all = Object.keys((path.length === 0 ? raw : valueAt(root, path)) as Json);
        const parent = pointerOf(path) || "the brief";
        const shown = issue.keys.slice(0, MAX_FINDINGS - findings.length);
        for (const key of shown) {
          add(path, { code: "brief_field_unknown", observed: `Field ${all.indexOf(key) + 1} of ${parent} is not a known field.`, cause: "Unknown fields are refused, so a typing error cannot be ignored.", fix: suggest(key, keys, name => all.includes(name)) });
        }
        omitted += issue.keys.length - shown.length;
        continue;
      }
      if (failed.has(pointerOf(path))) continue;
      failed.add(pointerOf(path));
      const value = valueAt(root, path);
      const name = String(path.at(-1) ?? "The brief");
      const quote = csvRows && path[0] === "products" ? "" : '"';
      const fix = rule?.fix(quote) ?? `Write ${typeof path.at(-1) === "number" ? "this product" : name} as an object with ${keys.join(", ")}`;
      if (value === undefined) add(path, { code: "brief_field_required", observed: `${name} is missing.`, cause: rule?.cause ?? "This part of the brief is required.", fix });
      else if (!rule) add(path, { code: "brief_type_invalid", observed: `${describe(value)} is not an object.`, cause: "This part of the brief is an object.", fix });
      else {
        const unsupported = typeof value === "string" && rule.later?.test(value);
        add(path, { code: unsupported ? "brief_unsupported" : rule.code, observed: `${describe(value, numeric)} is not ${rule.subject}.`, cause: rule.cause, fix });
      }
    }
  }

  async function readText(name: string, path: Path, followLinks = false): Promise<string | undefined> {
    const input = await readInput(folder, name, MAX_TEXT_BYTES, followLinks);
    if ("problem" in input) { add(path, input.problem); return undefined; }
    const text = decode(input.bytes);
    if (text === undefined) add(path, { code: "brief_encoding_invalid", observed: `${followLinks ? "The brief" : "The product file"} is not UTF-8 text.`, cause: "Text files use UTF-8.", fix: "Save the file as UTF-8" });
    return text;
  }

  function parseJson(text: string, path: Path): unknown {
    try { return JSON.parse(text) as unknown; } catch {
      const at = jsonErrorAt(text);
      const lines = at === undefined ? [] : text.slice(0, at).split("\n");
      const where = at === undefined ? ": it ends too early" : ` at line ${lines.length}, character ${lines.at(-1)!.length + 1}`;
      add(path, { code: "brief_json_invalid", observed: `The file is not valid JSON${where}.`,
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
    const before = findings.length + omitted;
    const names = productColumns.map(column => column.name);
    if (header.cells.length === 1 && header.cells[0]!.includes(";")) csv("The header uses semicolons.", "Export the file with commas", header.row);
    else {
      const all = new Set(header.cells);
      const seen = new Set<string>();
      header.cells.forEach((name, index) => {
        if (!names.includes(name)) {
          if (findings.length === MAX_FINDINGS) omitted += 1;
          else csv(`Column ${index + 1} is not a known column.`, suggest(name, names, known => all.has(known)), header.row);
        }
        else if (seen.has(name)) csv(`Column ${name} appears twice.`, "Keep one of the two columns", header.row, name);
        else seen.add(name);
      });
      for (const { name, required } of productColumns) if (required && !all.has(name)) csv(`Column ${name} is missing.`, "Add the column", header.row, name);
    }
    for (const { row, cells } of records) {
      if (cells.length !== header.cells.length) csv(`Row ${row} has ${cells.length} values for ${header.cells.length} columns.`, "Give one value for each column, and quote a value that holds a comma", row);
    }
    if (findings.length + omitted > before) return undefined;
    csvRows = records.map(record => record.row);
    return records.map(({ cells }) => Object.fromEntries(productColumns.flatMap(({ key, name }): [string, unknown][] => {
      const cell = cells[header.cells.indexOf(name)] ?? "";
      if (cell === "") return [];
      // A value that does not convert stays text, and the schema refuses it with its original spelling.
      if ((key === "subscribable" || key === "oneTime") && /^(?:true|false)$/iu.test(cell)) return [[key, cell.toLowerCase() === "true"]];
      return [[key, (key === "stock" || key === "netWeightG") && /^[0-9]{1,15}$/u.test(cell) ? Number(cell) : cell]];
    })));
  }

  async function loadProducts(reference: Json): Promise<unknown[] | undefined> {
    const parsed = productFile.safeParse(reference);
    if (!parsed.success) addIssues(productFile, parsed.error, { products: reference }, ["products"]);
    // An unknown field is reported, and the file is still checked.
    if (failed.has("/products/file")) return undefined;
    const name = reference["file"] as string;
    if (!/\.(?:csv|json)$/iu.test(name)) {
      add(["products", "file"], { code: "brief_unsupported", observed: "The name does not end in .csv or .json.", cause: "Products come from a .csv or .json file.", fix: "Export the products as CSV" });
      return undefined;
    }
    const text = await readText(name, ["products", "file"]);
    if (text === undefined) return undefined;
    productsFile = name;
    if (/\.csv$/iu.test(name)) return productsFromCsv(text);
    const list = parseJson(text, ["products", "file"]);
    if (list !== undefined && !Array.isArray(list)) {
      add(["products", "file"], { code: "brief_type_invalid", observed: "The file does not hold a list.", cause: "A JSON product file is one array of products.", fix: "Put the products in [ ]" });
    }
    return Array.isArray(list) ? list : undefined;
  }

  async function checkImage(path: Path, name: unknown) {
    if (typeof name !== "string" || failed.has(pointerOf(path))) return;
    if (!images.has(name)) images.set(name, await imageProblem(name));
    const problem = images.get(name);
    if (problem) add(path, problem);
  }

  async function imageProblem(name: string): Promise<FileProblem | undefined> {
    const input = await readInput(folder, name, MAX_IMAGE_BYTES);
    if ("problem" in input) return input.problem;
    const facts = readImageFacts(input.bytes);
    const image = (observed: string, fix: string): FileProblem => ({ code: "brief_image_invalid", observed,
      cause: `An image is a JPEG, PNG, WebP or AVIF file that declares at most ${MAX_IMAGE_SIDE} pixels on a side. SVG is refused because it can hold scripts.`, fix });
    if (!facts) return image("The file is not a readable JPEG, PNG, WebP or AVIF image.", "Export the image as JPEG, PNG, WebP or AVIF");
    if (Math.max(facts.width, facts.height) > MAX_IMAGE_SIDE) return image(`The image declares ${facts.width} by ${facts.height} pixels.`, "Make the image smaller");
    accepted.set(name, { sha256: createHash("sha256").update(input.bytes).digest("hex"), bytes: input.bytes.length, format: facts.format });
    return undefined;
  }

  /** Rules between fields. They compare only values that passed their own rule. A refused text still counts as present. */
  async function checkTogether(brief: Json) {
    const hasText = (...path: Path) => { const value = valueAt(brief, path); return typeof value === "string" && value !== ""; };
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
    const accepted = days?.filter((_, index) => get("plans", "cadencesDays", index) !== undefined);
    if (accepted && new Set(accepted).size < accepted.length) {
      add(["plans", "cadencesDays"], { code: "brief_plan_invalid", observed: "An interval is listed more than once.", cause: "Each delivery interval is listed once.", fix: "Remove the repeated interval" });
    }
    const usual = get<number>("plans", "defaultCadenceDays");
    if (days && accepted?.length === days.length && usual !== undefined && !days.includes(usual)) {
      add(["plans", "defaultCadenceDays"], { code: "brief_plan_invalid", observed: `${usual} is not in cadencesDays.`, cause: "The default interval is one of the offered intervals.", fix: `Write one of ${[...new Set(days)].join(", ")}` });
    }
    const kind = get<string>("target", "kind");
    const origin = get<string>("target", "publicOrigin");
    if (kind === "server" && origin === undefined && !failed.has("/target/publicOrigin")) {
      add(["target", "publicOrigin"], { code: "brief_field_required", observed: "publicOrigin is missing.", cause: "A store on a server needs its public HTTPS origin.", fix: "Write an origin such as https://shop.example" });
    } else if (kind === "local" && hasText("target", "publicOrigin")) {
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
          add(["products", index, key], { code: "brief_duplicate", observed: `This ${key} is already used by ${csvRows ? `row ${csvRows[first]}` : `/products/${first}`}.`,
            cause: `Each product has its own ${key}.`, fix: `Give this product its own ${key}` });
        }
      }
      const gtin = value<string>("gtin");
      if (gtin !== undefined && isInternalGtinRange(gtin.padStart(14, "0"))) {
        add(["products", index, "gtin"], { code: "brief_gtin_internal", observed: "This GTIN is in a range for internal use.", cause: "GS1 does not give this range to products for sale, so it is not a GS1 GTIN.",
          fix: "Leave the GTIN out, or copy the GS1 number from the product's barcode" });
      }
      if (hasText("products", index, "image") && value("imageAlt") === undefined && !failed.has(pointerOf(["products", index, "imageAlt"]))) {
        add(["products", index, "imageAlt"], { code: "brief_field_required", observed: "The image has no alternative text.", cause: "People who cannot see the image need its description.", fix: "Describe the image" });
      }
      await checkImage(["products", index, "image"], value("image"));
      const subscribable = value<boolean>("subscribable");
      const oneTime = value<boolean>("oneTime") ?? (failed.has(pointerOf(["products", index, "oneTime"])) ? undefined : true);
      if (subscribable === false && oneTime === false) {
        add(["products", index, "oneTime"], {
          code: "brief_offer_invalid",
          observed: "The product allows neither one-time purchases nor subscriptions.",
          cause: "Each product must allow one-time purchases, subscriptions, or both.",
          fix: "Set oneTime or subscribable to true",
        });
      }
      if (subscribable !== true) continue;
      const price = value<string>("price");
      const discount = get<string>("plans", "discountPercent");
      if (brief["plans"] === undefined) {
        add(["products", index, "subscribable"], { code: "brief_plan_invalid", observed: "The product has subscriptions, but the brief has no plans.", cause: "Subscriptions need at least one delivery interval.", fix: "Add plans to the brief, or write false" });
      } else if (price !== undefined && discount !== undefined && hundredths(price) * (10_000 - hundredths(discount)) < 10_000) {
        add(["products", index, "price"], { code: "brief_price_invalid", observed: "The price with the subscription discount is below 0.01.", cause: "Each payment is at least 0.01.", fix: "Raise the price or lower plans.discountPercent" });
      }
    }
    const flags = products.map((_, index) => get<boolean>("products", index, "subscribable"));
    const oneTimeFlags = products.map((_, index) => get<boolean>("products", index, "oneTime")
      ?? (failed.has(pointerOf(["products", index, "oneTime"])) ? undefined : true));
    if (plans && flags.length > 0 && flags.every(flag => flag === false)) {
      add(["plans"], { code: "brief_plan_invalid", observed: "No product has subscriptions.", cause: "Plans apply to products with subscribable set to true.", fix: "Set subscribable to true for a product, or remove plans" });
    }
    const leadingMode = get<string>("offer", "leadingMode");
    if (leadingMode === "subscription" && brief["plans"] === undefined) {
      add(["offer", "leadingMode"], {
        code: "brief_offer_invalid",
        observed: "The store leads with subscriptions, but the brief has no plans.",
        cause: "A subscription-first store requires plans.",
        fix: "Add plans to the brief, or set leadingMode to one_time",
      });
    } else if (leadingMode === "subscription" && flags.length > 0 && flags.every(flag => flag === false)) {
      add(["offer", "leadingMode"], {
        code: "brief_offer_invalid",
        observed: "The store leads with subscriptions, but no product has subscriptions.",
        cause: "A subscription-first store requires at least one subscribable product.",
        fix: "Set subscribable to true for a product, or set leadingMode to one_time",
      });
    } else if (leadingMode === "one_time" && oneTimeFlags.some(flag => flag === false)) {
      const noneOneTime = oneTimeFlags.every(flag => flag === false);
      add(["offer", "leadingMode"], {
        code: "brief_offer_invalid",
        observed: noneOneTime
          ? "The store leads with one-time purchases, but no product allows one-time purchases."
          : "The store leads with one-time purchases, but at least one product disables one-time purchases.",
        cause: "A one-time-leading store requires every product to allow one-time purchases.",
        fix: "Set oneTime to true on every product, or set leadingMode to subscription",
      });
    }
    const reasons = get<unknown[]>("returns", "reasons") ?? [];
    const seenReasons = new Map<string, number>();
    for (const index of reasons.keys()) {
      const code = get<string>("returns", "reasons", index, "code");
      if (code === undefined) continue;
      const first = seenReasons.get(code);
      if (first === undefined) seenReasons.set(code, index);
      else {
        add(["returns", "reasons", index, "code"], {
          code: "brief_duplicate",
          observed: `This return reason code is already used by /returns/reasons/${first}.`,
          cause: "Each return reason has its own code.",
          fix: "Give this return reason its own code",
        });
      }
    }
    const taxMode = get<string>("tax", "mode");
    const taxProvider = get<string>("providers", "tax");
    if (taxMode === "us_exclusive_test_table" && taxProvider !== undefined && taxProvider !== "local-test-table") {
      add(["providers", "tax"], {
        code: "brief_tax_invalid",
        observed: "The local US test tax table requires providers.tax to be local-test-table.",
        cause: "us_exclusive_test_table uses the built-in local test tax table and cannot be paired with none or an external tax provider.",
        fix: 'Set providers.tax to "local-test-table", or set tax.mode to "not_calculated_test_only"',
      });
    } else if (taxMode === "not_calculated_test_only" && taxProvider === "local-test-table") {
      add(["providers", "tax"], {
        code: "brief_tax_invalid",
        observed: "providers.tax is local-test-table while tax.mode disables tax calculation.",
        cause: "The local test tax table is used only with tax.mode set to us_exclusive_test_table.",
        fix: 'Set tax.mode to "us_exclusive_test_table", or set providers.tax to "none"',
      });
    }
  }

  const refused = (): StoreBriefReport => ({ formatVersion: 1, status: "refused", brief: null, findings, omittedFindings: omitted });
  const text = await readText(briefFile, [], true);
  const raw = text === undefined ? undefined : parseJson(text, []);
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
  const parsed = result.data as z.infer<typeof briefSchema>;
  const normalized: StoreBrief = { ...parsed, offer: normalizeOffer(parsed) };
  return { formatVersion: 1, status: "valid", brief: normalized, images: Object.fromEntries(accepted), findings: [], omittedFindings: 0 };
}
