import type { PageHandle, StorefrontScenario } from "./contracts.js";
import { fieldStatus } from "./runnerJudgement.js";
import type { Locator, Measured, Observation } from "./runnerTrace.js";
import { BUYER_FIELDS, type FieldNeed, type Measurement, type PageTarget, type Progress } from "./runnerTypes.js";
import { describeError, fieldFillable, visible, whyHidden } from "./runnerValidation.js";

function project(found: Measurement | null): Measured | null {
  return found === null ? null : {
    visible: visible(found), fillable: fieldFillable(found), hidden: whyHidden(found), box: found.width > 0 && found.height > 0,
  };
}

export function createPageInteraction(input: {
  readonly page: PageHandle;
  readonly scenario: StorefrontScenario;
  readonly buyer: Record<string, string | boolean>;
  readonly declaredBuyer: readonly string[];
  readonly entryPath: string | undefined;
  readonly locators: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly quietMs: number;
  readonly checksAnchors: (index: number) => boolean;
  readonly record: (event: Observation) => void;
  readonly pageOperation: (operation: "anchors" | "find" | "observeOffers" | "perform" | "settled" | "navigate") => void;
}) {
  const { page, scenario, buyer, declaredBuyer, entryPath, locators, timeoutMs, quietMs, checksAnchors, record, pageOperation } = input;
  const resolve = (namespace: Locator["namespace"], name: string): { observed: Locator; target: PageTarget } => {
    const locator = namespace === "field" ? undefined : locators[`${namespace}:${name}`];
    return locator === undefined
      ? { observed: { namespace, name, source: "markup" }, target: { attribute: namespace, value: name } }
      : { observed: { namespace, name, source: namespace === "state" ? "states" : "actions" }, target: { locator } };
  };

  const sampleAnchors = async (step: number, sample: "diagnostic" | "settled") => {
    pageOperation("anchors");
    const names = [...await page.anchors(locators)];
    record({ kind: "anchors", step, sample, names });
  };
  const lookup = async (step: number, observed: Locator, target: PageTarget, bound: number) => {
    pageOperation("find");
    const measurement = project(await page.find(target, { timeoutMs: bound }));
    record({ kind: "lookup", step, target: observed, measurement });
    return measurement;
  };
  const expectedState = async (name: string, step: number, negated: boolean) => {
    const { observed, target } = resolve("state", name);
    const measurement = await lookup(step, observed, target, negated ? quietMs : timeoutMs);
    if (measurement?.visible === true) record({ kind: "anchors", step, sample: "lookup", names: [`state:${name}`] });
  };
  const checkOffers = async (progress: Progress, step: number) => {
    const state = resolve("state", progress.state);
    const targets = progress.offers.map(name => resolve("action", name));
    pageOperation("observeOffers");
    const proof = await page.observeOffers?.(state.target, targets.map(({ target }) => target), { timeoutMs });
    const offers = [];
    for (const [position, { target, observed }] of targets.entries()) {
      const measurement = proof === undefined ? await lookup(step, observed, target, timeoutMs) : project(proof.offers[position] ?? null);
      offers.push({ target: observed, measurement, actionable: proof?.offers[position]?.actionable ?? null });
    }
    record({ kind: "offers", step, state: state.observed, stateVisible: proof?.stateVisible ?? null, offers });
  };

  const perform = async (name: string, step: number, before?: () => Promise<boolean>): Promise<boolean> => {
    const { observed, target } = resolve("action", name);
    const found = await lookup(step, observed, target, timeoutMs);
    if (found?.visible !== true) {
      if (found === null && checksAnchors(step)) await sampleAnchors(step, "diagnostic");
      return false;
    }
    if (before !== undefined && !await before()) return false;
    const event = { kind: "perform", step, target: observed, repeat: false } as const;
    record({ ...event, status: "pending", value: null });
    let value: boolean;
    try {
      pageOperation("perform");
      value = await page.perform(target, { timeoutMs });
    } catch (error) {
      record({ ...event, status: "rejected", value: null });
      throw error;
    }
    record({ ...event, status: "succeeded", value });
    if (!value && checksAnchors(step)) await sampleAnchors(step, "diagnostic");
    return value;
  };

  // Await the second click inside the hold callback, so releasing the hold does not add a turn.
  const performTwice = async (name: string, step: number): Promise<void> => {
    if (!await perform(name, step)) return;
    const { observed, target } = resolve("action", name);
    const event = { kind: "perform", step, target: observed, repeat: true } as const;
    record({ ...event, status: "pending", value: null });
    try {
      pageOperation("perform");
      const value = await page.perform(target, { timeoutMs });
      record({ ...event, status: "succeeded", value });
    } catch (error) {
      record({ ...event, status: "rejected", value: null });
      throw error;
    }
  };

  const fillField = async (step: number, name: string, value: string | boolean, need: FieldNeed, second = false) => {
    const { observed, target } = resolve("field", name);
    const found = await lookup(step, observed, target, need === "needed" ? timeoutMs : quietMs);
    let returned: boolean | null = null;
    const event = { kind: "fill", step, target: observed, need, second } as const;
    if (found?.fillable === true) {
      record({ ...event, status: "pending", value: null });
      try {
        returned = await page.fill(target, value, { timeoutMs });
        record({ ...event, status: "succeeded", value: returned });
      } catch (error) {
        record({ ...event, status: "rejected", value: null });
        record({ kind: "fault", step, source: "page", operation: "fill", target: observed, diagnostic: describeError(error) });
      }
    } else record({ ...event, status: "skipped", value: null });
    const status = fieldStatus(found, need, second, returned);
    if (status === "adapter_anchor_missing" && checksAnchors(step)) await sampleAnchors(step, "diagnostic");
    return status;
  };

  const fillDetails = async (step: number, edit: string | undefined): Promise<boolean> => {
    if (edit !== undefined && (!BUYER_FIELDS.has(edit) || typeof buyer[edit] !== "string")) {
      record({ kind: "edit_missing", step, name: edit });
      return false;
    }
    const needed = new Set(["email", ...declaredBuyer, ...(edit === undefined ? [] : [edit])]);
    const entries = Object.entries(buyer);
    const contact = new Set(["email", "first_name", "last_name", "phone"]);
    const fillTexts = async (group: "contact" | "delivery") => {
      for (const [field, value] of entries) {
        if (typeof value !== "string" || contact.has(field) !== (group === "contact")) continue;
        const typed = field === edit ? `${value} Changed` : value;
        const outcome = await fillField(step, field, typed, needed.has(field) ? "needed" : "best_effort");
        if (outcome !== "filled" && outcome !== "skipped") return false;
      }
      return true;
    };
    if (!await fillTexts("contact")) return false;
    // The visible first action opts into a three-step form. Both transitions
    // use normal action checks. Every field still has to pass its own check.
    pageOperation("anchors");
    const stepped = (await page.anchors(locators)).includes("action:enter_delivery");
    if (stepped && !await perform("enter_delivery", step)) return false;
    if (!await fillTexts("delivery")) return false;
    if (stepped && !await perform("review_order", step)) return false;
    const toggles = entries.filter(([, value]) => typeof value !== "string");
    const settle = () => {
      pageOperation("settled");
      return page.settled({ quietMs, timeoutMs: timeoutMs + quietMs });
    };
    const set: (readonly [string, string | boolean])[] = [];
    if (toggles.length > 0) await settle();
    for (const [field, value] of toggles) {
      const outcome = await fillField(step, field, value, needed.has(field) ? "needed" : "best_effort");
      if (outcome !== "filled" && outcome !== "skipped") return false;
      if (outcome === "filled") set.push([field, value]);
    }
    if (set.length > 0) {
      await settle();
      for (const [field, value] of set) {
        if (await fillField(step, field, value, needed.has(field) ? "needed" : "best_effort", true) !== "filled") return false;
      }
    }
    return true;
  };

  const defaultArrange = async (step: number, edit: string | undefined): Promise<boolean> => {
    if (entryPath === undefined) {
      record({ kind: "arrange_missing", step, entry: "initial" });
      return false;
    }
    pageOperation("navigate");
    await page.navigate(entryPath);
    if (scenario.budget.creates === 0) return true;
    let beforeCheckout: (() => Promise<boolean>) | undefined;
    if (typeof buyer.terms_accepted === "boolean") {
      const accepted = buyer.terms_accepted;
      const consent = () => fillField(step, "terms_accepted", accepted, "best_effort");
      const first = await consent();
      if (first !== "filled" && first !== "skipped") return false;
      // A late quote can bring the consent and the checkout action together, after the short wait for the consent.
      if (first === "skipped") beforeCheckout = async () => ["filled", "skipped"].includes(await consent());
    }
    return await perform("proceed_to_checkout", step, beforeCheckout) && await fillDetails(step, edit);
  };

  return { checkOffers, perform, performTwice, fillDetails, defaultArrange, expectedState, sampleAnchors };
}
