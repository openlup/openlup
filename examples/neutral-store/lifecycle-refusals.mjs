import { buildGuidance, infrastructure, rulesRecheck, up } from './installation/refusals.ts';
import { briefGuidance, hostPortFix, ownedClientImportGuidance, ownedClientImportRefusalCode, storeGuidance, unusedSeamGuidance } from './shared/refusals.ts';
import { seedPhysicalGuidance } from './shared/seed-physical.ts';

const retryBrowser = 'Run `./lifecycle browser` again.';
const checkConfig = { fix: 'Correct the selected configuration in owned files.', recheck: up };
const browser = fix => ({ fix, recheck: retryBrowser });
const fixtureStartup = fix => ({ fix, recheck: 'Restart the starter host with the corrected options or proof file.' });
const fixtureAddress = fix => ({ fix, recheck: 'Open the fixture address again.' });
const verifySeed = { fix: 'Restore the original demonstration inputs or rebuild a disposable demo using the installed guide.', recheck: up };
const owner = { fix: "Follow the installation command's case-specific Fix for this owner refusal.", recheck: "Use the installation command's case-specific Recheck." };
export const reportUnreadable = [
  'The output did not contain one complete installer report.',
  'Read the printed output above. Check the Docker Compose version and local changes to lifecycle.mjs.',
  'Run `./lifecycle up` again. It installs only what is missing.',
];
const argumentsForUp = {
  cause: 'This lifecycle command accepts only its documented options and argument values.',
  fix: 'Use the documented options once each and supply a configuration ID when using the configuration option.',
  recheck: 'Run `./lifecycle up --json` with the corrected options.',
};
const origin = 'Run `./lifecycle origin`.';
const candidate = { fix: 'Supply one matching Core, Outbox and Platform tarball from the same candidate set.', recheck: 'Repeat `./lifecycle candidate` with the three qualified tarballs.' };

const reviewCommand = 'npm run catalogue:apply -- --reprice';
export const repriceRecovery = (verify = 'npm run catalogue:apply', review = reviewCommand) =>
  `Run ${verify} to verify committed prices read-only, then run ${review} to review any remaining change.`;
export const repriceReview = (review = reviewCommand) =>
  `A fresh review by the reviewing administrator is required. Start a fresh --reprice by running \`${review}\`, then review the current amounts and approve again.`;
export const repriceRequired = (review = reviewCommand) =>
  `To change the live price, run \`${review}\`. To keep it, set the declared amount to the live price.`;
const applyAgain = 'Repeat catalogue apply after correcting the prerequisite.';
const review = 'Reload the current draft and head. Prepare the current revision and obtain its own approval.';
const originalActor = 'Have the original issuing administrator sign in';
const original = `${originalActor} and resume the original operation.`;
const unchanged = 'Retry the unchanged original request. For a separate proposal, prepare it and obtain its own approval.';
const operatorChallengeLimits = 'The limits are one issued challenge per minute and five per hour per address.';
const operatorMailbox = 'After requesting a token, re-read the private mailbox in the same Compose project. If a new matching message appears, use its token within ten minutes.';
export const operatorChallengeGuidance = `${operatorChallengeLimits} ${operatorMailbox}`;
const operatorSignIn = [
  'The starter could not complete operator sign-in.',
  'The email may not belong to an active administrator account or its current invitation. The token may be wrong, expired or already used.',
  `Use the email for the active administrator account or its current invitation and request a fresh token once both rolling limits allow it. ${operatorChallengeGuidance}`,
  'Retry sign-in with the same apply flags. If no new matching message arrives, confirm the address and wait until both limits allow another request.',
];
const isOperatorSignIn = (code, path) => path === 'auth.operator' && ['starter_input_invalid', 'starter_auth_invalid'].includes(code);
export const localPortFix = 'Set OPENLUP_STARTER_PORT to a decimal port from 1024 to 65535, or unset it to use 4319. For the default origin, choose a port that Fetch permits.';
// Only findings about a single SKU's price state can be collected during review.
const skuLocalPriceRefusals = new Set([
  'starter_catalogue_reprice_required', 'starter_catalogue_price_scheduled', 'base_price_ambiguous',
  'starter_catalogue_reprice_base_missing', 'starter_catalogue_derived_price_zero',
]);
export const isSkuLocalPriceRefusal = code => skuLocalPriceRefusals.has(code);

export function catalogueApplyFix(finding, { activity, invocation, freshReprice, repriceStarted }) {
  const { code, fix } = finding;
  if (isOperatorSignIn(code, finding.path)) return fix;
  if (['operator_required', 'starter_auth_invalid', 'draft_operator_required', 'catalog_draft_operator_required',
    'catalog_operator_required', 'publisher_not_authorized'].includes(code)) {
    const restart = repriceStarted ? 'Use an active administrator when restarting with the same flags.'
      : `Restart ${activity} with the same flags under an active administrator. Run \`${invocation}\`.`;
    // The owner also uses this code for command refusals without exposing a receipt actor.
    return code === 'publisher_not_authorized'
      ? `${restart} If replaying a receipt known to belong to another administrator, use its original issuing administrator.`
      : restart;
  }
  if (['starter_catalogue_publication_actor_mismatch', 'operator_mismatch', 'catalog_operator_mismatch',
    'catalog_draft_command_actor_mismatch'].includes(code))
    return repriceStarted ? `${originalActor}.` : `${original} Run \`${invocation}\`.`;
  if (code === 'starter_catalogue_reprice_review_required') return repriceStarted
    ? 'Use the reviewing administrator and the effective list for the next review.' : repriceReview(freshReprice);
  if (code === 'starter_catalogue_reprice_required') return repriceRequired(freshReprice);
  if (repriceStarted && code === 'price_list_not_active') return 'Use the effective price list for the next review.';
  if (repriceStarted && code === 'expected_state_mismatch')
    return 'Review the current base again and ask the pricing owner to clear any pending replacement.';
  return fix;
}

const applyRefusals = {
  OPENLUP_E_CATALOGUE_PRODUCT_REQUIRED: ['The owned catalogue has no product declaration for apply.', 'The command needs a catalogueProduct export.', 'Add the documented product declaration to the owned catalogue.', 'Repeat apply and check that the product is loaded.'],
  OPENLUP_E_CATALOGUE_BASE_PRICES_MISMATCH: ['Declared price keys differ from the authored SKU codes.', 'Base prices require exactly one amount per authored SKU.', 'Match the price keys to the SKU codes and remove unrelated entries.', 'Repeat preflight and check that every SKU has one price.'],
  OPENLUP_E_CATALOGUE_TERMINAL_REQUIRED: ['Apply cannot open an interactive terminal.', 'This mode requires direct operator confirmation.', 'Review the displayed proposal and type approve only if you intend it.', 'Rerun in an interactive terminal and check that the review prompt appears.'],
  OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID: ['The terminal did not receive the required confirmation.', 'Approval requires explicit confirmation of the displayed proposal.', 'Review the displayed proposal and type approve only if you intend it.', 'Rerun in an interactive terminal and check that the review prompt appears.'],
  starter_catalogue_sign_in_incomplete: ['The sign-in prompt closed before receiving input.', 'The command needs an operator email and token.', 'Restart catalogue apply in an interactive terminal and complete operator sign-in.', 'Check the private mailbox for the latest token.'],
  OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE: ['The starter operation is unavailable.', infrastructure.cause, 'Check the running demo, installed packages and migrations, connection and TLS, and scoped routine access.', applyAgain],
  starter_seed_demonstration_database_required: ['The database or configuration did not match the running store.', 'Apply requires the database that the local installer marked for this configuration.', 'Use the database that belongs to this configuration. Use the normal human operator workflow for another store.'],
  starter_auth_invalid: ['The sign-in token was refused.', 'The token may be expired, used or invalid.', 'Request a fresh challenge and enter the newest unused token within ten minutes.', 'Recheck by signing in.'],
  operator_required: ['The administrator session could not be verified for this run.', 'Apply requires an active human administrator and a consistent identity.', 'Have an active human store administrator sign in and review the saved proposal.'],
  starter_same_origin_required: ['The host refused the request origin.', 'Catalogue requests must use the configured origin.', 'Use the origin of the running starter for the selected configuration and rerun.'],
  starter_local_host_required: ['The host refused the request address.', 'The request host and port must match the running starter.', 'Use the configured host and port for the selected starter and rerun.'],
  starter_catalogue_currency_mismatch: ['The effective list currency differs from the configured market currency.', 'The selected list must price this market.', 'Restore a market and effective list that use the same currency.', 'Recheck the authenticated price target.'],
  starter_catalogue_d2c_policy_required: ['The effective D2C policy is missing, invalid or changed.', 'The base price requires a verified derived subscription price.', 'Restore one valid effective D2C policy.', 'Recheck the authenticated price target.'],
  starter_catalogue_derived_price_zero: ['The proposed base derives a zero subscription price.', 'The effective policy discounts and rounds the proposed base.', 'Choose a base that derives a positive subscription price under the effective policy.', 'Repeat validation.'],
  starter_catalogue_price_invalid: ['A base amount is outside the supported range.', 'Prices use integer minor units.', 'Enter a whole minor-unit amount from 1 to 2147483647.'],
  starter_catalogue_save_too_large: ['The serialized draft action exceeds 65536 UTF-8 bytes.', 'The host bounds the complete action body.', 'Shorten optional content or reduce the number of SKUs in the proposal.'],
  starter_catalogue_presentation_invalid: ['The presentation is outside the starter display schema.', 'The storefront uses the shared starter presentation.', 'Supply a title and, if used, localized short names and a local media reference.'],
  starter_catalogue_media_invalid: ['The referenced image could not be used.', 'Apply requires a nonempty regular file within the image limit.', 'Put the image under public/media and match the filename case in the presentation reference.'],
  catalog_publication_media_validation_unavailable: ['The image verification did not finish.', 'The local media file could not be read.', 'Check the starter’s local media directory and file access, then retry.'],
  starter_catalogue_copy_unchanged: ['The copy matches the issued presentation.', 'A presentation successor needs a change to the saved copy.', 'Edit the intended presentation in copyPresentation.'],
  starter_catalogue_copy_requires_published: ['The original product publication is incomplete.', 'This mode requires both the Release and Activation receipts.', 'Run npm run catalogue:apply without --copy or --reprice first.', 'Check that Activation is published before using --copy or --reprice.'],
  starter_catalogue_reprice_review_required: ['The signed-in administrator or effective price list changed.', 'The approval belongs to the reviewing administrator and price list.', repriceReview()],
  starter_catalogue_reprice_required: ['The declared amount differs from the live base.', 'This mode requires matching live prices.', repriceRequired()],
  starter_catalogue_reprice_base_missing: ['The SKU has no effective base price.', 'The published prices require a live base for every SKU.', 'Set the missing positive gross base through the authorized price action with no prior entry, then rerun.'],
  starter_catalogue_price_scheduled: ['The SKU has a scheduled base price.', 'The price writer cannot replace a scheduled base.', 'Ask the pricing owner to clear the scheduled base price first, then rerun.'],
  starter_catalogue_reprice_readback_unverified: ['committed; figure not verified', 'The effective price and subscription figure could not be verified.', repriceRecovery()],
  starter_catalogue_reprice_requires_active: ['The SKU is ineligible for reprice.', 'A live replacement requires an active sellable SKU on the effective list.', 'Publish Activation for a draft product. Ask the pricing owner to review other SKU eligibility or list issues.'],
  base_price_ambiguous: ['The SKU has multiple effective base prices.', 'The price writer needs a single effective base.', 'Two effective base prices exist for this SKU. Route the duplicate to the pricing owner, then rerun.'],
  publication_sku_price_not_ready: ['An SKU does not have a ready price.', 'Publish requires a positive gross base and ready subscription pricing.', 'Set the missing positive gross base through the authorized action and verify the derived price. Route existing-base corrections to the pricing owner.', 'Retry the same Publish once the intended price is ready.'],
  publication_price_readiness: ['The native readiness check refused publication.', 'A readiness prerequisite remains open.', 'Use the native readiness remedy to repair the prerequisite.', 'Retry the unchanged Publish request with its original key.'],
  expected_state_mismatch: ['An effective or pending base differs from the expected state.', 'Initial setup requires an absent base, or a matching receipt and live price on replay.', "If this command's earlier run set the live price, restore the declared amount to it and resume. Otherwise route the price to the pricing owner. After Activation, change prices with --reprice."],
  readiness_would_fail: ['The owner refused a price write.', 'The write would introduce a readiness finding.', 'Review the typed readiness findings, restore eligibility and repeat the failed step.'],
  sku_archived: ['The selected SKU is archived.', 'Archived SKUs cannot receive a base price.', 'Select an eligible SKU.'],
  active_price_list_ambiguous: ['More than one price list is effective for this market.', 'Price setup requires exactly one effective settlement list.', 'End the overlapping price lists, then rerun the price review.'],
  price_list_not_active: ['The requested or resolved list is ineffective for this market.', 'Price setup is scoped to the effective settlement list.', 'Restore the effective list for the selected market and recheck.'],
  catalog_price_setup_basis_mismatch: ['The effective list does not use gross prices.', 'This workflow uses the V1 gross price contract.', 'Select an effective gross list or use the pricing owner workflow for an exclusive list.'],
  publisher_not_authorized: ['Publication authority could not be verified for this administrator.', 'Publication actions require active administrator authority.', 'Sign in as an active store administrator and try again.'],
  starter_catalogue_publication_actor_mismatch: ['The verified publication receipt belongs to another administrator.', 'Only the issuing administrator can replay the command.', original],
  publication_authority_unavailable: ['The publication operation could not verify its required authority or evidence.', 'The publication owner could not confirm a prerequisite.', 'Ask the publication owner to verify the required authority and evidence, then retry once they are available.'],
  operator_mismatch: ['The price receipt is bound to another administrator.', 'Only the issuing administrator can replay the price command.', original],
  publication_command_key_reused: ['The publication key binds different bytes.', 'Exact replay requires the original action and fingerprint.', unchanged],
  command_key_reused: ['The price key binds different bytes.', 'Exact replay requires the original price request.', unchanged],
  ...Object.fromEntries(['publication_draft_advanced', 'publication_approval_missing', 'publication_post_state_changed',
    'head_conflict', 'catalog_publication_receipt_invalid'].map(code => [code,
    ['The saved revision, receipt or publication head does not match the proposal.', 'This action requires the same saved evidence reviewed by the administrator.', review]])),
};
const nativePriceRefusal = ['The native price check was refused.', 'The owner could not verify the required evidence.',
  'The price check could not verify the native records named by the reason. Have the store owner verify them. Recent paid orders count for 24 hours. Rerun when the check passes.'];

export function catalogueApplyRefusal({ code, path, subject, reason, issues, message, guidance }, error) {
  const localGuidance = isOperatorSignIn(code, path) ? operatorSignIn : code === 'starter_port_invalid' && path === '/arguments'
    ? ['The command received an invalid OPENLUP_STARTER_PORT.', 'The local starter requires a supported listener port.',
      `${localPortFix} Rerun the same catalogue apply command.`, 'Repeat `npm run catalogue:apply` with the same flags.'] : undefined;
  const applyGuidance = localGuidance ?? (Object.hasOwn(applyRefusals, code) ? applyRefusals[code]
    : /^(?:native_[a-z_]+|settlement_context)_unverified$/u.test(code) ? nativePriceRefusal : undefined);
  const [observed, cause, fix, recheck = applyAgain] = applyGuidance ??
    ['An installed owner refused the action.', 'The action did not meet the installed contract.',
      'Review the reported refusal before restarting catalogue apply.'];
  const known = applyGuidance ?? starterGuidance(code);
  const readiness = known && path === 'pricing.readiness' &&
    /^Observed: (.+?) Cause: (.+?) Fix: (.+?) Recheck: (.+)$/u.exec(message ?? '');
  const owner = !localGuidance && known && (guidance ?? (applyGuidance ? undefined : known));
  const finding = { code, path, ...(subject !== undefined && { subject }), ...(reason !== undefined && { reason }),
    ...(issues !== undefined && { issues }), observed: readiness?.[1] ?? owner?.observed ?? observed,
    cause: readiness?.[2] ?? owner?.cause ?? cause, fix: readiness?.[3] ?? owner?.fix ?? fix,
    recheck: readiness?.[4] ?? owner?.recheck ?? recheck };
  return Object.assign(error === undefined ? new Error(code) : new Error(code, { cause: error }), { finding });
}

export const starterRefusals = Object.freeze(Object.fromEntries(Object.entries({
  ...Object.fromEntries(Object.entries(applyRefusals).map(([code, [, cause, fix, recheck = applyAgain]]) =>
    [code, { cause, fix, recheck }])),
  ...seedPhysicalGuidance,
  checkout_recovery_schedule_change_blocked_open_episodes: owner,
  fulfillment_stock_current_idempotency_conflict: owner,
  ...buildGuidance,
  ...unusedSeamGuidance,
  starter_acquisition_seed_conflict: verifySeed,
  starter_cutover_database_required: {
    cause: 'Managed startup requires a fixed application build and a runtime database.',
    fix: 'Supply the runtime database target and remove fixture, static root and development overrides.',
    recheck: 'Start the packaged host with --managed-cutover-file and the approved database target.',
  },
  starter_cutover_record_invalid: {
    cause: 'The approved record is unavailable or invalid for the selected configuration.',
    fix: 'Mount the approved read-only record for this configuration outside all client outputs.',
    recheck: 'Restart the packaged host with --managed-cutover-file.',
  },
  starter_cutover_identity_mismatch: {
    cause: 'The mounted jobs do not match the approved store and build.',
    fix: 'Keep workers fenced and restore the approved store composition and build together.',
    recheck: 'Check the store and build identifiers before retrying managed startup.',
  },
  starter_cutover_job_missing: {
    cause: 'A required job has no executable handler in the mounted composition.',
    fix: 'Keep workers fenced and restore the approved job handlers without dropping required jobs.',
    recheck: 'Restart with the same approved job list and verify the worker handoff separately.',
  },
  starter_cutover_artifact_mismatch: {
    cause: 'The source or client builds differ from the approved artifacts.',
    fix: 'Restore the exact approved source and client builds together. Keep the approved record unchanged.',
    recheck: 'Retry managed startup with the matching immutable release.',
  },
  starter_order_evidence_unavailable: {
    cause: 'The starter could not read this checkout order for the selected store.',
    fix: 'Verify the original order UUID, configuration, database availability and runtime access. Keep all effects on hold.',
    recheck: 'Run `./lifecycle order-evidence <order-uuid> --configuration <id>` inside the application container.',
  },
  starter_other_store_installed: {
    cause: 'The database already has another demo, and one database serves one demo.',
    fix: 'Run `./lifecycle up --configuration <id>` with the installed store that the message names. For a second demo, use a separate application directory with its own COMPOSE_PROJECT_NAME and OPENLUP_STARTER_PORT. If you did not expect that store, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`.',
    recheck: 'Run `./lifecycle up` again.',
  },
  starter_jobs_held: {
    cause: 'The store was restored from a backup, and its database does not know what happened after that backup.',
    fix: 'Read `./lifecycle jobs`, check its lists, then release with the command that it shows.',
    recheck: 'Run `./lifecycle jobs` and check that nothing is held.',
  },
  starter_jobs_release_time: {
    cause: 'The store was held again after you read the lists, or the time was not copied in full.',
    fix: 'Read `./lifecycle jobs` again, then use the command that it shows.',
    recheck: 'Run `./lifecycle jobs` and check that nothing is held.',
  },
  starter_jobs_release_payments_open: {
    cause: 'A renewal payment was sent, and its result is not known here. It can have been declined or paid after the backup.',
    fix: 'Leave the store running with its payment connection. It asks the provider by itself every few minutes. Then repeat the command.',
    recheck: 'Run `./lifecycle jobs` and check that no payment under `paymentsWithoutResult` stops the release.',
  },
  starter_jobs_release_differences: {
    cause: 'A database that a restore put aside has a later date, a cancellation, a pause, a payment or an erasure that this one lacks.',
    fix: 'Correct each case that the command lists, then release again. Where nothing else removes the case of a subscription, pause the subscription without an end, or cancel it.',
    recheck: 'Run `./lifecycle jobs` and check that nothing is held.',
  },
  starter_activation_repair_refused: {
    cause: 'Activation requires a paid initial subscription in this store and evidence of the original sandbox payment or offline test card.',
    fix: 'Check the original order UUID, configuration and capture. Do not retry payment.',
    recheck: 'For an eligible order, run `./lifecycle repair-activation <order-uuid> --configuration <id>` inside the application container.',
  },
  starter_activation_repair_failed: {
    cause: 'The starter could not verify the purchase or finish activation.',
    fix: 'Check database availability and the original order, receipt and payment evidence. Do not retry payment.',
    recheck: 'Repeat the activation command for the same order and check for `renewalAttachment` equal to `complete`.',
  },
  starter_renewal_result_arguments_invalid: {
    cause: 'The command needs one renewal, the payment found at the provider, who looked it up and why.',
    fix: 'Give `--configuration`, `--operation`, `--reference`, `--operator` and `--reason` once each. Copy the renewal ID from the case reference in the operator panel.',
    recheck: 'Repeat `./lifecycle renewal-result` with the corrected options.',
  },
  starter_renewal_result_failed: {
    cause: 'The store could not read the payment at the provider or save its reference. The command never charges.',
    fix: 'Check the database connection, the payment provider settings and the provider status.',
    recheck: 'Repeat the same `./lifecycle renewal-result` command.',
  },
  starter_argument_duplicate: argumentsForUp,
  starter_argument_unknown: argumentsForUp,
  starter_argument_value_required: argumentsForUp,
  starter_billing_installation_required: { fix: 'Install the qualified billing migrations for the demonstration database.', recheck: up },
  starter_browser_identifier_unavailable: {
    cause: 'This page needs secure browser randomness to create a new identifier.',
    fix: 'Open the page in a browser context that allows Web Crypto.',
    recheck: 'Repeat the action and check that it returns a response.',
  },
  starter_candidate_identity_mismatch: candidate,
  starter_candidate_requires_three_tarballs: candidate,
  starter_candidate_set_mismatch: candidate,
  starter_catalog_empty: checkConfig,
  starter_catalogue_build_invalid: { fix: 'Restore the rules and definition matching the retained build, or rebuild a disposable demo.', recheck: up },
  starter_catalogue_pack_version_conflict: owner,
  starter_catalogue_profile_redefinition: owner,
  starter_catalogue_profile_ref_missing: owner,
  starter_catalogue_publication_login_invalid: { fix: 'Restore the dedicated publication login and its matching private password file through the demonstration installer.', recheck: up },
  starter_catalogue_publication_password_missing: { fix: 'Restore the private publication password file by rerunning the demonstration installer with its build volume.', recheck: up },
  starter_catalogue_publication_password_invalid: { fix: 'Restore access to the private publication password file in the demo build volume.', recheck: up },
  starter_catalogue_rules_invalid: { ...owner, recheck: rulesRecheck },
  starter_catalogue_rules_required: { fix: 'Restore the tested rules bundle under owned/catalogue-rules.cjs.', recheck: up },
  starter_catalogue_type_redefinition: owner,
  starter_checkout_attempt_ledger_check_failed: { fix: 'Verify that the runtime login can check the installed checkout attempt ledger.', recheck: up },
  starter_checkout_attempt_ledger_execute_required: { fix: 'Restore the qualified runtime grant for the checkout attempt ledger routine.', recheck: up },
  starter_checkout_attempt_ledger_missing: { fix: 'Install the qualified migration for the checkout attempt ledger routine.', recheck: up },
  starter_client_declaration_invalid: fixtureStartup('Correct host.client in owned/storefront-proof.json.'),
  starter_client_dependencies_missing: fixtureStartup('Run `npm ci` at the application root for application mode, or `npm --prefix owned/client ci` for an isolated client.'),
  starter_client_inline_script: fixtureStartup('Move inline scripts in the build entry to external JavaScript assets.'),
  starter_client_manifest_invalid: fixtureStartup('For application mode, keep the owned TypeScript project and remove the unit npm files and local node_modules. For an isolated client, supply its package, lockfile, TypeScript project and typecheck script.'),
  starter_client_path_collision: fixtureStartup('Choose owned prefixes that leave the managed assets reachable.'),
  starter_client_platform_dependency: fixtureStartup('Remove @openlup dependencies and aliases from the unit and regenerate its lockfile.'),
  starter_client_scaffold_all_unavailable: {
    fix: 'Run `./lifecycle scaffold client` for the available blocks.', recheck: 'Run `./lifecycle scaffold client --list --json`.',
  },
  starter_client_scaffold_declaration_failed: {
    fix: 'Follow the printed recovery command or reconcile retained edits and merge host from the staged proposal.', recheck: 'Run `npm run proof:fixture`.',
  },
  starter_client_scaffold_exists: {
    fix: 'Use the existing client or choose a store without one.',
    recheck: 'Run `./lifecycle scaffold client --list --json`.',
  },
  starter_client_scaffold_parent_invalid: {
    fix: 'Restore owned/ as a regular directory in the store.', recheck: 'Run `./lifecycle scaffold client` again.',
  },
  starter_client_scaffold_publish_failed: {
    fix: 'Check free space and write permissions under owned/.', recheck: 'Run ./lifecycle scaffold client again.',
  },
  starter_client_static_root_conflict: fixtureStartup('Remove --static-root when using host.client.'),
  starter_dev_origin_invalid: fixtureStartup('Use a canonical HTTP localhost, 127.0.0.1 or [::1] origin on a separate port, with a loopback listener.'),
  starter_trusted_proxy_invalid: fixtureStartup('Name the one IP address from which the reverse proxy connects, for a host with a database. A Compose store also accepts OPENLUP_STARTER_TRUSTED_PROXY=gateway.'),
  starter_trusted_proxy_conflict: fixtureStartup('Remove the trusted proxy option, or remove requesterKey from owned/host-mount.ts.'),
  OPENLUP_E_STARTER_REQUESTER_KEY_INVALID: {
    cause: 'Quotas are keyed on a lowercase 64-hex SHA-256 digest of the requester, or on no key at all.',
    fix: 'Pass a function that returns such a digest, for example of a verified client address, or undefined.',
    recheck: 'Restart the host and repeat the request.',
  },
  starter_dev_platform_unsupported: fixtureStartup('Run the development command on macOS or Linux.'),
  starter_host_policy_invalid: fixtureStartup('Use canonical HTTPS or loopback HTTP origins in font-src, img-src, style-src, connect-src or media-src in owned/host-policy.json.'),
  starter_proof_database_configuration_count: {
    cause: 'A supplied disposable database can be installed for one configuration only.',
    fix: 'List one configuration in the proof file or omit --database-url to use isolated databases.',
    recheck: 'Run `npm run proof:postgres` again.',
  },
  starter_storefront_surface_client_mismatch: browser('Align the surface route, host.client.paths and host.surfaceClients.'),
  ...storeGuidance,
  ...briefGuidance,
  starter_configuration_invalid: checkConfig,
  starter_configuration_unknown: { fix: 'Select an ID exported by owned/store.config.ts.', recheck: up },
  starter_customer_session_binding_required: { fix: 'Restore the native customer session binding for the starter runtime.', recheck: up },
  starter_data_mode_unknown: fixtureStartup('Pass --data-mode fixture, or omit --data-mode.'),
  starter_database_browser_command_failed: browser('Correct the failed command in the browser recipe.'),
  starter_database_browser_configuration_unknown: browser('Name a configuration that owned/store.config.ts defines in owned/storefront-proof.json.'),
  starter_storefront_scenario_unknown: { fix: 'Name a scenario id of the installed storefront scenario catalogue, or leave --scenario out.', recheck: 'Run `npm run proof:postgres` again.' },
  starter_database_browser_host_unavailable: browser('Check that the disposable starter host starts and serves its health endpoint.'),
  starter_database_browser_installation_incomplete: browser('Verify the installed platform packages and complete the disposable database migrations.'),
  starter_database_browser_port_required: browser('Allow the browser recipe to bind a local port.'),
  starter_database_browser_postgres_unavailable: browser('Check local Docker and the disposable PostgreSQL service.'),
  starter_database_browser_predecessor_required: browser('Supply the qualified predecessor extraction for the upgrade witness.'),
  starter_database_url_file_exposed: {
    cause: 'Files in the static root can be served over HTTP.',
    fix: 'Pass a private file outside the static root to --database-url-file.',
    recheck: 'Start the host again with the corrected arguments.',
  },
  starter_database_url_file_unreadable: {
    cause: 'The database URL file is missing, unreadable or empty.',
    fix: 'Pass a readable private file containing the runtime connection string to --database-url-file.',
    recheck: 'Start the host again with the corrected arguments.',
  },
  starter_database_url_options_conflict: {
    cause: 'The host accepts only one source for the database URL.',
    fix: 'Use either --database-url with a password-free runtime URL or --database-url-file with a private file.',
    recheck: 'Start the host again with the corrected arguments.',
  },
  starter_proof_database_url_invalid: {
    cause: 'The command requires a PostgreSQL URL with an explicit login and database.',
    fix: 'Specify the login and database in the URL itself and omit startup options.',
    recheck: 'Run the same command with the corrected --database-url.',
  },
  starter_proof_target_url_invalid: {
    cause: 'An external storefront proof requires a clean HTTP or HTTPS origin URL without credentials, query parameters, or path suffixes.',
    fix: 'Pass --target-url with a canonical origin such as http://127.0.0.1:4321 or https://preview.example.com.',
    recheck: 'Run the external storefront proof again with the corrected --target-url.',
  },
  starter_proof_target_url_private: {
    cause: 'An external storefront proof refuses loopback, link-local, or RFC1918 private target hosts by default to prevent SSRF.',
    fix: 'Use a public preview origin, or pass --allow-local-target explicitly for a local development host.',
    recheck: 'Run the external storefront proof again with the intended target origin or --allow-local-target.',
  },
  starter_target_config_unavailable: {
    cause: 'Fetching /api/config from --target-url failed or returned a non-success HTTP status.',
    fix: 'Ensure the target storefront responds HTTP 200 on /api/config.',
    recheck: 'Run the external storefront proof again.',
  },
  starter_target_config_too_large: {
    cause: 'Fetching /api/config from --target-url exceeded the maximum permitted response size (1 MiB).',
    fix: 'Ensure /api/config returns a compact configuration JSON payload under 1 MiB.',
    recheck: 'Run the external storefront proof again.',
  },
  starter_target_config_invalid: {
    cause: 'The /api/config response from --target-url is not valid StoreConfig JSON.',
    fix: 'Serve a valid { config } payload matching StoreConfig on /api/config.',
    recheck: 'Run the external storefront proof again.',
  },
  starter_publish_gate_refused: {
    cause: 'The external publish gate requires CI build provenance, matching built artifact digests, default zero-adapter observation, and package-owned observers.',
    fix: 'Fix the reported trust or scenario finding and rerun the proof against --target-url.',
    recheck: 'Run the external storefront proof again.',
  },
  starter_proof_database_marker_required: {
    cause: 'The storefront proof requires explicit admission of the disposable database.',
    fix: 'Provision a fresh disposable PostgreSQL cluster and register its empty database with `./lifecycle mark-disposable`.',
    recheck: 'Run the proof again with the marked database URL.',
  },
  starter_proof_database_marker_unreadable: {
    cause: 'The storefront proof must read the marker before installing anything.',
    fix: 'Check the connection and login for the disposable database.',
    recheck: 'Run the proof again with the corrected --database-url.',
  },
  starter_proof_database_occupied: {
    cause: 'Marking and installing the proof require an empty database.',
    fix: 'Provision a fresh disposable PostgreSQL cluster with an empty database.',
    recheck: 'Run ./lifecycle mark-disposable against the new database.',
  },
  starter_proof_database_mark_failed: {
    cause: 'Marking requires a connection to the disposable database and authority to comment on it.',
    fix: 'Check the connection and use the database owner login.',
    recheck: 'Run ./lifecycle mark-disposable again with the corrected --database-url.',
  },
  starter_proof_database_failed: {
    cause: 'Installation or startup on the supplied cluster did not complete.',
    fix: 'Check the failed phase and use a fresh PostgreSQL 16 cluster with its bootstrap login and an empty database.',
    recheck: 'Mark the new database and run the proof again.',
  },
  starter_database_retry_budget: checkConfig,
  starter_lines_above_representation: checkConfig,
  starter_quote_configuration_invalid: checkConfig,
  starter_renewal_configuration_invalid: checkConfig,
  starter_retention_configuration_invalid: checkConfig,
  starter_subscription_actions_invalid: checkConfig,
  starter_subscription_care_configuration_invalid: checkConfig,
  starter_subscription_configuration_invalid: checkConfig,
  starter_database_browser_upgrade_required: browser('Use a candidate that applies the expected forward migrations.'),
  starter_default_locale_invalid: checkConfig,
  starter_demo_start_failed: infrastructure,
  starter_document_seed_conflict: verifySeed,
  starter_csp_source_invalid: {
    cause: 'The host accepts only lists of HTTPS hosts with optional ports from 1 to 65535.',
    fix: 'Set the required HTTPS hosts as arrays in owned/payment-rail.ts.',
    recheck: 'Start the host again and check the Content-Security-Policy header.',
  },
  starter_payment_element_module_invalid: {
    cause: 'The host needs a same-origin JavaScript asset path for the store-owned module.',
    fix: 'Set modulePath in owned/payment-rail.ts to the path of a JavaScript asset under public/.',
    recheck: 'Start the host again and load the payment form.',
  },
  starter_fixture_banner_unplaceable: { fix: 'Build the HTML with an explicit opening body tag.', recheck: 'Reload the fixture page.' },
  starter_fixture_credentials_forbidden: fixtureStartup('Remove credential options from the fixture host command.'),
  starter_fixture_frame_ancestor_invalid: fixtureStartup('Pass a canonical HTTP or HTTPS origin to --fixture-frame-ancestor.'),
  starter_fixture_frame_https_required: fixtureStartup('Configure an HTTPS public origin or pass HTTPS --public-origin values.'),
  starter_fixture_non_loopback_forbidden: fixtureStartup('Use --listen 127.0.0.1, or pass --allow-fixture-non-loopback to expose the preview explicitly.'),
  starter_fixture_option_requires_mode: fixtureStartup('Pass --data-mode fixture or remove the fixture-only options.'),
  starter_fixture_minimum_unreachable: fixtureStartup('Lower offer.minUnits or the subscription minimum, raise offer.maxUnits, or permit more products or quantities in a purchase mode.'),
  starter_fixture_proof_routes_required: fixtureStartup('List the active configuration, its surface routes and a selection entry for one-time purchases in owned/storefront-proof.json. A store that sells only subscriptions needs the subscription entry instead.'),
  starter_fixture_proof_platform_unsupported: { fix: 'Run the fixture proof on macOS or Linux.', recheck: 'Run `npm run proof:fixture`.' },
  starter_fixture_proof_unreadable: fixtureStartup('Make owned/storefront-proof.json readable.'),
  starter_fixture_proof_width_unknown: { fix: 'Use 320 or a width listed in owned/storefront-proof.json.', recheck: 'Run `npm run proof:fixture` with that width.' },
  starter_fixture_scenario_unknown: fixtureAddress('Choose an id from storefrontScenarios.'),
  starter_fixture_selection_entry_required: fixtureStartup('Add a selection entry for the requested purchase mode to owned/storefront-proof.json.'),
  starter_fixture_session_required: fixtureAddress('Open a fixture state or scenario address first.'),
  starter_fixture_state_unknown: fixtureAddress('Choose an id from storefrontFixtureStates.'),
  starter_fixture_state_request_invalid: fixtureAddress('Send `{ "stateId": "<id>" }` as JSON from `/api/fixtures/states`.'),
  starter_fixture_subject_required: fixtureAddress('Supply the checkout email in one subject query parameter.'),
  starter_fixture_tax_adapter_required: fixtureStartup('Choose a tax-exclusive configuration or a compatible fixture state.'),
  starter_host_credential_file_exposed: fixtureStartup('Keep host credential files outside the directory passed to --static-root.'),
  starter_host_origin_options_database_forbidden: fixtureStartup('Remove --public-origin and --fixture-frame-ancestor from the database host command.'),
  starter_principal_not_admitted: { fix: 'Use a customer or operator session where the action requires one.', recheck: 'Repeat the admitted action.' },
  starter_requester_unavailable: {
    cause: 'The starter host could not derive a requester identity for the action.',
    fix: 'Connect through the configured starter host and check that its requester key resolver can identify the request.',
    recheck: 'Repeat the action after restoring requester identification.',
  },
  starter_store_fixture_answer_missing: fixtureStartup('Add an answer for this operation and fixture state in owned/host-mount.ts.'),
  starter_store_mount_invalid: fixtureStartup('Use the startup diagnostic to repair the mount import, export, or field in owned/host-mount.ts.'),
  starter_store_operation_collision: fixtureStartup('Give each operation in owned/host-mount.ts a unique store.* name.'),
  starter_store_operation_namespace: fixtureStartup('Use a store.* name in owned/host-mount.ts.'),
  starter_store_quote_limit: { fix: 'Call the quote function at most once per operation request.', recheck: 'Repeat the store action.' },
  starter_store_quote_not_declared: fixtureStartup('Set quotes: true on the operation in owned/host-mount.ts.'),
  starter_store_quote_throttled: { fix: 'Wait a minute before requesting another public store quote.', recheck: 'Repeat the store action.' },
  starter_storefront_create_matcher_invalid: fixtureStartup('Set host.commands.create in owned/storefront-proof.json to POST and a store action path.'),
  starter_installation_binding_required: owner,
  starter_installation_failed: infrastructure,
  starter_installation_report_unreadable: { cause: reportUnreadable[0], fix: reportUnreadable[1], recheck: reportUnreadable[2] },
  starter_installation_incomplete: { fix: 'Check the qualified package and migration set and resolve pending migrations.', recheck: up },
  starter_installed_policy_drift: { fix: 'Reconcile the owned policies with the installed demonstration policies.', recheck: up },
  starter_installed_upgrade_unavailable: { fix: 'Install the application’s pinned packages.', recheck: 'Repeat `./lifecycle upgrade`.' },
  starter_upgrade_arguments_invalid: {
    cause: 'The starter needs a versioned file upgrade or an explicit survival proof.',
    fix: 'Use `./lifecycle upgrade --to <version> [--plan | --rehearse]` or `./lifecycle upgrade --survival`. Use `--tier postgres` with a proof operation.',
    recheck: 'Repeat the upgrade with the corrected options.',
  },
  starter_upgrade_carrier_missing: {
    cause: 'The tagged source or documented backfill has no readable carrier for that version.',
    fix: 'Check the origin and target versions, install a Platform package with the carrier digests, and check the source addresses in the error.',
    recheck: 'Repeat the upgrade plan.',
  },
  starter_upgrade_carrier_invalid: {
    cause: 'The carrier does not match the platform package’s recorded identity.',
    fix: 'Use the exact carrier from the version tag or its documented backfill.',
    recheck: 'Repeat the upgrade plan.',
  },
  starter_upgrade_candidate_invalid: {
    cause: 'A local rehearsal needs an extracted candidate with its qualified package lock and agent rules.',
    fix: 'Use the extracted candidate directory and retain its matching package artifacts.',
    recheck: 'Repeat the rehearsal with the corrected candidate path.',
  },
  starter_upgrade_copy_failed: {
    cause: 'A rehearsal needs a self-contained copy outside the live store.',
    fix: 'Use an external temporary directory and store-relative links to files retained in the copy.',
    recheck: 'Repeat the rehearsal.',
  },
  starter_upgrade_survival_missing: {
    cause: 'Survival proof needs the predecessor and target from a completed upgrade.',
    fix: 'Apply the released starter upgrade before running survival proof.',
    recheck: 'Run `./lifecycle upgrade --survival`.',
  },
  starter_upgrade_proof_path: {
    cause: 'Upgrade proof evidence needs ordinary directories and unlinked regular files.',
    fix: 'Move the obstruction without following it and make the proof output path writable.',
    recheck: 'Repeat the upgrade proof.',
  },
  starter_upgrade_pending: {
    cause: 'An earlier apply may already have written managed files for its target.',
    fix: 'Finish the pending upgrade under exclusive access.',
    recheck: 'Resume the pending upgrade.',
  },
  starter_upgrade_apply_failed: {
    cause: 'A filesystem operation interrupted the managed file or origin update. Some managed writes may already be complete.',
    fix: 'Restore filesystem access and resume the same target under exclusive access.',
    recheck: 'Repeat the same upgrade command.',
  },
  starter_installed_verify_unavailable: { fix: 'Install the application’s pinned packages.', recheck: 'Repeat `./lifecycle verify`.' },
  starter_legacy_cancel_does_not_use_future_terms: browser('Use the qualified legacy fixture and its original cancellation terms.'),
  starter_listen_invalid: { fix: 'Use a supported listen address for the host.', recheck: up },
  starter_locale_copy_missing: { fix: 'Supply the missing copy field for the selected locale.', recheck: up },
  starter_locale_unsupported: { fix: 'Select a supported market locale.', recheck: up },
  starter_locales_invalid: checkConfig,
  starter_market_invalid: checkConfig,
  starter_offer_invalid: checkConfig,
  starter_order_controls_configuration_invalid: checkConfig,
  starter_origin_invalid: { cause: 'The extraction record is not the JSON object extraction writes.', fix: 'Restore `.starter-origin.json` from the commit that added it; do not edit it by hand.', recheck: origin },
  starter_origin_missing: { cause: 'The store root has no extraction record.', fix: 'Run the command in a store extracted with `extract.mjs`. A released, reconstructed or candidate extraction commits `.starter-origin.json`: restore it with `git checkout $(git rev-list --max-parents=0 HEAD) -- .starter-origin.json`.', recheck: origin },
  starter_origin_unreadable: { cause: 'The extraction record exists but is not a readable regular file.', fix: 'Make `.starter-origin.json` the readable regular file that extraction wrote.', recheck: origin },
  starter_origin_unsupported: { cause: 'The extraction record has a schemaVersion this lifecycle command does not read.', fix: 'Restore `.starter-origin.json` from the commit that added it, or upgrade the managed starter files.', recheck: origin },
  starter_pause_presets_invalid: checkConfig,
  starter_policy_seed_conflict: verifySeed,
  starter_port_invalid: { fix: `Direct host: ${hostPortFix} Lifecycle commands: ${localPortFix}`, recheck: 'Rerun the command that refused the port.' },
  starter_predecessor_cancel_failed: browser('Use the qualified predecessor and verify its seeded subscription and cancellation terms.'),
  starter_price_seed_conflict: { fix: 'If you edited the owned price, discount or rounding inputs after seeding, restore the originals before retrying. A price change confirmed in the operator panel is kept and never causes this. Ask the pricing owner to reconcile divergent seed rows with the original demo inputs. Have the owner close other active or open explicit subscription rows or withdraw pending rows while preserving price history. You can also rebuild a disposable demo using the installed guide. A new market.currency needs that rebuild. See "Change the currency or country" in the starter guide.', recheck: up },
  starter_product_invalid: checkConfig,
  starter_promotion_seed_conflict: {
    fix: 'Compare owned/quote.config.ts with the installed promotion. For a disabled offer, review the paused campaign with its owner using the checkout guide before acknowledging retirement.',
    recheck: up,
  },
  starter_public_origin_authority_duplicate: fixtureStartup('Supply only one --public-origin per canonical hostname and port.'),
  starter_public_origin_flag_invalid: { fix: 'Supply the documented public origin option with a valid origin.', recheck: up },
  starter_public_origin_invalid: checkConfig,
  starter_public_origin_not_canonical: checkConfig,
  starter_public_origin_tls_required: { fix: 'Use HTTPS for a non-loopback public origin.', recheck: up },
  starter_purchase_configuration_invalid: checkConfig,
  starter_recovery_configuration_invalid: { fix: 'Supply all required recovery states and message fields in the owned recovery configuration.', recheck: up },
  starter_quote_acceptance_key_invalid: { fix: 'Restore the private demo quote-key directory and its required permissions.', recheck: up },
  starter_runtime_credential_source_invalid: { cause: 'The private project credential source could not be admitted.', fix: 'Restore access to the owner-only state and remove any extra hard links. Move an invalid entry aside in an exclusive maintenance window.', recheck: up },
  starter_backup_external_database: { cause: 'The backup commands know only the bundled Compose database.', fix: 'Follow “Back up and restore the database” in the upgrade guide.', recheck: 'Rehearse the restore on a separate database.' },
  starter_backup_tools_missing: { cause: 'Portable external backup and restore invoke local pg_dump and pg_restore binaries.', fix: 'Install PostgreSQL 16+ client tools (pg_dump and pg_restore) on PATH.', recheck: 'Repeat the command.' },
  starter_backup_store_required: { cause: 'The backup commands need a store that lifecycle up started in this directory.', fix: 'Run `./lifecycle up` with the usual configuration, project name and port.', recheck: 'Repeat the command.' },
  starter_backup_failed: { cause: 'The new backup is incomplete and was not kept. Earlier backups are unchanged.', fix: 'Check the free disk space and the database.', recheck: 'Run `./lifecycle backup` again.' },
  starter_restore_file_invalid: { cause: 'The file is incomplete, changed or not a backup of this command.', fix: 'Use a complete file that `./lifecycle backup` wrote.', recheck: 'Repeat the restore.' },
  starter_restore_other_store: { cause: 'The backup belongs to another store or configuration.', fix: 'Choose a backup of this store, or name the other store with --from to move it here.', recheck: 'Repeat the restore.' },
  starter_restore_version_newer: { cause: 'The backup comes from a newer OpenLup version.', fix: 'Use a store directory with that version or a newer one.', recheck: 'Repeat the restore.' },
  starter_restore_update_required: { cause: 'An earlier starter version started the running database.', fix: 'Run `./lifecycle up` once with the usual configuration, project name and port.', recheck: 'Repeat the restore.' },
  starter_restore_failed: { cause: 'The restore stopped before the change. The store uses the same database as before this command.', fix: 'Check the printed output and the free disk space.', recheck: 'Repeat the restore.' },
  starter_restore_incomplete: { cause: 'The database and the catalogue builds change in two steps, and one of them did not finish.', fix: 'Repeat the restore with the same file before you start the shop.', recheck: up },
  starter_restore_start_failed: { cause: 'The backup is restored, but the store did not start.', fix: 'Correct the printed reason and start the store with its configuration, project name and port.', recheck: up },
  starter_restore_runtime_role_invalid: { cause: 'External restore requires --runtime-role or OPENLUP_RUNTIME_ROLE to name an existing non-superuser login role distinct from the restore login.', fix: 'Create the restricted runtime login role first or pass the intended --runtime-role.', recheck: 'Repeat the restore.' },
  starter_restore_cluster_roles_required: { cause: 'Cluster-global NOLOGIN group roles are not included in pg_dump, and the restore login lacks CREATEROLE to create them.', fix: 'Use a restore login with CREATEROLE (such as openlup_migrator), or run the printed CREATE ROLE and GRANT ... WITH ADMIN TRUE SQL statements as a superuser or role admin before retrying.', recheck: 'Repeat the restore.' },
  starter_restore_runtime_grants_required: { cause: 'Cluster-global role memberships are not included in pg_dump, and the restore login could not grant all required runtime memberships.', fix: 'Run the printed GRANT SQL statements as a superuser or role admin, then verify runtime startup.', recheck: 'Start the store runtime and verify `/healthz`.' },
  starter_operator_email_invalid: { cause: 'The command received no usable e-mail address.', fix: 'Pass one e-mail address, for example `./lifecycle operator you@example.test`.', recheck: 'Repeat the command with that address.' },
  starter_operator_exists: { cause: 'The store already has its first operator, or the invitation of this address expired.', fix: 'Sign in with the address of that operator, who can invite another one as the identity guide describes. If the first invitation expired unused, rebuild a disposable demo.', recheck: 'Repeat the command with the address of the first operator.' },
  starter_sign_in_code_missing: { cause: 'The local mailbox holds no valid code for this address.', fix: 'Request a new code on the sign-in page. A store that sends real e-mail delivers the code to the inbox instead.', recheck: 'Repeat `./lifecycle sign-in-code <e-mail>` within ten minutes.' },
  starter_sign_in_code_rate_limited: {
    cause: 'Five sign-in codes were already issued for this address in the last hour (limit: 1 per minute, 5 per hour).',
    fix: 'Wait for the oldest code to leave the 1-hour window before requesting another code, and reuse an authenticated session or Playwright storageState across repeated local runs.',
    recheck: 'Request a new code after the window opens, then repeat `./lifecycle sign-in-code <e-mail>` within ten minutes.',
  },
  starter_store_not_running: { cause: 'The command found no running store in this directory.', fix: 'Start the store with `./lifecycle up`.', recheck: 'Repeat the command.' },
  starter_runtime_project_busy: { fix: 'Wait for the lifecycle command in this directory to finish, then retry.', recheck: up },
  starter_runtime_project_mismatch: { cause: 'This application directory is assigned to another Compose project.', fix: 'Unset COMPOSE_PROJECT_NAME and run `./lifecycle down` to stop the project in .context/compose-project and clear the record. Then start the new project.', recheck: up },
  starter_runtime_project_other_store: { cause: 'One Compose project holds the containers and the data of one store directory.', fix: 'If you did not expect the directory that the message names, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`. If this directory is a copy for a new store, give it a new name in `.env` and remove `.context/compose-project` here. If it should continue that store, stop its containers with `docker compose --project-name <name> down`. That keeps the data.', recheck: 'Repeat the command.' },
  starter_compose_storage_unsupported: { cause: 'A Compose override or COMPOSE_FILE gives the database another data volume. The application starts from compose.yaml only.', fix: 'Delete neither volume. Find the one that holds your orders with "Keep local stores separate" in the starter guide. If it is the volume of the override, name it in compose.yaml as the guide shows, and remove the entry from the override. If it is the volume of compose.yaml, only remove the entry from the override.', recheck: up },
  starter_runtime_project_record_invalid: { fix: 'Restore the Compose project name in .context/compose-project, then retry.', recheck: up },
  starter_runtime_preflight_handoff_missing: { cause: 'Compose did not receive the empty startup handoff.', fix: 'Use the updated lifecycle command for the same project.', recheck: up },
  starter_runtime_credential_mount_failed: { cause: 'Compose could not mount the private credential file.', fix: 'Restore the source and Docker access to the private state directory.', recheck: up },
  starter_runtime_credential_read_failed: { cause: 'The mounted runtime credential could not be read.', fix: 'Remove any extra hard links, restore the file bind from the correct project, and start that project again.', recheck: up },
  starter_runtime_database_lock_held: { cause: 'The data volume contains postmaster.pid and PostgreSQL may still own it.', fix: 'Run `docker ps --filter volume=<volume>`. Stop every container using the volume and follow the starter guide to archive a stale lock before retrying.', recheck: up },
  starter_runtime_database_auth_failed: { cause: 'The runtime login or database identity was refused.', fix: 'Rerun the installer through lifecycle up using the retained file and database volume.', recheck: up },
  starter_external_database_not_empty: { cause: 'External installation requires an empty PostgreSQL 16 database or one already installed for this store.', fix: 'Point the installer at a fresh empty PostgreSQL 16 database.', recheck: 'Run `./lifecycle install` with an empty PostgreSQL 16 database URL.' },
  starter_external_database_url_invalid: { cause: 'External installation requires a PostgreSQL URL without an options query parameter.', fix: 'Supply a valid postgresql:// or postgres:// URL without `?options=...`.', recheck: 'Run `./lifecycle install` with a valid PostgreSQL URL.' },
  starter_external_install_roles_required: { cause: 'The qualified-admin migration profile requires explicit non-superuser runtime and restore logins.', fix: 'Pass --runtime-login <role> and --restore-login <role> (and --operator-login <role> only for --role-mode operator-provisioned).', recheck: 'Run `./lifecycle install` with the required role options.' },
  starter_external_install_target_invalid: { cause: 'External installation supports only the default qualified-admin profile, rds, or render.', fix: 'Pass --target rds or --target render (or set OPENLUP_INSTALL_TARGET), or omit it for standard PostgreSQL 16.', recheck: 'Run `./lifecycle install` with a supported target.' },
  starter_external_postgres_version_unsupported: { cause: 'The qualified-admin platform schema requires PostgreSQL 16.', fix: 'Provision a PostgreSQL 16 database and point the installer at it.', recheck: 'Run `./lifecycle install` against a PostgreSQL 16 database.' },
  starter_oauth_cookie_secret_invalid: fixtureStartup('Set OPENLUP_OAUTH_COOKIE_SECRET to a secret of at least 32 characters, or unset it to share OPENLUP_OTP_SECRET.'),
  starter_otp_secret_invalid: fixtureStartup('Set OPENLUP_OTP_SECRET to a secret of at least 32 characters, or unset it.'),
  starter_runtime_connection_required: { fix: 'Supply the starter runtime database connection.', recheck: up },
  [ownedClientImportRefusalCode]: ownedClientImportGuidance,
  starter_owned_client_ownership_conflict: {
    cause: 'The extraction inventory overlaps the store-owned client directory.',
    fix: 'Remove the overlapping path from the files copied by extraction.',
    recheck: 'Run extraction again in an empty directory.',
  },
  starter_static_root_invalid: {
    cause: 'The supplied static root must contain an index.html file.',
    fix: 'Pass a built client directory with index.html to --static-root.',
    recheck: 'Start the host again with the corrected arguments.',
  },
  starter_states_sheet_fixture_required: { fix: 'Use the starter host with --data-mode fixture.', recheck: 'Run `npm run states:sheet` again.' },
  starter_seed_demonstration_database_required: owner,
  starter_seed_install_role_required: owner,
  starter_seed_runtime_role_forbidden: owner,
  starter_subscription_creation_invalid: checkConfig,
  starter_subscription_offer_invalid: checkConfig,
  starter_support_email_invalid: checkConfig,
  starter_theme_invalid: checkConfig,
  starter_units_above_representation: checkConfig,
}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));

const legacyConfig = {
  inventory_renewal_protection_policy_invalid: { fix: 'Correct the renewal stock protection policy in the owned configuration.', recheck: up },
  checkout_recovery_reminder_schedule_invalid: { fix: 'Correct the checkout recovery reminder schedule in the owned configuration.', recheck: up },
  saved_address_policy_invalid: { fix: 'Correct the saved address policy in the owned configuration.', recheck: up },
};
export function starterGuidance(code) {
  if (Object.hasOwn(starterRefusals, code)) return starterRefusals[code];
  if (Object.hasOwn(legacyConfig, code)) return legacyConfig[code];
  if (/^starter_locale_unsupported: [A-Za-z0-9_-]{1,32}$(?![\s\S])/u.test(code)) return starterRefusals.starter_locale_unsupported;
  if (/^starter_locale_copy_missing: [A-Za-z0-9_.\[\]-]{1,120} \([a-z]{2}\)$(?![\s\S])/u.test(code)) return starterRefusals.starter_locale_copy_missing;
}
