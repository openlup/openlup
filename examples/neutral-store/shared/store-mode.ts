import type { StoreConfig } from './config.ts';
import { completeRefusal, storeRefusal } from './refusals.ts';

// Imports no owned file, because an external storefront proof must not load one.
export const configurationRefusal = (field: string, observed: string, fix: string, code = 'starter_configuration_invalid') =>
  completeRefusal(code, `owned/store.config.ts: ${field}`, observed,
    'Each store configuration selects one supported mode, and the mode limits these fields.', fix);

/** The only reader of `mode` and `legal.demoOnly`. A legacy store has `legal.demoOnly: true` and no `mode` key. */
export function storeMode(config: Pick<StoreConfig, 'mode' | 'legal'>): { mode: 'demo' | 'test_store'; legacy: boolean } {
  const { mode } = config;
  const { demoOnly } = config.legal;
  if (!Object.hasOwn(config, 'mode')) {
    if (demoOnly === true) return { mode: 'demo', legacy: true };
    throw Object.hasOwn(config.legal, 'demoOnly')
      ? configurationRefusal('legal.demoOnly', 'The configuration has an unsupported `legal.demoOnly` value.', "Set `mode` to 'demo' or 'test_store' and remove `legal.demoOnly`.")
      : configurationRefusal('mode', 'The configuration has no `mode`.', "Set `mode` to 'demo' or 'test_store'.");
  }
  if (Object.hasOwn(config.legal, 'demoOnly')) throw configurationRefusal('mode, legal.demoOnly',
    'The configuration has both `mode` and `legal.demoOnly`.', 'Remove `legal.demoOnly` and keep `mode`.');
  if (mode === 'live') throw storeRefusal('store_live_not_available', 'owned/store.config.ts: mode', "The configuration selects `mode: 'live'`.");
  if (mode !== 'demo' && mode !== 'test_store') throw configurationRefusal('mode',
    'The configuration has an unsupported `mode` value.', "Set `mode` to 'demo' or 'test_store'.");
  return { mode, legacy: false };
}
