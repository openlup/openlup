#!/usr/bin/env node
// Tool-only Node entry; importing platform engine entries never starts this CLI.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, types } from "node:util";

export { bindSettings } from "./openlup-cli/settings.mjs";

const help = `openlup create <directory> [--release X.Y.Z] [--json]
openlup brief schema [--json]
openlup brief check <file> [--json]
openlup upgrade plan|apply --root DIR --from SNAPSHOT.json --to SNAPSHOT.json --schema-version N [--json]
openlup upgrade impact --from <version> [--to <version>] [--manifest <path>] [--rail <managed|native>] [--exclude-starter] [--include-dormant] [--format <json|markdown>] [--json] [--root DIR]
openlup doctor [--root DIR] [--receipt <path>] [--json]
openlup agents sync [--root DIR] [--check] [--json]
openlup verify [--app ./application-observations.mjs] [--checkout selection.json] [--json]
openlup catalogue schema [--json]
openlup catalogue check --packs ./owned/catalogue.json [--json]
openlup catalogue project --trusted-packs ./owned/catalogue.ts [--json]
openlup settings list|show|preview|diff|apply|explain [--help] [--json] (experimental)
openlup settings mcp [--app <module>] [--configuration <id>] [--database-url <url> | --database-url-file <path>] (experimental, read-only stdio)
openlup settings check --app <module> [--configuration <id> | --all-configurations] [--json] (experimental, offline)
openlup jobs list|show|explain|doctor [--app <module>] [--json] [--help] (experimental, read-only)
openlup recipe list|show|add|scaffold|verify|plan|doctor|mcp [--help] [--json] (experimental)

To build a new store, start with create: npx @openlup/platform create my-store. It downloads the starter store of this release, with shop, checkout, customer panel and operator panel, and installs its packages. Do not assemble the store from the packages.
Brief commands print the JSON Schema for openlup.brief/v1 and validate a store brief offline before creating or updating a store.
Upgrade snapshots use the existing AppVersionSnapshot contract. All unlisted paths are application-owned; upstream-unchanged files preserve local edits. Apply requires an exclusive maintenance window. Rerun identical inputs to resume. No SQL, package installation or hooks run.
Upgrade impact, doctor and agents sync delegate directly to the installed @openlup/core openlup-context tool offline.
Verify loads no app implicitly. --app explicitly trusts and imports application code exporting createVerificationInput(); that module must only assemble observations and read-only probes, must not write stdout, and must close its own resources before returning/report completion. The CLI does not sandbox that module. Only the supplied schema observer is invoked by diagnosis; routes and jobs never run. Supplied storefront verdicts are read, never produced.
Catalogue check reads inert JSON. Catalogue project imports an explicitly trusted module exporting catalogueConformance with the operator’s process permissions and checks an external scratch subject. PASS grants no install, migration, publication or activation authority.
Settings reads the catalogue offline by default. Connected show and preview use --database-url and explicit --app bindings where needed. Preview takes --value <json> or --value - for stdin. Settings JSON uses schemaVersion=1. A completed preview with an invalid policy exits 0, refusals exit 1, invalid syntax/input exits 64, and unavailable operations exit 74. For settings check, a missing app module or factory export exits 74, while a module that throws during loading or binding exits 1 with the cause.
Recipe commands discover, inspect, scaffold, install into owned/adapters/<domain>/<provider>, and offline-verify (manifest parity, recipe-contract isolation, platform SemVer range, and Stages 1-3 Vitest suites) provider recipes. Passing offline Stages 1-3 never claims Stage 4 live account readiness.
Jobs commands read jobs-catalog.json offline by default and inspect a composed store read-only via --app <module> exporting createJobsInput() (doctor exits 2 without --app, 1 when unhealthy).
Exit codes: 0 satisfied/completed, 1 unsatisfied/conflict, 2 unknown, 64 invalid invocation/JSON, 74 unavailable operation. JSON uses formatVersion=1, one object on stdout.
`;
let json = process.argv.slice(2).includes("--json");
let validatingInput = true;
let appStage = 0;
const cliEntrypointUrl = import.meta.url;
const cliEntrypointPath = fileURLToPath(cliEntrypointUrl);

function emit(value, text) {
  process.stdout.write(json ? `${JSON.stringify({ formatVersion: 1, ...value })}\n` : `${text}\n`);
  process.exitCode = value.exitCode;
}

function formatBriefFinding(finding) {
  const { file, row, column, pointer } = finding.location;
  const where = [file, row === null ? "" : `row ${row}`, column === null ? "" : `column ${column}`, pointer].filter(Boolean).join(", ");
  return `${finding.code}${where ? ` (${where})` : ""}\nObserved: ${finding.observed}\nCause: ${finding.cause}\nFix: ${finding.fix}\nRecheck: ${finding.recheck}`;
}

async function runBriefCommand(briefArgs) {
  const briefUsage = "openlup brief schema [--json]\nopenlup brief check <file> [--json]";
  let parsed;
  try {
    parsed = parseArgs({ args: briefArgs, allowPositionals: true, options: { json: { type: "boolean" }, help: { type: "boolean" } } });
  } catch {
    refuse(64, "OPENLUP_E_CLI_INPUT", "brief received an unknown option or an option with a wrong value.", `Run ${briefUsage.replace("\n", " or ")}.`);
    return;
  }
  const { values, positionals } = parsed;
  json = values.json === true;
  if (values.help) {
    emit({ command: "brief", state: "complete", exitCode: 0, help: briefUsage }, briefUsage);
    return;
  }
  if (positionals[0] === "schema") {
    if (positionals.length !== 1) {
      refuse(64, "OPENLUP_E_CLI_INPUT", "brief schema takes no extra positional arguments.", "Run openlup brief schema [--json].");
      return;
    }
    validatingInput = false;
    // eslint-disable-next-line openlup/import-boundaries -- tool entry, not a platform module: it loads the installed package's published entry by name, exactly as an adopter's process would; the module graph forbids this for modules, and the file lives in lifecycle only because src holds module directories only
    const { storeBriefJsonSchema } = await import("@openlup/platform/lifecycle");
    process.stdout.write(`${JSON.stringify(storeBriefJsonSchema, null, json ? undefined : 2)}\n`);
    process.exitCode = 0;
    return;
  }
  if (positionals[0] === "check") {
    if (positionals.length !== 2 || !positionals[1]) {
      refuse(64, "OPENLUP_E_CLI_INPUT", "brief check takes one brief file path.", "Run openlup brief check <file> [--json].");
      return;
    }
    validatingInput = false;
    const file = positionals[1];
    const quoted = /^[\w./@%+,:-]+$/u.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`;
    const recheck = `openlup brief check ${quoted}${json ? " --json" : ""}`;
    // eslint-disable-next-line openlup/import-boundaries -- tool entry, not a platform module: it loads the installed package's published entry by name, exactly as an adopter's process would; the module graph forbids this for modules, and the file lives in lifecycle only because src holds module directories only
    const { checkStoreBrief } = await import("@openlup/platform/lifecycle");
    const report = await checkStoreBrief({ briefPath: resolve(file), recheck });
    if (report.status === "valid") {
      const { store, offer, products, tax } = report.brief;
      emit(
        { command: "brief check", state: "valid", exitCode: 0, ...report },
        `brief check: valid\nStore: ${store.id} (${store.mode})\nProfile: ${offer.profile} (leading: ${offer.leadingMode}, modes: ${offer.permittedPurchaseModes.join(", ")})\nProducts: ${products.length}\nTax: ${tax.mode}`,
      );
      return;
    }
    const lines = [
      "brief check: refused",
      ...report.findings.map(formatBriefFinding),
      ...(report.omittedFindings ? [`${report.omittedFindings} more findings are not shown.`] : []),
    ];
    emit({ command: "brief check", state: "refused", exitCode: 1, ...report }, lines.join("\n\n"));
    return;
  }
  refuse(64, "OPENLUP_E_CLI_INPUT", "Unknown brief subcommand.", `Run ${briefUsage.replace("\n", " or ")}.`);
}

function renderFinding(finding) {
  return `${finding.code}${finding.package ? ` ${finding.package}${finding.module ? `/${finding.module}` : ""} ${finding.subject}` : ""}\nObserved: ${finding.observed}\nCause: ${finding.cause}\nFix: ${finding.fix}\nRecheck: ${finding.recheck}\nDeclared: ${finding.evidence.declared}\nBound: ${finding.evidence.bound}\nChecked: ${finding.evidence.checked}\nUnknown: ${finding.evidence.unknown.join(" ")}`;
}

function refuse(exitCode, code, observed, fix, cause = exitCode === 64 ? "Invalid command or input syntax." : "Snapshot admission, a filesystem operation or trusted application loading failed.") {
  emitRefusal(exitCode, cliFinding(code, observed, cause, fix, "Rerun the same command after repair."));
}

function cliFinding(code, observed, cause, fix, recheck) {
  return { code, observed, cause, fix, recheck, evidence: { declared: "Not established", bound: "Not established", checked: "The command could not complete", unknown: ["Remaining application and filesystem state"] } };
}

function emitRefusal(exitCode, finding, fields = {}) {
  emit({ command: "openlup", state: exitCode === 64 ? "refused" : "failed", exitCode, findings: [finding], ...fields }, `${renderFinding(finding)}\n${help}`);
}

const assemblyDiagnostics = [
  "OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED\n" +
  "Observed: The third argument is missing a starter StoreConfig.\n" +
  "Cause: Native composition needs the selected configuration for its installed-policy checks.\n" +
  "Fix: Pass the selected StoreConfig as argument three and the optional keyring as argument four.\n" +
  "Recheck: Rerun the same readiness check or startup after correcting the call.",
];

function assemblyDiagnostic(error) {
  if (types.isProxy(error) || !types.isNativeError(error)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(error, "message");
  const message = descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  return assemblyDiagnostics.find(diagnostic => diagnostic === message);
}

function readSelection(path, schema) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(65537);
    if (!fstatSync(fd).isFile()) throw new TypeError("checkout_file");
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) return schema.parse(JSON.parse(bytes.subarray(0, size).toString("utf8")));
      size += count;
    }
    throw new TypeError("checkout_size");
  } finally { closeSync(fd); }
}

const cliOptions = {
  checkout: { type: "string" },
  json: { type: "boolean" }, help: { type: "boolean" },
  root: { type: "string" }, from: { type: "string" }, to: { type: "string" },
  "schema-version": { type: "string" }, app: { type: "string" }, packs: { type: "string" }, "trusted-packs": { type: "string" },
};

const coreContextCommands = new Map([
  ["upgrade\0impact", { subcommand: "impact", slice: 2 }],
  ["doctor", { subcommand: "doctor", slice: 1 }],
  ["agents\0sync", { subcommand: "agents-sync", slice: 2 }],
]);

async function main(args) {
  // Identify schema before strict parsing can refuse a misplaced or malformed option.
  const { positionals: [group, command] } = parseArgs({ args, options: cliOptions, strict: false, allowPositionals: true });
  if (group === "catalogue" && command === "schema") {
    const expected = ["catalogue", "schema", "--json"];
    const rejected = args.find((arg, index) => arg !== expected[index]);
    if (rejected !== undefined) {
      const flag = rejected.split("=", 1)[0];
      const syntax = ["--packs", "--trusted-packs", "--app", "--json"].includes(flag) ? `${flag} syntax`
        : rejected.startsWith("-") ? "an unsupported option" : "an extra positional argument";
      emitRefusal(64, cliFinding("OPENLUP_E_CLI_INPUT", `Rejected ${syntax} in the catalogue schema invocation.`,
        "catalogue schema takes only --json.", "Run the command without other flags or arguments.", "openlup catalogue schema --json"),
      { command: "catalogue schema" });
      return;
    }
    validatingInput = false;
    const { runCatalogueSchema } = await import("./catalogueSchema.mjs");
    await runCatalogueSchema(emit);
    return;
  }
  const coreMatch = coreContextCommands.get(args[0] === "doctor" ? "doctor" : `${args[0]}\0${args[1]}`);
  if (coreMatch) {
    validatingInput = false;
    const { runCoreContextSubcommand } = await import("./openlup-cli/coreContext.mjs");
    const exitCode = await runCoreContextSubcommand(coreMatch.subcommand, args.slice(coreMatch.slice), { cliEntrypointUrl, refuse });
    if (exitCode !== undefined) process.exitCode = exitCode;
    return;
  }
  if (args[0] === "create") {
    const { runCreate } = await import("./openlup-cli/create.mjs");
    await runCreate(args.slice(1), { emit, refuse, renderFinding, cliFinding, setJson: value => { json = value; } });
    return;
  }
  if (args[0] === "brief") {
    await runBriefCommand(args.slice(1));
    return;
  }
  if (args[0] === "recipe") {
    validatingInput = false;
    const { runRecipeCommand } = await import("./recipeCli.mjs");
    await runRecipeCommand(args.slice(1), { emit, refuse, renderFinding, setJson: value => { json = value; } });
    return;
  }
  if (args[0] === "settings" || args[0] === "settings-mcp-tool") {
    validatingInput = false;
    const { runSettingsCli } = await import("./openlup-cli/settings.mjs");
    process.exitCode = await runSettingsCli(args, { cliEntrypointPath });
    return;
  }
  if (args[0] === "jobs") {
    validatingInput = false;
    const { runJobsCommand } = await import("./openlup-cli/jobs.mjs");
    process.exitCode = await runJobsCommand(args.slice(1));
    return;
  }
  const { values, positionals } = parseArgs({ args, options: cliOptions, strict: true, allowPositionals: true });
  json = values.json === true;
  if (values.checkout !== undefined && (positionals.length !== 1 || positionals[0] !== "verify" || !values.app)) {
    refuse(64, "OPENLUP_E_CLI_INPUT", "--checkout requires verify and --app.", "Run openlup verify --app <module> --checkout <selection.json>.");
    return;
  }
  const isUpgrade = positionals.length === 2 && positionals[0] === "upgrade" && ["plan", "apply"].includes(positionals[1]);
  if (values["trusted-packs"] !== undefined && (positionals[0] !== "catalogue" || positionals[1] !== "project" || values.packs !== undefined || values.app !== undefined)) {
    const observed = "Trusted pack paths are exclusive to catalogue project.";
    if (isUpgrade) {
      const { refuseUpgradeInput } = await import("./openlup-cli/upgrade.mjs");
      refuseUpgradeInput(observed, "Remove --trusted-packs, which applies only to catalogue commands, and rerun the same upgrade command.", { emitRefusal, cliFinding });
    } else refuse(64, "OPENLUP_E_CLI_INPUT", observed, "Use one documented catalogue input flag.");
  } else if (values.help) {
    emit({ command: "help", state: "complete", exitCode: 0, help }, help.trimEnd());
  } else if (isUpgrade) {
    const { runUpgrade } = await import("./openlup-cli/upgrade.mjs");
    await runUpgrade(positionals[1], values, { emit, emitRefusal, cliFinding, renderFinding });
  } else if (positionals.length === 1 && positionals[0] === "verify" && ![values.packs, values.root, values.from, values.to, values["schema-version"]].some(value => value !== undefined)) {
    if (values.app === "") throw new TypeError("empty_app_path");
    validatingInput = false;
    // eslint-disable-next-line openlup/import-boundaries -- tool entry, not a platform module: it loads the installed package's published entry by name, exactly as an adopter's process would; the module graph forbids this for modules, and the file lives in lifecycle only because src holds module directories only
    const { verifyApp, APP_VERIFICATION_BOUNDARY, checkoutGoalSchema } = await import("@openlup/platform/lifecycle");
    const boundary = `${APP_VERIFICATION_BOUNDARY} Explicit --app imports trusted application code, which must not boot a host or execute effects; this is not a sandbox.`;
    if (values.app === undefined) {
      const finding = { code: "OPENLUP_E_APP_UNKNOWN", observed: "No application observations were loaded.", cause: "The CLI does not discover or start application code implicitly.", fix: "Create an application-owned module exporting createVerificationInput(), returning your existing ReadinessInput (actual selected contributions, binding identities and read-only schema observer); pass its path with --app.", recheck: "openlup verify --app ./application-observations.mjs", evidence: { declared: "Unknown", bound: "Unknown", checked: "Nothing loaded", unknown: ["Application composition and schema"] } };
      emit({
        command: "verify", mode: "local", target: "local", status: "unknown", state: "unknown", notForLive: true,
        profileExclusions: [],
        items: [{ id: "composition:app", kind: "composition", label: "Application observations", supported: true, bound: false, passed: null, code: finding.code, observed: finding.observed, cause: finding.cause, fix: finding.fix, recheck: finding.recheck }],
        proof: { buildDigest: null, configDigest: null, origin: null, mode: null, version: null, time: null, scope: null, matched: false },
        nextAction: { type: "run", code: finding.code, observed: finding.observed, cause: finding.cause, command: finding.recheck, recheck: finding.recheck },
        exitCode: 2, boundary, findings: [finding],
      }, `verify: unknown\n${boundary}\n${renderFinding(finding)}`);
    } else {
      let goal;
      if (values.checkout !== undefined) {
        try { goal = readSelection(values.checkout, checkoutGoalSchema); }
        catch {
          refuse(64, "OPENLUP_E_CLI_INPUT", "The checkout selection could not be read or validated.",
            "Use a JSON file up to 64 KiB with configuration, client, lines and cadenceDays for subscriptions. Check the installed checkout goal schema.");
          return;
        }
      }
      appStage = 1;
      const application = await import(pathToFileURL(resolve(values.app)).href);
      appStage = 2;
      if (typeof application.createVerificationInput !== "function") throw new TypeError("missing_createVerificationInput");
      appStage = 3;
      const input = goal && typeof application.createCheckoutVerificationInput === "function"
        ? await application.createCheckoutVerificationInput(goal)
        : await application.createVerificationInput();
      appStage = 0;
      const report = await verifyApp(input, goal);
      const appArgument = "'" + values.app.replaceAll("'", "'\"'\"'") + "'";
      const selection = goal ? " --checkout '" + values.checkout.replaceAll("'", "'\"'\"'") + "'" : "";
      const recheck = `openlup verify --app ${appArgument}${selection}${json ? " --json" : ""}`;
      const findings = report.findings.map(finding =>
        finding.code === "OPENLUP_E_SET_MISMATCH" && finding.subject === "inventory_incomplete"
          ? { ...finding, code: "OPENLUP_E_APP_UNKNOWN", recheck }
          // Only the store's own command asks the running store about its recurring work.
          : finding.schedule ? finding : { ...finding, recheck });
      const exitCode = report.status === "satisfied" ? 0 : report.status === "unknown" ? 2 : 1;
      const items = report.items.map(item =>
        item.id === "composition:OPENLUP_E_SET_MISMATCH:inventory_incomplete"
          ? { ...item, code: "OPENLUP_E_APP_UNKNOWN", recheck }
          : item);
      const incompleteFinding = report.findings.find(f => f.subject === "inventory_incomplete");
      const nextAction = report.nextAction && incompleteFinding
        && report.nextAction.code === "OPENLUP_E_SET_MISMATCH"
        && report.nextAction.observed === incompleteFinding.observed
        ? { ...report.nextAction, code: "OPENLUP_E_APP_UNKNOWN", command: recheck, recheck }
        : report.nextAction;
      const goalReport = report.storefront?.checkoutGoal;
      const checkout = goalReport && { ...goalReport, ...(goalReport.goal.schemaVersion === 2 ? { recheck } : {}), findings: goalReport.findings.map(row =>
        row.code === "checkout_proof_missing" ? row : { ...row, recheck }) };
      const storefront = checkout ? { ...report.storefront, checkoutGoal: checkout } : report.storefront;
      const checkoutLines = checkout ? [
        `checkout: ${checkout.ok ? "proven" : "incomplete"}`,
        ...(checkout.recheck ? [...checkout.requirements.map(row => `${row.id}: ${row.support}, ${row.configuration}, ${row.proof} (${row.action})`), checkout.recheck] : []),
        ...(checkout.limitations ?? []),
        ...checkout.findings.map(row => `${row.code}${checkout.recheck && row.file ? " (" + row.file + ")" : ""}: ${row.observed}\nCause: ${row.cause}\nFix: ${row.fix}\nRecheck: ${row.recheck}`),
      ] : [];
      const flowLines = storefront?.flows.flatMap(flow => [
        `${flow.id}: supported ${flow.supported.state}, bound ${flow.bound.state}, proven ${flow.proven.state}. ${flow.bound.scope}`,
        ...[...flow.supported.findings, ...flow.bound.findings, ...flow.proven.findings, ...(flow.proven.gaps ?? [])].map(finding =>
          `Observed: ${finding.observed}\nCause: ${finding.cause}\nFix: ${finding.fix}\nRecheck: ${finding.recheck}`),
      ]) ?? [];
      emit({ command: "verify", exitCode, ...report, items, nextAction, storefront, findings, boundary },
        [`verify: ${report.state}`, boundary, ...checkoutLines, ...findings.map(renderFinding), ...(storefront ? [storefront.sellStatus.summary, ...flowLines] : [])].join("\n"));
    }
  } else if (positionals.length === 2 && positionals[0] === "catalogue"
    && (positionals[1] === "check" ? values.packs : positionals[1] === "project" && values["trusted-packs"])
    && ![values.app, values.root, values.from, values.to, values["schema-version"]].some(value => value !== undefined)) {
    validatingInput = false;
    const { runCatalogue } = await import("./catalogueProject.mjs");
    await runCatalogue(positionals.join(" "), args, values.packs ?? values["trusted-packs"], json, { emit, refuse, renderFinding });
  } else {
    refuse(64, "OPENLUP_E_CLI_INPUT", "Command or required options do not match the public syntax.", "To build a new store, run openlup create <directory>. For other commands, use openlup --help and explicit input paths.");
  }
}

const isDirectExecution = process.argv[1] !== undefined && (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(cliEntrypointPath);
  } catch {
    return resolve(process.argv[1]) === cliEntrypointPath;
  }
})();

if (isDirectExecution) {
try { await main(process.argv.slice(2)); } catch (error) {
  // Never print raw application errors, configured values, connection strings or file contents.
  if (appStage === 1) {
    refuse(74, "OPENLUP_E_CLI_FAILURE", "The --app module could not be loaded; raw application errors are withheld.", "Check that the --app path exists, resolves its imports and evaluates without top-level errors.", "Importing the trusted --app module failed before createVerificationInput() could be checked.");
  } else if (appStage === 2) {
    refuse(74, "OPENLUP_E_CLI_FAILURE", "The loaded --app module does not export a createVerificationInput() function.", "Export a createVerificationInput() function returning ReadinessInput from the --app module.", "The trusted --app module loaded, but createVerificationInput was absent or not a function.");
  } else if (appStage === 3) {
    const diagnostic = assemblyDiagnostic(error);
    const observed = "createVerificationInput() failed while assembling observations";
    const cause = "Executing createVerificationInput() in the trusted --app module failed before readiness evaluation.";
    refuse(74, "OPENLUP_E_CLI_FAILURE", diagnostic ? observed + "." : observed + "; raw application errors are withheld.",
      "Ensure createVerificationInput() assembles read-only ReadinessInput observations and closes its own resources without throwing.",
      diagnostic ? cause + "\n" + diagnostic : cause);
  } else {
    const invalid = validatingInput && (error instanceof SyntaxError || error instanceof TypeError || (typeof error?.code === "string" && error.code.startsWith("ERR_PARSE_ARGS")));
    refuse(invalid ? 64 : 74, invalid ? "OPENLUP_E_CLI_INPUT" : "OPENLUP_E_CLI_FAILURE", "The operation could not complete; raw input and application errors are withheld.", "Check the command, readable JSON snapshots and schema ordinal, the catalogue JSON, or the trusted --app module and its documented export. After a partial upgrade, rerun the identical snapshots under exclusive access.");
  }
}
}
