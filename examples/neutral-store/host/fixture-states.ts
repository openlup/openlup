import { storefrontFixtureStates } from '@openlup/platform/storefront/testing';

const prefix = '/api/fixtures/';
export const fixtureObserverAddress = `${prefix}observer`;
export const fixtureScenarioAddress = (id: string) => `${prefix}scenario/${id}`;

export function fixtureStateList() {
  return storefrontFixtureStates.map(({ id, surface, anchor, reach, scenarios, obligations, supersededBy }) => ({
    id, address: `${prefix}state/${id}`, surface, anchor, reach, scenarios, obligations, ...(supersededBy ? { supersededBy } : {}),
  }));
}
