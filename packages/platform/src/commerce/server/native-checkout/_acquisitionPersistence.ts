import type { PromotionRow } from "@openlup/core/promo";
import {
  selectAcquisitionTerms,
  assertAcquisitionTermsCapability,
  AcquisitionTermsError,
  resolvedAcquisitionTermsSchema,
  OFFER_POLICY_V2,
} from "../../../pricing/index.js";
import { createPostgresQuoteCustomerEligibility } from "../../../promotions/index.js";
import { commerceIdempotencyKeySchema } from "../../contractPrimitives.js";
import type { nativeCheckoutPersistence } from "./_checkoutPersistence.js";
import type {
  NativeAcquisitionCheckoutOptions,
  NativeAcquisitionCheckoutPool,
  NativeCheckoutDraftRequest,
  NativeCheckoutDraftResponse,
  NativeCheckoutExclusiveDraftRequest,
  NativeCheckoutExclusiveDraftResponse,
} from "./index.js";

export function acquisitionCheckoutPersistence(
  pool: NativeAcquisitionCheckoutPool,
  options: NativeAcquisitionCheckoutOptions,
  createPersistence: typeof nativeCheckoutPersistence,
): {
  createOrderDraft(
    request: NativeCheckoutDraftRequest,
    identity?: { clientId?: string | null },
  ): Promise<NativeCheckoutDraftResponse>;
  createExclusiveOrderDraft(
    request: NativeCheckoutExclusiveDraftRequest,
    identity?: { clientId?: string | null },
  ): Promise<NativeCheckoutExclusiveDraftResponse>;
} {
  const runInTransaction = async <T>(
    idempotencyKey: string,
    execute: (persistence: ReturnType<typeof nativeCheckoutPersistence>) => Promise<T>,
  ): Promise<T> => {
    const db = await pool.connect();
    let discard = false;
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const key = commerceIdempotencyKeySchema.parse(idempotencyKey);
      await db.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))", [key]);
      const persistence = createPersistence(db, async (input, clientId) => {
        const { context, discounts, taxIncluded } = input.quoteSnapshot.quote;
        const expected = options.expectedOneTimePromotion;
        const mixed = !taxIncluded && context?.mode === "subscription" && Object.hasOwn(context, "purchaseSelection");
        if (expected || (mixed && discounts.length)) {
          if (!expected || discounts.length !== 1 || discounts[0]?.promotionId !== expected.id
            || (context?.mode !== "one_time" && !(mixed && options.requireNoAcquisition))) {
            throw new Error("acquisition_terms_changed");
          }
        }
        const changed = () => { throw new Error("acquisition_terms_changed"); };
        const winners = new Set(discounts.map(item => item.promotionId));
        const subscription = context?.mode === "subscription";
        if (!subscription && !winners.size) return;
        const policy = options.financialPolicy;
        const read = async () => (await db.query(`SELECT promotion_id,definition,active,
          public.commerce_promotion_schedule_managed(promotion_id,revision,definition,active) AS managed
          FROM public.commerce_promotion_definitions ORDER BY promotion_id COLLATE "C"`)).rows;
        const scoped = (row: Record<string, unknown>) => {
          const definition = row.definition as PromotionRow;
          const facts = policy.facts(definition);
          // A receipt mismatch still identifies a managed automatic row after its tag is removed.
          return facts.regionCodes.includes(options.regionCode) && (facts.metadataPresent
            || policy.classify(definition).canonicalRow || (definition.trigger_type === "automatic" && row.managed === false
              && (definition.applies_to_payload.cart_mode !== "one_time" || definition.eligibility.first_subscription_purchase === true)));
        };
        const before = subscription ? (await read()).filter(scoped) : [];
        // The draft writer also locks discounted rows. Lock them in the same
        // ordered pass before fencing definition writes, including region moves.
        const ids = new Set([...before.map(row => row.promotion_id), ...winners]);
        if (ids.size > 0) {
          const locked = await db.query(
            'WITH ordered AS MATERIALIZED (SELECT promotion_id FROM unnest($1::text[]) AS ids(promotion_id) ORDER BY promotion_id COLLATE "C") SELECT locked.promotion_id FROM ordered CROSS JOIN LATERAL public.commerce_promotion_lock_definition(ordered.promotion_id) AS locked',
            [[...ids]],
          );
          if (locked.rows.some(row => !row.promotion_id)) changed();
        }
        // Read receipts in a fresh statement after any wait for a definition lock.
        // An automatic discount (including a mixed extra) must have no managed history.
        if (winners.size && (!subscription || mixed)) {
          const checked = await db.query(`SELECT public.commerce_promotion_schedule_managed(
              promotion_id,revision,definition,active) AS managed
            FROM public.commerce_promotion_definitions WHERE promotion_id=ANY($1::text[]) AND active
              AND ($2::jsonb IS NULL OR (definition=$2::jsonb
                AND (definition->>'valid_from')::timestamptz <= clock_timestamp()
                AND ((definition->>'valid_to') IS NULL OR (definition->>'valid_to')::timestamptz >= clock_timestamp())))`,
          [[...winners], expected ? JSON.stringify(expected) : null]);
          const entered = taxIncluded && context?.mode === "one_time" && expected?.trigger_type === "coupon_code"
            && context.promoCodes.length === 1 && context.promoCodes[0] === expected.code
            && discounts[0]?.code === expected.code && discounts[0].appliesTo === "order_total";
          if (checked.rows.length !== winners.size || checked.rows.some(row =>
            row.managed !== null && !(row.managed === true && entered))) changed();
        }
        if (!subscription) return;
        // Row locks cannot guard an empty selection. A conflicting writer may
        // already be waiting on our rows, so refuse instead of waiting back.
        // READ COMMITTED gives the next statement a fresh, protected snapshot.
        try {
          await db.query("SELECT public.commerce_lock_promotion_scope()");
        } catch (error) {
          if ((error as { code?: string } | null)?.code === "55P03") throw new Error("acquisition_terms_changed");
          throw error;
        }
        const protectedRows = await read();
        const current = protectedRows.filter(scoped);
        for (const row of protectedRows) {
          if (!winners.has(String(row.promotion_id)) || row.managed === null) continue;
          if (row.managed !== true || !current.includes(row) || !policy.facts(row.definition as PromotionRow).metadataPresent)
            throw new AcquisitionTermsError("acquisition_terms_not_effective");
        }
        if (JSON.stringify(current.map(row => row.promotion_id)) !== JSON.stringify(before.map(row => row.promotion_id))) changed();
        const candidate = context.acquisitionTerms;
        type StarterMarker = { delivery2?: { discountBps?: unknown } };
        const renewalTerms = context.starterRenewalTerms as { starterPack?: unknown } | null | undefined;
        const starterMarkers = ([context.starterPack, renewalTerms?.starterPack] as (StarterMarker | null | undefined)[])
          .filter(marker => marker != null);
        const hasStarterMarker = starterMarkers.length > 0;
        const hasGrant = discounts.some(discount => options.isAcquisitionDiscount(discount)
          || current.some(row => row.promotion_id === discount.promotionId));
        const absent = options.requireNoAcquisition;
        if (absent) {
          if (candidate !== undefined || hasStarterMarker || hasGrant) changed();
          // Moving the designated row out of the region does not retire it.
          if (!current.length && absent.retiredVersion === undefined
              && !protectedRows.some(row => row.promotion_id === absent.promotionId)) return;
          if (current.length !== 1 || current[0]!.promotion_id !== absent.promotionId
            || current[0]!.active !== false || !absent.retiredVersion) changed();
          // Only a retired version explicitly acknowledged by the trusted host may be ignored.
          // Definition locks are still held and the original row stays available for grant matching.
          const version = await db.query(`SELECT encode(sha256(convert_to(jsonb_build_array(current_database(),
            d.promotion_id,d.definition_fingerprint,extract(epoch from d.created_at),d.revision,d.xmin::text)::text,
            'UTF8')),'hex') AS row_version FROM public.commerce_promotion_definitions d
            WHERE d.promotion_id=$1 AND NOT d.active AND d.definition->>'status'='paused'`, [absent.promotionId]);
          if (version.rows[0]?.row_version !== absent.retiredVersion) changed();
          return;
        }
        const paid = await createPostgresQuoteCustomerEligibility(db).hasPaidSubscription(clientId);
        if (paid && candidate === undefined && !hasStarterMarker && !hasGrant) return;
        if (current.some(row => row.managed === false)) throw new AcquisitionTermsError("acquisition_terms_not_effective");
        const configured = current.some(row => policy.facts(row.definition as PromotionRow).metadataPresent);
        if (candidate !== undefined || configured) {
          const now = (await db.query("SELECT clock_timestamp()::text AS instant")).rows[0]!.instant;
          const rows = current.map(row => ({ ...(row.definition as PromotionRow),
            status: row.active ? (row.definition as PromotionRow).status : "paused" }));
          const offer = rows[0], at = Date.parse(String(now));
          if (current.length === 1 && current[0]!.managed === true && offer?.applies_to_payload.acquisitionTerms
            && candidate === undefined && !hasStarterMarker && !hasGrant
            && (offer.status === "paused" || at < Date.parse(offer.valid_from)
              || (offer.valid_to !== null && at >= Date.parse(offer.valid_to)))) return;
          const selected = selectAcquisitionTerms(rows, String(now), options.regionCode, policy);
          if (!selected && configured) {
            throw new AcquisitionTermsError("acquisition_terms_not_effective");
          }
          if (selected) {
            const pricing = context.pricingPolicy as { offerPolicyVersion?: unknown; promotionEngineVersion?: unknown } | undefined;
            assertAcquisitionTermsCapability(selected, context.acquisitionCapability, pricing?.promotionEngineVersion);
            if (selected.kind === "v2_standalone" && pricing?.offerPolicyVersion !== OFFER_POLICY_V2) changed();
            if (!(candidate === undefined && selected.kind === "legacy_pair")) {
              const parsed = resolvedAcquisitionTermsSchema.safeParse(candidate);
              if (!parsed.success) changed();
              else if (Object.entries(selected.terms).some(([entryKey, value]) => parsed.data[entryKey as keyof typeof parsed.data] !== value)) changed();
            }
            if (starterMarkers.some(marker => marker.delivery2?.discountBps !== selected.terms.delivery2DiscountBps)) changed();
          } else if (candidate !== undefined || hasStarterMarker || hasGrant) changed();
        }
      });
      const result = await execute(persistence);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await db.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      (db.release as (err?: Error | boolean) => void)(discard);
    }
  };
  return {
    createOrderDraft(request, identity) {
      return runInTransaction(request.idempotencyKey, (persistence) => persistence.createOrderDraft(request, identity));
    },
    createExclusiveOrderDraft(request, identity) {
      return runInTransaction(request.idempotencyKey, (persistence) => persistence.createExclusiveOrderDraft(request, identity));
    },
  };
}
