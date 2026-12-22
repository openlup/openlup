import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { z } from "zod";
import { quoteExactEdit } from "./exactEditQuote.js";
import type { ExactSubscriptionEditAction, ExactSubscriptionEditQuote, ExactSubscriptionEditRequest, SubscriptionEditRequest } from "./contracts/exactEdit.js";
import { classicPackageRepricer } from "./classicPackageQuote.js";
import { activePurchaseGroup, bindEditCycle, createPostgresPackageEditReadPort, previewShipping, readGroupEditPricing } from "./packageEditRead.js";
import { subscriptionRecord, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import type { PackageEditActor, PackageEditApplyResult, PackageEditBlockedReason, PackageEditPreview,
  PackageEditQuote, PackageEditRequest, PackageEditorOptions } from "./packageEditContracts.js";
import { parseClassicEdit as parse } from "./editRequests.js";
import { lockSubscriptionCommandKey } from "./commandLock.js";
import { assertPostgresEditResultIdentity } from "./editReceipt.js";
import { resolveSubscriptionEditQuoteTtlMinutes } from "./editQuoteTtlPolicy.js";

type EditAction = "update_package_template" | ExactSubscriptionEditAction;
const actions = ["update_package_template", "swap_base_line", "add_addon", "remove_addon", "update_addon_quantity", "update_plan_length", "update_base_mix", "update_portion"] as const;
const stamp = (value: unknown): string | null => value == null ? null : value instanceof Date ? value.toISOString() : String(value);
const resultSchema = z.object({ status: z.enum(["applied", "replayed", "noop"]), subscriptionId: z.string(),
  action: z.enum(actions), subscriptionStatus: z.string(), nextCycleAt: z.string().nullable(),
  templateVersion: z.number().int(), eventId: z.string().nullable(), originalStatus: z.enum(["applied", "noop"]).optional() });
/** Host authentication supplies actor/client; only the desired set and acceptance are customer input.
 * SQL owns the final locked guard, one-use ledger acceptance and future-template transaction. */
export function createPostgresPackageEditor(options: PackageEditorOptions) {
  const limits = options.limits;
  if ([limits.maximumPlanDays, limits.maximumBaseLines, limits.maximumAddonLines, limits.maximumQuantity].some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error("subscription_reprice_limits_unavailable");
  const quoteTtlMinutes = resolveSubscriptionEditQuoteTtlMinutes(options.quoteTtlMinutes);
  function assertRequestLimits(request: ReturnType<typeof parse>) {
    const base = "base" in request ? request.base : [], addons = "addons" in request ? request.addons : [];
    // Current representation limits follow completed receipt replay.
    if (("planDays" in request && request.planDays > Math.min(limits.maximumPlanDays, MAX_CADENCE_DAYS)) || base.length > limits.maximumBaseLines ||
      addons.length > limits.maximumAddonLines || [...base, ...addons].some(line => line.qty > limits.maximumQuantity) ||
      ("qty" in request && request.qty > limits.maximumQuantity)) throw new Error("subscription_reprice_invalid_request");
  }
  async function owned(db: SubscriptionQueryExecutor, actor: PackageEditActor, id: string, lock = false) {
    const row = (await db.query(`SELECT s.*, ${activePurchaseGroup}, EXISTS(SELECT 1 FROM public.subscription_dunning_cases d
      WHERE d.subscription_id=s.id AND d.status='open') AS payment_blocked,
      EXISTS(SELECT 1 FROM public.subscription_cycles c LEFT JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id
       WHERE c.subscription_id=s.id AND c.scheduled_at=s.next_cycle_at AND
        (c.status IN ('payment_pending','paid') OR o.status IN ('paid','fulfillment_pending','fulfilled'))) AS cycle_locked,
      (CASE WHEN public.subscription_method_uses_recorded_refs(s.id) THEN public.subscription_method_chargeable_unattended(s.id,now()) ELSE EXISTS(SELECT 1 FROM public.subscription_method_states ms WHERE ms.subscription_id=s.id AND ms.health_state='healthy') END) AS method_healthy,
      EXISTS(SELECT 1 FROM public.subscription_renewal_terms t WHERE t.subscription_id=s.id
        AND to_jsonb(t) ? 'bundle_template' AND to_jsonb(t)->'bundle_template' IS DISTINCT FROM 'null'::jsonb) AS has_bundle
      FROM public.subscriptions s WHERE s.id=$1::uuid AND s.client_id=$2::uuid ${lock ? "FOR UPDATE OF s" : ""}`, [id, actor.clientId])).rows[0];
    if (!row) throw new Error("subscription_command_forbidden");
    if (row.has_bundle) throw new Error("subscription_edit_bundle_not_allowed");
    return row;
  }
  async function replay(db: SubscriptionQueryExecutor, actor: PackageEditActor, id: string, key: string, payload: Record<string, unknown>, action: EditAction): Promise<PackageEditApplyResult<EditAction> | null> {
    const prior = (await db.query(`SELECT r.*,r.client_id=$1::uuid AND r.subscription_id=$2::uuid AND r.command=jsonb_build_object('clientId',$1::uuid,'subscriptionId',$2::uuid,
      'action','${action}','payload',$4::jsonb) AND r.quote_hash IS NOT DISTINCT FROM ($4::jsonb->>'acceptedQuoteHash') AS matches
      FROM public.subscription_command_receipts r WHERE r.actor_id=$3::uuid AND r.idempotency_key=$5::text`,
    [actor.clientId, id, actor.actorId, payload, key])).rows[0];
    if (!prior) return null;
    if (!prior.matches) throw new Error("subscription_command_idempotency_conflict");
    if (prior.status === "refused") throw new Error(String(subscriptionRecord(prior.result).reason));
    if (prior.status !== "applied" && prior.status !== "noop") throw new Error("subscription_command_idempotency_conflict");
    const result = subscriptionRecord(prior.result);
    assertPostgresEditResultIdentity(result, prior.status, action, id.toLowerCase());
    return resultSchema.parse({ ...result, status: "replayed", originalStatus: prior.status });
  }
  function editDeadline(next: string | null, hours: unknown) {
    return next ? new Date(Date.parse(next) - Number(hours) * 3_600_000).toISOString() : null;
  }
  async function quoteFor(db: SubscriptionQueryExecutor, request: ReturnType<typeof parse>, row: Record<string, unknown>) {
    const group = await readGroupEditPricing(db, request.subscriptionId, row);
    const deps = { ...options, readPort: createPostgresPackageEditReadPort(db) };
    const quote = await ("action" in request ? quoteExactEdit(deps, request, group) : classicPackageRepricer(deps, group).quote(request));
    return { group, quote: quote && bindEditCycle(quote, row) };
  }
  function evidence(request: ReturnType<typeof parse>, quote: PackageEditQuote | ExactSubscriptionEditQuote) {
    if ("lines" in quote) return quote;
    if ("action" in request) throw new Error("subscription_reprice_invalid_request");
    return { planDays: quote.cadenceDays, nominalPlanDays: request.planDays, base: request.base, addons: request.addons,
      baseLines: quote.baseLines, addonLines: quote.addonLines, compositionConstraint: quote.compositionConstraint,
      currentRecurringPrice: quote.currentRecurringPrice, newRecurringPrice: quote.newRecurringPrice, delta: quote.delta,
      expectedTemplateVersion: quote.expectedTemplateVersion, acceptedQuoteHash: request.acceptedQuoteHash };
  }
  const editor = {
    async preview(actor: PackageEditActor, input: SubscriptionEditRequest): Promise<PackageEditPreview<EditAction>> {
      const request = parse(input), action: EditAction = "action" in request ? request.action : "update_package_template";
      assertRequestLimits(request);
      if (request.acceptedQuoteHash !== undefined) throw new Error("subscription_reprice_invalid_request");
      return options.withTransaction(async db => {
        const row = await owned(db, actor, request.subscriptionId), next = stamp(row.next_cycle_at);
        const now = options.now(), expires = new Date(Date.parse(now) + quoteTtlMinutes * 60_000).toISOString();
        const cutoff = editDeadline(next, row.edit_window_hours);
        // The shared blocker wins before ordinary edit eligibility; cycle lock precedes method/cutoff.
        const reason: PackageEditBlockedReason | null = row.payment_blocked ? "payment_blocked" : row.status !== "active" ? "not_active"
          : row.cycle_locked ? "cycle_locked" : !row.method_healthy ? "missing_payment_method"
            : cutoff && Date.parse(cutoff) <= Date.parse(now) ? "edit_window_closed" : null;
        const preview: PackageEditPreview<EditAction> = {
          preview: { subscriptionId: request.subscriptionId, action, canApply: reason === null,
            blockedReason: reason, nextCycleAt: next, editCutoffAt: cutoff, templateVersion: Number(row.template_version) },
          lockedCycle: { locked: reason === "cycle_locked" || reason === "payment_blocked",
            status: reason === "cycle_locked" ? "blocked_preflight" : reason === "payment_blocked" ? "dunning" : null },
          futureTemplate: { templateVersion: Number(row.template_version), effectiveCycleAt: next, priceAgreementPolicy: "lock_until_edit" },
        };
        if (reason) return preview;
        const { quote, group } = await quoteFor(db, request, row);
        if (!quote) throw new Error("subscription_preview_reprice_unavailable");
        const { subscriptionId: _subscriptionId, ...originalRequest } = request;
        const exact = "lines" in quote;
        const ledgerRequest = exact ? originalRequest : { ...originalRequest, planDays: quote.cadenceDays,
          nominalPlanDays: "planDays" in request ? request.planDays : undefined };
        const snapshot = exact ? { lines: quote.lines, cadenceDays: quote.cadenceDays, compositionConstraint: quote.compositionConstraint,
          ...(quote.portionModes ? { portionModes: quote.portionModes } : {}) }
          : { baseLines: quote.baseLines, addonLines: quote.addonLines, compositionConstraint: quote.compositionConstraint };
        const totals = !quote.currentRecurringPrice ? {} : { currentRecurringPrice: quote.currentRecurringPrice, newRecurringPrice: quote.newRecurringPrice, delta: quote.delta };
        await db.query(`SELECT public.subscription_quote_preview_record($1::uuid,$2::uuid,$3::uuid,'${action}',$4::text,$5::integer,$6::timestamptz,$7::jsonb,$8::jsonb,$9::jsonb,$10::timestamptz)`,
          [actor.actorId, actor.clientId, request.subscriptionId, quote.quoteHash, quote.expectedTemplateVersion, expires,
            ledgerRequest, snapshot, totals, options.now()]);
        if (!quote.currentRecurringPrice || !quote.newRecurringPrice || !quote.delta) return { ...preview, quoteHash: quote.quoteHash, quoteExpiresAt: expires };
        return { ...preview, quoteHash: quote.quoteHash, quoteExpiresAt: expires, currentTotal: quote.currentRecurringPrice,
          newTotal: quote.newRecurringPrice, delta: quote.delta, packageEdit: { currentRecurringPrice: quote.currentRecurringPrice,
            newRecurringPrice: quote.newRecurringPrice, delta: quote.delta, quoteHash: quote.quoteHash,
            effectiveCycleAt: next, priceAgreementPolicy: "lock_until_edit",
            ...previewShipping(group, quote.newRecurringPrice, exact ? quote.lines : [...quote.baseLines, ...quote.addonLines]) } };
      });
    },
    async apply(actor: PackageEditActor, idempotencyKey: string, input: SubscriptionEditRequest): Promise<PackageEditApplyResult<EditAction>> {
      const request = parse(input), { subscriptionId, ...raw } = request;
      const action: EditAction = "action" in request ? request.action : "update_package_template";
      if (idempotencyKey !== idempotencyKey.trim() || idempotencyKey.length < 8 || idempotencyKey.length > 180) throw new Error("subscription_command_invalid_input");
      return options.withTransaction(async db => {
        await lockSubscriptionCommandKey(db, actor.actorId, idempotencyKey);
        const row = await owned(db, actor, subscriptionId, true);
        const stored = await replay(db, actor, subscriptionId, idempotencyKey, raw, action);
        if (stored) return stored;
        assertRequestLimits(request);
        const { quote } = await quoteFor(db, request, row);
        if (quote && request.acceptedQuoteHash !== quote.quoteHash) throw new Error("subscription_reprice_quote_not_accepted");
        // Preview and confirmation close at the same instant, even if pricing
        // crosses the deadline. Completed commands have already replayed.
        const now = options.now(), cutoff = editDeadline(stamp(row.next_cycle_at), row.edit_window_hours);
        if (cutoff && Date.parse(cutoff) <= Date.parse(now)) throw new Error("subscription_edit_window_closed");
        const enriched = { ...raw, request: raw, ...(quote ? evidence(request, quote) : {}) };
        const value = subscriptionRecord((await (action === "update_package_template"
          ? db.query("SELECT public.subscription_package_edit_apply($1::uuid,$2::uuid,$3::text,$4::uuid,$5::jsonb,$6::timestamptz) AS response",
            [actor.actorId, actor.clientId, idempotencyKey, subscriptionId, enriched, now])
          : db.query("SELECT public.subscription_line_edit_apply($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::jsonb,$7::timestamptz) AS response",
            [actor.actorId, actor.clientId, idempotencyKey, subscriptionId, action, enriched, now]))).rows[0]?.response);
        if (value.status === "refused") throw new Error(String(value.reason));
        return resultSchema.parse(value);
      });
    },
  };
  // Overloads preserve the existing classic result types for classic callers.
  function preview(actor: PackageEditActor, input: PackageEditRequest): Promise<PackageEditPreview>;
  function preview(actor: PackageEditActor, input: ExactSubscriptionEditRequest): Promise<PackageEditPreview<ExactSubscriptionEditAction>>;
  function preview(actor: PackageEditActor, input: SubscriptionEditRequest): Promise<PackageEditPreview<EditAction>>;
  function preview(actor: PackageEditActor, input: SubscriptionEditRequest) { return editor.preview(actor, input); }
  function apply(actor: PackageEditActor, key: string, input: PackageEditRequest): Promise<PackageEditApplyResult>;
  function apply(actor: PackageEditActor, key: string, input: ExactSubscriptionEditRequest): Promise<PackageEditApplyResult<ExactSubscriptionEditAction>>;
  function apply(actor: PackageEditActor, key: string, input: SubscriptionEditRequest): Promise<PackageEditApplyResult<EditAction>>;
  function apply(actor: PackageEditActor, key: string, input: SubscriptionEditRequest) { return editor.apply(actor, key, input); }
  return { preview, apply };
}
