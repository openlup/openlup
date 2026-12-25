# Troubleshooting

Find the refusal code below, read its cause and repair, then consult the [refusal-code reference](reference/refusal-codes.md) for the declaring type.

## Readiness codes

| Code | Cause | Repair |
| --- | --- | --- |
| `OPENLUP_E_PORT_MISSING` | A required port, route registration or host binding is missing or mismatched. | Supply actual host bindings; bind the selected adapter port and the declared route's actual handler. |
| `OPENLUP_E_EVENT_UNHANDLED` | An event has no handler or owned exemption, or handler descriptors, vocabulary or exemptions are invalid. | Supply valid handler descriptors and vocabulary with owners; register a handler or an explicit owned ignored/dormant declaration with a reason. |
| `OPENLUP_E_EVENT_DUPLICATE` | Vocabulary identities, producer owners or consumers are duplicated, or declared consumers do not match composed descriptors. | Declare each vocabulary identity once; use one non-kernel producer owner and one composed consumer per event, matching each declared consumer to exactly one descriptor. |
| `OPENLUP_E_SCHEDULE_UNBOUND` | A runnable schedule is absent, or its declaration, cadence, callable and trigger binding do not agree. | Supply runnable schedules and bind each actual schedule with its declared cadence to one host trigger. |
| `OPENLUP_E_SCHEMA_BEHIND` | Schema requirements are duplicated, the probe or timeout is invalid, observations are unavailable or incomplete, or database identity, migration identity or objects do not match. | Remove duplicate requirements; supply a bounded schema observation port and complete observations for the exact candidate database. Apply the named migration through your migration chain when the finding calls for it, and observe its version and objects. |
| `OPENLUP_E_SET_MISMATCH` | Invalid declarations or conflicting packages, contributions, module selections, dependencies or owners. Core also uses this code for incomplete inventory. The CLI reports the gap as `OPENLUP_E_APP_UNKNOWN` and lists any observed conflicts separately. | Supply complete valid observations and manifests. Observe each loaded package once, including exactly one core kernel, and align package versions. Match each selected module to one contribution, satisfy its declared dependencies using the same or an earlier layer, and declare one module owner per schedule or route. |
| `OPENLUP_E_ENV_MISSING` | A required environment entry is absent or blank. | Supply the named environment variable without exposing its value. |
| `registry_missing_referenced_version` | A live product binding has no matching code version/digest, or its catalogue observation is incomplete or unavailable. | Observe both catalogue tables through an owner or BYPASSRLS read role with SELECT and inactive row security. Keep every referenced type version in the composed registry with its installed digest, then observe the exact candidate database again. |

## Command-line codes

| Code | Cause | Repair |
| --- | --- | --- |
| `OPENLUP_E_CLI_INPUT` | Invalid command or input syntax. | Use `openlup --help` and explicit input paths; check readable JSON snapshots and the schema ordinal. |
| `OPENLUP_E_CLI_FAILURE` | Snapshot admission, a filesystem operation or trusted application loading failed. | Check the command, readable JSON snapshots and schema ordinal, or the trusted `--app` module and its read-only probe. After a partial upgrade, rerun identical snapshots under exclusive access. |
| `OPENLUP_E_APP_UNKNOWN` | No application observations were loaded, or the host could not establish a complete package inventory. | Create an application-owned module exporting `createVerificationInput()` that returns your complete loaded package inventory, selected contributions, binding identities and read-only schema observer as a `ReadinessInput`. Pass its path with `--app`. |

The starter's default `./lifecycle verify` checks local build evidence. Its
dependency list cannot establish which packages and modules the host loaded.
An incomplete inventory blocks readiness with exit 2, even if the CLI also
reports a conflict. For example, a missing contribution for a selected dependency
can mean the loader has only partial observations. A selection that explicitly
excludes the dependency conflicts with the module that requires it.

Before checking a package's schema, Core needs exactly one valid loader
record that matches the contribution and its module selection. A duplicate
record blocks that package's probe even if one copy looks correct. Core can
still report conflicts from those records and check other eligible packages.
If the loader returned a malformed list of packages or contributions, repair
the list before expecting any schema checks.

Use the host loader's actual `loadedPackages` and module selections. Set
`inventoryComplete` to `true` only when the loader can account for every package.
Rerun `openlup verify --app ./application-observations.mjs` with your module's
path. With complete observations, unresolved conflicts exit 1. Only a ready
report exits 0.

## Subscription engine codes

| Code | Cause | Repair |
| --- | --- | --- |
| `invalid_timestamp` | An input timestamp is invalid, or a cadence, restart or payment shift cannot produce a timestamp in range. | Supply valid timestamps and inputs whose calculated timestamps remain in range. |
| `invalid_template` | Cadence is below one, the template has no lines, or a line quantity is below one. | Supply a positive cadence, at least one line and positive quantities. |
| `inactive_subscription` | Cycle planning, skipping or sliding was requested for a subscription that is not active. | Use these operations only for an active subscription. |
| `edit_window_closed` | The subscription is not active, timestamps are invalid, or the edit cutoff has been reached. | Submit template swaps or permanent add-ons only for an active subscription with valid timestamps before its edit cutoff. |
| `line_not_found` | The source variant for a swap is absent from the template. | Select a source variant present in the template. |
| `duplicate_line` | A swap target or permanent add-on variant is already present. | Select a variant absent from the template. |
| `invalid_slide_target` | The proposed next cycle is not in the future relative to `now`. | Supply a future `newNextCycleAt`. |
| `invalid_transition` | The requested status change or recovery operation is not allowed for the current status, or the cycle belongs to another subscription. | Use a permitted transition for that operation and a cycle belonging to the subscription; ordinary resume requires paused status, reactivation requires cancelled status, and expired-dunning resume requires paused status. |
| `terminal_cycle` | Payment success or failure was submitted for a paid, skipped or cancelled cycle. | Do not pay or retry a terminal cycle. |
| `missing_payment_method` | Reactivation or expired-dunning resume has no required payment method. | Supply a stored method for reactivation or a chargeable method for expired-dunning resume. |
| `dunning_not_exhausted` | An expired-dunning operation received a cycle that has not exhausted the retry ladder. | Use that operation only with a cycle that has exhausted the selected retry cadence. |

## Storefront proof codes

The starter's storefront proof and the proof-file parser print these codes. [Resume a checkout in the browser](how-to/build/resume-checkout-in-the-browser.md#refusals) explains the proof file and the command they refer to.

The fixture proof and `mark-disposable` commands first ship in the 1.6.0
starter. If you use an older starter, including 1.5.1, upgrade the starter first.

| Code | Cause | Fix |
| --- | --- | --- |
| `store_marker_missing` | The database has no marker of a known store. | Use the database that belongs to this configuration, or reset a disposable local store. See [store modes](how-to/build/customize-the-starter.md#choose-the-store-mode). If you did not expect that database, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`. |
| `store_mode_mismatch` | The database belongs to another mode or another store, or a demo tool was started for a test store. | Use the database that belongs to this configuration. For a local store, use a separate Compose project name. If you did not expect that database, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`. |
| `starter_other_store_installed` | `./lifecycle up` started one demo on the database of another one. Nothing was changed. | Run `up` with `--configuration` and the installed store that the message names. For a second demo, use a separate application directory, project name and port. If you did not expect that store, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`. |
| `starter_jobs_held` | The store was restored from a backup, and its jobs wait for you. | Read `./lifecycle jobs`, then [release them](how-to/operate/background-jobs.md#release-held-recurring-jobs). |
| `starter_jobs_release_time` | The time in the release command is not the one of the present hold. Nothing was released. | Read `./lifecycle jobs` again and use the command that it shows. |
| `starter_jobs_release_payments_open` | A renewal payment has no final result yet. Nothing was released. | Leave the store running. It asks the provider by itself. Then release again. |
| `starter_jobs_release_differences` | A database that a restore put aside shows that a customer would be charged wrongly, or was erased. Nothing was released. | Correct [each case](how-to/operate/background-jobs.md#release-held-recurring-jobs), then release again. Where nothing else removes the case of a subscription, pause the subscription without an end, or cancel it. |
| `store_live_not_available` | The configuration selects `mode: 'live'`. | Use the configuration of a demo or a test store. |
| `payment_test_key_required` | A store with `mode` mounts a payment adapter or a live payment mode. | Remove the adapter and use the payment simulator. |
| `starter_client_declaration_invalid` | The declared unit or its commands are invalid. | Correct `host.client` in the proof file. In application mode use `vite build` and an optional `vite` development command. |
| `starter_client_scaffold_declaration_failed` | Scaffold copied the client and could not activate the proof declaration. | Keep the client and follow the printed paths and [scaffold recovery steps](how-to/build/own-the-client.md#recover-a-partial-scaffold). Finish fixture proof before removing recovery files. |
| `starter_fixture_banner_unplaceable` | The fixture label or the test store sign could not be inserted into the HTML. | Include an explicit `<body>` in the owned page. |
| `starter_client_dependencies_missing` | The declared client lacks a required root lock entry, installed dependency or tool. | For a missing root lock entry, run `npm install` at the application root and commit the lockfile. To restore installed dependencies, run `npm ci` at the application root in application mode or `npm --prefix owned/client ci` in isolated mode. |
| `starter_client_manifest_invalid` | An application-mode unit has a local npm recipe or install, or the declared client's project is incomplete. | Keep the unit TypeScript project. In application mode remove its npm files and any `node_modules` inside the unit or directly under `owned/`. For an isolated client, supply its complete npm recipe. |
| `starter_client_platform_dependency` | The isolated package or lock names an OpenLup package. | Keep OpenLup packages at the root, regenerate the unit lock and run `npm --prefix owned/client ci`. |
| `starter_client_path_collision`, `starter_storefront_surface_client_mismatch` | A route does not match the declared client routing. | Align prefixes and proof surfaces and keep managed assets reachable. |
| `starter_client_static_root_conflict`, `starter_client_inline_script` | A second root was supplied or the entry has an inline script. | Use the declared root and load scripts from assets. |
| `starter_host_policy_invalid`, `starter_dev_origin_invalid`, `starter_dev_platform_unsupported` | The owned policy or development server failed its startup checks. | Use the permitted asset directives or run the development server and host on separate loopback ports on macOS or Linux. |
| `starter_trusted_proxy_invalid`, `starter_trusted_proxy_conflict` | The trusted proxy is not one IP address, the host has no database, the container has no single default gateway, or the store also exports `requesterKey`. | [Name one proxy address](concepts/starter-ownership.md#behind-a-reverse-proxy), or keep only the store's own `requesterKey`. |
| `starter_proof_database_configuration_count` | A supplied proof database was requested for several configurations. | Select one configuration or let the recipe create isolated databases. |
| `starter_argument_unknown` | A supplied option is unknown, repeated or missing its value. | Use the options shown by the refusal. |
| `starter_proof_database_url_invalid` | The database URL is absent or invalid. | Specify a PostgreSQL login and database in the URL itself and omit startup options. |
| `starter_proof_database_marker_required` | The supplied database lacks the starter demonstration marker. | Mark an empty database in a fresh disposable cluster with `./lifecycle mark-disposable`. |
| `starter_proof_database_marker_unreadable` | The proof could not read the marker. | Check the disposable database connection and login. |
| `starter_proof_database_occupied` | A marking or proof target already contains user relations. | Provision a fresh disposable cluster with an empty database. |
| `starter_proof_database_mark_failed` | The marking command could not read or comment on the database. | Check the connection and use the database owner login. |
| `starter_proof_database_failed` | Installation or startup on the supplied cluster failed. | Check the phase and the cluster's PostgreSQL version, ownership and freshness. |
| `starter_storefront_scenario_unknown` | `--scenario` names an id the installed scenario catalogue does not have. | Name one of the ids it lists, or leave `--scenario` out. |
| `starter_storefront_proof_file_unreadable` | The proof file exists but cannot be read as a file. | Make it a readable regular file. For PostgreSQL proof, you can remove it to use the shipped defaults. |
| `starter_fixture_proof_unreadable` | Fixture startup could not read the owned proof file. | Create or repair the owned proof file described above and rerun the fixture proof. |
| `starter_fixture_minimum_unreachable` | No cart of the configured products reaches the minimum order in any purchase mode. Stores with `purchaseSelectionVersion: 2` or bundles are not checked. | Lower `offer.minUnits` or the subscription minimum, raise `offer.maxUnits`, or permit more products or quantities. Restart the preview. |
| `starter_fixture_proof_routes_required` | The file omits the active configuration, a required surface route or the selection entry for one-time purchases. A store that sells only subscriptions needs the subscription entry instead. | Add the configuration, product, cart and checkout routes, and that entry. Rerun the fixture proof. |
| `starter_fixture_selection_entry_required` | The opened fixture state or scenario needs a missing purchase-mode selection entry, or a subscription that the store does not sell. | Set `routes.selectionEntry` for a mode the store sells and reopen the fixture address, or choose an address for one-time purchases. |
| `storefront_proof_file_invalid` | The proof file is not a JSON object, or does not match format version 1 at the path it names. | Write it as format version 1 and correct that path. |
| `storefront_proof_file_version_unsupported` | The installed parser does not know the file's `formatVersion`. | Install an `@openlup/platform` version that supports it, or write the file as format version 1. |
| `starter_storefront_adapter_unsupported` | The proof file names `adapterModule`. | Remove `adapterModule`. |
| `starter_storefront_proof_configuration_count` | The proof for managed pages alone lists more or fewer than one configuration. | List exactly one configuration id. |
| `starter_storefront_proof_configuration_unknown` | The configuration it names is not one of the store's configurations. | Name one of the ids it lists. |
| `starter_storefront_runner_unisolated` | The installed page handle cannot clear the browser's state between the clean and the control buyer. | Install an `@openlup/platform` release whose `createPageHandle` provides `clearClientState`. |
| `starter_storefront_build_identity_unavailable` | A package or build is missing, or the supplied static root is invalid. | Install the packages, build the client, or pass a readable built client directory. |
| `starter_storefront_outcome_undeclared` | The runner asked for an outcome the sandbox driver does not declare. | Run the scenario with a driver that declares that outcome. |
| `starter_storefront_outcome_control_missing` | No enabled sandbox simulate button for the outcome appeared, or it could not be clicked. | Show one enabled sandbox simulate button with the outcome's marker value while the payment is awaited. |
| `starter_storefront_outcome_control_ambiguous` | Several elements carry the outcome's marker value. | Render one sandbox simulate group at a time. |
| `starter_storefront_late_answer_subject` | The run's buyer does not own exactly one order with one sandbox payment attempt, or the page's purchase record does not name that order with a token. | Settle late only for a buyer with one order and one pending attempt, while the payment-status page holds that order's record. |
| `starter_storefront_late_answer_refused` | The sandbox refused to settle the pending attempt. | Make the attempt the order's active, uncaptured attempt and the order payable, then settle it again. |
| `starter_storefront_run_tag_invalid` | The run tag is not 8 to 64 letters, digits and hyphens. | Start the proof with `./lifecycle proof postgres`, which sets a fresh tag. |
| `starter_storefront_run_manifest_invalid` | The run's manifest is not a list of runs. | Delete the manifest it names and run the proof again. |
| `starter_storefront_verdict_missing` | A scenario and width of this run wrote no verdict. | Read the Playwright output above for the test `storefront proof <scenario> at <width>`. |
| `storefront_verdict_invalid` | A verdict file of this run does not match format version 1. | Write the verdict as format version 1 and correct the path it names. |
| `storefront_verdict_version_unsupported` | The installed parser does not know the verdict's `formatVersion`. | Read it with an `@openlup/platform` version that supports its format. |

## Background jobs and scheduling

| Code | What was observed | First check or fix |
| --- | --- | --- |
| `cron_cadence_quantized` | A sub-minute or non-divisor `cadence_seconds` interval rounded up on minute-aligned HTTP cron ticks. | Account for the quantized effective interval, switch `runnerMode` to `worker`, or align the schedule to cron divisors. |
| `job_constraint_max_gap_exceeded` | Worst-case gap or last-success age exceeded a SQL readiness window (such as 900 s for promotion claim sweep). | Tighten the schedule, reduce queue delay or duration, and rerun `openlup jobs doctor --app <module>`. |
| `job_constraint_host_margin_exceeded` | Configured job timeout or `softBudgetMs` violated the minimum 2 s host margin. | Lower job timeout/budget or raise `hostTimeoutBudgetSeconds` to leave at least 2 s headroom. |
| `job_runtime_identity_unseeded` / `job_runtime_identity_mismatch` | Runtime identity fence is unseeded or belongs to a restored snapshot from another environment. | Keep cron paused until the environment runtime identity is seeded or intentionally repaired. |
| `store_job_double_lease_forbidden` | Both an internal SQL lock (`self_fenced`) and an outer scheduler lease were configured. | Remove the outer `lease` from `self_fenced` jobs; see [Background jobs](how-to/operate/background-jobs.md). |
| `waitingForTerms` with a `count` above 0 | The confirmation of a new subscription waits because its renewal terms do not exist yet. `oldestAt` is the time of the oldest one. | One run later the count should fall. If it does not, the start of a subscription stopped halfway. In the starter, complete it with `./lifecycle repair-activation <order>`. The next run sends the confirmation. |

Run `npx openlup jobs explain <code-or-job-id>` or inspect the [Jobs catalogue](how-to/operate/jobs-catalogue.md) for constraint and linked-policy details.

For all other codes, consult the [refusal-code reference](reference/refusal-codes.md).
