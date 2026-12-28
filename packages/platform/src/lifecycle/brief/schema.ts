import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { z } from "zod";
import { isValidGtin } from "../../catalog/contracts/index.js";

export const BRIEF_FORMAT = "openlup.brief/v1";
/** The storefront reads at most this many active SKUs. */
export const MAX_PRODUCTS = 500;
const MAX_MINOR = 2_147_483_647;
const MAX_AMOUNT = (MAX_MINOR / 100).toFixed(2);

/** How a refused field is explained. `subject` completes "… is not …". */
export type FieldRule = {
  code: string;
  subject: string;
  cause: string;
  fix: (quote: string) => string;
  /** Well-formed values that this version cannot use yet. */
  later?: RegExp;
};
const rules = new WeakMap<object, FieldRule>();

function field<T extends z.ZodType>(schema: T, code: string, subject: string, cause: string, fix: string | FieldRule["fix"], later?: RegExp): T {
  const described = schema.describe(cause);
  rules.set(described, { code, subject, cause, fix: typeof fix === "string" ? () => fix : fix, ...(later ? { later } : {}) });
  return described;
}

function unwrap(schema: unknown): unknown {
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) current = current.unwrap();
    else if (current instanceof z.ZodPipe) current = current.in;
    else return current;
  }
}

/** The schema at an issue path, with its rule and, for an object, its field names. */
export function describeField(root: z.ZodType, path: readonly PropertyKey[]): { rule: FieldRule | undefined; keys: string[]; numeric: boolean } {
  let current = unwrap(root);
  for (const key of path) {
    if (current instanceof z.ZodObject) current = unwrap(current.shape[String(key)]);
    else if (current instanceof z.ZodArray) current = unwrap(current.element);
  }
  return { rule: rules.get(current as object), keys: current instanceof z.ZodObject ? Object.keys(current.shape) : [], numeric: current instanceof z.ZodNumber };
}

/**
 * Control characters except a line feed, lone surrogates, line and paragraph separators, marks that change the text
 * direction, and invisible spaces. The zero-width joiner and non-joiner stay allowed: emoji and some languages need them.
 */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const REFUSED_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u200b\u2060\ufeff\ud800-\udfff\p{Bidi_Control}]/u;

const text = (max: number) => field(
  z.string().max(max).refine(value => value !== "" && value === value.trim() && !/<[a-z/!]/iu.test(value)
    && !REFUSED_CHARACTERS.test(value)),
  "brief_text_invalid", "accepted text",
  `Text is plain: 1 to ${max} characters, no spaces at the ends, no control characters except a line feed (LF, not CRLF), no invisible spaces or text direction marks, and no HTML tags.`,
  `Write 1 to ${max} characters of plain text`);

const MONEY = /^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?$/u;
/** Converts "29.5" to 2950 without floating-point arithmetic. */
export function hundredths(value: string): number {
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}
function amount(subject: string, code: string, minimum: number, maximum: number, limits: string, example: string, noun = "an amount") {
  const accepted = (value: string) => MONEY.test(value) && hundredths(value) >= minimum && hundredths(value) <= maximum;
  return field(z.string().regex(MONEY).refine(accepted), code, subject,
    `${limits} It is text with a dot and at most two decimal places.`,
    quote => `Write ${noun} such as ${quote}${example}${quote}`);
}

const whole = (subject: string, minimum: number, maximum: number, code = "brief_number_invalid") => field(
  z.number().int().min(minimum).max(maximum), code, subject, `This is a whole number from ${minimum} to ${maximum}.`,
  `Write a whole number from ${minimum} to ${maximum}`);

const pattern = (regex: RegExp, code: string, subject: string, cause: string, fix: string) =>
  field(z.string().regex(regex), code, subject, cause, fix);

/** One value today. `later` recognises real values that this version cannot use yet. */
const only = <const T extends string>(values: readonly T[], subject: string, later: RegExp) => field(
  z.enum(values), "brief_value_invalid", subject, `This version of ${BRIEF_FORMAT} accepts only ${values.join(" or ")}.`,
  quote => `Write ${values.map(value => quote + value + quote).join(" or ")}`, later);

const path = (example: string) => field(
  // A colon also covers links and Windows drives.
  z.string().max(500).refine(value => !/[\\:\0]/u.test(value) && value.split("/").every(part => !["", ".", ".."].includes(part))),
  "brief_path_invalid", "a path inside the brief's folder",
  "Files are local and stay inside the folder of the brief. Links, absolute paths, backslashes and .. are refused.",
  `Copy the file into the brief's folder and write its relative path, for example ${example}`);
const imagePath = () => path("images/hero.jpg").optional();

const color = pattern(/^#[0-9A-Fa-f]{6}$/u, "brief_color_invalid", "a color", "A color is # and six hexadecimal digits.", "Write a color such as #1f6b45");

const providerName = field(
  // At most three digits and no key prefix: a secret pasted here must not pass as a name.
  z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u).refine(value => !/^(?:sk|pk|rk|re|whsec)-/u.test(value) && value.replace(/[^0-9]/gu, "").length <= 3),
  "brief_provider_invalid", "a provider name",
  "This is the name of a provider module in lower case. Keys and other secrets never belong in a brief.",
  "Write only the provider name. If this was a key, treat it as exposed and replace it at the provider");

function isTimeZone(value: string): boolean {
  if (!/^(?:UTC|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/u.test(value)) return false;
  if (value !== "UTC" && value.split("/").some(segment => /^[A-Z]{4,}$/u.test(segment))) return false;
  try {
    const { timeZone } = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions();
    return timeZone === value || timeZone.toLowerCase() !== value.toLowerCase();
  } catch { return false; }
}

function isHttpsOrigin(value: string): boolean {
  try { return value.length <= 256 && !value.includes("*") && new URL(value).protocol === "https:" && new URL(value).origin === value && !new URL(value).hostname.endsWith("."); }
  catch { return false; }
}

const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u;
const email = (cause: string, example: string) => field(
  z.string().max(254).regex(EMAIL_PATTERN),
  "brief_email_invalid", "an e-mail address", cause, `Write one address such as ${example}`,
);
const bool = (cause = "This field is true or false.") =>
  field(z.boolean(), "brief_value_invalid", "true or false", cause, "Write true or false");
const purchaseMode = field(
  z.enum(["one_time", "subscription"]), "brief_value_invalid", "a purchase mode",
  "A purchase mode is one_time or subscription.",
  quote => `Write ${quote}one_time${quote} or ${quote}subscription${quote}`,
);
const returnReason = z.strictObject({
  code: pattern(/^[a-z][a-z0-9_]{1,63}$/u, "brief_returns_invalid", "a return reason code",
    "A return reason code is 2 to 64 lower-case letters, digits or underscores and starts with a letter.",
    "Write a code such as changed_mind"),
  label: text(120),
});

const product = z.strictObject({
  slug: pattern(/^[a-z0-9-]{1,80}$/u, "brief_slug_invalid", "a slug", "A slug is 1 to 80 lower-case letters, digits or hyphens.", "Write a slug such as daily-magnesium"),
  sku: pattern(/^[A-Z0-9-]{1,80}$/u, "brief_sku_invalid", "a SKU", "A SKU is 1 to 80 capital letters, digits or hyphens.", "Write a SKU such as MAG-60"),
  name: text(120),
  description: text(500),
  details: text(2000),
  contents: text(120),
  price: amount("a price", "brief_price_invalid", 1, MAX_MINOR, `A price is above zero and at most ${MAX_AMOUNT}.`, "29.00"),
  subscribable: bool(),
  oneTime: bool("Whether customers can buy this product once without a subscription. Defaults to true when omitted.").default(true),
  stock: whole("a stock quantity", 0, MAX_MINOR),
  netWeightG: whole("a net weight in grams", 1, MAX_MINOR),
  gtin: field(z.string().refine(isValidGtin), "brief_gtin_invalid", "a valid GTIN",
    "A GTIN has 8, 12, 13 or 14 digits and its last digit is a check digit.",
    "Copy the number under the barcode, or leave it out if the product has none").optional(),
  image: imagePath(),
  imageAlt: text(250).optional(),
  warning: text(500).optional(),
}).transform(({ price, oneTime, subscribable, ...rest }) => ({
  ...rest,
  priceMinor: hundredths(price),
  subscribable,
  oneTime,
  permittedPurchaseModes: [
    ...(oneTime ? ["one_time" as const] : []),
    ...(subscribable ? ["subscription" as const] : []),
  ],
}));

export const productFile = z.strictObject({ file: path("products.csv") });
export const productList = field(z.array(product).min(1).max(MAX_PRODUCTS), "brief_products_invalid", "an accepted product list",
  `A store has 1 to ${MAX_PRODUCTS} products, as a list or as { "file": "products.csv" }.`, `Give 1 to ${MAX_PRODUCTS} products`);

const cadence = () => whole("a number of days", 1, MAX_CADENCE_DAYS, "brief_plan_invalid");

export const briefSchema = z.strictObject({
  format: field(z.literal(BRIEF_FORMAT), "brief_format_unsupported", "a brief format this version reads", `This version reads ${BRIEF_FORMAT}.`, `Write "${BRIEF_FORMAT}"`),
  store: z.strictObject({
    id: pattern(/^(?=.{2,40}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u, "brief_store_id_invalid", "a store id",
      "A store id is 2 to 40 lower-case letters, digits or single hyphens and starts with a letter. It cannot change after the first install.", "Write an id such as northleaf"),
    mode: only(["demo", "test_store"], "a store mode", /^live$/u).default("test_store"),
  }),
  brand: z.strictObject({
    name: text(80),
    strapline: text(160),
    description: text(500),
    supportEmail: email("This is one plain e-mail address.", "help@store.example"),
    colors: z.strictObject({ ink: color, paper: color, accent: color, accentInk: color, border: color }),
    hero: z.strictObject({ image: imagePath(), alt: text(250), title: text(120), body: text(500) }),
  }),
  market: z.strictObject({
    country: only(["US"], "a supported country", /^[A-Z]{2}$/u),
    currency: only(["USD"], "a supported currency", /^[A-Z]{3}$/u),
    locale: only(["en"], "a supported language", /^[a-z]{2}(?:-[A-Z]{2})?$/u),
    timezone: field(z.string().refine(isTimeZone), "brief_time_zone_invalid", "a time zone", "This is an IANA time zone name.", "Write a name such as America/New_York"),
  }),
  products: productList,
  plans: z.strictObject({
    cadencesDays: field(z.array(cadence()).min(1).max(MAX_CADENCE_DAYS), "brief_plan_invalid", "a list of delivery intervals",
      "Plans need at least one interval in days, each listed once.", "Write a list with each interval once, for example [30, 60]"),
    defaultCadenceDays: cadence(),
    discountPercent: amount("a discount", "brief_plan_invalid", 0, 9_999, "A discount is a percentage from 0 to 99.99.", "10", "a percentage"),
  }).transform(({ discountPercent, ...rest }) => ({ ...rest, discountBps: hundredths(discountPercent) })).optional(),
  offer: z.strictObject({ leadingMode: purchaseMode }).optional(),
  shipping: z.strictObject({
    flat: amount("a shipping price", "brief_price_invalid", 0, MAX_MINOR, `A shipping price is from zero to ${MAX_AMOUNT}.`, "5.00"),
    freeFrom: amount("an order value", "brief_price_invalid", 0, MAX_MINOR, `This order value is from zero to ${MAX_AMOUNT}.`, "50.00").optional(),
  }).transform(({ flat, freeFrom }) => ({ flatMinor: hundredths(flat), ...(freeFrom === undefined ? {} : { freeFromMinor: hundredths(freeFrom) }) })),
  returns: z.strictObject({
    days: whole("a return window in days", 0, 365, "brief_returns_invalid").optional(),
    reasons: field(z.array(returnReason).min(1).max(64), "brief_returns_invalid", "a list of return reasons",
      "Return reasons are a list of 1 to 64 items with unique codes and plain-text labels.",
      "Give 1 to 64 return reasons").optional(),
  }).optional(),
  tax: z.strictObject({ mode: only(["not_calculated_test_only", "us_exclusive_test_table"], "a supported tax mode", /^[a-z][a-z_]+$/u) }),
  providers: z.strictObject({ payments: providerName, email: providerName, tax: providerName, shipping: providerName }),
  operator: z.strictObject({
    email: email(
      "This is one plain e-mail address for the intended initial operator. Naming an operator in a brief identifies the intended initial operator only and never grants access on its own.",
      "owner@store.example",
    ),
  }).optional(),
  target: z.strictObject({
    kind: field(z.enum(["local", "server"]), "brief_value_invalid", "a target", "A store runs locally or on a server.", quote => `Write ${quote}local${quote} or ${quote}server${quote}`),
    publicOrigin: field(z.string().refine(isHttpsOrigin), "brief_origin_invalid", "a public HTTPS origin",
      "This is https:// and the host name in lower case, without a path or a final slash.", "Write an origin such as https://shop.example").optional(),
  }),
});

/** Product columns of a CSV file, in snake case, with whether each is required. */
export const productColumns = Object.entries(product.in.shape).map(([key, schema]) => ({
  key, name: key.replace(/[A-Z]/gu, letter => `_${letter.toLowerCase()}`),
  required: !(schema instanceof z.ZodOptional || schema instanceof z.ZodDefault),
}));
