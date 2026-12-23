import { configurations as owned } from '../../owned/store.config.ts';
import type { StoreConfig } from '../../shared/config.ts';

// The tests that import this file use a demo database, or an option that only a demo accepts. They keep the owner's
// products and prices. A store from a brief runs here as a demo that can share its database.
for (const config of Object.values(owned as Record<string, StoreConfig>)) {
  if (config.mode === 'test_store') config.mode = 'demo';
  delete config.soleStore;
}
export { configurations, selectConfiguration } from '../../owned/store.config.ts';
/** The same change for a copy of the application. Append it to its `owned/store.config.ts`. */
export const demoModeSource = `
for (const config of Object.values(configurations)) {
  if (config.mode === 'test_store') config.mode = 'demo';
  delete config.soleStore;
}
`;
