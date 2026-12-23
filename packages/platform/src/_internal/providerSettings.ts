interface ProviderSettingProblem {
  readonly setting: string;
  readonly observed: "missing" | "malformed";
  readonly cause: string;
  readonly fix: string;
}

const recheck = "Correct the settings of every process that mounts this provider, then start it again.";

/** One refusal for all settings of a module. It never carries a value, a part of one or its length. */
class ProviderSettingsError extends Error {
  readonly code = "provider_settings_invalid";
  readonly recheck = recheck;
  constructor(readonly problems: readonly ProviderSettingProblem[]) {
    super(["provider_settings_invalid", ...problems.map(problem =>
      `Observed: ${problem.setting} is ${problem.observed}.\nCause: ${problem.cause}\nFix: ${problem.fix}`), `Recheck: ${recheck}`].join("\n"));
    this.name = "ProviderSettingsError";
  }
}

/** Reads the named settings and throws once with every problem. A setting with `optional` may be absent, but not empty. */
export function readProviderSettings<Name extends string>(
  settings: Readonly<Record<string, string | undefined>>,
  rules: Readonly<Record<Name, { valid(value: string): boolean; cause: string; fix: string; optional?: boolean }>>,
): Readonly<Record<Name, string>> {
  const problems: ProviderSettingProblem[] = [];
  const values = {} as Record<Name, string>;
  for (const setting of Object.keys(rules) as Name[]) {
    const { valid, cause, fix, optional } = rules[setting];
    const value = settings[setting] ?? "";
    if (settings[setting] === undefined && optional) continue;
    if (value === "" || typeof value !== "string" || !valid(value)) problems.push({ setting, observed: value === "" ? "missing" : "malformed", cause, fix });
    values[setting] = value;
  }
  if (problems.length > 0) throw new ProviderSettingsError(problems);
  return values;
}
