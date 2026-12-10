import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaxCalculationPortV1 } from '@openlup/platform/tax';
import { createOwnedTaxQuoteAdapter, taxQuoteAdapter } from './tax-adapter.ts';

test('createOwnedTaxQuoteAdapter defaults to sandbox mode when taxQuoteAdapter is undefined', () => {
  assert.equal(taxQuoteAdapter, undefined);
  assert.deepEqual(createOwnedTaxQuoteAdapter(), { mode: 'sandbox', adapter: null });
});

test('createOwnedTaxQuoteAdapter mounts a valid TaxCalculationPortV1 implementation', () => {
  const stubAdapter: TaxCalculationPortV1 = {
    contractVersion: 'platform.tax-calculation.v1',
    capabilities() {
      return {
        scope: { adapter: 'fixture', adapterVersion: '1', accountRef: 'acct_fixture', mode: 'test' },
        markets: ['ZZ'],
        currencies: ['XTS'],
        bases: ['exclusive'],
        sourcing: ['destination'],
        evidence: { lines: true, delivery: true, fees: false },
        registrations: 'effective_intervals',
        validity: 'read_only',
        calculationLifetimeMs: 3_600_000,
        posting: 'provider',
        reversals: ['full'],
        recovery: ['commit', 'reverse'],
      };
    },
    async quote() {
      return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    },
    async readFiscalValidity() {
      return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    },
    async closeCalculation() {
      return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    },
    async commit() {
      return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    },
    async reverse() {
      return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    },
  };
  assert.deepEqual(createOwnedTaxQuoteAdapter({ adapter: stubAdapter }), { mode: 'provider', adapter: stubAdapter });
});

test('createOwnedTaxQuoteAdapter refuses malformed adapter objects missing required port methods', () => {
  assert.throws(
    () => createOwnedTaxQuoteAdapter({ adapter: {} as unknown as TaxCalculationPortV1 }),
    /owned_tax_adapter_methods_required/,
  );
  assert.throws(
    () => createOwnedTaxQuoteAdapter({
      adapter: {
        async quote() { return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' }; },
        async commit() { return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' }; },
        async reverse() { return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' }; },
      } as unknown as TaxCalculationPortV1,
    }),
    /owned_tax_adapter_methods_required/,
  );
});
