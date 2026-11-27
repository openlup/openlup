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
