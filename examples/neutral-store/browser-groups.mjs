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

const patterns = [
  'database subscription care',
  'portal ',
  'recovery extension |(?:en|pl): follows |e4\\.spec\\.ts|editor-components\\.spec\\.ts',
  'operator operations |returns portal |shipment operations ',
  'payment guidance |account preferences |embedded browser |billing profiles |checkout-expected-total\\.spec\\.ts|selection entry |subscription-api\\.spec\\.ts|subscription-journeys\\.spec\\.ts',
  'payment retry ',
  // The storefront runner's titles; the group installs only the proof file's configuration.
  'storefront proof ',
  // The pending-attempt journeys advance the status re-read's gaps on the page clock where they can, so two groups
  // hold them: hosted runs measured about 141-143 s and 144-145 s of journeys for these selections, inside the
  // per-group command time limit. Per project database, which admits 36 checkout creates in 180 s, the first group
  // creates 18 and the second 12 across both locales. The first takes every pending-attempt journey the second leaves.
  'pending attempt |pending recreated attempt |payment status before a first attempt ',
  'pending attempt re-read shows the late settlement |pending attempt after 60 readings |pending attempt loop reading without a token |pending attempt shown twice ',
];

// Add a specific group here; earlier groups and the remainder exclude it automatically.
export const browserJourneyGroups = journeySelections(patterns);

/** The browser group of the storefront proof. */
export const storefrontProofGroupIndex = patterns.indexOf('storefront proof ');

/**
 * The one owner of which configurations a browser group installs: the proof group installs only the proof file's
 * configuration, and every other group installs all of them.
 */
export function browserGroupConfigurations(index, proofConfiguration, allConfigurations) {
  if (index !== storefrontProofGroupIndex) return [...allConfigurations];
  if (typeof proofConfiguration !== 'string') throw new Error('starter_browser_storefront_proof_configuration_required');
  return [proofConfiguration];
}

/**
 * The Playwright arguments of `proof:postgres`: the runner spec and every spec under `owned/browser/`. A scenario id
 * narrows the run to that scenario's runner tests, so the owned specs are left out of it.
 */
export function storefrontProofPlaywrightArguments(scenarioId) {
  if (scenarioId === undefined) return ['browser/storefront-runner.spec.ts', 'owned/browser/'];
  return ['--grep', `storefront proof ${scenarioId} `, 'browser/storefront-runner.spec.ts'];
}
