import type { Operation, ActionInput, ActionResult } from '../shared/api.ts';
import type { PageContext } from './context.ts';
import type { CopyKey } from '../owned/copy.ts';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from './api.ts';
import { append, button, el, renderValue } from './dom.ts';
import { buyerAnswer, buyerCopy, isBuyerPage, showsDiagnostics, type BuyerText } from './buyer-view.ts';
import { bundleCards } from '../shared/cart-draft.ts';
import { limitFor, nativeLimits, operationLimits, otherLimits } from '../shared/limits.ts';
import { sandboxOutcomeAttribute } from '../shared/storefront-bindings.ts';
import { isPolish, type Locale } from '../shared/locales.ts';
import type { OperationValue } from '../shared/operation-types.ts';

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
  /** A fictional value that only the preview without a database fills in. A buyer of a store starts with an empty field. */
  demo?: string;
  required?: boolean;
  min?: number | string;
  max?: number | string;
  maxLength?: number;
  pattern?: string | undefined;
  options?: Array<{ value: string; text: string }>;
  autocomplete?: string;
  /** Runs on each edit, for a reference that other details on the page belong to. */
  onEdit?: (value: string) => void;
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
  onSuccess?: (value: unknown) => unknown;
  onFailure?: (code: string) => void;
  display?: (value: unknown) => unknown;
  resultMessage?: (value: unknown) => CopyKey | undefined;
  /** The buyer's success message when `resultMessage` gives none. */
  success?: BuyerText;
  /** A success gives a reference that the buyer needs later, so only a new action removes it. */
  keep?: true;
  /** A live region outside the form for a success, when that redraws the form. The next edit or send empties it. */
  receipt?: HTMLElement;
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
  const value = spec.value ?? (document.querySelector('[data-openlup-fixture-banner]') ? spec.demo : undefined) ?? '';
  const attrs = {
    id, name: spec.name, required: spec.required ?? true,
    maxlength: spec.maxLength ?? 200, autocomplete: spec.autocomplete ?? 'off',
  };
  let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (spec.type === 'textarea') {
    control = el('textarea', { ...attrs, rows: 5, maxlength: spec.maxLength ?? 2000 }, value);
  } else if (spec.type === 'select') {
    control = el('select', attrs, ...(spec.options ?? []).map(option =>
      el('option', { value: option.value, selected: spec.value === option.value }, option.text)));
  } else {
    control = el('input', { ...attrs, type: spec.type ?? 'text', value,
      pattern: spec.pattern, min: spec.min, max: spec.max, step: spec.type === 'number' ? 1 : undefined });
  }
  if (spec.onEdit) control.addEventListener('input', () => spec.onEdit!(control.value.trim()));
  if (spec.anchor) control.setAttribute(storefrontAnchor.attribute.field, spec.anchor);
  const wrapper = el('div', { class: spec.type === 'checkbox' ? 'field checkbox-field' : 'field' });
  const label = el('label', { for: id }, typeof spec.label === 'string' ? context.t(spec.label) : spec.label.label);
  if (spec.type === 'checkbox') append(wrapper, control, label);
  else append(wrapper, label, control);
  return { wrapper, control };
}

/** Controls that wait for each other: a request of one turns all of them off. */
export const lockGroup = (...children: HTMLElement[]) => el('fieldset', { class: 'lock' }, ...children);

/**
 * Runs one request at a time in the group around `at`, or in `at` alone. The controls are off until the answer is on the
 * page, so an answer always belongs to what the buyer sees. Then the focus returns, or goes to `answer` or the element
 * around the group when its control is gone or off. `null` leaves it alone. A time limit always opens the group again.
 */
export async function oneAtATime<T>(at: HTMLFieldSetElement | HTMLButtonElement, run: () => Promise<T>, answer?: HTMLElement | null): Promise<T | undefined> {
  const lock = at.parentElement?.closest<HTMLFieldSetElement>('fieldset.lock') ?? at;
  if (lock.disabled) return undefined;
  const focused = document.activeElement as HTMLElement | null, inside = answer !== null && lock.contains(focused);
  const lost = () => inside && document.activeElement === document.body;
  lock.disabled = true;
  try { return await run(); } finally {
    lock.disabled = false;
    if (lost()) focused?.focus();
    const next = answer?.isConnected ? answer : lock.parentElement;
    if (lost() && next) { next.tabIndex = -1; next.focus(); }
  }
}

export function actionForm(context: PageContext, options: ActionFormOptions): HTMLElement {
  const form = el('form', { class: 'action-form' });
  const output = el('div', { class: 'action-result', role: 'status', 'aria-live': 'polite' });
  const kept: HTMLElement[] = [], show = (...nodes: Parameters<typeof output.replaceChildren>) => output.replaceChildren(...kept, ...nodes);
  // An operator can edit a form while its request runs, and then the late answer is not shown.
  const operator = !isBuyerPage(context), own = lockGroup();
  const controls: Array<{ spec: FieldSpec; control: ReturnType<typeof field>['control'] }> = [];
  if (options.title) append(form, el('h3', {}, context.t(options.title)));
  for (const spec of options.fields ?? []) {
    const item = field(context, spec);
    controls.push({ spec, control: item.control });
    append(operator ? form : own, item.wrapper);
  }
  const submit = el('button', { type: 'submit' }, typeof options.submit === 'string' ? context.t(options.submit) : options.submit.label);
  if (options.submitAnchor) submit.setAttribute(storefrontAnchor.attribute.action, options.submitAnchor);
  if (options.sandboxOutcome) submit.setAttribute(sandboxOutcomeAttribute, options.sandboxOutcome);
  // Keep command identity on an uncertain transport result. A changed input is a new command.
  let commandKey: string | undefined;
  let priorInput: string | null = null;
  let uncertain: { input: string; prepared: ActionInput; key: string | undefined } | undefined;
  let generation = 0;
  form.addEventListener('input', () => { ++generation; options.receipt?.replaceChildren(); });
  form.addEventListener('change', () => { ++generation; });
  const send = options.send;
  const reset = send ? undefined : button(context.t('newAction'), () => {
    ++generation;
    commandKey = undefined;
    priorInput = null;
    uncertain = undefined; kept.length = 0;
    for (const answer of [output, options.receipt]) answer?.replaceChildren();
  }, 'secondary');
  append(own, send ? null : el('p', { class: 'muted small' }, context.t('idempotency')),
    el('div', { class: 'actions' }, submit, reset));
  append(form, own, output);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.matches(':disabled') || submit.getAttribute('aria-disabled') === 'true' || !form.isConnected || !form.reportValidity()) return;
    const requestGeneration = ++generation;
    options.receipt?.replaceChildren();
    const submittedWithFocus = document.activeElement === submit;
    const current = () => form.isConnected && generation === requestGeneration;
    const focusFailure = () => {
      // Disabling a focused submit button can drop focus back to the document.
      if (submittedWithFocus && current() && document.activeElement === document.body) {
        output.tabIndex = -1;
        output.focus();
      }
    };
    const showLocalRefusal = (code: string) => {
      if (!current()) return;
      show(refusal(context, code));
      focusFailure();
    };
    // This check starts no request, so it does not turn the controls off.
    const read = () => {
      let values: ActionInput = {};
      for (const { spec, control } of controls) {
        values[spec.name] = spec.type === 'checkbox'
          ? (control as HTMLInputElement).checked
          : spec.type === 'number' ? (control as HTMLInputElement).valueAsNumber : control.value.trim();
      }
      try {
        if (options.transform) values = options.transform(values);
        return { ...values, ...options.input?.(), locale: context.locale };
      } catch { showLocalRefusal('starter_input_invalid'); }
    };
    const entered = read();
    if (entered) void oneAtATime(own, async () => {
      let values: ActionInput = entered;
      const input = JSON.stringify(values);
      const { locale: _locale, ...reviewed } = values;
      const keyBefore = options.continuationKey?.();
      if (uncertain && uncertain.key !== keyBefore) uncertain = undefined;
      if (uncertain?.input === input) values = uncertain.prepared;
      else if (options.prepare) {
        try {
          const prepared = await options.prepare(values);
          if (!current() || !prepared) return;
          values = prepared;
        } catch {
          showLocalRefusal('starter_transport_unavailable');
          return;
        }
      }
      if (!current() || options.continuationKey?.() !== keyBefore) return;
      form.setAttribute('aria-busy', 'true');
      show(el('p', {}, context.t('loading')));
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
          if (current()) show(...[options.answerView?.(null) ?? []].flat());
          return;
        }
        const key = options.continuationKey?.();
        uncertain = uncertainAction(result) && (!options.continuationKey || (form.isConnected && key !== undefined))
          ? { input, prepared: values, key } : undefined;
        // Every definite refusal of the command, or of its automatic repeat, runs the refusal hook.
        if (!result.ok && !uncertain) options.onRefusal?.(result.code);
        if (!current()) return;
        const custom = options.answerView?.(result);
        if (custom === null) { show(); return; }
        const limit = options.operation === undefined ? undefined : operationLimits[options.operation];
        const shown = custom ?? (result.ok
          ? successView(context, options, result.value)
          : refusal(context, result.code, limit?.code === result.code ? limit.explanation[context.locale] : undefined));
        const keep = options.keep && result.ok && !custom;
        if (keep && !kept.some(item => item.textContent === shown.textContent)) kept.push(shown);
        show();
        if (!keep) append(result.ok && options.receipt || output, shown, result.ok ? null : issuesView(context, result.issues));
        // The answer belongs to the sent values, so the next edit removes it.
        if (result.ok && !custom && !operator && !keep) form.addEventListener('input', () => shown.remove(), { once: true });
        if (result.ok) {
          for (const { spec, control } of controls) if (spec.type === 'password') control.value = '';
          const redrawn = options.onSuccess?.(result.value);
          if (!operator) await redrawn;
        } else {
          options.onFailure?.(result.code);
          focusFailure();
        }
      } catch {
        showLocalRefusal('starter_transport_unavailable');
      } finally {
        form.removeAttribute('aria-busy');
      }
    }, operator ? null : options.receipt ?? output).catch(() => {
      form.removeAttribute('aria-busy');
      showLocalRefusal('starter_transport_unavailable');
    });
  });
  return form;
}

export function successView(context: PageContext, options: Pick<ActionFormBase, 'resultMessage' | 'display' | 'success'>, value: unknown): HTMLElement {
  const raw = showsDiagnostics(context), message = options.resultMessage?.(value);
  const text = message ? context.t(message) : raw ? null : buyerCopy[options.success ?? 'done'][context.locale];
  return el('section', {}, raw ? el('h4', {}, context.t('response')) : null, text ? el('p', {}, text) : null,
    buyerAnswer(context, options.display ? options.display(value) : value));
}

/** The codes and messages under a refusal. The field paths and other details are for a developer. */
export function issuesView(context: PageContext, issues: Extract<ActionResult, { ok: false }>['issues']): HTMLElement | null {
  return !issues?.length ? null : showsDiagnostics(context) ? renderValue(issues)
    : el('ul', {}, ...issues.map(issue => el('li', {}, el('code', {}, issue.code), issue.message ? ` ${issue.message}` : null)));
}

export function readPanel(context: PageContext, title: CopyKey, operation: Operation, input: ActionInput = {},
  onSuccess?: (value: unknown) => void): HTMLElement {
  const section = el('section', { class: 'panel' }, el('h2', {}, context.t(title)));
  const output = el('div', { role: 'status', 'aria-live': 'polite' });
  const reload = button(showsDiagnostics(context) ? context.t('readStatus') : buyerCopy.show[context.locale], () => oneAtATime(reload, async () => {
    output.replaceChildren(el('p', {}, context.t('loading')));
    try {
      const result = await actWithNewKey(operation, input);
      if (result.ok) onSuccess?.(result.value);
      output.replaceChildren(result.ok ? buyerAnswer(context, result.value) ?? el('p', {}, buyerCopy.nothingSaved[context.locale]) : refusal(context, result.code, operationLimits[operation]?.code === result.code ? operationLimits[operation]!.explanation[context.locale] : undefined));
    } catch {
      output.replaceChildren(refusal(context, 'starter_transport_unavailable'));
    }
  }, isBuyerPage(context) ? undefined : null), 'secondary');
  append(section, reload, output);
  return section;
}

/** Both stock forms show this text, because a count is valid only for the units that left before it. */
export const stockCountAdvice = (pl: boolean) => pl
  ? 'Policz sztuki na półce, także zarezerwowane w nowych zamówieniach. Odejmij te, które czekają na wysyłkę z opłaconych odnowień. Zapis zastępuje poprzedni stan tego SKU. Każde przekazanie paczki i każde opłacone odnowienie zmniejsza potem liczbę sztuk do sprzedaży. Zapisz nowy stan po dostawie towaru albo gdy półka się nie zgadza.'
  : 'Count the units on the shelf, including those reserved for new orders. Leave out units that paid renewals still wait for. The entry replaces the last count of this SKU. After that, each parcel handover and each paid renewal lowers what you can sell. Record a new count when goods arrive or the shelf differs.';

/** The refusal of a count that another count or a movement overtook. */
export const stockCountOutdatedCode = 'operator_stock_count_outdated';
export const stockCountOutdated = (pl: boolean) => pl
  ? 'Nie zapisano. W międzyczasie sztuki opuściły magazyn, ktoś zapisał inny stan albo formularz nie pokazywał ostatniego stanu. Policz ponownie i wpisz nową liczbę.'
  : 'Not recorded. Units left the stock or someone recorded another count in the meantime, or the form did not show the last count. Count again and enter the new number.';

type StockRow = OperationValue<'operator.catalogStockList'>['items'][number];

/** The count that a new one replaces, what is left of it to sell, and the last time units left. */
export function stockCountFacts(row: StockRow | undefined, locale: Locale): string {
  const pl = isPolish(locale), observed = row?.allocation?.observed ?? null, sellable = row?.allocation?.sellable ?? observed;
  if (row?.updatedAt && !row.allocation) return pl ? 'Szczegóły ostatniego stanu są niedostępne.' : 'The details of the last count are not available.';
  if (!row || observed === null) return pl ? 'Brak zapisanego stanu tego SKU.' : 'No count of this SKU is recorded yet.';
  return [(pl ? 'Ostatni stan: ' : 'Last count: ') + observed + (row.updatedAt ? ` (${row.updatedAt})` : ''),
    sellable !== observed && (pl ? 'Z tego do sprzedaży: ' : 'Of these, sellable: ') + sellable,
    row.movedAt && (pl ? 'Ostatnie przekazanie paczki lub opłacone odnowienie: ' : 'Last parcel handover or paid renewal: ') + row.movedAt].filter(Boolean).join(' · ');
}

/** An operator's own count is the stock source of a store that no warehouse reports to. */
export function stockCountForm(context: PageContext, sku: string, onSuccess: () => unknown,
  { row, onOutdated }: { row?: StockRow | undefined; onOutdated?: () => unknown } = {}): HTMLElement {
  const pl = isPolish(context.locale);
  return el('div', {}, el('p', {}, stockCountAdvice(pl)), el('p', {}, stockCountFacts(row, context.locale)),
    actionForm(context, { operation: 'operator.stockCount', submit: { label: pl ? 'Zapisz stan' : 'Record stock' },
      input: () => ({ sku, ...(row?.basis && { basis: row.basis }) }),
      fields: [{ name: 'quantity', type: 'number', min: 0, max: 1_000_000, label: { label: pl ? 'Sztuki' : 'Units' } }],
      onSuccess: () => { void onSuccess(); },
      onFailure: code => { if (code === stockCountOutdatedCode) void onOutdated?.(); } }));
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
