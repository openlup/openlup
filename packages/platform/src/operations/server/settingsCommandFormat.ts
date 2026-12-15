import type { z } from "zod";
import type { CheckDocument } from "./settingsAppCheck.js";
import type { catalogueWithAppSettings } from "./settingsCatalog.js";
import type { AllConfigurationsCheckDocument, ApplyDocument, DiffDocument } from "./settingsCommandSupport.js";
import type { explainSetting, listSettings, previewSetting, showSetting } from "./settingsRead.js";

type PreviewDocument = { schemaVersion: 1 };

export type SettingsCommandResult = Awaited<ReturnType<typeof previewSetting<PreviewDocument>>>
  | ReturnType<typeof listSettings>
  | Awaited<ReturnType<typeof showSetting>>
  | ReturnType<typeof explainSetting>
  | DiffDocument
  | ApplyDocument
  | z.infer<ReturnType<typeof catalogueWithAppSettings>["appShowResult"]>;

const help = `openlup settings (experimental) list [--goal <text>] | show <key> | preview <key> --value <json-or-> | diff [<key>] | apply [<key>] | explain <refusal-code-or-key> | check --app <module> [--configuration <id> | --all-configurations]
openlup settings mcp [--app <module>] [--configuration <id>] [--database-url <url> | --database-url-file <path>]
Use --json for a versioned settings document. Diff or preview before any apply.
Pass --value - to read one JSON value from stdin or --value=-1 for a negative number.
For connected commands, pass --database-url <url> or --database-url-file <path>.
Use --app <module> for app-owned read, diff, check, or apply bindings.
Exit codes: 0 completed (including in-sync diff or invalid-policy preview), 1 refused or drift/invalid, 2 unreported file member in check, 64 invalid syntax or input, 74 operation unavailable.

Examples:
  npm --silent run settings -- list --goal "renewal stock protection horizon"
  npm --silent run settings -- show inventory_renewal_protection --json
  npm --silent run settings -- preview inventory_renewal_protection --value '{"revision":"store-1","renewalProtectionDays":21}' --database-url <read-capable-url> --sku <sku> --json
  npm --silent run settings -- diff --app <module> --database-url <read-capable-url> --json
  npm --silent run settings -- apply inventory_renewal_protection --value '{"revision":"store-2","renewalProtectionDays":21}' --database-url <owner-url> --dry-run --json
  npm --silent run settings -- explain commerce_setting_unknown
  npm --silent run settings -- check --app <module> --all-configurations --json`;

const listHelp = `openlup settings (experimental) list [--goal <text>] [--app <module>] [--configuration <id>] [--json]
Search platform and declared application settings by goal words, or omit --goal to list everything.
Exit codes: 0 completed, 1 refused, 64 invalid syntax or input, 74 operation unavailable.

Examples:
  npm --silent run settings -- list --goal "renewal stock protection horizon"
  npm --silent run settings -- list --app <module> --json`;

const showHelp = `openlup settings (experimental) show <key> [--app <module>] [--configuration <id>] [--database-url <read-capable-url> | --database-url-file <path>] [--json]
Read one setting by key: owner, rules, default behavior, and current observation (offline, file, or connected database).
Exit codes: 0 completed, 1 refused, 64 invalid syntax or input, 74 operation unavailable.

Examples:
  npm --silent run settings -- show inventory_renewal_protection --json
  npm --silent run settings -- show inventory_renewal_protection --database-url <read-capable-url> --json`;

const previewHelp = `openlup settings (experimental) preview <key> --value <json-or-> (--database-url <read-capable-url> | --database-url-file <path>) [--app <module>] [--configuration <id>] [--sku <sku>]... [--as-of <UTC-ISO-instant>] [--json]
Preview the effect of a proposed value without writing anything.
Pass --value - to read one JSON value from stdin or --value=-1 for a negative number.
Exit codes: 0 completed (including invalid-policy preview), 1 refused, 64 invalid syntax or input, 74 operation unavailable.

Example:
  npm --silent run settings -- preview inventory_renewal_protection --value '{"revision":"store-1","renewalProtectionDays":21}' --database-url <read-capable-url> --sku <sku> --json`;

const diffHelp = `openlup settings (experimental) diff [<key>] --app <module> [--configuration <id>] (--database-url <read-capable-url> | --database-url-file <path>) [--json]
Read-only comparison of application installed policy values against a connected database, with rail capability probing.
Exit codes: 0 in sync, 1 drift or invalid input, 64 invalid syntax or configuration, 74 unavailable.`;

const applyHelp = `openlup settings (experimental) apply [<key>] (--value <json-or-> | --app <module> [--configuration <id>]) (--database-url <owner-url> | --database-url-file <path> | --export-sql --rail <native|managed>) [--dry-run] [--expected-revision <rev>] [--expected-digest <sha256|absent>] [--json]
Apply installed policy values in READ COMMITTED with rail capability and revision guards (CLI-only; MCP remains read-only).
Exit codes: 0 applied or SQL exported, 1 refused or validation failed, 64 invalid syntax or input, 74 unavailable.`;

const explainHelp = `openlup settings (experimental) explain <refusal-code-or-key> [--app <module>] [--configuration <id>] [--json]
Explain a refusal code returned by another command, or the offline behavior of a setting key.
Exit codes: 0 completed, 1 refused, 64 invalid syntax or input, 74 operation unavailable.

Examples:
  npm --silent run settings -- explain commerce_setting_unknown
  npm --silent run settings -- explain checkout_recovery_reminders --json`;

export const mcpHelp = `openlup settings (experimental) mcp [--app <module>] [--configuration <id>] [--database-url <read-capable-url> | --database-url-file <path>]
Run the read-only JSON-RPC stdio MCP server exposing settings_list, settings_show, settings_explain, settings_check, and settings_preview.
Exit codes: 0 completed, 64 invalid syntax or configuration, 74 app module or factory not found.`;

const checkHelp = `openlup settings check --app <module> [--configuration <id> | --all-configurations] [--json] (experimental, offline)
Check reported file values against available setting schemas and run the application's optional startup validation.
Exit codes: 0 checked, 1 invalid, 2 no file member, 64 invalid syntax or configuration, 74 app module or factory not found.`;

const helpByCommand: Record<string, string> = {
  list: listHelp,
  show: showHelp,
  preview: previewHelp,
  diff: diffHelp,
  apply: applyHelp,
  explain: explainHelp,
  mcp: mcpHelp,
  check: checkHelp,
};

export function settingsHelpText(command?: string): string {
  return (command && Object.hasOwn(helpByCommand, command) ? helpByCommand[command] : undefined) ?? help;
}

export function formatConfigurationHint(configuration: string | undefined, ids: readonly string[]): string {
  const id = configuration ?? "";
  return `Unknown configuration ${id.includes("://") ? "ID" : JSON.stringify(id)}. Use one of these IDs: ${ids.join(", ")}.`;
}

export function formatSettingsText(
  result: SettingsCommandResult,
  host?: { formatPreview?(result: PreviewDocument): string },
): string {
  if ("refusal" in result || "explanation" in result) {
    const { code, rule, hint, remediation } = "refusal" in result ? result.refusal : result.explanation;
    return [code, rule, hint, remediation.action, remediation.command].filter(line => line !== undefined).join("\n");
  }
  if ("entries" in result) {
    const lines: string[] = [];
    if (result.appBindingWarning) {
      lines.push(`Warning: application settings unavailable — ${result.appBindingWarning}`);
    }
    if (result.entries.length) {
      if (result.partialMatch) {
        lines.push("Partial matches (not all goal words matched):");
      }
      lines.push(...result.entries.map(({ key, kind, runtime, goal, change }) => [
        `${key} (${kind}, ${runtime.level})`, `  ${goal}`,
        ...((kind === "cap" || kind === "invariant") && "reason" in runtime ? [`  ${runtime.reason}`] : []),
        `  Change: ${Object.values(change).join(" ")}`,
      ].join("\n")));
    } else {
      lines.push("No settings matched the goal.\nTry fewer or different words, or run list without --goal.");
    }
    return lines.join("\n");
  }
  if ("rows" in result && "summary" in result) return formatDiffText(result);
  if ("results" in result && "mode" in result) return formatApplyText(result);
  if (!("setting" in result)) return host?.formatPreview?.(result) ?? JSON.stringify(result, null, 2);
  const { setting, observation } = result;
  return [setting.key + " — " + setting.goal, `Owner: ${setting.domain}`,
    `Kind: ${setting.kind} (${setting.runtime.level})`,
    ...("reason" in setting.runtime ? [setting.runtime.reason] : []),
    ...("effect" in setting ? [
      `Default: ${setting.fallback === null ? "none (see behavior below)" : JSON.stringify(setting.fallback)}`,
      `Basis: ${setting.defaultBasis.kind}${setting.defaultBasis.kind === "reference-code" ? " (matches the reference deployment’s code)" : ""}`,
      setting.whyThisDefault, ...(setting.absentMeans ? [setting.absentMeans.description] : []),
      `Schema: ${JSON.stringify(setting.schema)}`, `Effect: ${setting.effect.appliesTo}`,
      `Frozen on: ${setting.effect.frozenOn.join(" ") || "No records named"}`,
    ] : []),
    `Change: ${Object.values(setting.change).join(" ")}`, `Observation: ${JSON.stringify(observation)}`].join("\n");
}

export function formatCheckText({ appValidation, configuration, rows, state }: CheckDocument): string {
  return [
    `Settings check (${configuration ?? "configuration unreported"}): ${state}`,
    appValidation.state === "failed" && appValidation.phase === "load"
      ? `Application configuration rejected while loading — ${appValidation.message}`
      : `App startup validation: ${appValidation.state}${appValidation.state === "failed" ? ` — ${appValidation.message}` : ""}`,
    ...("hint" in appValidation && appValidation.hint ? [appValidation.hint] : []),
    "Catalogue checks cover reported JSON values with an executable schema.",
    ...rows.flatMap(row => {
      const file = row.file;
      const source = file.state === "not-reported" ? undefined : file.location;
      return [
        `${row.key}: file ${file.state}, schema ${row.validation.state}${row.validation.state === "invalid"
          ? ` at ${row.validation.paths.map((path, index) => {
            const label = row.key === "tax.coverage" ? "/" + path.join("/") : path.join(".") || "<value>";
            const message = row.validation.state === "invalid" ? row.validation.messages?.[index] : undefined;
            return message ? `${label}: ${message}` : label;
          }).join(", ")}` : ""}`,
        ...(source ? [`  ${source.file} · ${source.symbol}`] : []),
        ...(file.state === "present" ? [`  Value: ${JSON.stringify(file.value)}`] : file.state === "unreportable" ? [`  ${file.message}`] : []),
        `  Effect: ${row.effect} Change: ${row.takesEffect}`,
        ...(row.store ? [`  Store: not checked. ${row.note}`] : []),
      ];
    }),
  ].join("\n");
}

export function formatAllConfigurationsCheckText({ state, configurations }: AllConfigurationsCheckDocument): string {
  return [
    `Settings check (--all-configurations, ${configurations.length} configuration(s)): ${state}`,
    ...configurations.flatMap(doc => ["", formatCheckText(doc)]),
  ].join("\n");
}

export function formatDiffText({ configuration, state, summary, rows }: DiffDocument): string {
  return [
    `Settings diff (${configuration ?? "configuration unreported"}): ${state} (in-sync=${summary.inSync}, drift=${summary.drift}, store-only=${summary.storeOnly}, default=${summary.default}, rail-unsupported=${summary.railUnsupported}, unavailable=${summary.unavailable})`,
    ...rows.map(row => {
      const storeLabel = row.store.state === "override"
        ? `override${row.store.revision ? ` (${row.store.revision})` : ""}`
        : row.store.state === "rail-unsupported"
          ? `rail-unsupported (${row.store.missingRequirements.join(", ")})`
          : row.store.state === "unavailable"
            ? `unavailable (${row.store.message})`
            : row.store.state;
      return `${row.key}: ${row.status} [rail=${row.rail}, file=${row.file.state}, store=${storeLabel}]`;
    }),
  ].join("\n");
}

export function formatApplyText(result: ApplyDocument): string {
  if (result.mode === "export-sql" && result.sql !== undefined) return result.sql.trimEnd();
  return [
    `Settings apply (${result.mode}, rail=${result.rail}${result.configuration ? `, configuration=${result.configuration}` : ""}): ${result.results.length} setting(s)`,
    ...result.results.map(item => `${item.key}: ${item.action}${item.revision ? ` (${item.revision})` : ""}`),
  ].join("\n");
}
