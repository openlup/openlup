import type { CommerceMoneyLimitsQueryExecutor } from "./commerceMoneyLimitsV2.js";

type SkuPair = Readonly<{ skuId: string; sku: string }>;
type AssignmentRequest = Readonly<{ expectedSelectionDigest: string | null; skus: readonly SkuPair[] }>;
type AssignedSku = SkuPair & Readonly<{ classState: "assigned"; taxClassKey: string; assignmentRef: string }>;
type PublishedAssignments = Readonly<{ kind: "published"; revision: string; assignments: readonly AssignedSku[] }>;
type Refusal = Readonly<{ kind: "refused"; code: string; field: string; remedy: string }>;

const skusField = "/plan/skus";
const digestField = "/plan/expectedSelectionDigest";
const selectionRemedy = "Supply the documented published SKU selection and its selection digest, then repeat the read.";
const invalidSkus: Refusal = { kind: "refused", code: "tax_invalid_input", field: skusField, remedy: selectionRemedy };
const invalidDigest = { ...invalidSkus, field: digestField };
const classMissing: Refusal = { kind: "refused", code: "tax_class_missing", field: skusField,
  remedy: "Choose published merchandise whose product type declares an active tax class, or have the catalogue owner publish replacement merchandise with such a type, then request a fresh quote." };
const sqlRefusals: readonly Refusal[] = [
  invalidSkus, invalidDigest, classMissing,
  { kind: "refused", code: "catalog_tax_assignment_evidence_invalid", field: skusField,
    remedy: "Have the catalogue owner reconcile the original selection and publication evidence, then repeat the read." },
  { kind: "refused", code: "catalog_tax_assignment_head_changed", field: digestField,
    remedy: "Read the published selection again and request a fresh quote." },
  { kind: "refused", code: "catalog_tax_assignment_unpublished", field: skusField,
    remedy: "Choose published merchandise or have the catalogue owner publish the intended SKU, then request a fresh quote." },
];

class PublishedSkuTaxAssignmentRefusal extends Error {
  constructor({ code, field, remedy }: Refusal) {
    super(code);
    Object.assign(this, { code, field, remedy });
  }
}

const uuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const uuid = new RegExp(`^${uuidPattern}$`, "u");
const assignmentPattern = new RegExp(`^catalog-assignment:([0-9a-f]{64}):${uuidPattern}:([1-9][0-9]{0,9}):${uuidPattern}$`, "u");
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const isSkuCode = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:-]{1,160}$/u.test(value);
const isClassKey = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 120
  && !value.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(value);

function isBoundAssignment(value: unknown, revision: string): value is string {
  if (typeof value !== "string" || value.length > 168) return false;
  const match = assignmentPattern.exec(value);
  return match !== null && match[1] === revision && Number(match[2]) <= 2_147_483_647;
}

function isPlainObject(value: unknown): value is object {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return;
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) return;
    fields.set(key, field.value);
  }
  return Object.fromEntries(fields);
}

function dataValue(value: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable && "value" in field ? field.value : undefined;
}

function array(value: unknown, min: number, max: number): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return;
  const length = value.length;
  if (length < min || length > max || Reflect.ownKeys(value).length !== length + 1) return;
  const result: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const element = Object.getOwnPropertyDescriptor(value, String(i));
    if (!element?.enumerable || !("value" in element)) return;
    result.push(element.value);
  }
  return result;
}

function hasKeys(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function snapshot(input: unknown): AssignmentRequest | Refusal {
  if (!isPlainObject(input) || Reflect.ownKeys(input).some(key => key !== "expectedSelectionDigest" && key !== "skus")) {
    return invalidSkus;
  }
  const expectedSelectionDigest = dataValue(input, "expectedSelectionDigest");
  if (expectedSelectionDigest !== null && !isDigest(expectedSelectionDigest)) return invalidDigest;

  const rows = array(dataValue(input, "skus"), 1, 50);
  if (!rows) return invalidSkus;
  const ids = new Set<string>();
  const codes = new Set<string>();
  const skus: SkuPair[] = [];
  for (const row of rows) {
    const pair = record(row);
    if (!pair || !hasKeys(pair, "skuId", "sku")) return invalidSkus;
    const { skuId, sku } = pair;
    if (typeof skuId !== "string" || !uuid.test(skuId) || !isSkuCode(sku) || ids.has(skuId) || codes.has(sku)) {
      return invalidSkus;
    }
    ids.add(skuId);
    codes.add(sku);
    skus.push({ skuId, sku });
  }
  skus.sort((left, right) => left.skuId < right.skuId ? -1 : 1);
  return { expectedSelectionDigest, skus };
}

function decode(value: unknown, { expectedSelectionDigest, skus }: AssignmentRequest): PublishedAssignments | Refusal | undefined {
  const reply = record(value);
  if (!reply) return;
  if (reply.kind === "refused" && hasKeys(reply, "kind", "code", "field", "remedy")) {
    return sqlRefusals.find(({ code, field, remedy }) => reply.code === code && reply.field === field && reply.remedy === remedy);
  }
  if (reply.kind !== "published" || !hasKeys(reply, "kind", "revision", "assignments")) return;
  const { revision } = reply;
  if (!isDigest(revision) || (expectedSelectionDigest !== null && expectedSelectionDigest !== revision)) return;
  const rows = array(reply.assignments, skus.length, skus.length);
  if (!rows) return;

  const assignments: AssignedSku[] = [];
  let missing = false;
  for (const [index, row] of rows.entries()) {
    const assignment = record(row);
    if (!assignment || !hasKeys(assignment, "skuId", "sku", "classState", "taxClassKey", "assignmentRef")) return;
    const { skuId, sku } = skus[index]!;
    if (assignment.skuId !== skuId || assignment.sku !== sku) return;
    const { classState, taxClassKey, assignmentRef } = assignment;
    if (classState === "none" && taxClassKey === null && assignmentRef === null) {
      missing = true;
    } else if (classState === "assigned" && isClassKey(taxClassKey) && isBoundAssignment(assignmentRef, revision)) {
      assignments.push({ skuId, sku, classState, taxClassKey, assignmentRef });
    } else return;
  }
  if (missing) return classMissing;
  return { kind: "published", revision, assignments };
}

/** @internal Resolve the current read's outcome for the quote port. */
export async function readPublishedSkuTaxAssignmentOutcome(
  db: Pick<CommerceMoneyLimitsQueryExecutor, "query">, input: AssignmentRequest,
): Promise<PublishedAssignments | Refusal> {
  const request = snapshot(input);
  if ("kind" in request) return request;
  const { rows } = await db.query("SELECT public.catalog_publication_tax_assignments($1::jsonb) AS result", [JSON.stringify(request)]);
  const outcome = rows.length === 1 ? decode(rows[0]?.result, request) : undefined;
  if (!outcome) throw new Error("Unreadable published SKU tax assignments");
  return outcome;
}

/** @experimental Resolve merchandise tax assignments for an exact SKU set and its verified publications. */
export async function readPublishedSkuTaxAssignments(
  db: Pick<CommerceMoneyLimitsQueryExecutor, "query">, input: AssignmentRequest,
): Promise<PublishedAssignments> {
  const outcome = await readPublishedSkuTaxAssignmentOutcome(db, input);
  if (outcome.kind === "refused") throw new PublishedSkuTaxAssignmentRefusal(outcome);
  return outcome;
}
