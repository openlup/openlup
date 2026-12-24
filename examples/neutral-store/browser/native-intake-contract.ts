import { expect } from '@playwright/test';
import { operations } from '../shared/api.ts';

const unavailable = new Set(['account.cart', 'tracking.read', 'research.submit', 'ingest.submit', 'unsubscribe.apply']);

export function expectNativeBindings(value: unknown) {
  expect(operations).toHaveLength(129);
  expect(value).toEqual(operations.map(operation => ({
    operation, declared: true, bound: !unavailable.has(operation), checked: false,
  })));
}
