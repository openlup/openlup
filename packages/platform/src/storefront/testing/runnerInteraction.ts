import type { PageHandle, StorefrontScenario } from "./contracts.js";
import {
  BUYER_FIELDS,
  FIELD_OUTCOME,
  type AddFinding,
  type FieldNeed,
  type FieldSeen,
  type PageTarget,
  type Progress,
  type RunName,
  type RunRecord,
} from "./runnerTypes.js";
import { describeError, fieldFillable, visible, whyHidden } from "./runnerValidation.js";

export type PageInteractionInput = {
  readonly run: RunName;
  readonly page: PageHandle;
  readonly scenario: StorefrontScenario;
  readonly record: RunRecord;
  readonly buyer: Record<string, string | boolean>;
  readonly declaredBuyer: readonly string[];
  readonly entryPath: string | undefined;
  readonly sampleAnchors: (index: number) => Promise<string[]>;
  readonly timeoutMs: number;
  readonly quietMs: number;
  readonly targetOf: (group: "action" | "state" | "field", name: string) => PageTarget;
  readonly fieldOf: (group: "action" | "state", name: string) => string | undefined;
  readonly checksAnchors: (index: number) => boolean;
  readonly at: (index: number) => string;
  readonly add: AddFinding;
};

export function createPageInteraction(input: PageInteractionInput) {
  const { run, page, scenario, record, buyer, declaredBuyer, entryPath, sampleAnchors, timeoutMs, quietMs, targetOf, fieldOf, checksAnchors, at, add } = input;

  const seenNow = async (index: number) => (await sampleAnchors(index)).join(", ");

  /** Finds an action and, where anchors are checked, records a finding when it is missing or not visible; `true` when it is visible. */
  const actionShown = async (name: string, index: number): Promise<boolean> => {
    const found = await page.find(targetOf("action", name), { timeoutMs });
    if (found !== null && visible(found)) return true;
    if (!checksAnchors(index)) return false;
    if (found === null) add("adapter_anchor_missing", "action", run, index, { at: at(index), name: `action:${name}`, seen: await seenNow(index) }, fieldOf("action", name));
    else add("anchor_hidden", "only", run, index, { at: at(index), name: `action:${name}`, detail: whyHidden(found) }, fieldOf("action", name));
    return false;
  };

  const checkOffers = async (progress: Progress, index: number) => {
    const targets = progress.offers.map((name) => targetOf("action", name));
    const proof = await page.observeOffers?.(targetOf("state", progress.state), targets, { timeoutMs });
    const legacy = [];
    if (proof === undefined) {
      for (const target of targets) legacy.push(await page.find(target, { timeoutMs }));
    }
    const measurements = proof?.offers ?? legacy;
    return (anchors: readonly string[]) => {
      let usable = true;
      for (const [position, action] of progress.offers.entries()) {
        const name = `action:${action}`;
        const field = fieldOf("action", action);
        const found = measurements[position];
        const facts = { at: at(index), name, seen: anchors.join(", ") };
        if (found == null) add("adapter_anchor_missing", "action", run, index, facts, field);
        else if (!visible(found)) add("anchor_hidden", "only", run, index, { ...facts, detail: whyHidden(found) }, field);
        else if (proof === undefined) add("adapter_anchor_missing", "offer_unmeasured", run, index, facts, field);
        else if (proof.offers[position]?.actionable !== true || !proof.stateVisible || !anchors.includes(name)) {
          const detail = !proof.stateVisible || !anchors.includes(name)
            ? `it did not remain visible with state:${progress.state}`
            : "the browser could not confirm an enabled, stable control that receives pointer input";
          add("adapter_anchor_missing", "offer_unusable", run, index, { ...facts, detail }, field);
        } else continue;
        usable = false;
      }
      return usable;
    };
  };

  const perform = async (name: string, index: number): Promise<boolean> => {
    if (!(await actionShown(name, index))) return false;
    if (await page.perform(targetOf("action", name), { timeoutMs })) return true;
    if (checksAnchors(index)) {
      add("adapter_anchor_missing", "action", run, index, { at: at(index), name: `action:${name}`, detail: "disabled", seen: await seenNow(index) }, fieldOf("action", name));
    }
    return false;
  };

  /**
   * Fills or ticks one field and decides by FIELD_OUTCOME, the only place a field's outcome is decided; `stopped`
   * when the arrangement cannot go on. A needed field is given `timeoutMs` to appear, a best-effort one the quiet
   * window. `before` marks a toggle the first pass ticked: not finding it again means it is gone.
   */
  const fillField = async (index: number, field: string, value: string | boolean, need: FieldNeed, before = false): Promise<"filled" | "skipped" | "stopped"> => {
    const target = targetOf("field", field);
    const found = await page.find(target, { timeoutMs: need === "needed" ? timeoutMs : quietMs });
    let seen: FieldSeen;
    let detail = "";
    if (found === null) {
      seen = before ? "gone" : "absent";
      detail = "it was gone at the second tick";
    } else if (!fieldFillable(found)) {
      seen = "hidden";
      detail = found.width > 0 && found.height > 0 ? "hidden" : "zero size";
    } else {
      try {
        seen = await page.fill(target, value, { timeoutMs }) ? "filled" : "gone";
        detail = "it was gone when the runner typed";
      } catch (error) {
        seen = "gone";
        detail = describeError(error);
      }
    }
    const outcome = FIELD_OUTCOME[need][seen];
    if (outcome === "filled" || outcome === "skipped") return outcome;
    const name = `field:${field}`;
    if (outcome === "arrange_failed") {
      add("arrange_failed", "field", run, index, { at: at(index), name, detail });
      record.stopped = true;
    } else if (checksAnchors(index)) {
      if (outcome === "anchor_hidden") add("anchor_hidden", "only", run, index, { at: at(index), name, detail });
      else add("adapter_anchor_missing", "field", run, index, { at: at(index), name, seen: await seenNow(index) });
    }
    return "stopped";
  };

  // Every text field first (the page handle commits each as a buyer leaving it does); toggles such as consent only
  // after the page settled from the last text change; then, after a second settle, the toggles once more, so a page
  // that re-checks the details and resets consent given before that check keeps the tick. Setting a toggle to the
  // value it has changes nothing, and the handle cannot read a toggle back, so the second pass is not repeated.
  const fillDetails = async (index: number, edit: string | undefined): Promise<boolean> => {
    if (edit !== undefined && (!BUYER_FIELDS.has(edit) || typeof buyer[edit] !== "string")) {
      add("arrange_failed", "edit", run, index, { at: at(index), name: `field:${edit}` });
      record.stopped = true;
      return false;
    }
    const needed = new Set(["email", ...declaredBuyer, ...(edit === undefined ? [] : [edit])]);
    const entries = Object.entries(buyer);
    const texts = entries.filter(([, value]) => typeof value === "string");
    const toggles = entries.filter(([, value]) => typeof value !== "string");
    const settle = () => page.settled({ quietMs, timeoutMs: timeoutMs + quietMs });
    const set: (readonly [string, string | boolean])[] = [];
    for (const [position, [field, value]] of [...texts, ...toggles].entries()) {
      if (position === texts.length) await settle();
      const typed = field === edit && typeof value === "string" ? `${value} Changed` : value;
      const outcome = await fillField(index, field, typed, needed.has(field) ? "needed" : "best_effort");
      if (outcome === "stopped") return false;
      if (outcome === "filled" && typeof value !== "string") set.push([field, value]);
    }
    if (set.length > 0) {
      await settle();
      for (const [field, value] of set) if (await fillField(index, field, value, needed.has(field) ? "needed" : "best_effort", true) === "stopped") return false;
    }
    return true;
  };

  const defaultArrange = async (index: number, edit: string | undefined): Promise<boolean> => {
    if (entryPath === undefined) {
      add("arrange_failed", "only", run, index, { at: at(index), detail: `no selection entry is declared for ${scenario.purchaseMode} and the adapter has no arrange function` }, "routes.selectionEntry");
      return false;
    }
    await page.navigate(entryPath);
    return await perform("proceed_to_checkout", index) && await fillDetails(index, edit);
  };

  return { checkOffers, perform, fillDetails, defaultArrange };
}
