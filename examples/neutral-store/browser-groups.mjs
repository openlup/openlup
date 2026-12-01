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
  'recovery extension ',
  'operator operations |returns portal |shipment operations ',
  'payment guidance |account preferences |embedded browser |billing profiles ',
  'payment retry ',
  // The storefront runner's titles; the group installs only the proof file's configuration.
  'storefront proof ',
  // The pending-attempt journeys wait on the status re-read's real gaps, so they run in four groups that each fit the
  // per-group command time limit and the checkout attempt quota. The first takes every one the later three leave.
  'pending attempt |pending recreated attempt |payment status before a first attempt ',
  'pending attempt re-read shows the late settlement ',
  'pending attempt loop reading ends at a definite refusal |pending attempt hidden while a sandbox action ',
  'pending attempt after 60 readings |pending attempt loop reading without a token |pending attempt shown twice ',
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
