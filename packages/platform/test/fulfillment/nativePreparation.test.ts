import { expect, it, vi } from 'vitest';
import { createNativeFulfillmentBinding } from '@openlup/platform/fulfillment/native';
import { createFulfillmentContribution } from '@openlup/platform/composition';
import { profile, request } from './fixtures.js';
import { createNativeFulfillmentBinding as builtBinding } from '../../dist/fulfillment/native/index.js';

it('default-off binding refuses every entry before invoking a worker, transaction or authoritative reader', async () => {
  const run = vi.fn(), readAuthoritative = vi.fn(), readiness = vi.fn(), listCandidates = vi.fn(), apply = vi.fn();
  const binding = createNativeFulfillmentBinding({ transactions: { run, close: async () => {} }, preparation: { readAuthoritative },
    services: { selection: request().selection, capability: profile(), provider: { prepare: vi.fn(), dispatch: vi.fn() }, readiness, listCandidates,
      config: { mode: 'live', batchLimit: 10 }, keys: { request: v => v.requestKey, mappedAttempt: key => key, acceptance: ref => ({ providerAttemptKey: ref, labelKey: ref }) } },
    version: '0.21.0', requiredSchema: { version: 'fixture', migration: 'fixture', objects: [] } });
  const refusal = { kind: 'refused', refusal: { reason: 'disabled', phase: 'selection', retryable: false } };
  expect(await binding.services.runDispatch()).toEqual(refusal);
  expect(await binding.prepare('shipment')).toEqual(refusal);
  expect(await binding.editAuthoritative({ fulfillmentRef: 'shipment', actorUserId: 'actor', idempotencyKey: 'edit' }, apply)).toEqual(refusal);
  const contribution = createFulfillmentContribution({ version: binding.version, requiredSchema: binding.requiredSchema,
    fulfillment: { dispatch: binding.dispatch }, handlers: [], schedules: [], routes: [] });
  expect(contribution.contributions[0].schedules).toEqual([]);
  expect(binding).not.toHaveProperty('contributions');
  for (const callback of [run, readAuthoritative, readiness, listCandidates, apply]) expect(callback).not.toHaveBeenCalled();
});

it('keeps the public package entry and built package constructor identical', () => {
  expect(createNativeFulfillmentBinding).toBe(builtBinding);
});

it('refuses host-supplied destination revision before a context or contact write', async () => {
  const candidate = request();
  const query = vi.fn().mockResolvedValue({ rows: [{ order_id: candidate.orderRef }] });
  const readAuthoritative = vi.fn().mockResolvedValue({ candidate: { ...candidate,
    contactRevision: { schemaVersion: 2, source: 'destination_binding', revision: 1 } }, withheld: false });
  const binding = createNativeFulfillmentBinding({ enabled: true, transactions: {
    run: async work => work({ query }), close: async () => {},
  }, preparation: { readAuthoritative },
  services: { selection: candidate.selection, capability: profile(), readiness: async () => ({ ready: true }), listCandidates: async () => [],
    config: { mode: 'shadow', batchLimit: 1 }, keys: { request: v => v.requestKey, mappedAttempt: key => key, acceptance: ref => ({ providerAttemptKey: ref, labelKey: ref }) } },
  version: '0.21.0', requiredSchema: { version: 'fixture', migration: 'fixture', objects: [] } });
  await expect(binding.prepare(candidate.fulfillmentRef)).rejects.toThrow('fulfillment_preparation_identity_invalid');
  expect(readAuthoritative).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.map(([sql]) => sql)).not.toEqual(expect.arrayContaining([expect.stringMatching(/INSERT|capture_parcel_contact/u)]));
});
