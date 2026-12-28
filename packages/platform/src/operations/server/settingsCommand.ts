import { parseArgs } from "node:util";
import { type z, type ZodType } from "zod";
import type { SettingDescriptor, SettingRefusal } from "../contracts/settings.js";
import { catalogueWithAppSettings, listCatalogueSettings, loadSettingsCatalogue, moneyLimitsOwnerReaderKey, moneyLimitsSettingKey, moneyLimitsUnbound, moneyLimitsUnavailable } from "./settingsCatalog.js";
import {
  appFileValue, appUnavailable, checkApp, checkDocument, checkErrorMessage, declaredSettings, errorMessage, loadAppBindings,
  reportedFileValue, validateFileValue, type AppSetting, type CheckDocument, type FileBinding,
} from "./settingsAppCheck.js";
import {
  formatAllConfigurationsCheckText, formatApplyText, formatCheckText, formatConfigurationHint, formatDiffText,
  formatSettingsText, mcpHelp, settingsHelpText, type SettingsCommandResult,
} from "./settingsCommandFormat.js";
import {
  admitDatabaseUrl, allConfigurationsCheckResultSchema, applyResultSchema, bindSettingsPasswordDescriptor,
  diffResultSchema, refuseCoverageRead, refuseMoneyLimitsRead, type AllConfigurationsCheckDocument,
  type AppValidation, type ApplyDocument, type DiffDocument,
} from "./settingsCommandSupport.js";
import {
  explainSetting, invalidSettingsCommand, listSettings, previewSetting, refuseSettingsPreview, showSetting,
  type SettingPreviewer, type SettingReader,
} from "./settingsRead.js";

type PreviewDocument = { schemaVersion: 1 };
type ValueDescriptor = Extract<SettingDescriptor, { effect: unknown }>;
type Location = Extract<ValueDescriptor["change"], { file: string }>;
/** @experimental A file value reported by an application settings binding. */
export type SettingsFileEntry = { value: unknown; location?: Location; descriptor?: never } | {
  value: unknown;
  location: Location;
  descriptor: Pick<ValueDescriptor, "domain" | "goal" | "effect">
    & Partial<Pick<ValueDescriptor, "rules" | "examples" | "fallback" | "defaultBasis" | "whyThisDefault">>
    & { schema?: ZodType };
};
/** @experimental Host-bound writer callback invoked by CLI settings apply for host-scoped CAS keys. */
export type SettingWriter = (input: {
  value: unknown;
  expectedRevision?: string | null;
}) => Promise<
  | { action: "updated" | "unchanged"; revision?: string | null }
  | { refusal: string; path?: readonly string[]; hint?: string }
>;
/** @experimental Build an application-owned SettingsFileEntry without nested descriptor boilerplate. */
export function defineAppSetting(input: {
  value: unknown;
  file: string;
  symbol: string;
  domain: string;
  goal: string;
  appliesTo: string;
  frozenOn?: readonly string[];
  impact?: ValueDescriptor["effect"]["impact"];
  schema?: ZodType;
  examples?: ValueDescriptor["examples"];
  rules?: ValueDescriptor["rules"];
  fallback?: unknown;
  defaultBasis?: ValueDescriptor["defaultBasis"];
  whyThisDefault?: string;
}): SettingsFileEntry {
  return {
    value: input.value,
    location: { file: input.file, symbol: input.symbol },
    descriptor: {
      domain: input.domain,
      goal: input.goal,
      effect: {
        appliesTo: input.appliesTo,
        frozenOn: input.frozenOn ?? [],
        impact: input.impact ?? "operations",
      },
      ...(input.schema !== undefined ? { schema: input.schema } : {}),
      ...(input.examples !== undefined ? { examples: input.examples } : {}),
      ...(input.rules !== undefined ? { rules: input.rules } : {}),
      ...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
      ...(input.defaultBasis !== undefined ? { defaultBasis: input.defaultBasis } : {}),
      ...(input.whyThisDefault !== undefined ? { whyThisDefault: input.whyThisDefault } : {}),
    },
  };
}

/** @experimental Declaratively bind installed catalog settings from a value/location map, skipping undefined values and collecting optional readers and writers. */
export function bindInstalledSettings(
  items: Readonly<Record<string, { value: unknown; file?: string; symbol?: string; reader?: SettingReader; writer?: SettingWriter } | undefined>>,
  defaults?: { file?: string },
): { entries: Record<string, SettingsFileEntry>; readers: Record<string, SettingReader>; writers: Record<string, SettingWriter> } {
  const entries: Record<string, SettingsFileEntry> = {};
  const readers: Record<string, SettingReader> = {};
  const writers: Record<string, SettingWriter> = {};
  for (const [key, item] of Object.entries(items)) {
    if (!item) continue;
    if (item.value !== undefined) {
      const file = item.file ?? defaults?.file;
      const symbol = item.symbol ?? key;
      entries[key] = file !== undefined
        ? { value: item.value, location: { file, symbol } }
        : { value: item.value };
    }
    if (item.reader) readers[key] = item.reader;
    if (item.writer) writers[key] = item.writer;
  }
  return { entries, readers, writers };
}

/** @experimental Bindings supplied by an explicitly loaded settings app. */
export type SettingsAppBindings = {
  readers?: Readonly<Record<string, SettingReader>>;
  writers?: Readonly<Record<string, SettingWriter>>;
  previewers?: Readonly<Record<string, SettingPreviewer<PreviewDocument>>>;
  stockSourceKey?: string;
  policyAuthority?: "repo" | "database";
  file?: {
    configuration: string;
    entries: Readonly<Record<string, SettingsFileEntry>>;
    validate?: () => void | Promise<void>;
  };
} | { configurationIds: readonly string[] };

type SettingsDatabase = {
  host: string; port: number; user: string; password: string | (() => string); database: string;
  ssl: false | { rejectUnauthorized: true; host: string };
};
type SettingsHost = {
  bind(input: { database?: SettingsDatabase; app?: string; configuration?: string }): Promise<SettingsAppBindings & { close?(): Promise<void> }>;
  loadCheck?(input: { app: string; configuration?: string }): Promise<SettingsAppBindings | undefined>;
  readDatabaseUrlFile?(path: string): Promise<string>;
  diff?(input: {
    database: SettingsDatabase;
    app: string;
    configuration?: string;
    key?: string;
    file?: FileBinding;
    appInvalid?: boolean;
  }): Promise<DiffDocument | { refusal: SettingRefusal }>;
  apply?(input: {
    database?: SettingsDatabase;
    app?: string;
    configuration?: string;
    dryRun: boolean;
    exportSql?: { rail: "native" | "managed" };
    expectedRevision?: string;
    expectedDigest?: string;
    targets: readonly { key: string; value: unknown }[];
  }): Promise<ApplyDocument | { refusal: SettingRefusal }>;
  formatPreview?(result: PreviewDocument): string;
  previewResultSchema?: ZodType;
  runTool?(argv: readonly string[], stdin: string): Promise<{ exit: number; stdout: string }>;
};
type SettingsIo = { write(text: string): void; warn?(text: string): void; readStdin(): Promise<string>; input?: AsyncIterable<Buffer> };

const missingAppHint = "Check the --app path and the createSettingsBindings export.";
const operationalControlKey = "communications.nativeDeliveryControls";
const pricePolicyKey = "pricing.subscriptionPricePolicy";
const hostCasKeys = new Set(["commerce.money_limits.v2", "tax.coverage"]);

function policyAuthorityApplyRefusal(authority: unknown): { refusal: SettingRefusal } | undefined {
  if (authority === undefined || authority === "database") return undefined;
  if (authority === "repo") {
    return catalogueRefusal("commerce_setting_apply_unsupported", {
      path: ["policyAuthority"],
      rule: "Direct database settings apply is refused while policyAuthority is 'repo' (repository configuration owns policy).",
      hint: "Observed: application uses policyAuthority: 'repo'. Cause: direct database settings apply is refused while repository configuration owns policy. Fix: edit your application configuration (or set policyAuthority: 'database' explicitly if database-managed settings are intended) and re-run installation.",
      remediation: {
        retry: false,
        action: "Edit your application configuration and re-run installation (or switch policyAuthority to 'database'), then re-run openlup settings diff / apply.",
        command: "npm --silent run settings -- diff --app <module> --database-url <read-capable-url> --json",
      },
    });
  }
  return catalogueRefusal("commerce_setting_apply_unsupported", {
    path: ["policyAuthority"],
    rule: "Application settings binding policyAuthority must be 'repo', 'database', or omitted.",
    hint: `Observed: application binding returned unsupported policyAuthority ${JSON.stringify(authority)}. Cause: live database settings apply refuses unrecognized policyAuthority values fail-closed. Fix: return 'repo', 'database', or omit policyAuthority from createSettingsBindings().`,
    remediation: {
      retry: false,
      action: "Correct policyAuthority in your application settings binding to 'repo' or 'database' (or omit it), then re-run openlup settings apply.",
      command: "npm --silent run settings -- check --app <module> --json",
    },
  });
}

function catalogueRefusal(code: string, detail?: Partial<Pick<SettingRefusal, "path" | "rule" | "hint" | "remediation">>): { refusal: SettingRefusal } {
  const base = loadSettingsCatalogue().byCode.get(code)!;
  return { refusal: detail ? { ...base, ...detail } : base };
}

function staticApplyRefusal(key: string, exportSql: boolean): { refusal: SettingRefusal } | undefined {
  const entry = loadSettingsCatalogue().entries.find(item => item.key === key);
  if (!entry) return catalogueRefusal("commerce_setting_unknown");
  if (entry.key === operationalControlKey) return catalogueRefusal("operational_control_forbidden");
  if (entry.kind !== "installed" || entry.key === pricePolicyKey) {
    return catalogueRefusal("commerce_setting_apply_unsupported", {
      hint: `${entry.key} (${entry.kind}) cannot be written through settings apply. Inspect its documented change mechanism with settings show.`,
    });
  }
  if (exportSql && hostCasKeys.has(entry.key)) {
    return catalogueRefusal("commerce_setting_apply_unsupported", {
      hint: `${entry.key} requires live host-scoped CAS execution; --export-sql is not supported for host-scoped CAS keys.`,
    });
  }
  return undefined;
}

/** @experimental Run the settings CLI without owning process I/O or application bindings. */
export async function runSettingsCommand(argv: readonly string[], io: SettingsIo, host?: SettingsHost): Promise<number> {
  let json = argv.includes("--json");
  const emit = (result: SettingsCommandResult, code = "refusal" in result ? 1 : 0) => {
    io.write((json ? JSON.stringify("schemaVersion" in result ? result : { schemaVersion: 1, ...result }) : formatSettingsText(result, host)) + "\n");
    return code;
  };
  let preview = false;
  const invalid = (field?: string, hint?: string) => {
    const result = preview ? refuseSettingsPreview("commerce_setting_preview_input_invalid") : invalidSettingsCommand();
    return emit(field && hint ? { ...result, refusal: { ...result.refusal, path: [field], hint } } : result, 64);
  };
  if (argv[0] === "mcp") {
    if (argv.includes("--help")) {
      io.write((json ? JSON.stringify({ schemaVersion: 1, help: mcpHelp }) : mcpHelp) + "\n");
      return 0;
    }
    if (argv.some(arg => /^--database-password-fd(?:=|$)/u.test(arg))) return invalid();
    // Hosts must route process output away from the protocol stream they pass as io.write.
    // Hosts must supply a strict preview result schema, since the output gate accepts what that schema admits.
    if (!io.input || !host?.previewResultSchema) return invalid();
    // Load the loop after CLI initialization. Tools call this command for the ordinary settings operations.
    const { runSettingsMcp, settingsMcpContext } = await import("./settingsMcp.js");
    const { context, hint } = settingsMcpContext(argv.slice(1));
    if (!context) {
      io.warn?.(hint + "\n");
      return 64;
    }
    if (context["database-url-file"] !== undefined) {
      if (!host.readDatabaseUrlFile) {
        io.warn?.("Settings database URL file reader is unavailable.\n");
        return 74;
      }
      let raw: string;
      try { raw = await host.readDatabaseUrlFile(context["database-url-file"]); }
      catch {
        io.warn?.("Could not read --database-url-file.\n");
        return 64;
      }
      const admitted = admitDatabaseUrl(raw, ["database-url-file"]);
      if ("hint" in admitted) {
        io.warn?.(`${admitted.hint}\n`);
        return 64;
      }
    }
    if (context.app && host.loadCheck) {
      const loaded = await loadAppBindings(host, context.app, context.configuration);
      if (loaded.status === "missing" || loaded.status === "failed") {
        const failure = loaded.status === "failed" ? errorMessage(loaded.error, "") || missingAppHint : missingAppHint;
        io.warn?.(`Settings app: ${failure}\n`);
        return 74;
      }
      if (loaded.status === "unknown-configuration") {
        io.warn?.(`${formatConfigurationHint(context.configuration, loaded.configurationIds)}\n`);
        return 64;
      }
    }
    await runSettingsMcp(io.input, line => io.write(line), context, host, host.previewResultSchema);
    return 0;
  }
  const parser = {
    args: [...argv], allowPositionals: true, tokens: true as const,
    options: {
      goal: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
      value: { type: "string", multiple: true }, "database-url": { type: "string" },
      "database-url-file": { type: "string" }, "database-password-fd": { type: "string", multiple: true },
      app: { type: "string" }, sku: { type: "string", multiple: true }, configuration: { type: "string" },
      "as-of": { type: "string" }, "all-configurations": { type: "boolean" }, "dry-run": { type: "boolean" },
      "export-sql": { type: "boolean" }, rail: { type: "string" }, "expected-revision": { type: "string" },
      "expected-digest": { type: "string" },
    },
  } as const;
  let parsed;
  try {
    parsed = parseArgs(parser);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_"))) throw error;
    preview = parseArgs({ ...parser, strict: false }).positionals[0] === "preview";
    const [, flag, option] = /^[^']*'(-{1,2}([^']+?))(?: <[^'>]+>)?'/u.exec(error.message) ?? [];
    const helpTopic = preview ? "preview help" : "settings help";
    const hint = error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" ? `Supply a value for ${flag} as shown in ${helpTopic}.`
      : error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? `Unknown option ${flag}. See ${helpTopic}.` : undefined;
    return invalid(option, hint);
  }
  const { values, positionals: [command, key, ...extra] } = parsed;
  json = values.json === true;
  if (values.help) {
    const usage = settingsHelpText(command);
    io.write((json ? JSON.stringify({ schemaVersion: 1, help: usage }) : usage) + "\n");
    return 0;
  }
  preview = command === "preview";
  const databaseUrl = values["database-url"];
  const databaseUrlFile = values["database-url-file"];
  if (databaseUrl !== undefined && databaseUrlFile !== undefined) {
    return invalid("database-url-file", "Pass --database-url or --database-url-file, not both.");
  }
  const passwordFd = values["database-password-fd"];
  if (passwordFd && (passwordFd.length !== 1 || passwordFd[0] !== "3" || !["show", "preview", "diff", "apply"].includes(command ?? "")))
    return invalid("database-password-fd", "Use descriptor 3 only with connected show, preview, diff, or apply.");
  const invalidConfiguration = (ids: readonly string[]) => ({ refusal: { ...invalidSettingsCommand().refusal,
    path: ["configuration"], hint: formatConfigurationHint(values.configuration, ids) } });

  if (command !== "apply") {
    const applyFlag = (["dry-run", "export-sql", "rail", "expected-revision", "expected-digest"] as const).find(flag => values[flag] !== undefined);
    if (applyFlag) return invalid(applyFlag, `Use --${applyFlag} only with settings apply.`);
  }
  if (command !== "check" && values["all-configurations"] !== undefined) {
    return invalid("all-configurations", "Use --all-configurations only with settings check.");
  }

  if (command === "check") {
    if (values["database-url"] !== undefined) return invalid("database-url", "Settings check is offline. Use settings preview with --database-url for connected effects.");
    if (databaseUrlFile !== undefined) return invalid("database-url-file", "Settings check is offline. Pass --app <module> only.");
    if (!values.app) return invalid("app", "Pass --app <module> that exports createSettingsBindings.");
    if (key !== undefined) return invalid("key", "Settings check reports all catalogue keys. Omit the key.");
    if (values["all-configurations"] && values.configuration !== undefined) {
      return invalid("configuration", "Pass either --configuration <id> or --all-configurations, not both.");
    }
    const unsupported = (["goal", "value", "sku", "as-of"] as const).find(flag => values[flag] !== undefined);
    if (unsupported) return invalid(unsupported, `Omit --${unsupported} when running settings check.`);
    const checkOne = async (configuration?: string) => {
      const loaded = await loadAppBindings(host, values.app!, configuration);
      if (loaded.status === "failed") {
        return { kind: "doc" as const, doc: await checkDocument(undefined, { state: "failed", phase: "load", message: checkErrorMessage(loaded.error) }) };
      }
      if (loaded.status === "missing") return { kind: "missing" as const };
      if (loaded.status === "unknown-configuration") return { kind: "unknown" as const, configurationIds: loaded.configurationIds };
      const admitted = declaredSettings(loaded.bindings.file, io.warn);
      if ("refusal" in admitted) return { kind: "refusal" as const, result: admitted };
      return { kind: "doc" as const, doc: await checkDocument(loaded.bindings.file, await checkApp(loaded.bindings.file), admitted.declarations) };
    };
    if (values["all-configurations"]) {
      const probe = await loadAppBindings(host, values.app, "\0openlup-discover-configurations");
      if (probe.status === "missing") {
        return emit(catalogueRefusal("commerce_setting_read_unavailable", {
          path: ["app"], rule: "The settings app must supply a binding factory.",
          hint: missingAppHint,
          remediation: { retry: true, action: "Fix the module path or export and rerun.", command: "openlup settings check --help" },
        }), 74);
      }
      const docs: CheckDocument[] = [];
      if (probe.status === "failed") {
        docs.push(await checkDocument(undefined, { state: "failed", phase: "load", message: checkErrorMessage(probe.error) }));
      } else if (probe.status === "loaded") {
        const admitted = declaredSettings(probe.bindings.file, io.warn);
        if ("refusal" in admitted) return emit(admitted, 64);
        docs.push(await checkDocument(probe.bindings.file, await checkApp(probe.bindings.file), admitted.declarations));
      } else {
        if (!probe.configurationIds.length) return emit(invalidConfiguration(probe.configurationIds), 64);
        for (const id of probe.configurationIds) {
          const single = await checkOne(id);
          if (single.kind === "missing") {
            return emit(catalogueRefusal("commerce_setting_read_unavailable", {
              path: ["app"], rule: "The settings app must supply a binding factory.", hint: missingAppHint,
              remediation: { retry: true, action: "Fix the module path or export and rerun.", command: "openlup settings check --help" },
            }), 74);
          }
          if (single.kind === "unknown") return emit(invalidConfiguration(single.configurationIds), 64);
          if (single.kind === "refusal") return emit(single.result, 64);
          docs.push(single.doc);
        }
      }
      const state = docs.some(doc => doc.state === "invalid") ? "invalid"
        : docs.some(doc => doc.state === "unknown") ? "unknown" : "checked";
      const allResult: AllConfigurationsCheckDocument = allConfigurationsCheckResultSchema.parse({
        schemaVersion: 1, state, configurations: docs,
      });
      io.write((json ? JSON.stringify(allResult) : formatAllConfigurationsCheckText(allResult)) + "\n");
      return state === "checked" ? 0 : state === "invalid" ? 1 : 2;
    }
    const single = await checkOne(values.configuration);
    if (single.kind === "missing") {
      return emit(catalogueRefusal("commerce_setting_read_unavailable", {
        path: ["app"], rule: "The settings app must supply a binding factory.",
        hint: missingAppHint,
        remediation: { retry: true, action: "Fix the module path or export and rerun.", command: "openlup settings check --help" },
      }), 74);
    }
    if (single.kind === "unknown") return emit(invalidConfiguration(single.configurationIds), 64);
    if (single.kind === "refusal") return emit(single.result, 64);
    io.write((json ? JSON.stringify(single.doc) : formatCheckText(single.doc)) + "\n");
    return single.doc.state === "checked" ? 0 : single.doc.state === "invalid" ? 1 : 2;
  }

  let effectiveDatabaseUrl = databaseUrl;
  let databasePath: string[] = ["database-url"];
  if (databaseUrlFile !== undefined) {
    databasePath = ["database-url-file"];
    if (!databaseUrlFile) return invalid("database-url-file", "Pass a readable private file containing one postgresql:// URL.");
    if (!host?.readDatabaseUrlFile) {
      return emit(catalogueRefusal("commerce_setting_read_unavailable", {
        path: ["database-url-file"], hint: "Use --database-url or run via the settings CLI.",
      }), 74);
    }
    try { effectiveDatabaseUrl = await host.readDatabaseUrlFile(databaseUrlFile); }
    catch {
      return invalid("database-url-file", "Pass a readable regular file (at most 8 KiB) containing one canonical postgres:// or postgresql:// URL.");
    }
  }
  if (values.goal !== undefined && command !== "list") return invalid("goal", "Use --goal with list.");
  const admission = effectiveDatabaseUrl === undefined ? undefined : admitDatabaseUrl(effectiveDatabaseUrl, databasePath);
  const invalidDatabase = admission && "hint" in admission ? admission : undefined;
  const database = admission && "host" in admission ? admission : undefined;
  if (preview && effectiveDatabaseUrl === "" && invalidDatabase) return invalid(databasePath[0], invalidDatabase.hint);
  if (preview && !key) return invalid("key", "Pass the setting key and one proposed JSON value with --value.");
  if (preview && extra.length) return invalid("proposed", "Pass one proposed JSON value with --value.");

  const hasDbOption = databaseUrl !== undefined || databaseUrlFile !== undefined;
  const allowsDbOption = ["show", "preview", "diff", "apply"].includes(command ?? "");
  if (command === "diff") {
    if (!values.app) return invalid("app", "Pass --app <module> that exports createSettingsBindings.");
    if (!hasDbOption) return invalid("database-url", "Pass --database-url <read-capable-url> or --database-url-file <path>.");
  }

  if (extra.length
    || (command === "list" && key !== undefined)
    || ((command === "explain" || command === "show") && !key)
    || (hasDbOption && !allowsDbOption)
    || (!preview && command !== "apply" && (values.value !== undefined || values.sku || (values.configuration !== undefined && !values.app) || values["as-of"] !== undefined))
    || values.app === "") return invalid();
  if (!preview && invalidDatabase) return invalid(databasePath[0], invalidDatabase.hint);
  if (!["list", "explain", "show", "preview", "diff", "apply"].includes(command ?? "")) return invalid();

  if (passwordFd) {
    const hint = "Supply one UTF-8 password line through the pipe on descriptor 3 with a passwordless TCP database URL.";
    if (!database || (databaseUrl !== undefined && parsed.tokens.filter(token => token.kind === "option" && token.name === "database-url").length !== 1)
      || typeof database.password !== "function" || /^[^:]+:\/\/[^@/]*:/u.test(effectiveDatabaseUrl!))
      return invalid("database-password-fd", hint);
    try { database.password = await bindSettingsPasswordDescriptor(3); }
    catch { return invalid("database-password-fd", hint); }
  }

  if (command === "diff") {
    if (key !== undefined) {
      const entry = loadSettingsCatalogue().entries.find(item => item.key === key);
      if (!entry) return emit(catalogueRefusal("commerce_setting_unknown"), 1);
      if (entry.kind !== "installed") {
        return invalid("key", `${key} is kind '${entry.kind}'; settings diff inspects installed database settings.`);
      }
    }
    const loaded = await loadAppBindings(host, values.app!, values.configuration);
    if (loaded.status === "missing") return emit(appUnavailable(["app"], missingAppHint, "openlup settings diff --help"), 74);
    if (loaded.status === "failed") return emit(appUnavailable(["app"], checkErrorMessage(loaded.error), "openlup settings diff --help"), 1);
    if (loaded.status === "unknown-configuration") return emit(invalidConfiguration(loaded.configurationIds), 64);
    const admitted = declaredSettings(loaded.bindings.file, io.warn);
    if ("refusal" in admitted) return emit(admitted, 64);
    const file = loaded.bindings.file;
    const appValidation = await checkApp(file);
    let appInvalid = appValidation.state === "failed";
    if (!appInvalid && file) {
      const installedEntries = loadSettingsCatalogue().entries.filter(item => item.kind === "installed" && (!key || item.key === key));
      for (const entry of installedEntries) {
        const fv = reportedFileValue(Object.hasOwn(file.entries, entry.key) ? file.entries[entry.key] : undefined);
        const validation = await validateFileValue(entry.key, fv, "schema" in entry ? entry.schema ?? null : null);
        if (fv.state === "unreportable" || validation.state === "invalid") {
          appInvalid = true;
          break;
        }
      }
    }
    if (!host?.diff || !database) {
      return emit(catalogueRefusal("commerce_setting_read_unavailable", { hint: "Diff host binding is unavailable." }), 74);
    }
    try {
      const result = await host.diff({
        database, app: values.app!, configuration: values.configuration, key, file, appInvalid,
      });
      if ("refusal" in result) return emit(result, result.refusal.code === "commerce_setting_read_unavailable" ? 74 : 1);
      const checked = diffResultSchema.parse(result);
      return emit(checked, checked.state === "in-sync" ? 0 : checked.state === "unavailable" ? 74 : 1);
    } catch {
      return emit(catalogueRefusal("commerce_setting_read_unavailable", {
        hint: "Check the read-capable database connection and that --app exports createSettingsBindings.",
      }), 74);
    }
  }

  if (command === "apply") {
    const exportSql = values["export-sql"] === true;
    const dryRun = values["dry-run"] === true;
    if (values.sku !== undefined || values["as-of"] !== undefined) return invalid();
    if (values.rail !== undefined && !exportSql) return invalid("rail", "Use --rail <native|managed> with --export-sql.");
    const expectedDigest = values["expected-digest"];
    if (expectedDigest !== undefined && expectedDigest !== "absent" && expectedDigest !== "null" && !/^[0-9a-f]{64}$/u.test(expectedDigest)) {
      return invalid("expected-digest", "Pass --expected-digest <64-hex-sha256|absent>.");
    }
    if (exportSql) {
      if (hasDbOption || passwordFd) return invalid("export-sql", "Omit --database-url, --database-url-file, and --database-password-fd with --export-sql.");
      if (dryRun) return invalid("dry-run", "Omit --dry-run when using --export-sql.");
      if (values["expected-revision"] !== undefined) return invalid("expected-revision", "Omit --expected-revision when using --export-sql.");
      if (expectedDigest !== undefined && expectedDigest !== "absent" && expectedDigest !== "null") {
        return invalid("expected-digest", "Pass --expected-digest absent with --export-sql, or run against a live --database-url for 64-hex digest CAS.");
      }
      if (values.rail !== "native" && values.rail !== "managed") {
        return invalid("rail", "Pass --rail native or --rail managed with --export-sql.");
      }
    } else if (!database) {
      return invalid("database-url", "Pass --database-url <owner-url>, --database-url-file <path>, or --export-sql --rail <native|managed>.");
    }
    if (values.configuration !== undefined && !values.app) return invalid("configuration", "Pass --app <module> with --configuration.");
    if (values.value !== undefined && !key) return invalid("key", "Pass <key> together with --value.");
    if (values["expected-revision"] !== undefined && !key) return invalid("expected-revision", "Pass a single <key> when specifying --expected-revision.");
    if (expectedDigest !== undefined && !key) return invalid("expected-digest", "Pass a single <key> when specifying --expected-digest.");
    if (expectedDigest !== undefined && values["expected-revision"] !== undefined) {
      return invalid("expected-digest", "Pass either --expected-digest or --expected-revision, not both.");
    }
    if (values.value === undefined && !values.app) {
      return invalid("app", "Pass <key> with --value <json-or->, or pass --app <module> to apply reported file entries.");
    }
    if ((values.value?.length ?? 0) > 1) return invalid("value", "Pass --value at most once.");

    const targets: { key: string; value: unknown }[] = [];
    let configurationName = values.configuration;
    if (values.value !== undefined && key) {
      const blocked = staticApplyRefusal(key, exportSql);
      if (blocked) return emit(blocked);
      let proposed: unknown;
      try { proposed = JSON.parse(values.value[0] === "-" ? await io.readStdin() : values.value[0]!); }
      catch (error) {
        return invalid(error instanceof SyntaxError ? "proposed" : "value", "Pass a valid JSON value with --value.");
      }
      const entry = loadSettingsCatalogue().entries.find(item => item.key === key)!;
      const fv = reportedFileValue({ value: proposed });
      if (fv.state !== "present") return invalid("proposed", "Pass a finite JSON value with --value.");
      const schemaValidation = await validateFileValue(key, fv, "schema" in entry ? entry.schema ?? null : null);
      if (schemaValidation.state === "invalid") {
        const ruleCode = "rules" in entry && entry.rules[0]?.code;
        if (ruleCode && loadSettingsCatalogue().byCode.has(ruleCode)) {
          return emit(catalogueRefusal(ruleCode, { hint: schemaValidation.messages?.[0] ?? `Check the schema and examples for ${key}.` }), 1);
        }
        return emit(catalogueRefusal("commerce_setting_apply_unsupported", {
          path: schemaValidation.paths[0] ?? ["value"],
          hint: schemaValidation.messages?.[0] ?? `Rejected value for ${key}.`,
        }), 1);
      }
      targets.push({ key, value: fv.value });
      if (!exportSql && values.app && host?.loadCheck) {
        const loaded = await loadAppBindings(host, values.app, values.configuration);
        if (loaded.status === "missing") return emit(catalogueRefusal("commerce_setting_apply_unavailable", { path: ["app"], hint: missingAppHint }), 74);
        if (loaded.status === "failed") return emit(catalogueRefusal("commerce_setting_apply_unavailable", { path: ["app"], hint: checkErrorMessage(loaded.error) }), 1);
        if (loaded.status === "unknown-configuration") return emit(invalidConfiguration(loaded.configurationIds), 64);
        const authorityRefusal = policyAuthorityApplyRefusal(loaded.bindings.policyAuthority);
        if (authorityRefusal) return emit(authorityRefusal, 1);
      }
    } else {
      if (key) {
        const blocked = staticApplyRefusal(key, exportSql);
        if (blocked) return emit(blocked);
      }
      const loaded = await loadAppBindings(host, values.app!, values.configuration);
      if (loaded.status === "missing") return emit(catalogueRefusal("commerce_setting_apply_unavailable", { path: ["app"], hint: missingAppHint }), 74);
      if (loaded.status === "failed") return emit(catalogueRefusal("commerce_setting_apply_unavailable", { path: ["app"], hint: checkErrorMessage(loaded.error) }), 1);
      if (loaded.status === "unknown-configuration") return emit(invalidConfiguration(loaded.configurationIds), 64);
      if (!exportSql) {
        const authorityRefusal = policyAuthorityApplyRefusal(loaded.bindings.policyAuthority);
        if (authorityRefusal) return emit(authorityRefusal, 1);
      }
      const admitted = declaredSettings(loaded.bindings.file, io.warn);
      if ("refusal" in admitted) return emit(admitted, 64);
      const file = loaded.bindings.file;
      if (!file) {
        return emit(catalogueRefusal("commerce_setting_apply_unsupported", { path: ["app"], hint: "Application binding returned no file entries." }), 1);
      }
      configurationName = file.configuration;
      const appCheck = await checkApp(file);
      if (appCheck.state === "failed") {
        return emit(catalogueRefusal("commerce_setting_apply_unavailable", { path: ["app"], hint: appCheck.message }), 1);
      }
      const catalogueEntries = loadSettingsCatalogue().entries;
      const keysToApply = key
        ? [key]
        : Object.keys(file.entries).filter(entryKey => {
          const desc = catalogueEntries.find(item => item.key === entryKey);
          return desc?.kind === "installed" && file.entries[entryKey]?.value !== undefined;
        });
      if (!keysToApply.length) {
        return emit(catalogueRefusal("commerce_setting_apply_unsupported", {
          path: ["file", "entries"],
          hint: "The application reported no installed policy values to apply.",
        }), 1);
      }
      for (const targetKey of keysToApply) {
        const blocked = staticApplyRefusal(targetKey, exportSql);
        if (blocked) return emit(blocked);
        const rawEntry = Object.hasOwn(file.entries, targetKey) ? file.entries[targetKey] : undefined;
        const fv = reportedFileValue(rawEntry);
        if (fv.state !== "present") {
          return emit(catalogueRefusal("commerce_setting_apply_unsupported", {
            path: ["file", "entries", targetKey],
            hint: fv.state === "unreportable" ? fv.message : `${targetKey} has no reported file value in the selected configuration.`,
          }), 1);
        }
        const desc = catalogueEntries.find(item => item.key === targetKey)!;
        const schemaValidation = await validateFileValue(targetKey, fv, "schema" in desc ? desc.schema ?? null : null);
        if (schemaValidation.state === "invalid") {
          const ruleCode = "rules" in desc && desc.rules[0]?.code;
          if (ruleCode && loadSettingsCatalogue().byCode.has(ruleCode)) {
            return emit(catalogueRefusal(ruleCode, { hint: `${targetKey}: ${schemaValidation.messages?.[0] ?? "Schema validation failed."}` }), 1);
          }
          return emit(catalogueRefusal("commerce_setting_apply_unsupported", {
            path: ["file", "entries", targetKey],
            hint: `${targetKey}: ${schemaValidation.messages?.[0] ?? "Schema validation failed."}`,
          }), 1);
        }
        targets.push({ key: targetKey, value: fv.value });
      }
    }

    if (!host?.apply) {
      return emit(catalogueRefusal("commerce_setting_apply_unavailable", { hint: "Settings apply host binding is unavailable." }), 74);
    }
    try {
      const result = await host.apply({
        database,
        app: values.app,
        configuration: configurationName,
        dryRun,
        exportSql: exportSql ? { rail: values.rail as "native" | "managed" } : undefined,
        expectedRevision: values["expected-revision"],
        expectedDigest,
        targets,
      });
      if ("refusal" in result) return emit(result, result.refusal.code === "commerce_setting_apply_unavailable" ? 74 : 1);
      return emit(applyResultSchema.parse(result), 0);
    } catch {
      return emit(catalogueRefusal("commerce_setting_apply_unavailable", {
        hint: "Check write privileges, database connectivity, and application bindings, then retry settings apply.",
      }), 74);
    }
  }

  const listInput = { goal: values.goal };
  const offline = command === "list" ? listSettings(listInput)
    : command === "explain" ? explainSetting(key!)
    : command === "show" ? await showSetting({ key }) : undefined;
  if (offline && (command !== "show" || !hasDbOption || "refusal" in offline
    || !("setting" in offline) || offline.setting.kind !== "installed")) {
    const exit = command === "list" && "refusal" in offline ? 64 : undefined;
    const packaged = command !== "list" && !("refusal" in offline);
    if (!values.app || exit !== undefined || (values.configuration === undefined && (!host?.loadCheck || packaged))) {
      return emit(offline, exit);
    }
    const loadFailure = (hint: string, status: number) => {
      if (command === "list") {
        io.warn?.(`Settings app: ${hint}\n`);
        return emit("entries" in offline ? { ...offline, appBindingWarning: hint } : offline, exit);
      }
      return emit(appUnavailable(["app"], hint, `openlup settings ${command} <key> --app <module>`), status);
    };
    const loaded = await loadAppBindings(host, values.app, values.configuration);
    if (loaded.status === "failed") return loadFailure(errorMessage(loaded.error), 1);
    if (loaded.status === "missing") return loadFailure(missingAppHint, 74);
    if (values.configuration !== undefined && loaded.status === "unknown-configuration") {
      return emit(invalidConfiguration(loaded.configurationIds), 64);
    }
    if (packaged) return emit(offline, exit);
    const file = loaded.status === "loaded" ? loaded.bindings.file : undefined;
    const admitted = declaredSettings(file, command === "list" ? io.warn : undefined);
    if ("refusal" in admitted) return emit(admitted, 64);
    const declarations = admitted.declarations;
    if (command === "list") {
      return emit(declarations.size ? listCatalogueSettings(listInput,
        catalogueWithAppSettings([...declarations.values()].map(({ setting }) => setting))) : offline);
    }
    const declaration = declarations.get(key!);
    if (!file || !declaration) return emit(offline);
    let observation: z.infer<ReturnType<typeof catalogueWithAppSettings>["appShowResult"]>["observation"] = { state: "offline" };
    if (command === "show") {
      const reported = appFileValue(declaration.entry);
      if (reported.state === "unreportable") {
        const { location } = declaration.entry;
        return emit(appUnavailable(["file", "entries", key!, "value"], `Could not read ${key} at ${location.file}.`,
          "openlup settings show <key> --app <module>"), 74);
      }
      if (reported.state === "present") observation = { state: "file", configuration: file.configuration, value: reported.value };
    }
    const { appShowResult } = catalogueWithAppSettings([declaration.setting]);
    const result = { schemaVersion: 1 as const, setting: declaration.setting, observation };
    // Validate the envelope without replacing the application's original JSON value.
    appShowResult.parse(result);
    return emit(result);
  }

  let proposed: unknown;
  if (preview) {
    const [value, ...extraValues] = values.value ?? [];
    if (value === undefined) return invalid("proposed", "Pass the proposed JSON with --value.");
    if (extraValues.length) return invalid("value", "Pass --value exactly once.");
    try { proposed = JSON.parse(value === "-" ? await io.readStdin() : value); }
    catch (error) {
      return emit(refuseSettingsPreview("commerce_setting_preview_json_invalid"), error instanceof SyntaxError ? 64 : 74);
    }
  }
  const input = { key, proposed, skus: values.sku, asOf: values["as-of"] };
  const unavailable = (detail?: string | Partial<Pick<SettingRefusal, "path" | "rule" | "hint" | "remediation">>) => {
    const refusal = loadSettingsCatalogue().byCode.get("commerce_setting_read_unavailable")!;
    return {
      refusal: typeof detail === "string" ? { ...refusal, hint: detail } : detail ? { ...refusal, ...detail } : refusal,
    };
  };
  const needsApp = (field = "app") => refuseSettingsPreview("commerce_setting_preview_connection_required", {
    path: [field], hint: "Pass --app <module> for the shop's stock source and configuration.",
  });
  const appUnsupported = async (): Promise<[SettingsCommandResult, number?] | undefined> => {
    if (!key || !values.app || !host?.loadCheck || loadSettingsCatalogue().entries.some(entry => entry.key === key)) {
      return undefined;
    }
    const loaded = await loadAppBindings(host, values.app, values.configuration);
    if (loaded.status === "loaded") {
      const admitted = declaredSettings(loaded.bindings.file);
      if ("declarations" in admitted && admitted.declarations.has(key)) {
        return [refuseSettingsPreview("commerce_setting_preview_unsupported", {
          path: ["key"],
          hint: `${key} is an application setting without a preview. Read it with settings show ${key} and validate an edit with settings check.`,
        })];
      }
    }
    return undefined;
  };
  async function dispatch(): Promise<[SettingsCommandResult, number?]> {
    const resolveConfiguration = preview && values.configuration !== undefined;
    if (preview && !resolveConfiguration && !invalidDatabase) {
      const offline = await previewSetting(input);
      if (offline.refusal.code === "commerce_setting_unknown") {
        return (await appUnsupported()) ?? [offline];
      }
      if (!hasDbOption || offline.refusal.code !== "commerce_setting_preview_connection_required") {
        return [offline, offline.refusal.code === "commerce_setting_preview_input_invalid" ? 64 : undefined];
      }
    }
    if (resolveConfiguration && !values.app) return [needsApp("configuration")];
    if (preview && database && !host) return [needsApp(), 74];
    // An explicit configuration can be resolved without a pool, including before a URL refusal.
    const bindings = (database || resolveConfiguration)
      ? await host?.bind({ database, app: values.app, configuration: values.configuration }) : undefined;
    try {
      if (bindings && "configurationIds" in bindings) {
        if (!preview) return [invalidConfiguration(bindings.configurationIds), 64];
        return [refuseSettingsPreview("commerce_setting_preview_configuration_unknown", {
          path: ["configuration"], hint: formatConfigurationHint(values.configuration, bindings.configurationIds),
        }), 64];
      }
      if (preview) {
        if (invalidDatabase) return [refuseSettingsPreview("commerce_setting_preview_input_invalid", invalidDatabase), 64];
        const result = await previewSetting(input, database ? bindings?.previewers : undefined);
        if ("refusal" in result) {
          if (result.refusal.code === "commerce_setting_preview_input_invalid") return [result, 64];
          if (result.refusal.code === "commerce_setting_preview_unexpected") return [result, 74];
          if (result.refusal.code === "commerce_setting_unknown") return (await appUnsupported()) ?? [result];
          if (hasDbOption && !values.app && result.refusal.code === "commerce_setting_preview_connection_required") return [needsApp()];
        }
        return [result];
      }
      const readers = bindings?.readers;
      const limitsShow = key === moneyLimitsSettingKey;
      const readerKey = limitsShow ? moneyLimitsOwnerReaderKey : key!;
      if (!readers || !Object.hasOwn(readers, readerKey) || typeof readers[readerKey] !== "function") {
        if (limitsShow) return [refuseMoneyLimitsRead(undefined, true), 74];
        if (key === "tax.coverage") return [refuseCoverageRead(undefined), 74];
        return [unavailable(host && !values.app ? {
          rule: "A connected read requires an application settings reader for this key.",
          hint: "Pass --app <module> that supplies a reader for this setting.",
          remediation: {
            retry: true,
            action: "Pass --app <module> with a reader for this key, or omit --database-url for offline discovery.",
            command: "npm --silent run settings -- show <key> --json",
          },
        } : {
          rule: "No connected reader is registered for this setting key.",
          hint: "No connected reader exists for this key. Omit --database-url for offline discovery.",
          remediation: {
            retry: false,
            action: "Omit --database-url to inspect this setting offline.",
            command: "npm --silent run settings -- show <key> --json",
          },
        })];
      }
      const result = await showSetting({ key }, limitsShow ? { [moneyLimitsSettingKey]: readers[readerKey]! } : readers);
      const failed = "refusal" in result && ["commerce_setting_read_unavailable", moneyLimitsUnbound, moneyLimitsUnavailable].includes(result.refusal.code);
      return [result, failed ? 74 : undefined];
    } finally { await bindings?.close?.(); }
  }
  let outcome: [SettingsCommandResult, number?];
  try { outcome = await dispatch(); }
  catch (error) {
    if (!preview && key === moneyLimitsSettingKey) return emit(refuseMoneyLimitsRead(error), 74);
    if (!preview && key === "tax.coverage") return emit(refuseCoverageRead(error), 74);
    const hint = error instanceof Error && error.message === "NODE_PG_FORCE_NATIVE"
      ? "Unset NODE_PG_FORCE_NATIVE for this command to use the JavaScript PostgreSQL client, then retry."
      : "Check the read-capable database connection and that --app exports createSettingsBindings.";
    outcome = [preview ? refuseSettingsPreview("commerce_setting_preview_unexpected", { path: [], hint }) : unavailable(hint), 74];
  }
  return emit(...outcome);
}
