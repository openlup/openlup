import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { createOwnedPaymentRail, recipeCspToPaymentElementCsp } from './payment-rail.ts';

function buildStubAdapter(): PaymentAdapter {
  return {
    capabilities: {
      providerKind: 'stub_provider',
      captureFlows: [{ kind: 'redirect_payment', handoff: 'redirect', methodFamilies: ['card'] }],
      requiresStoredMandateEvidence: false,
      unattendedChargeFlow: 'off_session_payment',
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: false, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 360 },
      mandateUpsertIsSubscriptionScoped: false,
      supportedCurrencies: ['USD'],
      unattended: 'unsupported',
      readback: 'unsupported',
      close: 'unsupported',
      exactAbsence: 'unsupported',
      refundObservation: 'unsupported',
      refundCreate: 'unsupported',
      authorizationCaptureSplit: 'unsupported',
      assessMandate: () => ({ chargeable: false, status: 'not_applicable', reasons: [] }),
    },
    attemptPort: {
      validateInput() {
        return null;
      },
      async execute() {
        return {
          outcome: { kind: 'attempt', status: 'processing' },
          dispatch: { kind: 'unknown' },
          diagnostics: {},
        };
      },
    },
    verifyPort: {
      async verifyAndNormalize() {
        return { kind: 'refusal', reason: 'signature' };
      },
    },
    readbackPort: {
      async readPayment(input) {
        return { ...input, kind: 'unsupported' };
      },
    },
  };
}

test('createOwnedPaymentRail stays in sandbox mode when no adapters are supplied', () => {
  const result = createOwnedPaymentRail();
  assert.equal(result.mode, 'sandbox');
  assert.equal(result.registry, null);
  assert.equal(result.rails.size, 0);
});

test('createOwnedPaymentRail refuses provider mode when required host ports are omitted', () => {
  assert.throws(
    () => createOwnedPaymentRail({ adapters: [buildStubAdapter()] }),
    /owned_payment_rail_host_ports_required/,
  );
});

test('createOwnedPaymentRail mounts an external adapter into the provider registry and postgres rail', () => {
  const stub = buildStubAdapter();
  const composed = createOwnedPaymentRail({
    adapters: [stub],
    executor: {
      async query() {
        return { rows: [] };
      },
    },
    railMode: 'test',
    truth: {
      dunningTemplateSlug: 'payment-failed',
      recoveryUrlPath: '/account/recovery',
      recoveryTemplateSlug: 'checkout-recovery',
    },
    resolveMethodOwner: async () => null,
    resolveSavedMethodOwner: async () => null,
  });
  assert.equal(composed.mode, 'provider');
  assert.ok(composed.registry);
  assert.equal(composed.registry.get('stub_provider'), stub);
  assert.equal(composed.rails.get('stub_provider')?.provider, 'stub_provider');
});

test('recipeCspToPaymentElementCsp validates a recipe CSP manifest and projects test/live directives', () => {
  const manifest = {
    schemaVersion: 1,
    providerKind: 'stub_provider',
    environments: {
      test: {
        'script-src': ['https://js-test.gateway.example'],
        'style-src': ['https://css-test.gateway.example'],
        'frame-src': ['https://frame-test.gateway.example'],
        'child-src': ['https://child-test.gateway.example'],
        'connect-src': ['https://api-test.gateway.example'],
        'img-src': ['https://img-test.gateway.example'],
      },
      live: {
        'script-src': ['https://js.gateway.example'],
        'connect-src': ['https://api.gateway.example'],
      },
    },
  };

  assert.deepEqual(recipeCspToPaymentElementCsp(manifest, 'test'), {
    scriptSrc: ['https://js-test.gateway.example'],
    styleSrc: ['https://css-test.gateway.example'],
    frameSrc: ['https://frame-test.gateway.example'],
    childSrc: ['https://child-test.gateway.example'],
    connectSrc: ['https://api-test.gateway.example'],
    imgSrc: ['https://img-test.gateway.example'],
  });

  assert.deepEqual(recipeCspToPaymentElementCsp(manifest, 'live'), {
    scriptSrc: ['https://js.gateway.example'],
    connectSrc: ['https://api.gateway.example'],
  });
});

test('recipeCspToPaymentElementCsp rejects invalid manifests, unsafe origins, and invalid environments', () => {
  const invalidManifest = {
    schemaVersion: 1,
    providerKind: 'stub_provider',
    environments: {
      test: { 'script-src': ["'unsafe-eval'"] },
      live: {},
    },
  };
  assert.throws(
    () => recipeCspToPaymentElementCsp(invalidManifest, 'test'),
    /owned_payment_rail_csp_manifest_invalid/,
  );
  assert.throws(
    () => recipeCspToPaymentElementCsp({ schemaVersion: 1, providerKind: 'stub_provider', environments: { test: {}, live: {} } }, 'staging' as 'test'),
    /owned_payment_rail_csp_env_invalid/,
  );
});
