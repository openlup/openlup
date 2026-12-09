import { spawn } from "node:child_process";
import { Console } from "node:console";
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

let inventorySettingKey;

function readSettingText(value, code) {
  if (typeof value !== "string" || !value.length) throw new Error(code);
  return value;
}

function readSettingInt(value, min, max, code) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^(?:0|[1-9][0-9]*)$/u.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(code);
  return parsed;
}

function readSettingTimestamp(value, code, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error(code);
    return value.toISOString();
  }
  return readSettingText(value, code);
}

/** Translate only absence of this optional peer; preserve broken SDKs and other failures. */
function peerMissing(cause) {
  if (cause instanceof Error && "code" in cause
    && (cause.code === "ERR_MODULE_NOT_FOUND" || cause.code === "MODULE_NOT_FOUND")
    && /^Cannot find (?:package|module) ['"]pg['"]/.test(cause.message)) {
    throw new Error("OPENLUP_E_PEER_MISSING: pg is required by the OpenLup settings CLI; install it alongside @openlup/platform", { cause });
  }
  throw cause;
}

export async function bindSettings({ database, app, configuration }) {
  let db;
  if (database) {
    const { Pool, Client } = await import("pg").catch(peerMissing);
    if (typeof Client.prototype.getStartupConf !== "function") throw new Error("NODE_PG_FORCE_NATIVE");
    db = new Pool(database);
  }
  db?.on("error", () => {});
  const close = async () => { await db?.end(); };
  try {
    let overrides = {};
    if (app) {
      const { createSettingsBindings } = await import(pathToFileURL(resolve(app)).href);
      overrides = await createSettingsBindings({ db, configuration });
    }
    if (!db || "configurationIds" in overrides) return { ...overrides, close };
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readAccountSupportOperatorSlideMaxDaysOverride } = await import("@openlup/platform/account-support");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readCommerceReturnReasonsOverride } = await import("@openlup/platform/commerce/server");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { describeRenewalStockProtectionSetting, readRenewalStockProtectionOverride, previewRenewalStockProtection } = await import("@openlup/platform/inventory");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readPaymentMethodExpiryWarningDaysOverride, readPaymentDeclineNoticeTimingOverride } = await import("@openlup/platform/payments");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readPromotionClaimHoldHoursOverride } = await import("@openlup/platform/promotions");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readShippingPaymentMethodPreferencesOverride } = await import("@openlup/platform/shipping");
    // eslint-disable-next-line no-restricted-syntax -- tool entry composes existing installed capabilities only for connected settings
    const { readSubscriptionEditQuoteTtlMinutesOverride, readSubscriptionRescheduleTimeZoneOverride, readSubscriptionRetryScheduleOverride } = await import("@openlup/platform/subscriptions");
    const inventory = describeRenewalStockProtectionSetting().key;
    inventorySettingKey = inventory;
    return {
      readers: {
        "tax.coverage": async () => ({ refusal: "tax_coverage_reader_unbound" }),
        "commerce.money_limits.v2.owner": async () => ({ refusal: "money_limits_reader_unbound" }),
        account_support_operator_slide_max_days: async () => {
          const policy = await readAccountSupportOperatorSlideMaxDaysOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        "commerce.returnReasons": async () => {
          const policy = await readCommerceReturnReasonsOverride(db);
          return policy ? { present: true, value: { ...policy, reasons: [...policy.reasons] }, revision: policy.revision } : { present: false };
        },
        [inventory]: async () => {
          const policy = await readRenewalStockProtectionOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        payment_method_expiry_warning_days: async () => {
          const policy = await readPaymentMethodExpiryWarningDaysOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        "payments.declineNoticeTiming": async () => {
          const policy = await readPaymentDeclineNoticeTimingOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        promotion_claim_hold_hours: async () => {
          const policy = await readPromotionClaimHoldHoursOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        "shipping.paymentMethodPreferences": async () => {
          const policy = await readShippingPaymentMethodPreferencesOverride(db);
          return policy ? { present: true, value: { ...policy, methodKinds: [...policy.methodKinds] }, revision: policy.revision } : { present: false };
        },
        subscription_edit_quote_ttl_minutes: async () => {
          const policy = await readSubscriptionEditQuoteTtlMinutesOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        "subscriptions.rescheduleTimeZone": async () => {
          const policy = await readSubscriptionRescheduleTimeZoneOverride(db);
          return policy ? { present: true, value: { ...policy }, revision: policy.revision } : { present: false };
        },
        "subscriptions.retrySchedule": async () => {
          const policy = await readSubscriptionRetryScheduleOverride(db);
          return policy ? { present: true, value: { ...policy, backoffHours: [...policy.backoffHours] }, revision: policy.revision } : { present: false };
        },
        subscriber_winback_policy: async () => {
          const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscriber_winback_policy'");
          if (!rows.length) return { present: false };
          const raw = rows[0].value_text;
          if (typeof raw !== "string") throw new Error("subscriber_winback_policy_invalid");
          let parsed;
          try { parsed = JSON.parse(raw); } catch { throw new Error("subscriber_winback_policy_invalid"); }
          const allowed = new Set(["requireRetentionConsent", "minCancellationAgeDays", "maxCancellationAgeDays", "excludedCancelReasonCodes"]);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
            || Object.keys(parsed).some(key => !allowed.has(key))) {
            throw new Error("subscriber_winback_policy_invalid");
          }
          if (Object.hasOwn(parsed, "requireRetentionConsent") && typeof parsed.requireRetentionConsent !== "boolean") {
            throw new Error("subscriber_winback_policy_invalid");
          }
          if (Object.hasOwn(parsed, "minCancellationAgeDays")
            && (!Number.isSafeInteger(parsed.minCancellationAgeDays) || parsed.minCancellationAgeDays < 0 || parsed.minCancellationAgeDays > 2147483647)) {
            throw new Error("subscriber_winback_policy_invalid");
          }
          if (Object.hasOwn(parsed, "maxCancellationAgeDays")
            && (!Number.isSafeInteger(parsed.maxCancellationAgeDays) || parsed.maxCancellationAgeDays < 1 || parsed.maxCancellationAgeDays > 2147483647)) {
            throw new Error("subscriber_winback_policy_invalid");
          }
          const minAge = Object.hasOwn(parsed, "minCancellationAgeDays") ? parsed.minCancellationAgeDays : 14;
          const maxAge = Object.hasOwn(parsed, "maxCancellationAgeDays") ? parsed.maxCancellationAgeDays : 120;
          if (maxAge <= minAge) throw new Error("subscriber_winback_policy_invalid");
          if (Object.hasOwn(parsed, "excludedCancelReasonCodes")) {
            const codes = parsed.excludedCancelReasonCodes;
            if (!Array.isArray(codes) || codes.some(item => typeof item !== "string" || !item.length)
              || new Set(codes).size !== codes.length) {
              throw new Error("subscriber_winback_policy_invalid");
            }
          }
          return { present: true, value: structuredClone(parsed), revision: null };
        },
        subscription_minimum_base_units: async () => {
          const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscription_minimum_base_units'");
          if (!rows.length) return { present: false };
          const raw = rows[0].value_text;
          const value = Number(raw);
          if (typeof raw !== "string" || !/^[1-9][0-9]*$/u.test(raw) || !Number.isSafeInteger(value) || value > 2147483647) {
            throw new Error("subscription_reprice_minimum_base_units_unavailable");
          }
          return { present: true, value, revision: null };
        },
        subscription_sized_intro_phase: async () => {
          const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscription_sized_intro_phase'");
          if (!rows.length) return { present: false };
          const raw = rows[0].value_text;
          if (typeof raw !== "string") throw new Error("subscription_edit_invalid_sized_configuration");
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
            || Object.keys(parsed).length !== 2
            || !Object.hasOwn(parsed, "fixedThroughCycle") || !Object.hasOwn(parsed, "graduationCycle")
            || !Number.isSafeInteger(parsed.fixedThroughCycle) || parsed.fixedThroughCycle < 1 || parsed.fixedThroughCycle > 2147483647
            || !Number.isSafeInteger(parsed.graduationCycle) || parsed.graduationCycle < 1 || parsed.graduationCycle > 2147483647
            || parsed.graduationCycle <= parsed.fixedThroughCycle) {
            throw new Error("subscription_edit_invalid_sized_configuration");
          }
          return {
            present: true,
            value: { fixedThroughCycle: parsed.fixedThroughCycle, graduationCycle: parsed.graduationCycle },
            revision: null,
          };
        },
        shipping_flat_minor: async () => {
          const { rows } = await db.query("SELECT value_minor FROM public.commerce_settings WHERE key = 'shipping_flat_minor'");
          if (!rows.length) return { present: false };
          const raw = rows[0].value_minor;
          if (raw === null || raw === undefined) throw new Error("shipping_flat_minor_invalid");
          const value = Number(raw);
          if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) {
            throw new Error("shipping_flat_minor_invalid");
          }
          return { present: true, value, revision: null };
        },
        "pricing.subscriptionPricePolicy": async () => {
          const { rows } = await db.query(
            "SELECT id, price_list_id, region_code, currency, channel, revision_no, discount_bps, rounding_quantum_minor, rounding_rule, effective_from, effective_to FROM public.subscription_price_policy_revisions ORDER BY price_list_id, region_code, currency, channel, revision_no",
          );
          if (!rows.length) return { present: false };
          const code = "subscription_price_policy_invalid";
          return {
            present: true,
            value: rows.map(row => ({
              id: readSettingText(row.id, code),
              price_list_id: readSettingText(row.price_list_id, code),
              region_code: readSettingText(row.region_code, code),
              currency: readSettingText(row.currency, code),
              channel: readSettingText(row.channel, code),
              revision_no: readSettingInt(row.revision_no, 1, 2147483647, code),
              discount_bps: readSettingInt(row.discount_bps, 0, 10000, code),
              rounding_quantum_minor: readSettingInt(row.rounding_quantum_minor, 1, 2147483647, code),
              rounding_rule: readSettingText(row.rounding_rule, code),
              effective_from: readSettingTimestamp(row.effective_from, code),
              effective_to: readSettingTimestamp(row.effective_to, code, true),
            })),
            revision: null,
          };
        },
        "communications.nativeDeliveryControls": async () => {
          const { rows } = await db.query(
            "SELECT control_key, enabled, revision FROM public.communication_delivery_controls ORDER BY control_key",
          );
          if (!rows.length) return { present: false };
          const code = "communications_delivery_controls_invalid";
          return {
            present: true,
            value: rows.map(row => {
              if (typeof row.enabled !== "boolean") throw new Error(code);
              return {
                control_key: readSettingText(row.control_key, code),
                enabled: row.enabled,
                revision: readSettingInt(row.revision, 1, 2147483647, code),
              };
            }),
            revision: null,
          };
        },
        ...overrides.readers,
      },
      previewers: {
        ...(overrides.stockSourceKey ? {
          [inventory]: (value, options) => previewRenewalStockProtection(inventory, value, { ...options, db, sourceKey: overrides.stockSourceKey }),
        } : {}),
        ...overrides.previewers,
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}

async function loadSettingsCheck({ app, configuration }) {
  const path = resolve(app);
  try { await fs.access(path); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  }
  const { createSettingsBindings } = await import(pathToFileURL(path).href);
  if (typeof createSettingsBindings !== "function") return undefined;
  return { ...await createSettingsBindings({ db: undefined, configuration }) };
}

function formatSettingsPreview(result) {
  if (!inventorySettingKey || result.key !== inventorySettingKey) return JSON.stringify(result, null, 2);
  const { key, asOf, current, proposed, difference, validation, effect, uncertainty } = result;
  return [
    `${key} at ${asOf}`,
    `Current: ${JSON.stringify(current)}`,
    `Proposed: ${JSON.stringify(proposed)}`,
    `Horizon difference in days: ${difference?.renewalProtectionDays ?? "unavailable"}`,
    `Validation: ${validation.state}`,
    ...(validation.state === "valid" ? [`Normalized: ${JSON.stringify(validation.value)}`]
      : [validation.code, validation.rule, validation.hint, validation.remediation.action, validation.remediation.command]),
    "Existing reservations keep their quantities and expiry times.",
    `New purchase availability: ${effect.newPurchaseAvailability}`,
    ...effect.skus.map(row => `${row.sku}: ${row.currentAvailableForNewPurchases ?? "unavailable"} currently available, ${row.proposedAvailableForNewPurchases ?? "unavailable"} estimated under the proposal (${row.source}${row.stale ? ", stale" : ""})`),
    uncertainty,
  ].join("\n");
}

const maxToolStdoutBytes = 16 * 1024 * 1024;
function killToolProcessGroup(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
  } catch {
    // Child already exited.
  }
}

function runSettingsToolProcess(argv, stdin, cliEntrypointPath, activeChildren) {
  return new Promise(resolveResult => {
    const child = spawn(process.execPath, [...process.execArgv, cliEntrypointPath, "settings-mcp-tool", ...argv], {
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeChildren?.add(child);
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      activeChildren?.delete(child);
      resolveResult(result);
    };
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxToolStdoutBytes) {
        killToolProcessGroup(child);
        finish({ exit: 74, stdout: "" });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", chunk => { process.stderr.write(chunk); });
    child.stdin.on("error", () => {});
    child.on("error", () => { finish({ exit: 74, stdout: "" }); });
    child.on("close", code => {
      finish({ exit: code ?? 74, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

export async function runSettingsCli(args, { cliEntrypointPath }) {
  const isolateStdout = args[0] === "settings-mcp-tool";
  const host = { bind: bindSettings, loadCheck: loadSettingsCheck, formatPreview: formatSettingsPreview };
  // eslint-disable-next-line no-restricted-syntax -- tool entry loads the existing installed server subpath only for settings
  const { runSettingsCommand } = await import("@openlup/platform/operations/server");
  const readStdin = async () => {
    process.stdin.setEncoding("utf8");
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    return text;
  };
  const io = { write: text => process.stdout.write(text), warn: text => process.stderr.write(text), readStdin };
  const settingsArgs = args.slice(1);
  let commandIndex = 0;
  while (/^--(?:app|configuration|database-url)(?:=|$)/u.test(settingsArgs[commandIndex] ?? "")) {
    const inline = settingsArgs[commandIndex].includes("=");
    if (!inline && /^-./u.test(settingsArgs[commandIndex + 1] ?? "")) break;
    commandIndex += inline ? 1 : 2;
  }
  if (settingsArgs[commandIndex] === "mcp") {
    const mcpArgs = ["mcp", ...settingsArgs.slice(0, commandIndex), ...settingsArgs.slice(commandIndex + 1)];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    // eslint-disable-next-line no-restricted-syntax -- tool entry uses the same public preview contract as the catalogue generator
    const { renewalStockProtectionPreviewResult } = await import("@openlup/platform/inventory");
    const activeChildren = new Set();
    const cleanupChildren = () => {
      for (const child of activeChildren) killToolProcessGroup(child);
    };
    const onSigint = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      cleanupChildren();
      process.kill(process.pid, "SIGINT");
    };
    const onSigterm = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      cleanupChildren();
      process.kill(process.pid, "SIGTERM");
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    try {
      return await runSettingsCommand(mcpArgs, { ...io, write, input: process.stdin }, {
        ...host,
        previewResultSchema: renewalStockProtectionPreviewResult,
        runTool: (argv, stdin) => runSettingsToolProcess(argv, stdin, cliEntrypointPath, activeChildren),
      });
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      cleanupChildren();
    }
  }
  let toolIo = io;
  if (isolateStdout) {
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    toolIo = { ...io, write };
  }
  return runSettingsCommand(settingsArgs, toolIo, host);
}
