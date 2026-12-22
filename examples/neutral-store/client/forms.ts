import type { Operation, ActionInput, ActionResult } from '../shared/api.ts';
import type { PageContext } from './context.ts';
import type { CopyKey } from '../owned/copy.ts';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from './api.ts';
import { append, button, el, renderValue } from './dom.ts';
import { buyerAnswer, buyerCopy, showsDiagnostics, type BuyerText } from './buyer-view.ts';
import { bundleCards } from '../shared/cart-draft.ts';
import { limitFor, nativeLimits, operationLimits, otherLimits } from '../shared/limits.ts';
import { sandboxOutcomeAttribute } from '../shared/storefront-bindings.ts';

export function confirmCarrierCancellation(polish: boolean) {
  return polish
    ? 'Jeśli przewoźnik potwierdził anulowanie, anuluję całe opłacone zamówienie i zwolnię jego rezerwacje bez zwrotu pieniędzy.'
    : 'If the carrier confirmed cancellation, I agree to cancel the entire paid order and release its reservations without a refund.';
}

export interface FieldSpec {
  name: string;
  label: CopyKey | { label: string };
  type?: 'text' | 'password' | 'email' | 'tel' | 'number' | 'date' | 'textarea' | 'checkbox' | 'select';
  value?: string;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  options?: Array<{ value: string; text: string }>;
  autocomplete?: string;
  /** A `storefrontAnchor.field` value, rendered as `data-openlup-field` on the control. */
  anchor?: FieldAnchor;
}

/** A buyer-detail field anchor. */
export type FieldAnchor = (typeof storefrontAnchor.field)[keyof typeof storefrontAnchor.field];
/** A buyer action anchor. */
export type ActionAnchor = (typeof storefrontAnchor.action)[keyof typeof storefrontAnchor.action];

interface ActionFormBase {
  title?: CopyKey;
  submit: CopyKey | { label: string };
  fields?: FieldSpec[];
  input?: () => ActionInput;
  transform?: (values: ActionInput) => ActionInput;
  prepare?: (values: ActionInput) => Promise<ActionInput | null>;
  onRefusal?: (code: string) => void;
  onSuccess?: (value: unknown) => void;
  onFailure?: (code: string) => void;
  display?: (value: unknown) => unknown;
  resultMessage?: (value: unknown) => CopyKey | undefined;
  /** The buyer's success message when `resultMessage` gives none. */
  success?: BuyerText;
  /** A live region that outlives the form. It takes the answer when the page replaced the form before the answer came. */
  receipt?: HTMLElement | undefined;
  /** Called when a request starts. The function it returns redraws the content around the form, so a success goes to `receipt`. */
  redraws?: () => (value: unknown) => void;
  /** A `storefrontAnchor.action` value, rendered as `data-openlup-action` on the submit button. */
  submitAnchor?: ActionAnchor;
  /** A sandbox simulate button's outcome, rendered as `data-starter-sandbox-outcome` on the submit button. */
  sandboxOutcome?: 'captured' | 'refused' | 'expired' | 'indeterminate';
}

/**
 * The page sends the command itself, for example through a purchase-continuation controller, and owns its key.
 * `reviewed` is the JSON of the form's values without `locale`; `body` is what `prepare` returned. It resolves to
 * the answer the command applied, to the uncertain answer when none arrived, or to `null` when nothing was sent.
 */
export type FormSend = (input: { reviewed: string; body: ActionInput }) => Promise<ActionResult | null>;

/**
 * With `operation`, the form sends the action under a key it keeps, and a reset button starts a new one. With `send`,
 * the page sends it: the form keeps no key and renders no reset button, and `answerView` may supply the output to
 * show for each result instead of the default.
 */
export type ActionFormOptions = ActionFormBase & ({ operation: Operation; send?: undefined; answerView?: undefined; continuationKey?: undefined } | {
  operation?: undefined;
  send: FormSend;
  /** The page's current purchase key, after dispatch on a fresh submit. */
  continuationKey?: () => string | undefined;
  /** Called only while the form's view is current; `null` shows nothing, `undefined` the default. */
  answerView?: (result: ActionResult | null) => HTMLElement | null | undefined;
});

let fieldCounter = 0;

export function field(context: PageContext, spec: FieldSpec): {
  wrapper: HTMLElement;
  control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
} {
  const id = `field-${++fieldCounter}`;
  const attrs = {
    id, name: spec.name, required: spec.required ?? true,
    maxlength: spec.maxLength ?? 200, autocomplete: spec.autocomplete ?? 'off',
  };
  let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (spec.type === 'textarea') {
    control = el('textarea', { ...attrs, rows: 5, maxlength: spec.maxLength ?? 2000 }, spec.value ?? '');
  } else if (spec.type === 'select') {
    control = el('select', attrs, ...(spec.options ?? []).map(option =>
      el('option', { value: option.value, selected: spec.value === option.value }, option.text)));
  } else {
    control = el('input', { ...attrs, type: spec.type ?? 'text', value: spec.value ?? '',
      pattern: spec.pattern, min: spec.min, max: spec.max, step: spec.type === 'number' ? 1 : undefined });
  }
  if (spec.anchor) control.setAttribute(storefrontAnchor.attribute.field, spec.anchor);
  const wrapper = el('div', { class: spec.type === 'checkbox' ? 'field checkbox-field' : 'field' });
  const label = el('label', { for: id }, typeof spec.label === 'string' ? context.t(spec.label) : spec.label.label);
  if (spec.type === 'checkbox') append(wrapper, control, label);
  else append(wrapper, label, control);
  return { wrapper, control };
}

export function actionForm(context: PageContext, options: ActionFormOptions): HTMLElement {
  const form = el('form', { class: 'action-form' });
  const output = el('div', { class: 'action-result', role: 'status', 'aria-live': 'polite' });
  const controls: Array<{ spec: FieldSpec; control: ReturnType<typeof field>['control'] }> = [];
  if (options.title) append(form, el('h3', {}, context.t(options.title)));
  for (const spec of options.fields ?? []) {
    const item = field(context, spec);
    controls.push({ spec, control: item.control });
    append(form, item.wrapper);
  }
  const submit = el('button', { type: 'submit' }, typeof options.submit === 'string' ? context.t(options.submit) : options.submit.label);
  if (options.submitAnchor) submit.setAttribute(storefrontAnchor.attribute.action, options.submitAnchor);
  if (options.sandboxOutcome) submit.setAttribute(sandboxOutcomeAttribute, options.sandboxOutcome);
  // Keep command identity on an uncertain transport result. A changed input is a new command.
  let commandKey: string | undefined;
  let priorInput: string | null = null;
  let uncertain: { input: string; prepared: ActionInput; key: string | undefined } | undefined;
  let inFlight = false;
  let generation = 0;
  form.addEventListener('input', () => { ++generation; });
  form.addEventListener('change', () => { ++generation; });
  const send = options.send;
  const reset = send ? undefined : button(context.t('newAction'), () => {
    if (inFlight) return;
    ++generation;
    commandKey = undefined;
    priorInput = null;
    uncertain = undefined;
    output.replaceChildren();
  }, 'secondary');
  const busy = (value: boolean) => { inFlight = value; submit.disabled = value; if (reset) reset.disabled = value; };
  append(form, send ? null : el('p', { class: 'muted small' }, context.t('idempotency')),
    el('div', { class: 'actions' }, submit, reset), output);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (inFlight || submit.disabled || submit.getAttribute('aria-disabled') === 'true' || !form.isConnected || !form.reportValidity()) return;
    const requestGeneration = ++generation;
    options.receipt?.replaceChildren();
    const focused = document.activeElement;
    // An edit makes the answer to the earlier input stale. A replaced form takes no edits, so its answer still counts.
    const current = () => form.isConnected ? generation === requestGeneration : options.receipt?.isConnected === true;
    /** Two answers can reach one receipt, so it keeps both until the next submit. */
    const tell = (done: boolean, ...nodes: HTMLElement[]) => {
      const lasting = options.receipt && (!form.isConnected || done && options.redraws);
      output.replaceChildren(...(lasting ? [] : nodes));
      if (lasting) options.receipt!.append(...nodes);
    };
    const focusFailure = () => {
      // Disabling a focused submit button can drop focus back to the document.
      // Replacing the form drops it from every control inside, and the answer is then in the receipt.
      const shown = form.isConnected ? output : options.receipt;
      if (shown && (form.isConnected ? focused === submit : form.contains(focused)) && current() && document.activeElement === document.body) {
        shown.tabIndex = -1;
        shown.focus();
      }
    };
    const showLocalRefusal = (code: string) => {
      if (!current()) return;
      tell(false, refusal(context, code));
      focusFailure();
    };
    void (async () => {
      let values: ActionInput = {};
      for (const { spec, control } of controls) {
        values[spec.name] = spec.type === 'checkbox'
          ? (control as HTMLInputElement).checked
          : spec.type === 'number' ? (control as HTMLInputElement).valueAsNumber : control.value.trim();
      }
      try {
        if (options.transform) values = options.transform(values);
        values = { ...values, ...options.input?.(), locale: context.locale };
      } catch {
        showLocalRefusal('starter_input_invalid');
        return;
      }
      const input = JSON.stringify(values);
      const { locale: _locale, ...reviewed } = values;
      const keyBefore = options.continuationKey?.();
      if (uncertain && uncertain.key !== keyBefore) uncertain = undefined;
      if (uncertain?.input === input) values = uncertain.prepared;
      else if (options.prepare) {
        busy(true);
        try {
          const prepared = await options.prepare(values);
          if (!current() || !prepared) return;
          values = prepared;
        } catch {
          showLocalRefusal('starter_transport_unavailable');
          return;
        } finally { busy(false); }
      }
      if (!current() || options.continuationKey?.() !== keyBefore) return;
      busy(true);
      const redraw = options.redraws?.();
      form.setAttribute('aria-busy', 'true');
      output.replaceChildren(el('p', {}, context.t('loading')));
      try {
        let result: ActionResult | null;
        if (send) result = await send({ reviewed: JSON.stringify(reviewed), body: values });
        else {
          // A changed input is a new command. A refreshed prepared value keeps the key.
          const key = (priorInput === input ? commandKey : undefined) ?? createBrowserIdentifier();
          if (key === undefined) { showLocalRefusal(browserIdentifierUnavailable); return; }
          commandKey = key;
          priorInput = input;
          result = await act(options.operation, values, key);
        }
        if (result === null) {
          if (current()) output.replaceChildren(...[options.answerView?.(null) ?? []].flat());
          return;
        }
        const key = options.continuationKey?.();
        uncertain = uncertainAction(result) && (!options.continuationKey || (form.isConnected && key !== undefined))
          ? { input, prepared: values, key } : undefined;
        // Every definite refusal of the command, or of its automatic repeat, runs the refusal hook.
        if (!result.ok && !uncertain) options.onRefusal?.(result.code);
        if (!current()) return;
        const custom = options.answerView?.(result);
        if (custom === null) { output.replaceChildren(); return; }
        const limit = options.operation === undefined ? undefined : operationLimits[options.operation];
        const shown = custom ?? (result.ok
          ? successView(context, options, result.value)
          : refusal(context, result.code, limit?.code === result.code ? limit.explanation[context.locale] : undefined));
        const issues = result.ok ? null : issuesView(context, result.issues);
        tell(result.ok, shown, ...(issues ? [issues] : []));
        if (result.ok) {
          for (const { spec, control } of controls) if (spec.type === 'password') control.value = '';
          redraw?.(result.value);
          options.onSuccess?.(result.value);
        } else {
          options.onFailure?.(result.code);
          focusFailure();
        }
      } catch {
        showLocalRefusal('starter_transport_unavailable');
      } finally {
        busy(false);
        form.removeAttribute('aria-busy');
      }
    })().catch(() => {
      busy(false);
      form.removeAttribute('aria-busy');
      showLocalRefusal('starter_transport_unavailable');
    });
  });
  return form;
}

function successView(context: PageContext, options: ActionFormOptions, value: unknown): HTMLElement {
  const message = options.resultMessage?.(value);
  const shown = buyerAnswer(context, options.display ? options.display(value) : value);
  return showsDiagnostics(context)
    ? el('section', {}, el('h4', {}, context.t('response')), message ? el('p', {}, context.t(message)) : null, shown)
    : el('section', {}, el('p', {}, message ? context.t(message) : buyerCopy[options.success ?? 'done'][context.locale]), shown);
}

/** The codes and messages under a refusal. The field paths and other details are for a developer. */
export function issuesView(context: PageContext, issues: Extract<ActionResult, { ok: false }>['issues']): HTMLElement | null {
  if (!issues?.length) return null;
  return showsDiagnostics(context) ? renderValue(issues)
    : el('ul', {}, ...issues.map(issue => el('li', {}, el('code', {}, issue.code), issue.message ? ` ${issue.message}` : null)));
}

export function readPanel(context: PageContext, title: CopyKey, operation: Operation, input: ActionInput = {},
  onSuccess?: (value: unknown) => void): HTMLElement {
  const section = el('section', { class: 'panel' }, el('h2', {}, context.t(title)));
  const output = el('div', { role: 'status', 'aria-live': 'polite' });
  const nothing = () => el('p', {}, buyerCopy.nothingSaved[context.locale]);
  const reload = button(showsDiagnostics(context) ? context.t('readStatus') : buyerCopy.show[context.locale], async () => {
    reload.disabled = true;
    output.replaceChildren(el('p', {}, context.t('loading')));
    try {
      const result = await actWithNewKey(operation, input);
      if (result.ok) onSuccess?.(result.value);
      output.replaceChildren(result.ok ? buyerAnswer(context, result.value) ?? nothing() : refusal(context, result.code, operationLimits[operation]?.code === result.code ? operationLimits[operation]!.explanation[context.locale] : undefined));
    } catch {
      output.replaceChildren(refusal(context, 'starter_transport_unavailable'));
    } finally {
      reload.disabled = false;
    }
  }, 'secondary');
  append(section, reload, output);
  return section;
}

export function refusal(context: PageContext, code: string, explanation?: string): HTMLElement {
  return el('div', { class: 'refusal', role: 'status' },
    el('strong', {}, context.t('refusal')),
    el('code', {}, code),
    explanation ? el('p', {}, explanation) : null,
    el('p', { class: 'small' }, context.t('notSubmitted')));
}

export function refusedAction(context: PageContext, label: CopyKey, code?: string, explanation?: string): HTMLElement {
  const limit = limitFor(label);
  const reason = code ?? limit?.code ?? 'host_binding_required';
  const detail = explanation ?? limit?.explanation[context.locale];
  const output = el('div', { 'aria-live': 'polite' });
  return el('div', { class: 'refused-action' },
    button(context.t(label), () => { output.replaceChildren(refusal(context, reason, detail)); }, 'secondary'), output);
}

export function bundleOfferStatus(context: PageContext) {
  return el('p', {}, context.t('catalogAuthoringBody'), ' ', context.t('bundlePurchaseLater'), ': ', String(bundleCards(context.config).length));
}

/** Named limits with their inert buttons. A buyer page shows them only with demo diagnostics. */
export function nativeActions(context: PageContext, ids: readonly string[]): HTMLElement | null {
  if (!showsDiagnostics(context)) return null;
  const container = el('section', { class: 'panel' }, el('h2', {}, context.t('limits')));
  for (const id of ids) {
    const limit = nativeLimits.find(item => item.id === id);
    if (!limit) continue;
    append(container, el('p', { class: 'small' }, limit.explanation[context.locale]),
      ...limit.actions.map(action => refusedAction(context, action)));
  }
  return container;
}

export function otherRefusal(context: PageContext, key: keyof typeof otherLimits): HTMLElement | null {
  if (!showsDiagnostics(context)) return null;
  return refusedAction(context, key, otherLimits[key]);
}
