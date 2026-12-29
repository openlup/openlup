import { spawn } from "node:child_process";
import { Console } from "node:console";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

let inventorySettingKey;
let cachedRefusals;

function refusalCatalogue() {
  if (!cachedRefusals) {
    const raw = JSON.parse(readFileSync(new URL("../../../settings-refusals.json", import.meta.url), "utf8"));
    cachedRefusals = new Map(raw.refusals.map(item => [item.code, item]));
  }
  return cachedRefusals;
}

function makeRefusal(code, overrides) {
  const base = refusalCatalogue().get(code);
  if (!base) throw new Error(code);
  return { refusal: overrides ? { ...base, ...overrides } : { ...base } };
}

function sqlState(error) {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter(key => value[key] !== undefined)
        .sort()
        .map(key => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function canonicalEqual(left, right) {
  return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
}

function computeSettingValueDigest(value) {
  return createHash("sha256").update(JSON.stringify(canonicalValue(value))).digest("hex");
}

function hasNullByte(value) {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(hasNullByte);
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k.includes("\u0000") || hasNullByte(v));
  return false;
}

function quoteSqlString(text) {
  if (typeof text !== "string" || text.includes("\u0000")) throw new Error("commerce_setting_apply_unsupported");
  return `'${text.replaceAll("'", "''")}'`;
}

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

function validateSubscriberWinbackPolicy(parsed) {
  const code = "subscriber_winback_policy_invalid";
  const allowed = new Set(["requireRetentionConsent", "minCancellationAgeDays", "maxCancellationAgeDays", "excludedCancelReasonCodes"]);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).some(k => !allowed.has(k))) {
    throw new Error(code);
  }
  if (Object.hasOwn(parsed, "requireRetentionConsent") && typeof parsed.requireRetentionConsent !== "boolean") throw new Error(code);
  if (Object.hasOwn(parsed, "minCancellationAgeDays")
    && (!Number.isSafeInteger(parsed.minCancellationAgeDays) || parsed.minCancellationAgeDays < 0 || parsed.minCancellationAgeDays > 2147483647)) {
    throw new Error(code);
  }
  if (Object.hasOwn(parsed, "maxCancellationAgeDays")
    && (!Number.isSafeInteger(parsed.maxCancellationAgeDays) || parsed.maxCancellationAgeDays < 1 || parsed.maxCancellationAgeDays > 2147483647)) {
    throw new Error(code);
  }
  const minAge = Object.hasOwn(parsed, "minCancellationAgeDays") ? parsed.minCancellationAgeDays : 14;
  const maxAge = Object.hasOwn(parsed, "maxCancellationAgeDays") ? parsed.maxCancellationAgeDays : 120;
  if (maxAge <= minAge) throw new Error(code);
  if (Object.hasOwn(parsed, "excludedCancelReasonCodes")) {
    const codes = parsed.excludedCancelReasonCodes;
    if (!Array.isArray(codes) || codes.some(item => typeof item !== "string" || !item.length) || new Set(codes).size !== codes.length) {
      throw new Error(code);
    }
  }
  return structuredClone(parsed);
}

function parseJsonRow(raw, code, validate) {
  if (typeof raw !== "string") throw new Error(code);
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error(code); }
  return validate(parsed);
}

function validateSizedIntroPhase(parsed) {
  const code = "subscription_edit_invalid_sized_configuration";
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || Object.keys(parsed).length !== 2
    || !Object.hasOwn(parsed, "fixedThroughCycle") || !Object.hasOwn(parsed, "graduationCycle")
    || !Number.isSafeInteger(parsed.fixedThroughCycle) || parsed.fixedThroughCycle < 1 || parsed.fixedThroughCycle > 2147483647
    || !Number.isSafeInteger(parsed.graduationCycle) || parsed.graduationCycle < 1 || parsed.graduationCycle > 2147483647
    || parsed.graduationCycle <= parsed.fixedThroughCycle) {
    throw new Error(code);
  }
  return { fixedThroughCycle: parsed.fixedThroughCycle, graduationCycle: parsed.graduationCycle };
}

function validateMinimumBaseUnits(value) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^[1-9][0-9]*$/u.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2147483647) {
    throw new Error("subscription_reprice_minimum_base_units_unavailable");
  }
  return parsed;
}

function validateShippingFlatMinor(value) {
  const parsed = typeof value === "number" ? value : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2147483647) {
    throw new Error("shipping_flat_minor_invalid");
  }
  return parsed;
}

async function loadDomainCapabilities() {
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const accountSupport = await import("@openlup/platform/account-support");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const commerceServer = await import("@openlup/platform/commerce/server");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const inventory = await import("@openlup/platform/inventory");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const payments = await import("@openlup/platform/payments");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const promotions = await import("@openlup/platform/promotions");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const shipping = await import("@openlup/platform/shipping");
  // eslint-disable-next-line openlup/import-boundaries -- tool entry composes existing installed capabilities only for connected settings
  const subscriptions = await import("@openlup/platform/subscriptions");
  inventorySettingKey = inventory.describeRenewalStockProtectionSetting().key;
  return { accountSupport, commerceServer, inventory, payments, promotions, shipping, subscriptions };
}

function validateRenewalStockProtectionPolicy(value) {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "renewalProtectionDays,revision"
    || typeof value.revision !== "string"
    || !value.revision.trim()
    || !Number.isSafeInteger(value.renewalProtectionDays)
    || value.renewalProtectionDays < 1
    || value.renewalProtectionDays > 3660
  ) {
    throw new Error("inventory_renewal_protection_policy_invalid");
  }
  return { revision: value.revision, renewalProtectionDays: value.renewalProtectionDays };
}

function validateCheckoutRecoveryReminderSchedulePolicy(value) {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "abandonedCart,checkoutRecovery,revision"
    || typeof value.revision !== "string"
    || !value.revision.trim()
  ) {
    throw new Error("checkout_recovery_reminder_schedule_invalid");
  }
  for (const waveKey of ["abandonedCart", "checkoutRecovery"]) {
    const wave = value[waveKey];
    if (!Array.isArray(wave) || wave.length === 0) {
      throw new Error("checkout_recovery_reminder_schedule_invalid");
    }
    const allowedStages = waveKey === "abandonedCart" ? ["first", "gentle", "last"] : ["first", "last"];
    let previous = 0;
    const seen = new Set();
    for (const entry of wave) {
      if (
        !entry
        || typeof entry !== "object"
        || Array.isArray(entry)
        || Object.keys(entry).sort().join(",") !== "afterHours,stage"
        || typeof entry.stage !== "string"
        || !allowedStages.includes(entry.stage)
        || seen.has(entry.stage)
        || !Number.isInteger(entry.afterHours)
        || entry.afterHours <= previous
        || entry.afterHours > 2147483647
      ) {
        throw new Error("checkout_recovery_reminder_schedule_invalid");
      }
      seen.add(entry.stage);
      previous = entry.afterHours;
    }
    if (wave.at(-1).stage !== "last") {
      throw new Error("checkout_recovery_reminder_schedule_invalid");
    }
  }
  return structuredClone(value);
}

function buildInstalledSettingsRegistry(domains) {
  const kvJsonRevisioned = ({
    key, sqlKey = key, validatorFn, extraRoutines = [], readOverride, validate, fallback, copy = value => ({ ...value }),
  }) => ({
    key, sqlKey, writeMode: "kv-revisioned-json", revisioned: true, managedSupported: false, exportSqlSupported: true,
    requiredTables: ["public.commerce_settings"],
    requiredRoutines: [`${validatorFn}(jsonb)`, ...extraRoutines],
    validatorFn,
    fallback,
    read: async db => {
      const policy = await readOverride(db);
      return policy ? { present: true, value: copy(policy), revision: policy.revision } : { present: false };
    },
    validate,
  });

  return [
    kvJsonRevisioned({
      key: "account_support_operator_slide_max_days",
      validatorFn: "public.account_support_operator_slide_max_days_validate",
      readOverride: domains.accountSupport.readAccountSupportOperatorSlideMaxDaysOverride,
      validate: domains.accountSupport.validateAccountSupportOperatorSlideMaxDays,
      fallback: { revision: "default", maxDays: 60 },
    }),
    kvJsonRevisioned({
      key: "commerce.returnReasons",
      sqlKey: "commerce_return_reasons",
      validatorFn: "public.commerce_return_reasons_validate",
      readOverride: domains.commerceServer.readCommerceReturnReasonsOverride,
      validate: domains.commerceServer.validateCommerceReturnReasons,
      fallback: { revision: "default", reasons: ["damaged", "wrong_item", "not_as_described", "pet_refused", "changed_mind", "other"] },
      copy: policy => ({ ...policy, reasons: [...policy.reasons] }),
    }),
    kvJsonRevisioned({
      key: inventorySettingKey,
      validatorFn: "public.inventory_renewal_protection_validate",
      extraRoutines: ["public.inventory_renewal_protection_days()"],
      readOverride: domains.inventory.readRenewalStockProtectionOverride,
      validate: validateRenewalStockProtectionPolicy,
      fallback: { revision: "default", renewalProtectionDays: 14 },
    }),
    kvJsonRevisioned({
      key: "payment_method_expiry_warning_days",
      validatorFn: "public.payment_method_expiry_warning_days_validate",
      readOverride: domains.payments.readPaymentMethodExpiryWarningDaysOverride,
      validate: domains.payments.validatePaymentMethodExpiryWarningDays,
      fallback: { revision: "default", warningDays: 30 },
    }),
    kvJsonRevisioned({
      key: "payments.declineNoticeTiming",
      sqlKey: "payment_decline_notice_timing",
      validatorFn: "public.payment_decline_notice_timing_validate",
      readOverride: domains.payments.readPaymentDeclineNoticeTimingOverride,
      validate: domains.payments.validatePaymentDeclineNoticeTiming,
      fallback: { revision: "default", delayMinutes: 3, linkLifetimeHours: 24 },
    }),
    kvJsonRevisioned({
      key: "promotion_claim_hold_hours",
      validatorFn: "public.promotion_claim_hold_hours_validate",
      readOverride: domains.promotions.readPromotionClaimHoldHoursOverride,
      validate: domains.promotions.validatePromotionClaimHoldHours,
      fallback: { revision: "default", holdHours: 24 },
    }),
    kvJsonRevisioned({
      key: "shipping.paymentMethodPreferences",
      sqlKey: "shipping_payment_method_preferences",
      validatorFn: "public.shipping_payment_method_preferences_validate",
      readOverride: domains.shipping.readShippingPaymentMethodPreferencesOverride,
      validate: domains.shipping.validateShippingPaymentMethodPreferences,
      fallback: { revision: "default", methodKinds: ["instant", "card", "transfer"] },
      copy: policy => ({ ...policy, methodKinds: [...policy.methodKinds] }),
    }),
    kvJsonRevisioned({
      key: "subscription_edit_quote_ttl_minutes",
      validatorFn: "public.subscription_edit_quote_ttl_minutes_validate",
      readOverride: domains.subscriptions.readSubscriptionEditQuoteTtlMinutesOverride,
      validate: domains.subscriptions.validateSubscriptionEditQuoteTtlMinutes,
      fallback: { revision: "default", ttlMinutes: 15 },
    }),
    kvJsonRevisioned({
      key: "subscriptions.rescheduleTimeZone",
      sqlKey: "subscription_reschedule_timezone",
      validatorFn: "public.subscription_reschedule_timezone_validate",
      readOverride: domains.subscriptions.readSubscriptionRescheduleTimeZoneOverride,
      validate: domains.subscriptions.validateSubscriptionRescheduleTimeZone,
      fallback: { revision: "default", timeZone: "UTC" },
    }),
    kvJsonRevisioned({
      key: "subscriptions.retrySchedule",
      sqlKey: "subscription_retry_schedule",
      validatorFn: "public.subscription_retry_schedule_validate",
      readOverride: domains.subscriptions.readSubscriptionRetryScheduleOverride,
      validate: domains.subscriptions.validateSubscriptionRetrySchedule,
      fallback: { revision: "default", backoffHours: [24, 72, 168] },
      copy: policy => ({ ...policy, backoffHours: [...policy.backoffHours] }),
    }),
    {
      key: "checkout_recovery_reminders",
      sqlKey: "checkout_recovery_reminders",
      writeMode: "rpc-schedule",
      revisioned: true,
      managedSupported: false,
      exportSqlSupported: true,
      requiredTables: ["public.commerce_settings"],
      requiredRoutines: ["public.commerce_install_checkout_recovery_reminder_schedule(text,jsonb)"],
      fallback: {
        revision: "default",
        abandonedCart: [{ stage: "first", afterHours: 1 }, { stage: "gentle", afterHours: 24 }, { stage: "last", afterHours: 72 }],
        checkoutRecovery: [{ stage: "first", afterHours: 1 }, { stage: "last", afterHours: 20 }],
      },
      includeInBindShow: false,
      read: async db => domains.commerceServer.readCheckoutRecoveryReminderObservation(db),
      validate: validateCheckoutRecoveryReminderSchedulePolicy,
      install: async (db, schedule) => domains.commerceServer.installCheckoutRecoveryReminderSchedule(db, schedule),
    },
    {
      key: "subscriber_winback_policy",
      sqlKey: "subscriber_winback_policy",
      writeMode: "kv-json",
      revisioned: false,
      managedSupported: false,
      exportSqlSupported: true,
      requiredTables: ["public.commerce_settings"],
      requiredRoutines: ["public.subscriber_retention_source_refusal(text,text,text,text,uuid)"],
      fallback: { minCancellationAgeDays: 14, maxCancellationAgeDays: 120, requireRetentionConsent: true, excludedCancelReasonCodes: [] },
      read: async db => {
        const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscriber_winback_policy'");
        if (!rows.length) return { present: false };
        return { present: true, value: parseJsonRow(rows[0].value_text, "subscriber_winback_policy_invalid", validateSubscriberWinbackPolicy), revision: null };
      },
      validate: validateSubscriberWinbackPolicy,
    },
    {
      key: "subscription_minimum_base_units",
      sqlKey: "subscription_minimum_base_units",
      writeMode: "kv-text-int",
      revisioned: false,
      managedSupported: false,
      exportSqlSupported: true,
      requiredTables: ["public.commerce_settings"],
      requiredRoutines: ["public.subscription_quote_variant_qty_request(jsonb)"],
      fallback: null,
      read: async db => {
        const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscription_minimum_base_units'");
        if (!rows.length) return { present: false };
        const raw = rows[0].value_text;
        if (typeof raw !== "string") throw new Error("subscription_reprice_minimum_base_units_unavailable");
        return { present: true, value: validateMinimumBaseUnits(raw), revision: null };
      },
      validate: value => {
        if (typeof value !== "number") throw new Error("subscription_reprice_minimum_base_units_unavailable");
        return validateMinimumBaseUnits(value);
      },
    },
    {
      key: "subscription_sized_intro_phase",
      sqlKey: "subscription_sized_intro_phase",
      writeMode: "kv-json",
      revisioned: false,
      managedSupported: false,
      exportSqlSupported: true,
      requiredTables: ["public.commerce_settings"],
      requiredRoutines: ["public.subscription_sized_edit_context(uuid,uuid,boolean)"],
      fallback: null,
      read: async db => {
        const { rows } = await db.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscription_sized_intro_phase'");
        if (!rows.length) return { present: false };
        return {
          present: true,
          value: parseJsonRow(rows[0].value_text, "subscription_edit_invalid_sized_configuration", validateSizedIntroPhase),
          revision: null,
        };
      },
      validate: validateSizedIntroPhase,
    },
    {
      key: "shipping_flat_minor",
      sqlKey: "shipping_flat_minor",
      writeMode: "kv-minor",
      revisioned: false,
      managedSupported: true,
      exportSqlSupported: true,
      requiredTables: ["public.commerce_settings"],
      requiredRoutines: [],
      fallback: 0,
      read: async db => {
        const { rows } = await db.query("SELECT value_minor FROM public.commerce_settings WHERE key = 'shipping_flat_minor'");
        if (!rows.length) return { present: false };
        const raw = rows[0].value_minor;
        if (raw === null || raw === undefined) throw new Error("shipping_flat_minor_invalid");
        return { present: true, value: validateShippingFlatMinor(Number(raw)), revision: null };
      },
      validate: validateShippingFlatMinor,
    },
    {
      key: "pricing.subscriptionPricePolicy",
      sqlKey: null,
      writeMode: "read-only-ledger",
      revisioned: false,
      managedSupported: true,
      exportSqlSupported: false,
      requiredTables: ["public.subscription_price_policy_revisions"],
      requiredRoutines: [],
      fallback: null,
      read: async db => {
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
      validate: () => { throw new Error("commerce_setting_apply_unsupported"); },
    },
    {
      key: "communications.nativeDeliveryControls",
      sqlKey: null,
      writeMode: "operational-control-forbidden",
      revisioned: false,
      managedSupported: true,
      exportSqlSupported: false,
      requiredTables: ["public.communication_delivery_controls"],
      requiredRoutines: [],
      fallback: null,
      read: async db => {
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
      validate: () => { throw new Error("operational_control_forbidden"); },
    },
    {
      key: "commerce.money_limits.v2",
      sqlKey: null,
      writeMode: "host-cas",
      revisioned: false,
      managedSupported: false,
      exportSqlSupported: false,
      requiredTables: ["public.commerce_money_limits_v2"],
      requiredRoutines: ["public.commerce_money_limits_v2_validate(jsonb)"],
      fallback: null,
      read: async () => ({ refusal: "money_limits_reader_unbound" }),
      validate: value => value,
      installCas: async (db, value, expectedRevision) =>
        domains.commerceServer.installCommerceMoneyLimitsV2(db, { value, expectedRevision }),
    },
    {
      key: "tax.coverage",
      sqlKey: null,
      writeMode: "host-cas",
      revisioned: false,
      managedSupported: false,
      exportSqlSupported: false,
      requiredTables: [],
      requiredRoutines: ["public.tax_coverage_append_v1(jsonb)", "public.tax_coverage_read_v1(text,text)"],
      fallback: null,
      read: async () => ({ refusal: "tax_coverage_reader_unbound" }),
      validate: value => value,
    },
  ];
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

async function createPool(database) {
  const { Pool, Client } = await import("pg").catch(peerMissing);
  if (typeof Client.prototype.getStartupConf !== "function") throw new Error("NODE_PG_FORCE_NATIVE");
  const pool = new Pool(database);
  pool.on("error", () => {});
  return pool;
}

async function readDatabaseUrlFile(filePath) {
  const resolved = resolve(filePath);
  const stat = await fs.lstat(resolved);
  if (!stat.isFile() || stat.size > 8192) throw new Error("invalid_database_url_file");
  const raw = await fs.readFile(resolved, "utf8");
  const trimmed = raw.replace(/\r?\n$/u, "");
  if (!trimmed.length) throw new Error("invalid_database_url_file");
  return trimmed;
}

async function probeRailCapabilities(client, specs) {
  const tables = [...new Set(specs.flatMap(spec => spec.requiredTables))];
  const routines = [...new Set(specs.flatMap(spec => spec.requiredRoutines))];
  if (!tables.length && !routines.length) {
    return { supported: () => true, missingFor: () => [], inferredRail: "managed" };
  }
  const { rows } = await client.query(
    `SELECT
      (SELECT pg_catalog.jsonb_object_agg(t, pg_catalog.to_regclass(t)::text IS NOT NULL) FROM pg_catalog.unnest($1::text[]) AS t) AS tables,
      (SELECT pg_catalog.jsonb_object_agg(r, pg_catalog.to_regprocedure(r)::text IS NOT NULL) FROM pg_catalog.unnest($2::text[]) AS r) AS routines`,
    [tables, routines],
  );
  const tableMap = rows[0]?.tables && typeof rows[0].tables === "object" ? rows[0].tables : {};
  const routineMap = rows[0]?.routines && typeof rows[0].routines === "object" ? rows[0].routines : {};
  const missingFor = spec => [
    ...spec.requiredTables.filter(t => tableMap[t] !== true),
    ...spec.requiredRoutines.filter(r => routineMap[r] !== true),
  ];
  const anyNativeRoutine = Object.values(routineMap).some(Boolean);
  return {
    missingFor,
    supported: spec => missingFor(spec).length === 0,
    inferredRail: anyNativeRoutine ? "native" : "managed",
  };
}

function isJsonSerializableValue(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonSerializableValue);
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value).every(item => item === undefined || isJsonSerializableValue(item));
  }
  return false;
}

function fileValueForEntry(entry) {
  if (!entry || entry.value === undefined) return { state: "not-reported" };
  const source = typeof entry.location?.file === "string" && typeof entry.location.symbol === "string"
    ? { location: { file: entry.location.file, symbol: entry.location.symbol } } : {};
  if (!isJsonSerializableValue(entry.value)) {
    return { state: "unreportable", ...source, message: "Value cannot be reported as JSON." };
  }
  try {
    const cloned = JSON.parse(JSON.stringify(entry.value));
    return { state: "present", ...source, value: cloned };
  } catch {
    return { state: "unreportable", ...source, message: "Value cannot be reported as JSON." };
  }
}

export async function bindSettings({ database, app, configuration }) {
  let db;
  if (database) db = await createPool(database);
  const close = async () => { await db?.end(); };
  try {
    let overrides = {};
    if (app) {
      const { createSettingsBindings } = await import(pathToFileURL(resolve(app)).href);
      overrides = await createSettingsBindings({ db, configuration });
    }
    if (!db || "configurationIds" in overrides) return { ...overrides, close };
    const domains = await loadDomainCapabilities();
    const registry = buildInstalledSettingsRegistry(domains);
    const readers = {
      "tax.coverage": async () => ({ refusal: "tax_coverage_reader_unbound" }),
      "commerce.money_limits.v2.owner": async () => ({ refusal: "money_limits_reader_unbound" }),
    };
    for (const spec of registry) {
      if (spec.includeInBindShow === false || spec.writeMode === "host-cas") continue;
      readers[spec.key] = () => spec.read(db);
    }
    return {
      readers: { ...readers, ...overrides.readers },
      previewers: {
        ...(overrides.stockSourceKey ? {
          [inventorySettingKey]: (value, options) => domains.inventory.previewRenewalStockProtection(inventorySettingKey, value, { ...options, db, sourceKey: overrides.stockSourceKey }),
        } : {}),
        ...overrides.previewers,
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}

async function diffSettings({ database, app, configuration, key, file, appInvalid }) {
  const pool = await createPool(database);
  const domains = await loadDomainCapabilities();
  const registry = buildInstalledSettingsRegistry(domains);
  const targets = key ? registry.filter(spec => spec.key === key) : registry;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    let overrides = {};
    if (app) {
      const { createSettingsBindings } = await import(pathToFileURL(resolve(app)).href);
      overrides = await createSettingsBindings({ db: client, configuration });
    }
    const probe = await probeRailCapabilities(client, targets);
    const rows = [];
    const summary = { inSync: 0, drift: 0, storeOnly: 0, default: 0, railUnsupported: 0, unavailable: 0 };
    for (const spec of targets) {
      const fv = fileValueForEntry(file && Object.hasOwn(file.entries, spec.key) ? file.entries[spec.key] : undefined);
      const missing = probe.missingFor(spec);
      if (missing.length > 0) {
        summary.railUnsupported++;
        rows.push({
          key: spec.key, sqlKey: spec.sqlKey, status: "rail-unsupported", rail: "unsupported",
          file: fv, store: { state: "rail-unsupported", missingRequirements: missing },
        });
        continue;
      }
      let store;
      let status = "unavailable";
      let revisionDrift = false;
      await client.query("SAVEPOINT settings_diff_row");
      try {
        const readerKey = spec.key === "commerce.money_limits.v2" ? "commerce.money_limits.v2.owner" : spec.key;
        const reader = overrides.readers?.[readerKey] ?? (() => spec.read(client));
        const observed = await reader();
        await client.query("RELEASE SAVEPOINT settings_diff_row");
        if (observed && "refusal" in observed) {
          store = { state: "unavailable", code: observed.refusal, message: `Reader refused with ${observed.refusal}.` };
        } else if (observed?.present) {
          store = {
            state: "override",
            value: observed.value,
            revision: observed.revision ?? null,
            digest: computeSettingValueDigest(observed.value),
          };
        } else {
          const eff = observed?.effective;
          store = spec.fallback === null && eff === undefined
            ? { state: "absent", value: null }
            : { state: "fallback", value: eff !== undefined ? eff : spec.fallback };
        }
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT settings_diff_row");
        const rawMsg = error instanceof Error ? error.message : "";
        const code = sqlState(error) === "42501"
          ? "permission_denied"
          : rawMsg && /^[a-z][a-z0-9_]{0,63}$/u.test(rawMsg)
            ? rawMsg
            : "read_failed";
        store = { state: "unavailable", code, message: `Could not read ${spec.key} (${code}).` };
      }

      if (fv.state === "unreportable" || store.state === "unavailable") {
        status = "unavailable";
        summary.unavailable++;
      } else if (fv.state === "present") {
        if (store.state === "override" && canonicalEqual(fv.value, store.value)) {
          status = "in-sync";
          summary.inSync++;
        } else {
          status = "drift";
          summary.drift++;
          if (spec.revisioned && store.state === "override"
            && typeof fv.value === "object" && fv.value !== null && "revision" in fv.value
            && store.revision !== fv.value.revision) {
            revisionDrift = true;
          }
        }
      } else if (store.state === "override") {
        status = "store-only";
        summary.storeOnly++;
      } else {
        status = "default";
        summary.default++;
      }
      rows.push({
        key: spec.key, sqlKey: spec.sqlKey, status, rail: "supported",
        ...(revisionDrift ? { revisionDrift: true } : {}),
        file: fv, store,
      });
    }
    const unsupportedWithFile = rows.some(row => row.file.state === "present" && row.status === "rail-unsupported");
    const unavailableBlocking = rows.some(row => row.status === "unavailable" && (
      row.file.state === "present"
      || (row.store.code !== "tax_coverage_reader_unbound" && row.store.code !== "money_limits_reader_unbound")
    ));
    const state = appInvalid || rows.some(row => row.file.state === "unreportable")
      ? "invalid"
      : summary.drift > 0 || summary.storeOnly > 0 || unsupportedWithFile
        ? "drift"
        : (key && rows[0]?.status === "unavailable") || unavailableBlocking
          ? "unavailable"
          : "in-sync";
    return { schemaVersion: 1, configuration: file?.configuration ?? configuration ?? null, state, summary, rows };
  } finally {
    await client?.query("ROLLBACK").catch(() => {});
    client?.release();
    await pool.end();
  }
}

function renderDoBlock(statements) {
  const body = statements.join("\n");
  let tag = "$openlup_cas$";
  let index = 1;
  while (body.includes(tag)) {
    tag = `$openlup_cas_${index}$`;
    index += 1;
  }
  return `DO ${tag}\n${body}\n${tag};`;
}

function renderSqlForSpec(spec, validated, expectAbsent = false) {
  if (!expectAbsent) {
    if (spec.writeMode === "kv-revisioned-json") {
      const jsonLiteral = quoteSqlString(JSON.stringify(validated));
      return `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)\n`
        + `VALUES (${quoteSqlString(spec.sqlKey)}, ${spec.validatorFn}(${jsonLiteral}::jsonb)::text, NULL, now())\n`
        + `ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = NULL, updated_at = now();`;
    }
    if (spec.writeMode === "rpc-schedule") {
      const jsonLiteral = quoteSqlString(JSON.stringify(validated));
      return `SELECT public.commerce_install_checkout_recovery_reminder_schedule(${quoteSqlString(spec.sqlKey)}, ${jsonLiteral}::jsonb);`;
    }
    if (spec.writeMode === "kv-minor") {
      return `INSERT INTO public.commerce_settings (key, value_minor, value_text, updated_at)\n`
        + `VALUES (${quoteSqlString(spec.sqlKey)}, ${validated}, NULL, now())\n`
        + `ON CONFLICT (key) DO UPDATE SET value_minor = EXCLUDED.value_minor, value_text = NULL, updated_at = now();`;
    }
    const textLiteral = quoteSqlString(typeof validated === "number" ? String(validated) : JSON.stringify(validated));
    return `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)\n`
      + `VALUES (${quoteSqlString(spec.sqlKey)}, ${textLiteral}, NULL, now())\n`
      + `ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = NULL, updated_at = now();`;
  }
  const keyLiteral = quoteSqlString(spec.sqlKey);
  if (spec.writeMode === "rpc-schedule") {
    const jsonLiteral = quoteSqlString(JSON.stringify(validated));
    return renderDoBlock([
      "BEGIN",
      `  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${keyLiteral}, 0));`,
      `  IF EXISTS (SELECT 1 FROM public.commerce_settings WHERE key = ${keyLiteral}) THEN`,
      "    RAISE EXCEPTION 'commerce_setting_revision_conflict' USING ERRCODE = '40001';",
      "  END IF;",
      `  PERFORM public.commerce_install_checkout_recovery_reminder_schedule(${keyLiteral}, ${jsonLiteral}::jsonb);`,
      "END;",
    ]);
  }
  const valueExpr = spec.writeMode === "kv-revisioned-json"
    ? `${spec.validatorFn}(${quoteSqlString(JSON.stringify(validated))}::jsonb)::text`
    : spec.writeMode === "kv-minor"
      ? `${validated}`
      : quoteSqlString(typeof validated === "number" ? String(validated) : JSON.stringify(validated));
  const insertCols = spec.writeMode === "kv-minor"
    ? "(key, value_minor, value_text, updated_at)"
    : "(key, value_text, value_minor, updated_at)";
  return renderDoBlock([
    "DECLARE v_inserted text;",
    "BEGIN",
    `  INSERT INTO public.commerce_settings ${insertCols}`,
    `  VALUES (${keyLiteral}, ${valueExpr}, NULL, now())`,
    "  ON CONFLICT (key) DO NOTHING RETURNING key INTO v_inserted;",
    "  IF v_inserted IS NULL THEN",
    "    RAISE EXCEPTION 'commerce_setting_revision_conflict' USING ERRCODE = '40001';",
    "  END IF;",
    "END;",
  ]);
}

function mapApplyValidationError(error) {
  const code = error instanceof Error ? error.message : "commerce_setting_apply_unsupported";
  if (refusalCatalogue().has(code)) return makeRefusal(code);
  return makeRefusal("commerce_setting_apply_unsupported", { hint: error instanceof Error ? error.message : "Validation failed." });
}

async function applySettings({ database, app, configuration, dryRun, exportSql, expectedRevision, expectedDigest, targets }) {
  const domains = await loadDomainCapabilities();
  const registry = buildInstalledSettingsRegistry(domains);
  const byKey = new Map(registry.map(spec => [spec.key, spec]));
  const expectAbsent = expectedDigest === "absent" || expectedDigest === "null";

  if (exportSql) {
    if (expectedDigest !== undefined && !expectAbsent) {
      return makeRefusal("commerce_setting_apply_unsupported", {
        hint: "--export-sql supports --expected-digest absent only; run live --database-url apply for 64-hex digest CAS.",
      });
    }
    const statements = [];
    const results = [];
    for (const target of targets) {
      const spec = byKey.get(target.key);
      if (!spec || !spec.exportSqlSupported) {
        return spec?.writeMode === "operational-control-forbidden"
          ? makeRefusal("operational_control_forbidden")
          : makeRefusal("commerce_setting_apply_unsupported");
      }
      if (exportSql.rail === "managed" && !spec.managedSupported) {
        return makeRefusal("commerce_setting_apply_rail_unsupported", {
          hint: `${spec.key} requires native PostgreSQL tables/routines and cannot be exported for the managed rail.`,
        });
      }
      if (hasNullByte(target.value)) {
        return makeRefusal("commerce_setting_apply_unsupported", { hint: `${spec.key} contains a NUL byte not supported by PostgreSQL.` });
      }
      let validated;
      try { validated = spec.validate(target.value); } catch (error) { return mapApplyValidationError(error); }
      const sql = renderSqlForSpec(spec, validated, expectAbsent);
      statements.push(sql);
      results.push({
        key: spec.key, sqlKey: spec.sqlKey, action: "sql-generated",
        ...(spec.revisioned ? { revision: validated.revision } : {}), sql,
      });
    }
    const script = `BEGIN;\nSET LOCAL standard_conforming_strings = on;\n${statements.join("\n")}\nCOMMIT;\n`;
    return { schemaVersion: 1, mode: "export-sql", configuration: configuration ?? null, rail: exportSql.rail, dryRun: false, results, sql: script };
  }

  if (app) {
    const resolvedApp = resolve(app);
    const { createSettingsBindings } = await import(pathToFileURL(resolvedApp).href);
    const preloaded = await createSettingsBindings({ db: undefined, configuration });
    if (preloaded && !("configurationIds" in preloaded)) {
      let authority = preloaded.policyAuthority;
      let starterDefaultFallback = false;
      if (authority === undefined && typeof preloaded.stockSourceKey === "string" && preloaded.stockSourceKey.startsWith("starter-demo:")) {
        starterDefaultFallback = true;
        const siblingConfigPath = resolve(dirname(resolvedApp), "store.config.ts");
        if (existsSync(siblingConfigPath)) {
          try {
            const siblingConfig = await import(pathToFileURL(siblingConfigPath).href);
            const selected = typeof siblingConfig.selectConfiguration === "function"
              ? siblingConfig.selectConfiguration(configuration ?? preloaded.file?.configuration)
              : undefined;
            authority = selected && Object.hasOwn(selected, "policyAuthority") && selected.policyAuthority !== undefined
              ? selected.policyAuthority
              : "repo";
          } catch {
            authority = "repo";
          }
        } else {
          authority = "repo";
        }
      }
      if (authority === "repo") {
        const hint = starterDefaultFallback
          ? "Observed: starter settings binding omitted policyAuthority and sibling owned/store.config.ts defaults to policyAuthority: 'repo'. Cause: direct database settings apply is refused while repository configuration owns policy (the next ./lifecycle up would overwrite DB writes). Fix: forward policyAuthority: resolvePolicyAuthority(config) from owned/settings-host.ts, or set policyAuthority: 'database' explicitly in owned/store.config.ts if database-managed settings are intended."
          : "Observed: application uses policyAuthority: 'repo'. Cause: direct database settings apply is refused while repository configuration owns policy. Fix: edit your application configuration (or set policyAuthority: 'database' explicitly if database-managed settings are intended) and re-run installation.";
        return makeRefusal("commerce_setting_apply_unsupported", {
          path: ["policyAuthority"],
          rule: "Direct database settings apply is refused while policyAuthority is 'repo' (repository configuration owns policy).",
          hint,
          remediation: {
            retry: false,
            action: "Edit your application configuration and re-run installation (or switch policyAuthority to 'database'), then re-run openlup settings diff / apply.",
            command: "npm --silent run settings -- diff --app <module> --database-url <read-capable-url> --json",
          },
        });
      }
      if (authority !== undefined && authority !== "database") {
        return makeRefusal("commerce_setting_apply_unsupported", {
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
    }
  }

  const pool = await createPool(database);
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    let overrides = {};
    if (app) {
      const { createSettingsBindings } = await import(pathToFileURL(resolve(app)).href);
      overrides = await createSettingsBindings({ db: client, configuration });
    }
    const targetSpecs = targets.map(t => byKey.get(t.key)).filter(Boolean);
    const probe = await probeRailCapabilities(client, targetSpecs);
    for (const spec of targetSpecs) {
      const missing = probe.missingFor(spec);
      if (missing.length > 0) {
        await client.query("ROLLBACK").catch(() => {});
        return makeRefusal("commerce_setting_apply_rail_unsupported", {
          hint: `${spec.key} requires ${missing.join(", ")} on the target PostgreSQL rail.`,
        });
      }
    }

    const results = [];
    for (const target of targets) {
      const spec = byKey.get(target.key);
      if (!spec || spec.writeMode === "read-only-ledger") return (await client.query("ROLLBACK").catch(() => {}), makeRefusal("commerce_setting_apply_unsupported"));
      if (spec.writeMode === "operational-control-forbidden") return (await client.query("ROLLBACK").catch(() => {}), makeRefusal("operational_control_forbidden"));
      if (hasNullByte(target.value)) return (await client.query("ROLLBACK").catch(() => {}), makeRefusal("commerce_setting_apply_unsupported", { hint: `${spec.key} contains a NUL byte not supported by PostgreSQL.` }));
      let validated;
      try { validated = spec.validate(target.value); } catch (error) { await client.query("ROLLBACK").catch(() => {}); return mapApplyValidationError(error); }

      if (spec.writeMode === "host-cas") {
        if (expectedDigest !== undefined) {
          await client.query("ROLLBACK").catch(() => {});
          return makeRefusal("commerce_setting_apply_unsupported", {
            hint: `${spec.key} uses host-scoped revision CAS rather than commerce_settings digest CAS.`,
          });
        }
        const expected = expectedRevision === undefined ? undefined : expectedRevision === "null" ? null : expectedRevision;
        const hostWriter = overrides.writers?.[spec.key];
        if (hostWriter) {
          const outcome = await hostWriter({ value: validated, expectedRevision: expected });
          if (outcome && "refusal" in outcome) {
            await client.query("ROLLBACK").catch(() => {});
            return refusalCatalogue().has(outcome.refusal)
              ? makeRefusal(outcome.refusal, { ...(outcome.path ? { path: outcome.path } : {}), ...(outcome.hint ? { hint: outcome.hint } : {}) })
              : makeRefusal("commerce_setting_apply_unavailable", { hint: outcome.hint ?? `Rejected by ${outcome.refusal}.` });
          }
          results.push({ key: spec.key, sqlKey: null, action: outcome.action, revision: outcome.revision ?? null });
          continue;
        }
        if (spec.key === "commerce.money_limits.v2") {
          if (expectedRevision === undefined) {
            await client.query("ROLLBACK").catch(() => {});
            return makeRefusal("commerce_setting_revision_conflict", {
              hint: "Pass --expected-revision <integer-or-null> when applying commerce.money_limits.v2.",
            });
          }
          const parsedRev = expected === null ? null : /^[1-9][0-9]*$/u.test(expected) ? Number(expected) : NaN;
          if (parsedRev !== null && !Number.isSafeInteger(parsedRev)) {
            await client.query("ROLLBACK").catch(() => {});
            return makeRefusal("commerce_setting_revision_conflict");
          }
          const casResult = await spec.installCas(client, validated, parsedRev);
          if (casResult.kind === "refused") {
            await client.query("ROLLBACK").catch(() => {});
            const code = casResult.code === "money_limits_revision_conflict"
              ? "commerce_setting_revision_conflict"
              : refusalCatalogue().has(casResult.code)
                ? casResult.code
                : "commerce_setting_apply_unavailable";
            return makeRefusal(code, { hint: casResult.remedy });
          }
          results.push({ key: spec.key, sqlKey: null, action: "updated", revision: String(casResult.revision) });
          continue;
        }
        await client.query("ROLLBACK").catch(() => {});
        return makeRefusal("commerce_setting_apply_unavailable", {
          hint: `Supply a host writer under writers["${spec.key}"] via --app <module> to apply ${spec.key}.`,
        });
      }

      const { rows } = await client.query(
        "SELECT value_text, value_minor FROM public.commerce_settings WHERE key = $1 FOR UPDATE",
        [spec.sqlKey],
      );
      const corruptSentinel = Symbol("corrupt");
      let currentPresent = rows.length > 0;
      let currentValue;
      let currentRevision = null;
      if (currentPresent) {
        try {
          if (spec.writeMode === "kv-minor") {
            currentValue = rows[0].value_minor === null || rows[0].value_minor === undefined ? corruptSentinel : validateShippingFlatMinor(Number(rows[0].value_minor));
          } else if (spec.writeMode === "kv-text-int") {
            currentValue = validateMinimumBaseUnits(rows[0].value_text);
          } else {
            currentValue = typeof rows[0].value_text === "string" ? JSON.parse(rows[0].value_text) : corruptSentinel;
            currentRevision = currentValue && typeof currentValue === "object" && typeof currentValue.revision === "string"
              ? currentValue.revision : null;
          }
        } catch {
          currentValue = corruptSentinel;
          currentRevision = null;
        }
      }

      if (expectedRevision !== undefined) {
        const expected = expectedRevision === "null" ? null : expectedRevision;
        if (currentRevision !== expected) {
          await client.query("ROLLBACK").catch(() => {});
          return makeRefusal("commerce_setting_revision_conflict", {
            hint: `Expected revision ${JSON.stringify(expected)}, installed revision is ${JSON.stringify(currentRevision)}.`,
          });
        }
      }

      if (expectAbsent && currentPresent) {
        await client.query("ROLLBACK").catch(() => {});
        return makeRefusal("commerce_setting_revision_conflict", {
          hint: `Expected ${spec.key} to be absent, but a stored row is already present.`,
        });
      }

      if (expectedDigest !== undefined && !expectAbsent) {
        const currentDigest = currentPresent && currentValue !== corruptSentinel ? computeSettingValueDigest(currentValue) : null;
        if (currentDigest !== expectedDigest) {
          await client.query("ROLLBACK").catch(() => {});
          return makeRefusal("commerce_setting_revision_conflict", {
            hint: `Expected digest ${expectedDigest} for ${spec.key}, installed digest is ${currentDigest ?? "absent"}.`,
          });
        }
      }

      if (currentPresent && currentValue !== corruptSentinel && canonicalEqual(validated, currentValue)) {
        results.push({
          key: spec.key, sqlKey: spec.sqlKey, action: "unchanged",
          ...(spec.revisioned ? { revision: validated.revision } : {}),
        });
        continue;
      }
      if (spec.revisioned && currentPresent && currentRevision !== null && validated.revision === currentRevision) {
        await client.query("ROLLBACK").catch(() => {});
        return makeRefusal("commerce_setting_revision_unchanged", {
          hint: `${spec.key} payload differs from installed row while keeping revision ${JSON.stringify(currentRevision)}.`,
        });
      }

      const insertIfAbsentOnly = expectAbsent || (!currentPresent && expectedRevision === "null");
      try {
        if (insertIfAbsentOnly) {
          if (spec.writeMode === "rpc-schedule") {
            await client.query(
              "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
              [spec.sqlKey],
            );
            const existing = await client.query(
              "SELECT 1 FROM public.commerce_settings WHERE key = $1 FOR UPDATE",
              [spec.sqlKey],
            );
            if (existing.rows.length > 0) {
              await client.query("ROLLBACK").catch(() => {});
              return makeRefusal("commerce_setting_revision_conflict", {
                hint: `Concurrent write installed ${spec.key} while expecting absent row.`,
              });
            }
            await spec.install(client, validated);
          } else {
            let inserted;
            if (spec.writeMode === "kv-revisioned-json") {
              inserted = await client.query(
                `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)
                 VALUES ($1, ${spec.validatorFn}($2::jsonb)::text, NULL, now())
                 ON CONFLICT (key) DO NOTHING RETURNING key`,
                [spec.sqlKey, JSON.stringify(validated)],
              );
            } else if (spec.writeMode === "kv-minor") {
              inserted = await client.query(
                `INSERT INTO public.commerce_settings (key, value_minor, value_text, updated_at)
                 VALUES ($1, $2, NULL, now())
                 ON CONFLICT (key) DO NOTHING RETURNING key`,
                [spec.sqlKey, validated],
              );
            } else {
              const text = typeof validated === "number" ? String(validated) : JSON.stringify(validated);
              inserted = await client.query(
                `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)
                 VALUES ($1, $2, NULL, now())
                 ON CONFLICT (key) DO NOTHING RETURNING key`,
                [spec.sqlKey, text],
              );
            }
            if (!inserted.rows.length) {
              await client.query("ROLLBACK").catch(() => {});
              return makeRefusal("commerce_setting_revision_conflict", {
                hint: `Concurrent write installed ${spec.key} while expecting absent row.`,
              });
            }
          }
        } else if (spec.writeMode === "kv-revisioned-json") {
          await client.query(
            `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)
             VALUES ($1, ${spec.validatorFn}($2::jsonb)::text, NULL, now())
             ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = NULL, updated_at = now()`,
            [spec.sqlKey, JSON.stringify(validated)],
          );
        } else if (spec.writeMode === "rpc-schedule") {
          await spec.install(client, validated);
        } else if (spec.writeMode === "kv-minor") {
          await client.query(
            `INSERT INTO public.commerce_settings (key, value_minor, value_text, updated_at)
             VALUES ($1, $2, NULL, now())
             ON CONFLICT (key) DO UPDATE SET value_minor = EXCLUDED.value_minor, value_text = NULL, updated_at = now()`,
            [spec.sqlKey, validated],
          );
        } else {
          const text = typeof validated === "number" ? String(validated) : JSON.stringify(validated);
          await client.query(
            `INSERT INTO public.commerce_settings (key, value_text, value_minor, updated_at)
             VALUES ($1, $2, NULL, now())
             ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = NULL, updated_at = now()`,
            [spec.sqlKey, text],
          );
        }
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        const state = sqlState(error);
        if (error instanceof domains.commerceServer.CheckoutRecoveryScheduleChangeBlockedError) {
          return makeRefusal("commerce_setting_apply_unavailable", {
            hint: `Blocked by open checkout recovery episodes (${error.blockingOrders}). Wait for open orders to settle before updating checkout_recovery_reminders.`,
          });
        }
        if (state === "42883") {
          return makeRefusal("commerce_setting_apply_rail_unsupported", { hint: `${spec.key} SQL routine is absent on the target rail.` });
        }
        if (state === "22023") {
          const msg = error instanceof Error ? error.message : "";
          return refusalCatalogue().has(msg) ? makeRefusal(msg) : makeRefusal("commerce_setting_apply_unsupported", { hint: msg || undefined });
        }
        throw error;
      }
      results.push({
        key: spec.key, sqlKey: spec.sqlKey, action: "updated",
        ...(spec.revisioned ? { revision: validated.revision } : {}),
      });
    }

    if (dryRun) await client.query("ROLLBACK");
    else await client.query("COMMIT");
    return {
      schemaVersion: 1, mode: dryRun ? "dry-run" : "live", configuration: configuration ?? null,
      rail: probe.inferredRail, dryRun, results,
    };
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {});
    if (error instanceof Error && error.message === "NODE_PG_FORCE_NATIVE") throw error;
    return makeRefusal("commerce_setting_apply_unavailable", {
      hint: error instanceof Error && refusalCatalogue().has(error.message)
        ? refusalCatalogue().get(error.message).hint
        : "Check write privileges, database connectivity, and blocking preconditions, then retry settings apply.",
    });
  } finally {
    client?.release();
    await pool.end();
  }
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
  const host = {
    bind: bindSettings,
    loadCheck: loadSettingsCheck,
    readDatabaseUrlFile,
    diff: diffSettings,
    apply: applySettings,
    formatPreview: formatSettingsPreview,
  };
  // eslint-disable-next-line openlup/import-boundaries -- tool entry loads the existing installed server subpath only for settings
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
  while (/^--(?:app|configuration|database-url|database-url-file)(?:=|$)/u.test(settingsArgs[commandIndex] ?? "")) {
    const inline = settingsArgs[commandIndex].includes("=");
    if (!inline && /^-./u.test(settingsArgs[commandIndex + 1] ?? "")) break;
    commandIndex += inline ? 1 : 2;
  }
  if (settingsArgs[commandIndex] === "mcp") {
    const mcpArgs = ["mcp", ...settingsArgs.slice(0, commandIndex), ...settingsArgs.slice(commandIndex + 1)];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    // eslint-disable-next-line openlup/import-boundaries -- tool entry uses the same public preview contract as the catalogue generator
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
