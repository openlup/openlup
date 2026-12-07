import { isConfiguredLocale } from '../shared/locales.ts';
import { createHash } from 'node:crypto';
import { createOrderReviewHandlers, createPostgresOrderReviewLifecyclePort,
  createOrderReviewAdminHandlers, createPostgresOrderReviewAdminReadPort } from '@openlup/platform/commerce/server';
import { acquisitionAddresses } from '../owned/acquisition-addresses.ts';
import { createPostgresAcquisitionCasePort, createPostgresPartnerAcquisitionPort } from '@openlup/platform/marketing/server/postgres';
import * as schemas from '../shared/intake-operation-schemas.ts';
import { composeOperatorCapabilities } from './operator-composition.ts';
import type { ActionBinding, ApplicationBindings } from './bindings.ts';

/** Call only after the selected installed catalogue and restricted roles are ready. */
export function composeExistingCapabilities(input: Parameters<typeof composeOperatorCapabilities>[0]): Pick<ApplicationBindings, 'actions' | 'close'> {
  const lifecycle = createPostgresOrderReviewLifecyclePort(input.executor);
  const reviews = createOrderReviewHandlers(lifecycle);
  const admin = createOrderReviewAdminHandlers(lifecycle, createPostgresOrderReviewAdminReadPort(input.executor));
  const partners = createPostgresPartnerAcquisitionPort({ connectionString: input.connectionString });
  const acquisition = createPostgresAcquisitionCasePort({ connectionString: input.connectionString });
  const operatorCapabilities = composeOperatorCapabilities(input);
  const actions: ApplicationBindings['actions'] = { ...operatorCapabilities.actions };

  actions['acquisition.submit'] = async (payload, context) => {
    const parsed = schemas.acquisitionInput.safeParse(payload);
    if (!parsed.success || !isConfiguredLocale(parsed.data.locale, context.config.market)) return refused('starter_input_invalid');
    const { email, addressChoiceId, locale } = parsed.data;
    const choice = acquisitionAddresses.find(item => item.id === addressChoiceId);
    if (!choice) return refused('starter_input_invalid');
    if (!context.actor.requesterKey) return refused('starter_requester_unavailable');
    const result = await acquisition.submit({
      scope: 'public_tester_application', sourceKind: 'tester_application',
      idempotencyKey: context.commandKey, requesterKey: context.actor.requesterKey,
      acceptedAt: new Date().toISOString(), sourcePath: '/tester-application',
      request: { contact: { email }, addressReference: choice.addressReference,
        consent: { accepted: true, consentVersion: context.config.legal.revision,
          policyVersion: context.config.legal.revision, locale } },
    });
    return result.ok ? { ok: true, value: { caseRef: result.value.caseRef },
      ...(result.replayed ? { replayed: true } : {}) } : refused(`acquisition_case_${result.error.kind}`);
  };

  actions['review.read'] = async payload => {
    const input = schemas.reviewReadInput.safeParse(payload);
    if (!input.success) return refused('access_grant_unavailable');
    const result = await reviews.read(input.data.grant);
    return result.ok ? { ok: true, value: result.value } : refused(`order_review_${result.error.kind}`);
  };
  actions['review.submit'] = async payload => {
    if (!schemas.reviewReadInput.safeParse(payload).success) return refused('access_grant_unavailable');
    const parsed = schemas.reviewSubmitInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { grant, rating, comment: submitted } = parsed.data;
    const comment = submitted?.trim() ?? '';
    const command = { grant, rating,
      ...(comment ? { comment } : {}),
      fingerprint: createHash('sha256').update(`${rating}\n${comment}`).digest('hex') };
    const result = await reviews.submit(command);
    return result.ok ? { ok: true, value: result.value, ...(result.replayed ? { replayed: true } : {}) }
      : refused(`order_review_${result.error.kind}`);
  };
  actions['partners.submit'] = async (payload, context) => {
    const parsed = schemas.partnerInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    if (!context.actor.requesterKey) return refused('starter_requester_unavailable');
    const result = await partners.submit({
      idempotencyKey: context.commandKey,
      requesterKey: context.actor.requesterKey,
      policyVersion: context.config.legal.revision, sourcePath: '/partners/b2b-inquiries',
      acceptedAt: new Date().toISOString(), request: { ...parsed.data, phone: parsed.data.phone ?? null, notes: parsed.data.notes ?? null },
    });
    return result.ok ? { ok: true, value: { caseRef: result.value.caseRef },
      ...(result.replayed ? { replayed: true } : {}) } : refused(`partner_acquisition_${result.error.kind}`);
  };
  actions['operator.partners'] = async (_payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const result = await partners.list({ actorRef: context.actor.operatorRef, view: 'partner_acquisition_v1', limit: 30 });
    return result.ok ? { ok: true, value: result.value } : refused(`partner_acquisition_${result.error.kind}`);
  };
  actions['operator.partnerTransition'] = async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const parsed = schemas.partnerTransitionInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const result = await partners.transition({ actorRef: context.actor.operatorRef,
      idempotencyKey: context.commandKey,
      request: parsed.data });
    return result.ok ? { ok: true, value: result.value } : refused(`partner_acquisition_${result.error.kind}`);
  };
  actions['operator.reviews'] = async (_payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const result = await admin.list(context.actor.operatorRef, { limit: 30 });
    return result.ok ? { ok: true, value: result.value } : refused(`order_review_${result.error.kind}`);
  };
  actions['operator.reviewModerate'] = async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const parsed = schemas.reviewModerationInput.safeParse(payload);
    // The admin handler selects the native authority refusal before the shape refusal.
    const result = await admin.moderate(context.actor.operatorRef,
      { ...parsed.data, idempotencyKey: context.commandKey });
    return result.ok ? { ok: true, value: result.value, ...(result.replayed ? { replayed: true } : {}) }
      : refused(`order_review_${result.error.kind}`);
  };
  // Research still requires host-authorized case ownership; ingest has no complete native composition.
  // No browser-supplied reference is trusted.
  return { actions, close: async () => { await Promise.all([partners.close(), acquisition.close(), operatorCapabilities.close()]); } };
}

function refused(code: string): Awaited<ReturnType<ActionBinding>> {
  return { ok: false, code };
}
