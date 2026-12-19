import type { PersonalDataContributor } from './privacyPorts.js';
import type { PrivacyJson } from './contracts/privacy.js';
import type { PgQueryExecutor } from '../data/index.js';
/** Compose with identity authorization, the subscriptions veto and account-event ownership. */
export function createCustomerPreferencePrivacyContributor(): PersonalDataContributor<PgQueryExecutor> {
  const id = 'customer-preferences', version = 'customer.preferences.v1', resource = 'customer.preferences';
  const commResource = 'customer.communication_preferences';
  const obligations = [
    { owner: id, resource, disposition: 'erase' as const, reasonCode: 'PRIVATE_CUSTOMER_PREFERENCE', remote: false },
    { owner: id, resource: commResource, disposition: 'erase' as const, reasonCode: 'PRIVATE_CUSTOMER_PREFERENCE', remote: false },
  ];
  return { id, version, ownedResources: [resource, commResource], async prepareErasure(db) { await db.query('SELECT public.customer_preferences_prepare_erasure()'); },
    async export(db, subject) {
      const paymentAndDelivery = subject.contactId ? (await db.query('SELECT public.customer_preferences_export($1::uuid) AS data', [subject.contactId])).rows[0]?.data : { payment: [], delivery: [] };
      const commInstalled = (await db.query("SELECT to_regprocedure('public.customer_communication_preferences_privacy_export(uuid,uuid)') IS NOT NULL AS installed")).rows[0]?.installed !== false;
      const communication = commInstalled && (subject.contactId || subject.principalId)
        ? (await db.query('SELECT public.customer_communication_preferences_privacy_export($1::uuid, $2::uuid) AS data', [subject.contactId, subject.principalId])).rows[0]?.data
        : { state: null, events: [] };
      const base = paymentAndDelivery && typeof paymentAndDelivery === 'object' && !Array.isArray(paymentAndDelivery)
        ? paymentAndDelivery as Record<string, PrivacyJson> : { value: paymentAndDelivery as PrivacyJson };
      return { contributorId: id, version,
        data: commInstalled
          ? { ...base, communication: (communication ?? { state: null, events: [] }) as PrivacyJson }
          : base as PrivacyJson,
        coverage: {
          complete: commInstalled,
          included: commInstalled ? [resource, commResource] : [resource],
          unavailable: commInstalled ? [] : [commResource],
        },
        obligations };
    },
    async assessErasure() { return { obligations }; },
    async eraseOrRetain(db, subject, assessment) {
      if (subject.contactId) await db.query('SELECT public.customer_preferences_erase($1::uuid)', [subject.contactId]);
      const commInstalled = (await db.query("SELECT to_regprocedure('public.customer_communication_preferences_privacy_erase(uuid,uuid)') IS NOT NULL AS installed")).rows[0]?.installed !== false;
      if (commInstalled && (subject.contactId || subject.principalId)) {
        await db.query('SELECT public.customer_communication_preferences_privacy_erase($1::uuid, $2::uuid)', [subject.contactId, subject.principalId]);
      }
      return { contributorId: id, version, obligations: assessment.obligations };
    },
  };
}
