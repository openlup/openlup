import { basename, dirname } from 'node:path';

/** Later, more specific patterns take precedence; the remainder covers every other journey. */
export function journeySelections(patterns) {
  const any = values => values.map(value => `(?:${value})`).join('|');
  return [
    ...patterns.map((pattern, index) => [
      '--grep', pattern,
      ...(index + 1 < patterns.length ? ['--grep-invert', any(patterns.slice(index + 1))] : []),
    ]),
    ...(patterns.length ? [['--grep-invert', any(patterns)]] : [[]]),
  ];
}

// Playwright greps the project, the relative spec path, then the suite and test titles.
const catalogueProductsPattern = '^\\s*\\S+ browser[/\\\\]catalogue-products\\.spec\\.ts ';
// The supplements review uses three more checkout creates. Run it beside
// the storefront proof, whose installed profile and host are independent of group 4.
const storefrontPattern = 'storefront proof |subscription review keeps the second and regular charges through settlement$';
const patterns = [
  'database subscription care',
  'portal ',
  // The two upcoming reminders each create two agreements. Run them with the renewal CLI
  // so care and recovery stay within 36 checkout attempts per project in 180 seconds.
  'recovery extension |(?:en|pl): follows |starter renewal CLI separates |captured subscription\\.renewal_upcoming ',
  // The recurring SKU trial adds checkout creates to care. Keep the two escalation purchases
  // with the other operator cases so the care host stays under 36 creates in 180 seconds.
  'operator escalation uses configured recipients |operator operations |returns portal |shipment operations ',
  'payment guidance |account preferences |embedded browser |billing profiles |checkout-expected-total\\.spec\\.ts|selection entry ',
  // Portal already uses all 36 checkout attempts per project in 180 seconds.
  // The shift and handoff purchases bring payment retry to 34 across both locales.
  'payment retry |portal shift access |portal exception transfer ',
  // The storefront runner's titles; the group installs only the proof file's configuration.
  storefrontPattern,
  // The pending-attempt journeys advance the status re-read's gaps on the page clock where they can, so two groups
  // hold them: hosted runs measured about 141-143 s and 144-145 s of journeys for these selections, inside the
  // per-group command time limit. Per project database, which admits 36 checkout creates in 180 s, the first group
  // creates 18 and the second 12 across both locales. The first takes every pending-attempt journey the second leaves.
  // The second also holds the subscription reviewed-total journey and its three creates: the group of the one-time
  // reviewed-total and selection-entry journeys has no room left under that admission.
  // Rescheduling buys two agreements per locale. Its four creates bring group 8 to 19 per project
  // and would put either care or shipment operations over the limit of 36.
  // The first-parcel journey buys two agreements per locale. Portal has no room for them, so they bring group 8 to 23.
  // The stock count journey hands over four parcels per locale. Care has no room for their creates, so they bring group 8 to 31.
  'pending attempt |pending recreated attempt |payment status before a first attempt ',
  'pending attempt re-read shows the late settlement |pending attempt after 60 readings |pending attempt loop reading without a token |pending attempt shown twice |subscription checkout refuses a total that moved |database subscription care (?:en|pl): reschedule submits the chosen date$|portal operator prepares the first parcel |a new count sells units again after a handover',
  catalogueProductsPattern,
];

// Add a specific group here; earlier groups and the remainder exclude it automatically.
export const browserJourneyGroups = journeySelections(patterns);

/** The browser group of the storefront proof. */
export const storefrontProofGroupIndex = patterns.indexOf(storefrontPattern);
export const accountCareGroupIndex = patterns.indexOf('database subscription care');
export const catalogueProductsGroupIndex = patterns.indexOf(catalogueProductsPattern);
export const remainderGroupIndex = patterns.length;

/** The catalogue, US tax and renewal, and native operator journeys clone the seeded database. */
export function browserGroupNeedsCatalogueTemplate(index) {
  return index === catalogueProductsGroupIndex || index === remainderGroupIndex;
}

/**
 * The one owner of which configurations a browser group installs: the proof group installs only the proof file's
 * configuration, and every other group installs all of them.
 */
export function browserGroupConfigurations(index, proofConfiguration, allConfigurations) {
  if (index !== storefrontProofGroupIndex) return [...allConfigurations];
  if (typeof proofConfiguration !== 'string') throw new Error('starter_browser_storefront_proof_configuration_required');
  return [proofConfiguration];
}

// Playwright matches full paths. In a store named "owned", an unanchored owned/browser/ also selects managed journeys.
export function storefrontProofFiles(managedRoot = import.meta.dirname) {
  const root = basename(managedRoot) === '_managed' ? dirname(managedRoot) : managedRoot;
  const base = '^' + RegExp.escape(root) + '/';
  return {
    expectations: new RegExp('^' + RegExp.escape(managedRoot) + '/browser/commerce-expectations\\.spec\\.ts$'),
    runner: new RegExp('^' + RegExp.escape(managedRoot) + '/browser/storefront-runner\\.spec\\.ts$'),
    owned: new RegExp(base + 'owned/browser/.*\\.spec\\.ts$', 'i'),
    testIgnore: ['**/node_modules/**', new RegExp(base + '(?:\\.context|dist|artifacts)/')],
  };
}

/**
 * The Playwright arguments of the storefront proofs: the runner spec and every spec under `owned/browser/`. A scenario id
 * narrows the run to that scenario's runner tests, so the owned specs are left out of it.
 */
export function storefrontProofPlaywrightArguments(scenarioId, managedRoot, width) {
  const { runner, owned } = storefrontProofFiles(managedRoot);
  if (scenarioId === undefined) return [runner.source, owned.source];
  const atWidth = width === undefined ? '' : `at ${width}$`;
  return ['--grep', `storefront proof ${scenarioId} ${atWidth}`, runner.source];
}
