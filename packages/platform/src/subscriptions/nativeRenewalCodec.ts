import { assertNativeRenewalCadence } from "./nativeRenewalCadence.js";
import { nativeInstant } from "./nativeInstant.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { RenewalCycleCorrelation, RenewalDynamicTaxQuote, RenewalFrozenSnapshot, RenewalLine, RenewalReadback, RenewalSchedule } from "./contracts/renewal.js";
import { subscriptionRecord, type NativeRenewalCodec } from "./postgresRenewalStore.js";
import { nativeRenewalPrice, nativeRetainedTerms, renewalShippingTermsSchema } from "./nativeRenewalTerms.js";

const REVISION = "native.purchase-renewal.v1";
const CONTRACT = "platform.subscription.renewal.v1";
const ref = z.string().min(1);
const whole = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const line = z.object({ lineOrdinal: whole.positive(), sku: ref, quantity: whole.positive(), unitAmountMinor: whole }).strict();
const basket = z.array(line).min(1).max(100);
const taxPostingLineSchema = z.object({
  lineKey: ref,
  originalPositionRef: ref,
  taxClass: ref,
  netMinor: whole,
  taxMinor: whole,
}).strict();
const taxPostingShippingSchema = z.object({
  originalPositionRef: ref,
  taxClass: ref,
  netMinor: whole,
  taxMinor: whole,
}).strict();
const taxPostingSnapshotSchema = z.object({
  scope: z.object({
    adapter: ref,
    adapterVersion: ref,
    accountRef: ref,
    mode: z.enum(["test", "live"]),
  }).strict(),
  calculationRef: ref,
  evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  taxDate: z.iso.datetime(),
  calculatedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  payableMinor: whole,
  reportable: z.boolean(),
  lines: z.array(taxPostingLineSchema).min(1).max(100),
  shipping: taxPostingShippingSchema.nullable(),
}).strict();
const snapshotSchema = z.object({
  contractVersion: z.literal(CONTRACT), frozenRevision: z.enum([REVISION, "native.purchase-renewal.v2"]), frozenFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  subscriptionId: z.uuid(), clientId: z.uuid(), scheduledAt: z.iso.datetime(), scheduledInstant: whole,
  cycle: z.object({ status: z.literal("correlated"), logicalCycleNumber: whole.positive(), nativeRenewalCounter: whole.positive(),
    activationCycleId: z.uuid(), evidenceRef: ref }).strict(), retryAttempt: z.literal(0), externalAttemptSequence: z.literal(0),
  templateSnapshot: z.object({ templateId: ref, version: whole.positive(), cadenceDays: whole.positive().max(2_147_483_647), lines: basket }).strict(),
  pricingSnapshot: z.object({ currency: z.string().regex(/^[A-Z]{3}$/), totalAmountMinor: whole.positive(), shippingAmountMinor: whole,
    productSubtotalAmountMinor: whole.optional(), discountAmountMinor: whole.optional(), shippingTerms: renewalShippingTermsSchema.optional(),
    linePricing: z.array(z.object({ sku: ref, quantity: whole.positive(), unitAmountMinor: whole, isAddon: z.boolean(),
      quoteLine: z.record(z.string(), z.unknown()) }).strict()).optional(),
    acquisition: z.object({ reasonCode: z.literal("starter_pack_delivery_2"), discountMinor: whole, basisTemplateVersion: whole.positive() }).strict().optional(),
    pricingMode: z.enum(["gross_fixed", "net_fixed"]).optional(),
    taxAmountMinor: whole.max(2_147_483_647).optional(),
    taxCalculationId: z.uuid().optional(),
    taxCalculationRef: ref.optional(),
    taxCalculationExpiresAt: z.iso.datetime().optional(),
    taxEvidenceDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    taxPostingSnapshot: taxPostingSnapshotSchema.optional(),
    agreementPolicy: z.literal("lock_until_edit"), proration: z.literal("none") }).strict(),
  orderSnapshot: z.object({ shippingAddressRef: ref.nullable(), shippingQuoteRef: z.union([ref, z.object({ kind: z.literal("zero_shipping"), shippingAmountMinor: z.literal(0) }).strict(),
    z.object({ kind: z.literal("retained_shipping"), shippingAmountMinor: whole, terms: renewalShippingTermsSchema.nullable() }).strict()]).nullable(), acquisitionRef: ref.nullable(), lines: basket }).strict(),
  stockSourceKey: ref, settlementChannelKey: ref, authorizationRef: ref, payerAccountRef: ref.nullable(),
  unattendedChargeAuthorizedAt: z.iso.datetime(),
}).strict();
function linesEqual(left: readonly RenewalLine[], right: readonly RenewalLine[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!, b = right[i]!;
    if (a.lineOrdinal !== b.lineOrdinal || a.sku !== b.sku || a.quantity !== b.quantity || a.unitAmountMinor !== b.unitAmountMinor) return false;
  }
  return true;
}
function shippingTermsEqual(
  left: RenewalFrozenSnapshot["pricingSnapshot"]["shippingTerms"] | null | undefined,
  right: RenewalFrozenSnapshot["pricingSnapshot"]["shippingTerms"] | null | undefined,
): boolean {
  if (left == null || right == null) return left == null && right == null;
  return left.version === right.version && left.currency === right.currency
    && left.flatMinor === right.flatMinor && left.freeThresholdMinor === right.freeThresholdMinor;
}
function validate(snapshot: RenewalFrozenSnapshot) {
  snapshotSchema.parse(snapshot);
  const pricing = snapshot.pricingSnapshot;
  const subtotal = snapshot.orderSnapshot.lines.reduce((sum, item) => sum + item.quantity * item.unitAmountMinor, 0);
  const discount = pricing.discountAmountMinor ?? 0;
  const taxAmount = pricing.taxAmountMinor;
  const hasDynamicTax = taxAmount !== undefined;
  const expectedTotal = subtotal - discount + pricing.shippingAmountMinor + (taxAmount ?? 0);
  const dynamicTaxInvalid = hasDynamicTax
    ? (pricing.pricingMode !== "net_fixed" || !pricing.taxCalculationRef || !pricing.taxCalculationExpiresAt || !pricing.taxEvidenceDigest)
    : (pricing.taxCalculationId !== undefined || pricing.taxCalculationRef !== undefined || pricing.taxCalculationExpiresAt !== undefined || pricing.taxEvidenceDigest !== undefined || pricing.taxPostingSnapshot !== undefined);
  const terms = pricing.shippingTerms;
  const marker = snapshot.orderSnapshot.shippingQuoteRef;
  if (!linesEqual(snapshot.orderSnapshot.lines, snapshot.templateSnapshot.lines)
    || expectedTotal !== pricing.totalAmountMinor || dynamicTaxInvalid || discount > subtotal
    || (pricing.productSubtotalAmountMinor !== undefined && pricing.productSubtotalAmountMinor !== subtotal)
    || (snapshot.frozenRevision === REVISION && (pricing.shippingAmountMinor !== 0 || pricing.discountAmountMinor !== undefined))
    || (terms && (terms.currency !== pricing.currency || pricing.shippingAmountMinor !== (subtotal - discount < terms.freeThresholdMinor ? terms.flatMinor : 0)))
    || (marker && typeof marker === "object" && marker.shippingAmountMinor !== pricing.shippingAmountMinor)
    || (marker && typeof marker === "object" && marker.kind === "retained_shipping"
      && !shippingTermsEqual(marker.terms, terms ?? null))
    || (snapshot.frozenRevision === REVISION && (Object.keys(pricing).length !== 5 || typeof marker === "object" && marker?.kind === "retained_shipping"))
    || (snapshot.frozenRevision === "native.purchase-renewal.v2" && (pricing.productSubtotalAmountMinor === undefined || pricing.discountAmountMinor === undefined
      || ((terms || pricing.shippingAmountMinor > 0) && (!marker || typeof marker !== "object" || marker.kind !== "retained_shipping"))
      || (!terms && pricing.shippingAmountMinor === 0 && typeof marker === "object" && marker?.kind === "retained_shipping")))
    || snapshot.scheduledInstant !== Date.parse(snapshot.scheduledAt)) throw new Error("subscription_renewal_snapshot_inconsistent");
}
/** Sorted object keys, array order preserved, JSON primitives; UTF-8 SHA-256.
 * This dialect is versioned because the SQL replay compares the entire wire. */
function nativeRenewalCanonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(nativeRenewalCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => {
    if (key.startsWith("_host")) throw new Error("subscription_renewal_host_metadata_refused");
    return `${JSON.stringify(key)}:${nativeRenewalCanonicalJson((value as Record<string, unknown>)[key])}`;
  }).join(",")}}`;
  throw new Error("subscription_renewal_snapshot_value_invalid");
}
function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || !value) throw new Error(`subscription_renewal_snapshot_${key}_invalid`);
  return value;
}
function integer(value: unknown, min = 0): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min) throw new Error("subscription_renewal_snapshot_integer_invalid");
  return number;
}
function instant(value: unknown): string {
  // Identity fields have one UTC microsecond spelling.
  return nativeInstant(z.string().parse(value));
}
function nullable(value: unknown): string | null { return value == null ? null : String(value); }
export function lines(value: unknown): RenewalLine[] {
  if (!Array.isArray(value) || !value.length) throw new Error("subscription_renewal_snapshot_lines_invalid");
  return value.map(item => {
    const row = subscriptionRecord(item);
    return { lineOrdinal: integer(row.lineOrdinal, 1), sku: text(row, "sku"), quantity: integer(row.quantity, 1), unitAmountMinor: integer(row.unitAmountMinor) };
  });
}
export function correlation(row: Record<string, unknown>): RenewalCycleCorrelation {
  const counter = integer(row.next_cycle_number ?? row.cycle_number, 1);
  const activation = nullable(row.activation_cycle_id);
  const paid = integer(row.paid_cycle_count);
  // Only the fully witnessed purchase lineage is correlated. Imported/partial
  // histories remain ambiguous; native counters alone do not prove numbering.
  if (!activation || row.activation_cycle_paid !== true || paid !== counter) return {
    status: "ambiguous", logicalCycleNumber: null, nativeRenewalCounter: counter,
    activationCycleId: activation, reason: "native_purchase_cycle_history_incomplete",
  };
  return { status: "correlated", logicalCycleNumber: paid + 1, nativeRenewalCounter: counter,
    activationCycleId: activation, evidenceRef: `native-activation:${activation}:paid:${paid}` };
}
function body(s: RenewalFrozenSnapshot): Record<string, unknown> {
  const hasTax = s.pricingSnapshot.pricingMode === "net_fixed" && s.pricingSnapshot.taxAmountMinor !== undefined;
  return { contractVersion: CONTRACT, frozenRevision: s.frozenRevision,
    subscriptionId: s.subscriptionId, clientId: s.clientId, scheduledAt: instant(s.scheduledAt),
    cycleNumber: s.cycle.nativeRenewalCounter, cycle: s.cycle, retryAttempt: s.retryAttempt,
    externalAttemptSequence: s.externalAttemptSequence, templateSnapshot: s.templateSnapshot,
    pricingSnapshot: s.pricingSnapshot, orderSnapshot: s.orderSnapshot,
    lines: s.orderSnapshot.lines, currency: s.pricingSnapshot.currency, totalAmountMinor: s.pricingSnapshot.totalAmountMinor,
    ...(hasTax ? {
      pricingMode: "net_fixed",
      taxMinor: s.pricingSnapshot.taxAmountMinor,
      ...(s.pricingSnapshot.taxCalculationId !== undefined ? { taxCalculationId: s.pricingSnapshot.taxCalculationId } : {}),
    } : {}),
    stockSourceKey: s.stockSourceKey, settlementChannelKey: s.settlementChannelKey,
    authorizationRef: s.authorizationRef, payerAccountRef: s.payerAccountRef,
    unattendedChargeAuthorizedAt: instant(s.unattendedChargeAuthorizedAt) };
}
function canonicalBodyParts(s: RenewalFrozenSnapshot): { withoutFingerprint: string; withFingerprint: string } {
  const doc = body(s);
  const keys = Object.keys(doc).sort();
  const before = keys.filter(k => k < "frozenFingerprint").map(k => `${JSON.stringify(k)}:${nativeRenewalCanonicalJson(doc[k])}`).join(",");
  const after = keys.filter(k => k > "frozenFingerprint").map(k => `${JSON.stringify(k)}:${nativeRenewalCanonicalJson(doc[k])}`).join(",");
  return {
    withoutFingerprint: `{${before},${after}}`,
    withFingerprint: `{${before},"frozenFingerprint":${JSON.stringify(s.frozenFingerprint)},${after}}`,
  };
}
function fingerprint(s: RenewalFrozenSnapshot): string {
  return createHash("sha256").update(canonicalBodyParts(s).withoutFingerprint, "utf8").digest("hex");
}
function serializeVerifiedSnapshot(snapshot: RenewalFrozenSnapshot): string {
  validate(snapshot);
  const parts = canonicalBodyParts(snapshot);
  const expected = createHash("sha256").update(parts.withoutFingerprint, "utf8").digest("hex");
  if (snapshot.frozenFingerprint !== expected) throw new Error("subscription_renewal_snapshot_fingerprint_mismatch");
  return parts.withFingerprint;
}
/** Production native dialect: no closure state and no host metadata on readback. */
export function createNativeRenewalCodec(): NativeRenewalCodec {
  const codec: NativeRenewalCodec = {
    due(row) {
      // This due carrier is a SQL VALUE, also consumed by injected legacy
      // millisecond-label dialects. Strip only zero microseconds; native frozen
      // IDENTITY fields below always use six digits.
      const scheduledAt = instant(row.scheduled_at).replace(/(\.\d{3})000Z$/, "$1Z");
      const cadenceDays = integer(row.cadence_days, 1);
      if (cadenceDays > 2_147_483_647) throw new Error("subscription_renewal_snapshot_integer_invalid");
      return { subscriptionId: text(row, "subscription_id"), clientId: text(row, "client_id"),
        scheduledAt, scheduledInstant: Date.parse(scheduledAt), cadenceDays, cycle: correlation(row),
        currency: text(row, "currency_code"), stockSourceKey: text(row, "stock_source_key"),
        settlementChannelKey: text(row, "settlement_channel_key"), authorizationRef: text(row, "authorization_ref"),
        payerAccountRef: nullable(row.payer_account_ref), unattendedChargeAuthorizedAt: instant(row.unattended_charge_authorized_at),
        deliveryAdmission: row.delivery_admission === "allowed" ? "allowed" : "blocked", deliveryBlockReason: nullable(row.delivery_block_reason) };
    },
    freeze(row, schedule) {
      const due = codec.due({ ...row, scheduled_at: schedule.scheduledAt });
      if (due.subscriptionId.toLowerCase() !== schedule.subscriptionId.toLowerCase() || due.scheduledInstant !== schedule.scheduledInstant) throw new Error("subscription_renewal_schedule_mismatch");
      assertNativeRenewalCadence(due.cadenceDays);
      const facts = subscriptionRecord(row.purchase_facts);
      if (due.cycle.status !== "correlated") throw new Error("subscription_renewal_cycle_correlation_required");
      // Inventory terms aggregate demand by SKU. Bundle money and identities
      // remain positional, including equal-priced shares in different offers.
      const frozenLines = lines(row.bundle_template == null ? row.lines : subscriptionRecord(row.bundle_template).lines);
      const retained = nativeRetainedTerms(row);
      const pricing = nativeRenewalPrice(row, frozenLines, due.cycle.logicalCycleNumber, retained ?? null);
      const snapshot: RenewalFrozenSnapshot = { subscriptionId: due.subscriptionId, scheduledAt: instant(due.scheduledAt),
        scheduledInstant: due.scheduledInstant, contractVersion: CONTRACT,
        clientId: due.clientId, frozenRevision: retained ? "native.purchase-renewal.v2" : REVISION, frozenFingerprint: "", cycle: due.cycle,
        retryAttempt: 0, externalAttemptSequence: 0,
        templateSnapshot: { templateId: text(facts, "templateId"), version: integer(row.template_version, 1), cadenceDays: due.cadenceDays, lines: frozenLines },
        pricingSnapshot: pricing,
        orderSnapshot: { shippingAddressRef: null, shippingQuoteRef: retained && (retained.shippingTerms || pricing.shippingAmountMinor > 0) ? { kind: "retained_shipping", shippingAmountMinor: pricing.shippingAmountMinor,
          terms: retained.shippingTerms ?? null } : null, acquisitionRef: nullable(facts.acquisitionRef), lines: frozenLines },
        stockSourceKey: due.stockSourceKey, settlementChannelKey: due.settlementChannelKey,
        authorizationRef: due.authorizationRef, payerAccountRef: due.payerAccountRef,
        unattendedChargeAuthorizedAt: due.unattendedChargeAuthorizedAt };
      snapshot.frozenFingerprint = fingerprint(snapshot);
      validate(snapshot);
      return snapshot;
    },
    encode(snapshot) {
      // Round-trip through canonical bytes prevents undefined or extra host values.
      return JSON.parse(serializeVerifiedSnapshot(snapshot)) as Record<string, unknown>;
    },
    decode(wire) {
      const scheduledAt = text(wire, "scheduledAt");
      const snapshot: RenewalFrozenSnapshot = {
        contractVersion: CONTRACT, subscriptionId: text(wire, "subscriptionId"), clientId: text(wire, "clientId"),
        scheduledAt, scheduledInstant: Date.parse(scheduledAt), frozenRevision: text(wire, "frozenRevision"), frozenFingerprint: text(wire, "frozenFingerprint"),
        cycle: subscriptionRecord(wire.cycle) as unknown as RenewalCycleCorrelation,
        retryAttempt: integer(wire.retryAttempt), externalAttemptSequence: integer(wire.externalAttemptSequence),
        templateSnapshot: subscriptionRecord(wire.templateSnapshot) as unknown as RenewalFrozenSnapshot["templateSnapshot"],
        pricingSnapshot: subscriptionRecord(wire.pricingSnapshot) as unknown as RenewalFrozenSnapshot["pricingSnapshot"],
        orderSnapshot: subscriptionRecord(wire.orderSnapshot) as unknown as RenewalFrozenSnapshot["orderSnapshot"],
        stockSourceKey: text(wire, "stockSourceKey"), settlementChannelKey: text(wire, "settlementChannelKey"),
        authorizationRef: text(wire, "authorizationRef"), payerAccountRef: nullable(wire.payerAccountRef),
        unattendedChargeAuthorizedAt: text(wire, "unattendedChargeAuthorizedAt"),
      };
      if (!Number.isFinite(snapshot.scheduledInstant) || serializeVerifiedSnapshot(snapshot) !== nativeRenewalCanonicalJson(wire)) throw new Error("subscription_renewal_snapshot_wire_mismatch");
      return snapshot;
    },
    readback(row) {
      const snapshot = codec.decode(subscriptionRecord(row.cycleSnapshot));
      const times = Object.fromEntries(["leaseExpiresAt", "externalAttemptAcknowledgedAt", "terminalAt"].map(key =>
        [key, row[key] == null ? null : instant(row[key])]));
      return { ...row, ...times, cycleSnapshot: snapshot, cycle: snapshot.cycle, scheduledAt: snapshot.scheduledAt,
        scheduledInstant: snapshot.scheduledInstant } as unknown as RenewalReadback;
    },
    identity(snapshot: RenewalSchedule) { return `subscription:${snapshot.subscriptionId}:cycle:${instant(snapshot.scheduledAt).replace(/(?:\.(\d*))?Z$/, (_, fraction = "") => `.${fraction.padEnd(3, "0").slice(0, 3)}Z`)}`; },
    fingerprint,
    withDestination(snapshot, destinationId) {
      serializeVerifiedSnapshot(snapshot);
      const next = { ...snapshot, orderSnapshot: { ...snapshot.orderSnapshot, shippingAddressRef: z.uuid().parse(destinationId),
        shippingQuoteRef: snapshot.orderSnapshot.shippingQuoteRef ?? { kind: "zero_shipping" as const, shippingAmountMinor: 0 as const } } };
      next.frozenFingerprint = fingerprint(next);
      return next;
    },
    withTax(snapshot: RenewalFrozenSnapshot, tax: RenewalDynamicTaxQuote) {
      serializeVerifiedSnapshot(snapshot);
      if (snapshot.pricingSnapshot.pricingMode !== "net_fixed") {
        throw new Error("subscription_renewal_tax_requires_net_fixed");
      }
      const taxAmountMinor = whole.max(2_147_483_647).parse(tax.taxAmountMinor);
      const subtotal = snapshot.orderSnapshot.lines.reduce((sum, item) => sum + item.quantity * item.unitAmountMinor, 0);
      const discount = snapshot.pricingSnapshot.discountAmountMinor ?? 0;
      const totalAmountMinor = subtotal - discount + snapshot.pricingSnapshot.shippingAmountMinor + taxAmountMinor;
      const {
        taxAmountMinor: _priorTax,
        taxCalculationId: _priorCalcId,
        taxCalculationRef: _priorCalcRef,
        taxCalculationExpiresAt: _priorExpiresAt,
        taxEvidenceDigest: _priorDigest,
        taxPostingSnapshot: _priorPostingSnapshot,
        ...basePricing
      } = snapshot.pricingSnapshot;
      const taxPostingSnapshot = tax.taxPostingSnapshot !== undefined
        ? taxPostingSnapshotSchema.parse(tax.taxPostingSnapshot)
        : undefined;
      const next: RenewalFrozenSnapshot = {
        ...snapshot,
        pricingSnapshot: {
          ...basePricing,
          pricingMode: "net_fixed",
          taxAmountMinor,
          ...(tax.taxCalculationId !== undefined ? { taxCalculationId: z.uuid().parse(tax.taxCalculationId) } : {}),
          taxCalculationRef: ref.parse(tax.taxCalculationRef),
          taxCalculationExpiresAt: instant(tax.taxCalculationExpiresAt),
          taxEvidenceDigest: z.string().regex(/^[0-9a-f]{64}$/).parse(tax.taxEvidenceDigest),
          ...(taxPostingSnapshot !== undefined ? { taxPostingSnapshot } : {}),
          totalAmountMinor,
        },
      };
      next.frozenFingerprint = fingerprint(next);
      validate(next);
      return next;
    },
  };
  return codec;
}
