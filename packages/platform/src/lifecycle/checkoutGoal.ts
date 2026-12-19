import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { z } from "zod";
import { storefrontRegistry } from "../storefront/registry/index.js";
import type { CheckoutGoal, CheckoutGoalReport, CheckoutGoalRequirement, Finding, StorefrontFlowDescriptor } from "./storefrontContracts.js";
import { evaluateObservedStorefrontFlow, observeStorefront } from "./storefrontFlowReadiness.js";
import type { StorefrontPurchaseEvidence, StorefrontVerdict } from "./storefrontVerdict.js";
import { hasStorefrontPurchaseEvidence, knownTiers } from "./storefrontVerdictSchema.js";

export type { CheckoutGoal } from "./storefrontContracts.js";

const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const line = z.strictObject({
  sku: z.string().regex(/\S/u), quantity: z.number().int().positive(), mode: z.enum(["one_time", "subscription"]),
});
const originalGoal = z.strictObject({
  configuration: z.string().regex(/^\S+$/u),
  client: z.enum(["managed", "owned"]),
  lines: z.array(line).min(1),
  cadenceDays: z.number().int().positive().optional(),
  capabilities: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/u)).optional(),
});
const sku = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u);
const quantity = z.number().int().min(1).max(99);
const cadenceDays = z.number().int().min(1).max(3660);
const keyed = line.omit({ sku: true }).extend({ lineKey: key, quantity });
const bundle = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u),
  choices: z.array(z.strictObject({ sku, quantity })).min(1).max(50)
    .refine(items => new Set(items.map(item => item.sku)).size === items.length).optional(),
});
const keyedGoal = originalGoal.extend({
  schemaVersion: z.literal(2),
  configuration: key,
  lines: z.array(z.union([keyed.extend({ sku }), keyed.extend({ bundle })])).min(1).max(50),
  cadenceDays: cadenceDays.optional(),
  groups: z.array(z.strictObject({ cadenceDays, lineKeys: z.array(key).min(1).max(50) })).min(2).max(50).optional(),
  expectedTotal: z.strictObject({ amountMinor: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/u) }).optional(),
}).refine(({ lines }) => {
  const products = lines.filter(item => "sku" in item);
  return new Set(lines.map(item => item.lineKey)).size === lines.length
    && new Set(products.map(item => [item.mode, item.sku].join(":"))).size === products.length;
}, { path: ["lines"], message: "Use a unique lineKey and one line per SKU and purchase mode." })
  .refine(goal => !goal.expectedTotal || goal.cadenceDays !== undefined,
    { path: ["expectedTotal"], message: "Only subscription proofs observe the paid amount." })
  .refine(({ groups, lines, cadenceDays }) => {
    if (!groups) return true;
    const remaining = new Set(lines.filter(line => line.mode === "subscription").map(line => line.lineKey));
    return groups[0]?.cadenceDays === cadenceDays && groups.every((group, i) =>
      group.cadenceDays > (groups[i - 1]?.cadenceDays ?? 0) && group.lineKeys.every(key => remaining.delete(key))) && !remaining.size;
  }, { path: ["groups"], message: "Partition every recurring line once, starting at cadenceDays in increasing order." });

/** Accepted read-only checkout selection. Mixed carts reach the capability check for an actionable refusal. @experimental */
export const checkoutGoalSchema: z.ZodType<CheckoutGoal> = z.union([originalGoal, keyedGoal]).refine(goal => goal.lines.some(line => line.mode === "subscription") === (goal.cadenceDays !== undefined),
  { path: ["cadenceDays"], message: "Supply cadenceDays exactly when the selection contains a subscription." });

/** All installed v1 flow descriptors, in registry order. @experimental */
export const storefrontFlows: readonly StorefrontFlowDescriptor[] = storefrontRegistry.flows;

/** @internal */
export function checkoutFlows(goal: CheckoutGoal): readonly StorefrontFlowDescriptor[] {
  return storefrontRegistry.checkoutFlows[goal.lines.some(line => line.mode === "subscription") ? "subscription" : "one_time"];
}

/** Look up the installed result required for one scenario and tier. @experimental */
export function storefrontScenarioResult(id: string, tier: string, goal?: CheckoutGoal): "passed" | "safety_only" | undefined {
  for (const flow of goal ? checkoutFlows(goal) : storefrontFlows) {
    const row = flow.tiers.find(item => item.id === tier)?.scenarios.find(item => item.id === id);
    if (row) return row.result;
  }
  // A filtered run may explicitly target a supplemental scenario outside the default matrix.
  const scenario = storefrontRegistry.scenarios.find(item => item.id === id);
  if (!scenario || !knownTiers.some(item => item === tier)) return undefined;
  return scenario.control.kind === "none" ? "safety_only" : "passed";
}

function selectionKey(lines: readonly { sku: string; quantity: number }[]): string {
  return JSON.stringify(lines.map(line => JSON.stringify([line.sku, line.quantity])).sort());
}

type Admission = NonNullable<StorefrontReadinessObservation["checkoutSelection"]>;

function sameCheckoutLines(lines: Admission["lines"] | StorefrontPurchaseEvidence["lines"], goal: CheckoutGoal): boolean {
  if (!lines || lines.length !== goal.lines.length) return false;
  const observed = lines;
  return Array.isArray(observed) && goal.lines.every((item, index) => {
    const actual = lines[index];
    if (!actual || actual.quantity !== item.quantity || actual.mode !== item.mode || actual.lineKey !== item.lineKey) return false;
    const bundle = "bundle" in actual ? actual.bundle : undefined;
    if (!("bundle" in item) || !item.bundle) return actual.sku === item.sku && bundle === undefined;
    if (actual.sku !== undefined || bundle?.code !== item.bundle.code) return false;
    const choices = bundle.choices;
    if (item.bundle.choices === undefined) return choices === undefined;
    return Array.isArray(choices) && choices.length === item.bundle.choices.length && item.bundle.choices.every((choice, i) =>
      choices[i]?.sku === choice.sku && choices[i]?.quantity === choice.quantity);
  });
}

function sameGroups(actual: Admission["groups"], goal: CheckoutGoal): boolean {
  const groups = goal.schemaVersion === 2 ? goal.groups : undefined;
  if (groups === undefined) return actual === undefined;
  return Array.isArray(actual) && actual.length === groups.length && groups.every((group, i) => {
    const observed = actual[i];
    return observed?.cadenceDays === group.cadenceDays && Array.isArray(observed.lineKeys)
      && observed.lineKeys.length === group.lineKeys.length && group.lineKeys.every((key, j) => observed.lineKeys[j] === key);
  });
}

function proofMismatch(verdict: StorefrontVerdict, goal: CheckoutGoal): string | undefined {
  if (verdict.harness.runnerVersion !== verdict.build.packages.find(pkg => pkg.name === "@openlup/platform")?.version) {
    return "The runner version differs from the observed platform version.";
  }
  if (verdict.tier !== "postgres_sandbox" || !storefrontRegistry.checkoutEvidence.includes(verdict.scenario)) return;
  const purchase = verdict.purchaseEvidence;
  if (!purchase || !hasStorefrontPurchaseEvidence(verdict)) return "PostgreSQL purchase observations are missing or inconsistent.";
  if (purchase.schemaVersion !== goal.schemaVersion) return "The purchase proof uses a different checkout selection version.";
  if (goal.schemaVersion === 2 && !sameCheckoutLines(purchase.lines, goal)) {
    return "The observed source keys, order, modes, SKUs and quantities must match the requested checkout.";
  }
  const total = goal.schemaVersion === 2 && goal.expectedTotal;
  if (total && verdict.scenario === "paid_pending_activation"
    && (purchase.settledMinor !== total.amountMinor || purchase.currency !== total.currency)) {
    return `The purchase settled for ${purchase.settledMinor} ${purchase.currency} in minor units. Expected ${total.amountMinor} ${total.currency}.`;
  }
  if (purchase.client !== goal.client || purchase.cadenceDays !== goal.cadenceDays
    || (goal.schemaVersion === undefined && selectionKey(purchase.lines) !== selectionKey(goal.lines))) {
    return "The observed checkout client, quantities, SKUs and initial cadence must match the requested selection.";
  }
}

type Observation = Partial<StorefrontReadinessObservation>;
type GoalFinding = CheckoutGoalReport["findings"][number];

/** @internal The goal and the detailed flow report consume the same observations and controls. */
export function assessCheckout(goal: CheckoutGoal, input: Observation) {
  const { observation, judged, malformed } = observeStorefront(input);
  const { build, bindingFile } = observation;
  const recheck = "Rerun checkout verification with the same application and selection.";
  const findings: GoalFinding[] = [];
  const issue = (code: string, observed: string, cause: string, fix: string, file: string) =>
    findings.push({ code, observed, cause, fix, recheck, file });
  const parsed = checkoutGoalSchema.safeParse(goal);
  if (!parsed.success) {
    issue("checkout_goal_invalid", "The checkout selection is invalid.", parsed.error.issues[0]!.message,
      "Check configuration, client, SKU quantities, purchase modes and subscription cadence.", "checkout.json");
    return { flows: [], checkoutGoal: { ok: false, goal, requirements: [], findings } };
  }
  const subscription = goal.lines.some(line => line.mode === "subscription");
  const mixed = subscription && goal.lines.some(line => line.mode === "one_time");
  const box = goal.schemaVersion === 2 && goal.lines.some(item => item.bundle);
  const groups = goal.schemaVersion === 2 && goal.groups;
  const discount = goal.capabilities?.includes("mixed_extra");
  if (box) issue("checkout_bundle_unproven", "The installed purchase proof observes SKU lines only.",
    "Host admission cannot prove the price, tax or renewal of individual box components.",
    "Check offer.bundleOffers and verify the allocation, renewal and refund against the installed host.", "owned/store.config.ts");
  if (groups) issue("checkout_groups_unproven", "The installed proof observes one recurring schedule.",
    "One activation cannot establish independent payment and delivery for each group.",
    "Verify each group separately before offering multiple schedules.", "owned/store.config.ts");
  const rules = storefrontRegistry.checkoutRules.filter(rule => rule.when === "always"
    || (rule.when === "subscription" ? subscription : mixed))
    .map(rule => goal.schemaVersion === 2 && rule.localV2 ? { ...rule, flows: rule.localV2.flows } : rule);
  const localRules = goal.schemaVersion === 2 ? rules.filter(rule => rule.localV2?.flows.length) : [];
  const limitations = subscription ? [] : [
    "One-time verification covers host admission of these lines and the required storefront flows. It does not establish a charge or settlement amount for this cart.",
  ];
  const scope = goal.schemaVersion === 2 ? { scope: "local_profile" as const, limitations: [
    "Only the selected installation, profile and checkout client are assessed. Live payment qualification is separate.",
    ...localRules.map(rule => rule.localV2!.limitation), ...limitations,
  ] } : subscription ? {} : { limitations };
  const required = new Set([...rules.map(rule => rule.capability), ...(goal.capabilities ?? [])]);
  const capabilities = storefrontRegistry.capabilities.map(capability => localRules.some(rule => rule.capability === capability.id)
    ? { ...capability, level: "local_only" } : capability);
  const guide = (id: string) => `reference/storefront-capabilities.md#${id}`;
  for (const id of required) {
    const capability = capabilities.find(item => item.id === id);
    if (id === "mixed_extra") {
      issue("checkout_promotion_unproven", "The installed proof does not identify a fixed discount on the extra.",
        "The amount alone cannot establish which line received the saving.",
        "Check acquisition settings, the active campaign and shipping threshold. Verify that only the loose unit is discounted.", "owned/store.config.ts");
    } else if (capability?.level === "unsupported") {
      issue(id === "mixed_purchase_modes_per_order" ? "checkout_mixed_purchase_modes_unsupported" : "checkout_capability_unsupported",
        `${id} is unsupported in this version.`, capability.statement + ".", capability.meanwhile!, guide(id));
    } else if ((capability?.level !== "supported" && capability?.level !== "local_only")
      || !rules.some(rule => rule.capability === id && rule.flows.length)) {
      issue("checkout_capability_unproven", `No checkout proof covers ${id} for this selection.`,
        "An installed capability needs a matching observation before this goal can pass.",
        "Check the installed capability and supply a matching flow and proof.", "reference/storefront-capabilities.md");
    }
  }

  const packages = build?.packages ?? [];
  const packageNames = ["@openlup/core", "@openlup/outbox", "@openlup/platform"];
  const complete = input.checkoutInventoryComplete === true && packageNames.every(name =>
    packages.filter(pkg => pkg.name === name).length === 1 && packages.some(pkg => pkg.name === name && pkg.version?.trim()));
  if (!complete) issue("checkout_inventory_incomplete", "The installation inventory is incomplete.",
    "The host must load each checkout package exactly once at the version in the storefront build.",
    "Verify the complete loadedPackages inventory for core, outbox and platform, then rebuild the storefront with those versions.", "package-lock.json");
  const profile = input.configurations?.includes(goal.configuration);
  if (!profile) issue("checkout_profile_unobserved", `Configuration ${goal.configuration} was not observed.`,
    "The candidate configuration and declared proof profile must match the goal.",
    "Select the same configuration in the application and proof declaration, then collect its proofs.", "owned/storefront-proof.json");
  const client = goal.client === input.checkoutClient && build?.proofFile
    && build.clients.filter(item => item.name === goal.client && item.digest).length === 1;
  if (!client) issue("checkout_client_mismatch", `The ${goal.client} checkout build was not confirmed.`,
    "The served checkout, its build digest and the proof declaration must be observed together.",
    "Build the selected client and observe the checkout route it actually serves.", "owned/storefront-proof.json");
  const selection = input.checkoutSelection;
  const admitted = selection?.accepted === true && selection.schemaVersion === goal.schemaVersion
    && selection.configuration === goal.configuration && selection.cadenceDays === goal.cadenceDays
    && sameCheckoutLines(selection.lines, goal) && sameGroups(selection.groups, goal);
  if (!admitted && (!mixed || goal.schemaVersion === 2)) issue(selection ? "checkout_selection_refused" : "checkout_selection_unobserved",
    selection?.accepted ? "The accepted selection is incomplete or differs from the goal." : selection?.code ?? "No accepted selection was observed.",
    "The host must admit the same configuration, version, line keys, order, SKUs, quantities, modes and cadence.",
    groups ? "Check offer.independentRenewals and each cadence. Assign each recurring line once."
      : box ? "Check offer.purchaseSelectionVersion, offer.bundleSales and offer.bundleOffers. Keep the extra on its own line."
        : mixed && goal.schemaVersion === 2 ? "Check offer.purchaseSelectionVersion, purchase modes and cadence. Disable introductory offers for the US mixed profile."
          : "Validate the requested cart against the active offer and report its accepted configuration, lines and cadence in checkoutSelection.",
    "owned/store.config.ts");
  if (malformed) issue("checkout_verdict_invalid", "A supplied storefront verdict is unreadable.",
    "An incomplete proof set cannot establish a checkout goal.", "Regenerate the affected verdict on the current build.", "owned/storefront-proof.json");

  const flows = checkoutFlows(goal).map(descriptor => evaluateObservedStorefrontFlow(descriptor, {
    ...observation, configurations: [goal.configuration],
    // Full runs include supplemental previews for scenarios required only on PostgreSQL.
    // Scope observations to this flow's slots, leaving the required tiers and widths intact.
    verdicts: observation.verdicts.filter(row => row.profile === goal.configuration &&
      descriptor.tiers.some(tier => tier.id === row.tier && tier.scenarios.some(item => item.id === row.scenario))),
  }, judged, verdict => proofMismatch(verdict, goal)));
  const add = (code: string, rows: readonly Finding[], file: string) => {
    for (const row of rows) findings.push({ code, file, ...row });
  };
  for (const flow of flows) {
    add("checkout_flow_unsupported", flow.supported.findings, "reference/storefront-scenarios.md");
    add("checkout_binding_missing", flow.bound.findings, bindingFile);
    add("checkout_proof_missing", flow.proven.findings, "owned/storefront-proof.json");
  }
  const requirements = [...required].map((id): CheckoutGoalRequirement => {
    const capability = capabilities.find(item => item.id === id);
    const rule = rules.find(item => item.capability === id);
    const linked = rule?.flows.map(name => flows.find(flow => flow.id === name)) ?? [];
    const bound = Boolean(profile && client && admitted && linked.length && linked.every(flow => flow?.bound.state === "met"));
    const proven = !box && !groups && !discount && complete && bound && !malformed && linked.every(flow => flow?.supported.state === "met" && flow.proven.state === "met");
    return {
      id, support: capability?.level ?? "unknown", guide: capability ? guide(id) : "reference/storefront-capabilities.md",
      configuration: bound ? "bound" : input.checkoutSelection?.accepted === false ? "refused" : "unconfirmed",
      proof: proven ? "proven" : linked.some(flow => flow && flow.proven.state !== "not_run") ? "unmet" : "not_run",
      action: capability?.level === "unsupported" ? capability.closedBy === "platform" ? "change_platform" : "extend_app"
        : !rule || !complete || !profile || !input.checkoutSelection ? "unknown" : proven ? "ready" : "configure",
      flows: rule?.flows ?? [],
    };
  });
  const ok = findings.length === 0 && requirements.every(item => item.action === "ready");
  return { flows, checkoutGoal: { ok, goal, ...scope, requirements, findings } };
}

/** Assess an example purchase using supplied observations only. No order or network call is made. @experimental */
export function evaluateCheckoutGoal(goal: CheckoutGoal, input: Observation = {}): CheckoutGoalReport {
  return assessCheckout(goal, input).checkoutGoal;
}
