import type { PgQueryExecutor } from '@openlup/platform/data';
import { z } from 'zod';
import { recurringTemplateVersion } from '../shared/subscription-offer.ts';

const count = z.int().nonnegative();
const population = z.object({
  recurringMinimum: z.int().positive().nullable(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  active: count, paused: count, edited: count, locked: count, pending: count, failed: count, unresolved: count,
});

/** One snapshot for an operator's new-sales review. Keep identities and retained money in PostgreSQL.
 * Both the editable package and the renewal owner can identify a member. Missing evidence on either
 * side must remain visible. Payment state takes precedence over a pause or an accepted edit. */
export async function readPriceImpact(db: PgQueryExecutor, variantId: string, currency: string) {
  const { rows } = await db.query(`WITH members AS (
    SELECT subscription_id FROM public.subscription_lines WHERE variant_id=$1
    UNION
    SELECT f.subscription_id FROM public.subscription_renewal_term_lines f
      JOIN public.catalog_skus sku ON sku.sku=f.sku WHERE sku.id=$1
  ), cohort AS (
    SELECT s.id, CASE
      WHEN (s.currency_code=$2 AND l.currency_code=$2 AND t.currency_code=$2
        AND l.quantity=f.quantity AND l.unit_price_minor=f.unit_amount_minor AND f.unit_amount_minor>0)
        IS NOT TRUE THEN 'unresolved'
      WHEN operations.locked THEN 'locked'
      WHEN operations.failed THEN 'failed'
      WHEN operations.unresolved THEN 'unresolved'
      WHEN pending.cycles IS NOT NULL THEN 'pending'
      WHEN s.status='paused' THEN 'paused'
      WHEN edit.id IS NOT NULL THEN 'edited'
      WHEN s.status='active' THEN 'active'
      ELSE 'unresolved' END AS category,
      jsonb_build_array(s.id,s.status,s.template_version,s.cadence_days,extract(epoch FROM s.next_cycle_at),
        s.price_list_id,s.currency_code,l.id,l.quantity,l.unit_price_minor,l.currency_code,
        t.next_cycle_number,t.currency_code,f.quantity,f.unit_amount_minor,edit.id,pending.cycles,operations.attempts) AS evidence
    FROM members JOIN public.subscriptions s ON s.id=members.subscription_id
    JOIN public.catalog_skus sku ON sku.id=$1
    LEFT JOIN public.subscription_lines l ON l.subscription_id=s.id AND l.variant_id=sku.id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
    LEFT JOIN public.subscription_renewal_term_lines f ON f.subscription_id=s.id AND f.sku=sku.sku
    LEFT JOIN LATERAL (
      SELECT e.id FROM public.subscription_events e WHERE e.subscription_id=s.id
        AND starts_with(e.event_type,'subscription.customer_self_service.')
        AND jsonb_typeof(e.payload->'linePricing')='array'
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1
    ) edit ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_array(c.id,extract(epoch FROM c.scheduled_at)) ORDER BY c.id) AS cycles
      FROM public.subscription_cycles c WHERE c.subscription_id=s.id AND c.status='payment_pending'
    ) pending ON true
    LEFT JOIN LATERAL (
      SELECT bool_or(op.state IN ('claimed','reserved','attempt_prepared') OR r.state='prepared') AS locked,
        bool_or(i.status='failed') AS failed,
        bool_or((op.state='refused' OR r.state='waiting') AND i.status IS DISTINCT FROM 'failed') AS unresolved,
        jsonb_agg(jsonb_build_array(op.id,op.operation_fingerprint,op.state,op.claim_generation,c.id,i.id,i.status,
          r.id,r.state,r.retry_attempt,r.attempt_sequence,extract(epoch FROM r.next_retry_at)) ORDER BY op.id) AS attempts
      FROM public.subscription_renewal_operations op
      LEFT JOIN public.subscription_cycles c ON c.renewal_operation_id=op.id
      LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id=op.id
      LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      WHERE op.subscription_id=s.id AND op.state<>'succeeded'
        AND (c.status='payment_pending' OR (c.id IS NULL AND op.scheduled_at=s.next_cycle_at AND s.status='active'
          AND coalesce(op.terminal_reason,'') NOT IN ('subscription_paused','subscription_resumed','subscription_cancelled')))
        AND r.state IS DISTINCT FROM 'recovered' AND (i.status IS DISTINCT FROM 'settled' OR r.state='prepared')
    ) operations ON true
    WHERE s.status<>'cancelled' AND NOT s.is_test_fixture
  ), audience AS (
    SELECT min_order_qty FROM public.catalog_skus WHERE id=$1 AND sellable_in_subscription
      -- A SKU from the installation has no publication record. Its flag alone admits it, as in the editor.
      AND (publication_facts IS NULL OR publication_facts->'memberships' @> jsonb_build_array(jsonb_build_object('offerVersion',$3::text,'admitted',true)))
  )
  SELECT (SELECT min_order_qty FROM audience) AS "recurringMinimum",
    encode(sha256(convert_to(jsonb_build_array($1::uuid,$2::text,(SELECT min_order_qty FROM audience),
      jsonb_agg(jsonb_build_array(category,evidence) ORDER BY id))::text,'UTF8')),'hex') AS digest,
    count(*) FILTER (WHERE category='active')::int AS active,
    count(*) FILTER (WHERE category='paused')::int AS paused,
    count(*) FILTER (WHERE category='edited')::int AS edited,
    count(*) FILTER (WHERE category='locked')::int AS locked,
    count(*) FILTER (WHERE category='pending')::int AS pending,
    count(*) FILTER (WHERE category='failed')::int AS failed,
    count(*) FILTER (WHERE category='unresolved')::int AS unresolved
  FROM cohort`, [variantId, currency, recurringTemplateVersion]);
  const result = population.parse(rows[0]);
  const excluded = result.active + result.paused + result.edited + result.locked + result.pending + result.failed;
  return { ...result, included: 0 as const, excluded };
}
