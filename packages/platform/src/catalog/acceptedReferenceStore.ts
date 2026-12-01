import type { PgQueryExecutor } from "../data/index.js";
import type { CatalogAcceptedReferenceV2, CatalogAcceptanceV2, CatalogAdmissionEvidence } from "@openlup/core/catalog";
import { z } from "./validation.js";
import { catalogProductTypeRefSchema, catalogQuantitySchema } from "./productTypeSchemas.js";

const id = z.guid().refine(value => value === value.toLowerCase());
const revision = z.number().int().min(1).max(2_147_483_647);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const policy = z.string().min(1).max(240).refine(value => value.trim() === value);

const admissionRef = z.string().min(1).max(240).refine(value => value.trim() === value && new TextEncoder().encode(value).length <= 240);
const priceEvidenceRef = z.string().regex(/^price\.v1:[a-f0-9]{64}$/u);
const policyEvidenceRef = z.string().regex(/^policy\.v1:[a-f0-9]{64}$/u);
const admissionLine = z.object({
  sourceOrdinal: revision, lineKey: admissionRef.optional(), skuId: id,
  skuCode: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u),
  mode: z.enum(["one_time", "subscription"]), quantity: revision, role: z.enum(["core", "addon"]),
});
const admissionLines = z.array(z.discriminatedUnion("source", [
  admissionLine.extend({ source: z.literal("legacy") }).strict(),
  admissionLine.extend({ source: z.enum(["fresh", "retained"]), skuRevisionId: id }).strict(),
])).min(1).max(100).refine(values => {
  const keys = values.flatMap(value => value.lineKey === undefined ? [] : [value.lineKey]);
  return new Set(keys).size === keys.length && values.every((value, index) => value.sourceOrdinal === index + 1);
});
const admissionHead = z.object({
  productId: id, publicationId: id, revision, documentDigest: digest,
}).strict();
const admissionReview = z.object({ priceEvidenceRef, policyEvidenceRef });
const admissionLegacyReview = z.discriminatedUnion("identityComparison", [
  admissionReview.extend({ identityComparison: z.literal("unavailable") }).strict(),
  admissionReview.extend({ identityComparison: z.enum(["changed", "equal"]), priorPriceEvidenceRef: priceEvidenceRef, priorPolicyEvidenceRef: policyEvidenceRef }).strict(),
]).refine(value => value.identityComparison === "unavailable"
  || (value.identityComparison === "equal") === (value.priceEvidenceRef === value.priorPriceEvidenceRef
    && value.policyEvidenceRef === value.priorPolicyEvidenceRef));
const catalogAdmissionEvidenceSchema: z.ZodType<CatalogAdmissionEvidence> = z.object({
  quoteRef: admissionRef.optional(), quoteDigest: digest, moneyVersion: z.literal("v0"),
  priceEvidenceRef, policyEvidenceRef, acceptanceTokenDigest: digest.optional(),
  consultedHeads: z.array(admissionHead).max(500)
    .refine(values => values.every((value, index) => index === 0 || values[index - 1]!.productId < value.productId)),
  offer: z.object({ ref: admissionRef, version: admissionRef }).strict().optional(), lineBindings: admissionLines,
  legacyReviewEvidence: admissionLegacyReview.optional(), destinationRef: admissionRef.optional(), destinationDigest: digest.optional(),
  graduation: z.object({ phaseDigest: digest, lineBindings: admissionLines }).strict().optional(),
}).strict().refine(value => (value.destinationRef === undefined) === (value.destinationDigest === undefined));

/** @experimental */
export const catalogAcceptedReferenceV2Schema: z.ZodType<CatalogAcceptedReferenceV2> = z.object({
  schemaVersion: z.literal(2),
  skuId: id,
  skuCode: z.string().min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/u),
  skuRevisionId: id,
  publicationHead: z.object({ publicationId: id, revision, documentDigest: digest }).strict(),
  typeRef: catalogProductTypeRefSchema,
  definitionDigest: digest,
  optionDigest: digest,
  netContent: catalogQuantitySchema,
  demandPolicyRef: policy.optional(),
}).strict();

/** @experimental */
export const catalogAcceptanceV2Schema: z.ZodType<CatalogAcceptanceV2> = z.object({ schemaVersion: z.literal(2),
  lines: z.array(catalogAcceptedReferenceV2Schema).min(1).max(100).refine(lines => new Set(lines.map(line => line.skuId)).size === lines.length && new Set(lines.map(line => line.skuCode)).size === lines.length),
  admission: catalogAdmissionEvidenceSchema.optional(),
}).strict();
/** Verifies only supplied immutable identity. It neither infers a legacy binding nor acquires commerce locks.
 * @experimental
 */
export async function assertCatalogAcceptedReferenceV2(db: PgQueryExecutor, value: unknown): Promise<CatalogAcceptedReferenceV2> {
  const reference = catalogAcceptedReferenceV2Schema.parse(value);
  await db.query("SELECT public.catalog_acceptance_assert_v2($1::jsonb)", [JSON.stringify({ schemaVersion: 2, lines: [reference] })]);
  return reference;
}
/** Validates the supplied roster in the caller’s transaction.
 * @experimental
 */
export async function assertCatalogAcceptanceV2(db: PgQueryExecutor, value: unknown): Promise<CatalogAcceptanceV2> {
  const acceptance = catalogAcceptanceV2Schema.parse(value);
  await db.query("SELECT public.catalog_acceptance_assert_v2($1::jsonb)", [JSON.stringify(acceptance)]);
  return acceptance;
}
