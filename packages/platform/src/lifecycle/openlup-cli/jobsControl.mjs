import { promises as fs } from "node:fs";
import { resolve } from "node:path";

const VALID_TRIGGER_KINDS = new Set(["worker", "scheduler", "operator"]);
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_DURATION_MS = 1000;

export const JOBS_CONTROL_EXPLANATIONS = [
  ["OPENLUP_E_JOB_APPROVAL_DIGEST_MISMATCH", {
    code: "OPENLUP_E_JOB_APPROVAL_DIGEST_MISMATCH",
    severity: "error",
    summary: "Supplied --approve-digest does not match the canonical SHA-256 digest of the proposed patch.",
    cause: "The patch flags, JSON payload, or --approve-digest argument changed after `openlup jobs diff` was run.",
    fix: "Re-run `openlup jobs diff` with the exact intended flags and pass the emitted approvalDigest verbatim to `--approve-digest`.",
    recheck: "Run `openlup jobs diff <job> --app <module> --database-url <url> ... --json` and retry apply.",
  }],
  ["OPENLUP_E_JOB_CRITICAL_FORCE_REQUIRED", {
    code: "OPENLUP_E_JOB_CRITICAL_FORCE_REQUIRED",
    severity: "error",
    summary: "Disabling or pausing a critical job requires explicit `--force-critical` acknowledgement.",
    cause: "The target job is marked critical (for example outbox-dispatch, subscription-renewal, or promotion-claim-sweep), so stopping or pausing it can block store revenue or catalog readiness.",
    fix: "Confirm impact first, then pass `--force-critical` if an emergency stop or pause is intentionally authorized.",
    recheck: "Re-run `openlup jobs apply` with `--force-critical` after verifying blast radius.",
  }],
  ["OPENLUP_E_JOB_CODE_LOCKED", {
    code: "OPENLUP_E_JOB_CODE_LOCKED",
    severity: "error",
    summary: "The target job is locked (`codeLocked`) and refuses runtime configuration or pause mutations.",
    cause: "Either the store composition declares `editability: \"codeLocked\"` or `platform_job_controls.code_locked` is true; `--force-critical` does not bypass `codeLocked`.",
    fix: "Modify the job definition in application code and deploy normally instead of mutating runtime controls.",
    recheck: "Run `openlup jobs show <job> --app <module> --json` to inspect its `editability` boundary.",
  }],
  ["OPENLUP_E_JOB_REVISION_CONFLICT", {
    code: "OPENLUP_E_JOB_REVISION_CONFLICT",
    severity: "error",
    summary: "CAS revision conflict: database `config_revision` changed since `--expected-head` was inspected.",
    cause: "Another change incremented `platform_job_controls.config_revision` concurrently before this apply acquired the row lock.",
    fix: "Check whether your own attempt already succeeded using `openlup jobs receipt`, or re-run `openlup jobs diff` for the latest revision and new approval digest.",
    recheck: "Run `openlup jobs receipt <job> --key <idempotency-key>` or `openlup jobs diff <job> --app <module>`.",
  }],
  ["OPENLUP_E_JOB_IDEMPOTENCY_CONFLICT", {
    code: "OPENLUP_E_JOB_IDEMPOTENCY_CONFLICT",
    severity: "error",
    summary: "The `--idempotency-key` was already recorded for this job with a different patch digest.",
    cause: "Reusing the same idempotency key for two different configuration patches is forbidden.",
    fix: "Inspect the prior receipt with `openlup jobs receipt` or supply a fresh unique `--idempotency-key` for the new patch.",
    recheck: "Run `openlup jobs receipt <job> --key <idempotency-key> --database-url <url> --json`.",
  }],
  ["OPENLUP_E_JOB_CONTROL_NOT_FOUND", {
    code: "OPENLUP_E_JOB_CONTROL_NOT_FOUND",
    severity: "error",
    summary: "No `platform_job_controls` row exists in PostgreSQL for the resolved `instanceKey`.",
    cause: "The job has never registered or claimed a control row on this database yet.",
    fix: "Ensure the job control row is seeded/claimed first, then re-run `openlup jobs diff`.",
    recheck: "Run `openlup jobs diff <job> --app <module> --database-url <url> --json`.",
  }],
  ["OPENLUP_E_JOB_RECEIPT_NOT_FOUND", {
    code: "OPENLUP_E_JOB_RECEIPT_NOT_FOUND",
    severity: "error",
    summary: "No `platform_job_config_receipts` record matched `(instanceKey, idempotencyKey)`.",
    cause: "The write either did not commit or used a different `instanceKey` / `idempotencyKey`.",
    fix: "Inspect current state with `openlup jobs diff` before retrying or choosing a fresh key.",
    recheck: "Run `openlup jobs diff <job> --app <module> --database-url <url> --json`.",
  }],
  ["OPENLUP_E_JOB_V4_REQUIRED", {
    code: "OPENLUP_E_JOB_V4_REQUIRED",
    severity: "error",
    summary: "The target database does not yet expose the versioned `v4` job-control RPCs.",
    cause: "The `20261207140017_job_ledger_v4_controls_receipts.sql` (or managed `20261207140018`) migration has not been applied.",
    fix: "Apply pending platform migrations before running `openlup jobs diff|apply|receipt`.",
    recheck: "Verify `platform_control_set_job_config` exists in PostgreSQL and retry.",
  }],
];

function peerMissing(cause) {
  if (cause instanceof Error && "code" in cause
    && (cause.code === "ERR_MODULE_NOT_FOUND" || cause.code === "MODULE_NOT_FOUND")
    && /^Cannot find (?:package|module) ['"]pg['"]/.test(cause.message)) {
    throw new Error("OPENLUP_E_PEER_MISSING: pg is required by the OpenLup jobs CLI; install it alongside @openlup/platform", { cause });
  }
  throw cause;
}

async function createPool(databaseUrl) {
  const { Pool, Client } = await import("pg").catch(peerMissing);
  if (typeof Client.prototype.getStartupConf !== "function") throw new Error("NODE_PG_FORCE_NATIVE");
  const pool = new Pool({ connectionString: databaseUrl });
  pool.on("error", () => {});
  return pool;
}

function validatePostgresUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\u0000]/u.test(trimmed)) {
    throw new Error("invalid_database_url");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("invalid_database_url");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("invalid_database_url");
  }
  return trimmed;
}

async function readDatabaseUrlFile(filePath) {
  if (!filePath || !filePath.trim()) throw new Error("invalid_database_url_file");
  const resolved = resolve(filePath);
  const stat = await fs.lstat(resolved);
  if (!stat.isFile() || stat.size > 8192) throw new Error("invalid_database_url_file");
  const raw = await fs.readFile(resolved, "utf8");
  const stripped = raw.replace(/\r?\n$/u, "");
  if (!stripped.length || stripped !== stripped.trim() || /[\r\n\u0000]/u.test(stripped)) {
    throw new Error("invalid_database_url_file");
  }
  return validatePostgresUrl(stripped);
}

function sanitizeJsonObject(value, flag) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${flag} must be a plain JSON object.`);
  }
  if (Object.hasOwn(value, "__proto__")) {
    throw new TypeError(`${flag} must not specify __proto__.`);
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      throw new TypeError(`${flag} contains forbidden property "${k}".`);
    }
    clean[k] = v;
  }
  return clean;
}

async function readStdin() {
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function parseJsonInput(raw, flag) {
  const text = raw === "-" ? await readStdin() : raw;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError(`Invalid JSON passed to ${flag}.`);
  }
  return sanitizeJsonObject(parsed, flag);
}

function parseDurationMs(raw, flag) {
  if (typeof raw !== "string" || !/^[1-9][0-9]*[smhd]$/u.test(raw.trim())) {
    throw new TypeError(`${flag} must be a positive duration such as 30s, 15m, 2h, or 1d.`);
  }
  const trimmed = raw.trim();
  const unit = trimmed.at(-1);
  const amount = Number(trimmed.slice(0, -1));
  const multiplier = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms) || ms < MIN_DURATION_MS || ms > MAX_DURATION_MS) {
    throw new TypeError(`${flag} duration must be between 1s and 30d.`);
  }
  return ms;
}

function hasNullByte(value) {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(hasNullByte);
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k.includes("\u0000") || hasNullByte(v));
  return false;
}

function quoteShellArg(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function quoteSqlString(text) {
  if (typeof text !== "string" || text.includes("\u0000")) throw new Error("nul_byte_unsupported");
  return `'${text.replaceAll("'", "''")}'`;
}

function cliInputFailure(helpers, json, command, observed, fix) {
  const finding = helpers.makeFinding("OPENLUP_E_CLI_INPUT", observed, "Invalid CLI option or argument combination.", fix, "openlup jobs --help");
  return helpers.emitResult(json, { command, state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
}

function explainedFailure(helpers, json, command, code, observed, extra = {}) {
  const info = helpers.diagnosticExplanations.get(code);
  const finding = helpers.makeFinding(code, observed, info?.cause ?? observed, info?.fix ?? "Run `openlup jobs --help`.", info?.recheck ?? "openlup jobs --help");
  return helpers.emitResult(json, { command, state: "failed", exitCode: 1, ...extra, findings: [finding] }, `${finding.code}: ${finding.observed}\nFix: ${finding.fix}`);
}

async function resolveConnectionOptions(values, helpers, json, command, { allowExportSql = false } = {}) {
  const dbUrl = values["database-url"];
  const dbUrlFile = values["database-url-file"];
  const exportSql = values["export-sql"] === true;
  if (dbUrl !== undefined && dbUrlFile !== undefined) {
    return { error: cliInputFailure(helpers, json, command, "Pass --database-url or --database-url-file, not both.", "Pass a single database connection option.") };
  }
  if (exportSql && !allowExportSql) {
    return { error: cliInputFailure(helpers, json, command, "--export-sql is supported only with `openlup jobs apply`.", "Omit --export-sql.") };
  }
  if (exportSql && (dbUrl !== undefined || dbUrlFile !== undefined)) {
    return { error: cliInputFailure(helpers, json, command, "Omit --database-url and --database-url-file when using --export-sql.", "Use either --export-sql or a live database connection.") };
  }
  if (!exportSql && dbUrl === undefined && dbUrlFile === undefined) {
    return {
      error: cliInputFailure(
        helpers,
        json,
        command,
        `${command} requires --database-url <url> or --database-url-file <path>${allowExportSql ? " (or --export-sql)" : ""}.`,
        `Pass --database-url <url> or --database-url-file <path>.`,
      ),
    };
  }
  if (exportSql) return { exportSql: true, databaseUrl: null };
  if (dbUrl !== undefined) {
    try {
      return { exportSql: false, databaseUrl: validatePostgresUrl(dbUrl) };
    } catch {
      return { error: cliInputFailure(helpers, json, command, "Invalid --database-url value.", "Pass a valid single-line postgres:// or postgresql:// connection string.") };
    }
  }
  try {
    return { exportSql: false, databaseUrl: await readDatabaseUrlFile(dbUrlFile) };
  } catch {
    return { error: cliInputFailure(helpers, json, command, "Could not read a valid connection string from --database-url-file.", "Ensure the file exists, is a regular file <= 8192 bytes, and holds a single valid postgres:// URL.") };
  }
}

async function buildPatchFromFlags(values, asOfMs) {
  if (values.enable && values.disable) throw new TypeError("Pass either --enable or --disable, not both.");
  if (values["clear-pause"] && (values["pause-for"] !== undefined || values["paused-until"] !== undefined)) {
    throw new TypeError("Omit --pause-for and --paused-until when passing --clear-pause.");
  }
  if (values["pause-for"] !== undefined && values["paused-until"] !== undefined) {
    throw new TypeError("Pass either --pause-for or --paused-until, not both.");
  }
  if (values["clear-min-interval"] && values["min-interval-seconds"] !== undefined) {
    throw new TypeError("Pass either --min-interval-seconds or --clear-min-interval, not both.");
  }
  if (values["clear-override"] && (values["runtime-config"] !== undefined || values.ttl !== undefined)) {
    throw new TypeError("Omit --runtime-config and --ttl when passing --clear-override.");
  }
  if (values["permanent-base"] && values.ttl !== undefined) {
    throw new TypeError("Omit --ttl when passing --permanent-base.");
  }
  if (values.ttl !== undefined && values["runtime-config"] === undefined) {
    throw new TypeError("--ttl requires --runtime-config.");
  }
  if (values["permanent-base"] && values["runtime-config"] === undefined) {
    throw new TypeError("--permanent-base requires --runtime-config.");
  }

  const patch = {};
  if (values.patch !== undefined) {
    Object.assign(patch, await parseJsonInput(values.patch, "--patch"));
  }
  if (values.enable) patch.enabled = true;
  if (values.disable) patch.enabled = false;

  if (values["clear-pause"]) {
    patch.pausedUntil = null;
  } else if (values["pause-for"] !== undefined) {
    const pauseMs = parseDurationMs(values["pause-for"], "--pause-for");
    patch.pausedUntil = new Date(asOfMs + pauseMs).toISOString();
  } else if (values["paused-until"] !== undefined) {
    const parsedMs = Date.parse(values["paused-until"]);
    if (!Number.isFinite(parsedMs)) throw new TypeError("Invalid ISO-8601 timestamp passed to --paused-until.");
    patch.pausedUntil = new Date(parsedMs).toISOString();
  }

  if (values["clear-min-interval"]) {
    patch.minIntervalSeconds = null;
  } else if (values["min-interval-seconds"] !== undefined) {
    if (!/^[1-9][0-9]*$/u.test(values["min-interval-seconds"])) {
      throw new TypeError("--min-interval-seconds must be an integer between 1 and 86400.");
    }
    const sec = Number(values["min-interval-seconds"]);
    if (!Number.isSafeInteger(sec) || sec < 1 || sec > 86400) {
      throw new TypeError("--min-interval-seconds must be between 1 and 86400.");
    }
    patch.minIntervalSeconds = sec;
  }

  if (values["clear-override"]) {
    patch.overrideRuntimeConfig = null;
    patch.overrideExpiresAt = null;
  } else if (values["runtime-config"] !== undefined) {
    const cfg = await parseJsonInput(values["runtime-config"], "--runtime-config");
    if (values["permanent-base"]) {
      patch.baseRuntimeConfig = cfg;
    } else {
      if (values.ttl === undefined) {
        throw new TypeError("--runtime-config requires --ttl <duration> (or --permanent-base to write base_runtime_config).");
      }
      const ttlMs = parseDurationMs(values.ttl, "--ttl");
      patch.overrideRuntimeConfig = cfg;
      patch.overrideExpiresAt = new Date(asOfMs + ttlMs).toISOString();
    }
  }

  if (values["allowed-triggers"] !== undefined) {
    const list = values["allowed-triggers"].split(",").map(s => s.trim()).filter(Boolean);
    if (list.length === 0 || list.some(item => !VALID_TRIGGER_KINDS.has(item)) || new Set(list).size !== list.length) {
      throw new TypeError("--allowed-triggers must be a unique comma-separated subset of worker,scheduler,operator.");
    }
    patch.allowedTriggerKinds = list;
  }

  if (values["code-locked"]) {
    patch.codeLocked = true;
  }

  if (patch.pausedUntil !== undefined && patch.pausedUntil !== null) {
    if (typeof patch.pausedUntil !== "string" || !Number.isFinite(Date.parse(patch.pausedUntil))) {
      throw new TypeError("pausedUntil must be a valid ISO-8601 timestamp or null.");
    }
    patch.pausedUntil = new Date(Date.parse(patch.pausedUntil)).toISOString();
  }

  if (patch.overrideRuntimeConfig !== undefined && patch.overrideRuntimeConfig !== null) {
    if (typeof patch.overrideExpiresAt !== "string" || !Number.isFinite(Date.parse(patch.overrideExpiresAt))) {
      throw new TypeError("Runtime config overrides require --ttl <duration> (or explicit ISO overrideExpiresAt).");
    }
    patch.overrideExpiresAt = new Date(Date.parse(patch.overrideExpiresAt)).toISOString();
  } else if (patch.overrideExpiresAt !== undefined && patch.overrideExpiresAt !== null) {
    throw new TypeError("overrideExpiresAt cannot be set without a non-null overrideRuntimeConfig.");
  }

  if (hasNullByte(patch)) {
    throw new TypeError("Patch inputs contain a NUL byte not supported by PostgreSQL.");
  }

  if (Object.keys(patch).length === 0) {
    throw new TypeError("No configuration changes were specified; supply patch flags or --patch.");
  }
  return patch;
}

function isCriticalDisableOrPause(composed, patch, asOfMs) {
  if (!composed.critical) return false;
  if (patch.enabled === false) return true;
  if (typeof patch.pausedUntil === "string") {
    const untilMs = Date.parse(patch.pausedUntil);
    if (Number.isFinite(untilMs) && untilMs > asOfMs) return true;
  }
  return false;
}

function computeProposedControl(current, patch, asOfIso) {
  const base = patch.baseRuntimeConfig ?? current.baseRuntimeConfig ?? {};
  let overrideCfg = current.overrideRuntimeConfig ?? null;
  let overrideExp = current.overrideExpiresAt ?? null;
  if (Object.hasOwn(patch, "overrideRuntimeConfig")) {
    overrideCfg = patch.overrideRuntimeConfig;
    if (overrideCfg === null) overrideExp = null;
  }
  if (Object.hasOwn(patch, "overrideExpiresAt")) overrideExp = patch.overrideExpiresAt;
  const overrideActive = overrideCfg !== null && (overrideExp === null || Date.parse(overrideExp) > Date.parse(asOfIso));
  return {
    jobName: current.jobName,
    enabled: Object.hasOwn(patch, "enabled") ? patch.enabled : current.enabled,
    pausedUntil: Object.hasOwn(patch, "pausedUntil") ? patch.pausedUntil : current.pausedUntil,
    minIntervalSeconds: Object.hasOwn(patch, "minIntervalSeconds") ? patch.minIntervalSeconds : current.minIntervalSeconds,
    baseRuntimeConfig: base,
    overrideRuntimeConfig: overrideCfg,
    overrideExpiresAt: overrideExp,
    effectiveRuntimeConfig: overrideActive ? { ...base, ...overrideCfg } : base,
    allowedTriggerKinds: Object.hasOwn(patch, "allowedTriggerKinds") ? patch.allowedTriggerKinds : current.allowedTriggerKinds,
    configRevision: current.configRevision + 1,
    codeLocked: current.codeLocked || patch.codeLocked === true,
  };
}

function mapSqlControlError(error, helpers, json, command, context) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const msg = error instanceof Error ? error.message : "";
  if (code === "42883" || /function .*platform_control_.*does not exist/i.test(msg)) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_V4_REQUIRED", "PostgreSQL v4 job-control functions are not installed on this database.", context);
  }
  if (msg.includes("platform_job_config_revision_conflict")) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_REVISION_CONFLICT", `Revision conflict applying ${context.instanceKey} at expectedHead=${context.expectedHead ?? "unknown"}.`, context);
  }
  if (msg.includes("platform_job_config_idempotency_conflict")) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_IDEMPOTENCY_CONFLICT", `Idempotency key conflict on ${context.instanceKey} with a different patch digest.`, context);
  }
  if (msg.includes("platform_job_config_code_locked")) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CODE_LOCKED", `Job ${context.instanceKey} is codeLocked in PostgreSQL controls.`, context);
  }
  if (msg.includes("platform_job_control_not_found")) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CONTROL_NOT_FOUND", `No platform_job_controls row exists for ${context.instanceKey}.`, context);
  }
  const finding = helpers.makeFinding("OPENLUP_E_CLI_FAILURE", "Job control database operation failed cleanly (details withheld).", "PostgreSQL refused or failed to execute the v4 control operation.", "Check database privileges, migrations, connectivity, and arguments, then retry.", "openlup jobs --help");
  return helpers.emitResult(json, { command, state: "failed", exitCode: 74, ...context, findings: [finding] }, `${finding.code}: ${finding.observed}`);
}

export async function runJobsControlSubcommand(subcommand, { values, positionals, loadedApp, appRaw }, helpers) {
  const json = values.json === true;
  const command = `jobs ${subcommand}`;

  const forbiddenReadOnlyFlags = ["domain", "runner-mode", "tick-granularity-seconds", "host-timeout-seconds"].filter(f => values[f] !== undefined);
  if (forbiddenReadOnlyFlags.length > 0) {
    return cliInputFailure(helpers, json, command, `Option --${forbiddenReadOnlyFlags[0]} is not valid with \`${command}\`.`, "Run `openlup jobs --help`.");
  }

  if (subcommand === "diff" || subcommand === "apply") {
    if (!loadedApp) {
      return cliInputFailure(helpers, json, command, `\`${command}\` requires --app <module>.`, `Pass --app <module> exporting createJobsInput().`);
    }
    if (positionals.length !== 2 || !positionals[1]?.trim()) {
      return cliInputFailure(helpers, json, command, `\`${command}\` targets exactly one <id-or-alias> per invocation.`, `Run \`openlup ${command} <id-or-alias> --app <module> ...\`.`);
    }
    if (subcommand === "diff") {
      for (const flag of ["expected-head", "approve-digest", "idempotency-key", "executor", "approved-by", "force-critical", "dry-run", "export-sql"]) {
        if (values[flag] !== undefined && values[flag] !== false) {
          return cliInputFailure(helpers, json, command, `Option --${flag} is only valid on \`openlup jobs apply\`.`, "Remove apply-only flags from `openlup jobs diff`.");
        }
      }
    }
  } else if (subcommand === "receipt") {
    if (positionals.length !== 2 || !positionals[1]?.trim()) {
      return cliInputFailure(helpers, json, command, "`openlup jobs receipt` requires exactly one <id-or-alias>.", "Run `openlup jobs receipt <id-or-alias> --key <idempotency-key> ...`.");
    }
  }

  const target = positionals[1].trim();
  const composed = loadedApp ? helpers.resolveComposedJob(loadedApp.composition, target) : undefined;
  if (loadedApp && !composed) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_UNKNOWN", `Job "${target}" is not registered in the supplied --app store composition.`, { target });
  }
  const instanceKey = composed ? composed.instanceKey : target;

  // eslint-disable-next-line openlup/import-boundaries -- tool entry consumes v4 job-ledger helpers only for explicit jobs control subcommands
  const ledger = await import("@openlup/platform/job-ledger");

  if (subcommand === "receipt") {
    const key = values.key?.trim();
    if (!key || key.length < 8 || key.length > 128) {
      return cliInputFailure(helpers, json, command, "`openlup jobs receipt` requires --key <idempotency-key> (8..128 characters).", "Pass the exact --key used during `openlup jobs apply`.");
    }
    const conn = await resolveConnectionOptions(values, helpers, json, command, { allowExportSql: false });
    if (conn.error !== undefined) return conn.error;
    let pool;
    try {
      pool = await createPool(conn.databaseUrl);
      const receipt = await ledger.readPostgresJobConfigReceipt(pool, instanceKey, key);
      if (!receipt) {
        return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_RECEIPT_NOT_FOUND", `No config receipt found for ${instanceKey} with key "${key}".`, { instanceKey, idempotencyKey: key });
      }
      return helpers.emitResult(json, {
        command,
        state: "complete",
        exitCode: 0,
        instanceKey,
        idempotencyKey: key,
        receipt,
      }, `Receipt ${receipt.jobName} key=${receipt.idempotencyKey} rev=${receipt.expectedRevision}->${receipt.resultingRevision} digest=${receipt.payloadDigest}`);
    } catch (error) {
      return mapSqlControlError(error, helpers, json, command, { instanceKey, idempotencyKey: key });
    } finally {
      await pool?.end().catch(() => {});
    }
  }

  const asOfIso = values["as-of"] ?? loadedApp.asOf ?? new Date().toISOString();
  const asOfMs = Date.parse(asOfIso);
  if (!Number.isFinite(asOfMs)) {
    return cliInputFailure(helpers, json, command, `Invalid --as-of timestamp "${asOfIso}".`, "Pass an ISO-8601 date-time string.");
  }

  let patch;
  try {
    patch = await buildPatchFromFlags(values, asOfMs);
    ledger.computeJobConfigPatchDigest(patch);
  } catch (error) {
    return cliInputFailure(helpers, json, command, error instanceof Error ? error.message : "Invalid patch options.", "Check patch flags via `openlup jobs --help`.");
  }

  const approvalDigest = ledger.computeJobConfigPatchDigest(patch);
  const requiresForceCritical = isCriticalDisableOrPause(composed, patch, asOfMs);

  if (subcommand === "diff") {
    const conn = await resolveConnectionOptions(values, helpers, json, command, { allowExportSql: false });
    if (conn.error !== undefined) return conn.error;
    let pool;
    try {
      pool = await createPool(conn.databaseUrl);
      const rows = await ledger.readPostgresJobConfig(pool, instanceKey);
      const current = rows[0];
      if (!current) {
        return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CONTROL_NOT_FOUND", `No platform_job_controls row exists for ${instanceKey}.`, { instanceKey });
      }
      if (composed.editability === "codeLocked" || current.codeLocked) {
        return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CODE_LOCKED", `Job ${instanceKey} is codeLocked and cannot be modified by runtime diff/apply.`, { instanceKey, codeLocked: true });
      }
      const asOfIsoExact = new Date(asOfMs).toISOString();
      const proposed = computeProposedControl(current, patch, asOfIsoExact);
      const nextCommand = [
        "openlup jobs apply",
        quoteShellArg(instanceKey),
        ...(appRaw ? [`--app ${quoteShellArg(appRaw)}`] : []),
        `--as-of ${asOfIsoExact}`,
        `--patch ${quoteShellArg(JSON.stringify(patch))}`,
        `--expected-head ${current.configRevision}`,
        `--approve-digest ${approvalDigest}`,
        "--idempotency-key <unique-key>",
        "--executor <operator-id>",
        "--approved-by <approval-ref>",
        ...(requiresForceCritical ? ["--force-critical"] : []),
      ].join(" ");
      return helpers.emitResult(json, {
        command,
        state: "complete",
        exitCode: 0,
        storeId: loadedApp.composition.projection.storeId,
        instanceKey,
        asOf: asOfIsoExact,
        expectedHead: current.configRevision,
        approvalDigest,
        requiresForceCritical,
        current,
        patch,
        proposed,
        nextCommand,
      }, [
        `jobs diff: ${instanceKey} (rev=${current.configRevision} -> ${proposed.configRevision})`,
        `approvalDigest: ${approvalDigest}`,
        `requiresForceCritical: ${requiresForceCritical}`,
        `Next: ${nextCommand}`,
      ].join("\n"));
    } catch (error) {
      return mapSqlControlError(error, helpers, json, command, { instanceKey });
    } finally {
      await pool?.end().catch(() => {});
    }
  }

  // subcommand === "apply"
  const expectedHeadRaw = values["expected-head"];
  if (!expectedHeadRaw || !/^[1-9][0-9]*$/u.test(expectedHeadRaw)) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` requires --expected-head <positive-int>.", "Run `openlup jobs diff` to read expectedHead.");
  }
  const expectedHead = Number(expectedHeadRaw);
  if (!Number.isSafeInteger(expectedHead) || expectedHead < 1 || expectedHead > 2_147_483_647) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` --expected-head must be a 32-bit positive integer (1..2147483647).", "Run `openlup jobs diff` to read expectedHead.");
  }
  const approveDigest = values["approve-digest"]?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/u.test(approveDigest)) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` requires a 64-char hex --approve-digest.", "Pass the approvalDigest emitted by `openlup jobs diff`.");
  }
  const idempotencyKey = values["idempotency-key"]?.trim() ?? "";
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` requires --idempotency-key (8..128 characters).", "Pass a unique operation key for safe retry/receipt lookup.");
  }
  const executorOperatorId = values.executor?.trim() ?? "";
  if (!executorOperatorId || executorOperatorId.length > 128) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` requires --executor <operator-id> (1..128 characters).", "Identify the executing operator.");
  }
  const approvedByRef = values["approved-by"]?.trim() ?? "";
  if (!approvedByRef || approvedByRef.length > 128) {
    return cliInputFailure(helpers, json, command, "`openlup jobs apply` requires --approved-by <approval-ref> (1..128 characters).", "Record the explicit human approval reference.");
  }

  if (approveDigest !== approvalDigest) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_APPROVAL_DIGEST_MISMATCH", `--approve-digest (${approveDigest}) does not match computed patch digest (${approvalDigest}).`, { instanceKey, expectedDigest: approvalDigest });
  }
  if (composed.editability === "codeLocked") {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CODE_LOCKED", `Job ${instanceKey} is codeLocked in store composition; --force-critical cannot unlock it.`, { instanceKey, codeLocked: true });
  }
  const forceCritical = values["force-critical"] === true;
  if (requiresForceCritical && !forceCritical) {
    return explainedFailure(helpers, json, command, "OPENLUP_E_JOB_CRITICAL_FORCE_REQUIRED", `Critical job ${instanceKey} cannot be disabled or paused without --force-critical.`, { instanceKey });
  }

  const dryRun = values["dry-run"] === true;
  const exportSql = values["export-sql"] === true;
  if (dryRun && exportSql) {
    return cliInputFailure(helpers, json, command, "Omit --dry-run when using --export-sql.", "Use either --dry-run or --export-sql.");
  }
  const conn = await resolveConnectionOptions(values, helpers, json, command, { allowExportSql: true });
  if (conn.error !== undefined) return conn.error;

  const applyInput = {
    jobName: instanceKey,
    expectedRevision: expectedHead,
    idempotencyKey,
    patch,
    executorOperatorId,
    approvedByRef,
    forceCritical,
    expectedDigest: approveDigest,
  };

  if (hasNullByte([instanceKey, idempotencyKey, approvalDigest, patch, executorOperatorId, approvedByRef])) {
    return cliInputFailure(helpers, json, command, "Apply inputs contain a NUL byte not supported by PostgreSQL.", "Remove NUL bytes and retry.");
  }

  if (conn.exportSql) {
    const patchJsonLiteral = quoteSqlString(JSON.stringify(patch));
    const sql = [
      "BEGIN;",
      "SET LOCAL standard_conforming_strings = on;",
      "SELECT outcome, replayed, job_name, idempotency_key, payload_digest,",
      "       expected_revision, resulting_revision, executor_operator_id,",
      "       approved_by_ref, resulting_state, created_at",
      "FROM public.platform_control_set_job_config(",
      `  ${quoteSqlString(instanceKey)},`,
      `  ${expectedHead},`,
      `  ${quoteSqlString(idempotencyKey)},`,
      `  ${quoteSqlString(approvalDigest)},`,
      `  ${patchJsonLiteral}::jsonb,`,
      `  ${quoteSqlString(executorOperatorId)},`,
      `  ${quoteSqlString(approvedByRef)},`,
      `  ${forceCritical ? "true" : "false"}`,
      ");",
      "COMMIT;",
      "",
    ].join("\n");
    return helpers.emitResult(json, {
      command,
      state: "complete",
      mode: "export-sql",
      exitCode: 0,
      instanceKey,
      expectedHead,
      approvalDigest,
      idempotencyKey,
      patch,
      sql,
    }, sql.trimEnd());
  }

  let pool;
  let client;
  try {
    pool = await createPool(conn.databaseUrl);
    if (dryRun) {
      client = await pool.connect();
      await client.query("BEGIN");
      const result = await ledger.applyPostgresJobConfig(client, applyInput);
      await client.query("ROLLBACK");
      return helpers.emitResult(json, {
        command,
        state: "complete",
        mode: "dry-run",
        exitCode: 0,
        dryRun: true,
        instanceKey,
        result,
      }, `jobs apply [dry-run]: ${result.jobName} outcome=${result.outcome} rev=${result.expectedRevision}->${result.resultingRevision}`);
    }
    const result = await ledger.applyPostgresJobConfig(pool, applyInput);
    return helpers.emitResult(json, {
      command,
      state: "complete",
      mode: "live",
      exitCode: 0,
      dryRun: false,
      instanceKey,
      result,
    }, `jobs apply: ${result.jobName} outcome=${result.outcome} replayed=${result.replayed} rev=${result.expectedRevision}->${result.resultingRevision} key=${result.idempotencyKey}`);
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    return mapSqlControlError(error, helpers, json, command, { instanceKey, expectedHead, idempotencyKey });
  } finally {
    client?.release();
    await pool?.end().catch(() => {});
  }
}
