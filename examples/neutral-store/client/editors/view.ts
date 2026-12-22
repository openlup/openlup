import type { PackageEditMoney } from '@openlup/platform/subscriptions/contracts';
import type { PageContext } from '../context.ts';
import { act, uncertainAction, browserIdentifierUnavailable, createBrowserIdentifier } from '../api.ts';
import { el, button } from '../dom.ts';
import { dateText } from '../buyer-view.ts';
import { isRecord } from '../../shared/offer.ts';
import { namesOneDay } from '../../shared/locales.ts';
import type { EditorSubscription } from '../../shared/subscription-edit.ts';
import type { readAccountData } from '../../shared/account-client.ts';
import { isPolish } from '../../shared/routes.ts';
import { editorText, type EditorCopyKey } from '../../owned/editor-copy.ts';

export class EditorFailure extends Error {}
export function key(scope: string): string {
  const id = createBrowserIdentifier();
  if (id === undefined) throw new EditorFailure(browserIdentifierUnavailable);
  return `${scope}-${id}`;
}
export async function editorAction(operation: Parameters<typeof act>[0],input: Record<string,unknown>,identity = key('editor')): Promise<unknown> {
  const result = await act(operation,input,identity);
  if (!result.ok) throw new EditorFailure(result.code);
  return result.value;
}
export async function editorAccount(initialAccount?: ReturnType<typeof readAccountData>): Promise<EditorSubscription[]> {
  const result = await (initialAccount ?? act('account.read', {}, key('editor')));
  if (!result.ok) throw new EditorFailure(result.code);
  const account = result.value;
  if (!isRecord(account) || !Array.isArray(account.subscriptionEditors)) throw new EditorFailure('starter_account_projection_binding_required');
  return account.subscriptionEditors as EditorSubscription[];
}
// The command receipt and a fresh account read must agree before the success message.
let saved: { subscriptionId: string; templateVersion: number } | undefined;
export function consumeSavedPackage(rows: EditorSubscription[]) {
  const receipt = saved;
  saved = undefined;
  return receipt && rows.some(row => row.subscriptionId === receipt.subscriptionId && row.templateVersion === receipt.templateVersion);
}
export async function savePackage(subscription: EditorSubscription,
  request: { subscriptionId: string; action?: string }, identity: string, active: () => boolean) {
  const send = () => act('subscription.command', { request }, identity);
  let result = await send();
  if (active() && uncertainAction(result)) result = await send();
  if (!active()) return false;
  if (!result.ok && !uncertainAction(result)) throw new EditorFailure(result.code);
  const receipt = result.ok && result.value;
  if (!isRecord(receipt) || !['applied', 'replayed'].includes(String(receipt.status)) || receipt.originalStatus === 'noop'
    || receipt.subscriptionId !== subscription.subscriptionId || receipt.action !== (request.action ?? 'update_package_template')
    || receipt.templateVersion !== subscription.templateVersion + 1) throw new EditorFailure('save_unconfirmed');
  const current = (await editorAccount().catch(() => [])).find(row => row.subscriptionId === subscription.subscriptionId);
  if (!active()) return false;
  if (current?.templateVersion !== receipt.templateVersion) throw new EditorFailure('save_unconfirmed');
  saved = { subscriptionId: current.subscriptionId, templateVersion: current.templateVersion };
  return true;
}
export function text(context: PageContext,key: EditorCopyKey,values?: Record<string,string | number>): string {
  return editorText(context.locale,key,values);
}
export function notice(context: PageContext,code: string): string {
  const keys: Record<string,EditorCopyKey> = { save_unconfirmed: 'saveUnconfirmed',payment_blocked: 'paymentBlocked',cycle_locked: 'cycleLocked',not_active: 'notActive',
    missing_payment_method: 'methodMissing',edit_window_closed: 'windowClosed',starter_subscription_template_unavailable: 'templateMissing',
    subscription_edit_inventory_unavailable: 'stock',bundle_stock_unavailable: 'stock',
    subscription_edit_stale_template: 'saveFailed',subscription_edit_idempotency_conflict: 'saveFailed',
    starter_quote_refresh_required: 'saveFailed',subscription_edit_window_closed: 'windowClosed',subscription_command_payment_blocked: 'paymentBlocked',subscription_lifecycle_payment_blocked: 'paymentBlocked',
    subscription_command_cycle_locked: 'cycleLocked',subscription_edit_invalid_intro_fixed: 'fixed',
    subscription_reprice_below_minimum_order_units: 'belowMinimum',subscription_reprice_sized_below_minimum: 'belowMinimum',
    subscription_reprice_sized_stock_unavailable: 'stock',subscription_reprice_sized_exclusion_conflict: 'exclusion',
    subscription_reprice_sized_need_unreadable: 'needUnavailable',subscription_reprice_sized_subject_facts_unreadable: 'needUnavailable',
    starter_subscription_resize_unconfigured: 'configuredLimit' };
  return text(context,keys[code] ?? 'unavailable');
}
export function control(label: string,run: () => void | Promise<void>,disabled = false): HTMLButtonElement {
  const node = button(label,run); node.disabled = disabled; return node;
}
export function date(context: PageContext,value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  return namesOneDay(value) ? new Intl.DateTimeFormat(context.locale,{ timeZone: context.config.market.timezone,dateStyle: 'long' }).format(new Date(value)) : value;
}
export function appendBundleTaxNotice(context: Pick<PageContext, 'config' | 'locale'>, parent: HTMLElement) {
  if (context.config.purchase.taxBasis === 'tax_exclusive') {
    parent.append(el('p', {}, isPolish(context.locale)
      ? 'Ceny nie zawierają podatku. Obliczymy go przy każdym odnowieniu według adresu dostawy.'
      : 'Prices exclude tax. We calculate tax at each renewal using your shipping address.'));
  }
}

export function currentPackage(context: PageContext, subscription: EditorSubscription, cutoff: string | null) {
  return el('section', {}, el('h2', {}, text(context, 'currentPackage')),
    el('p', {}, isPolish(context.locale)
      ? 'Zmieniasz kolejne odnowienia tej subskrypcji. Opłacone zamówienia pozostaną bez zmian.'
      : 'You are changing future renewals of this subscription. Paid orders stay unchanged.'),
    cutoff && el('p', { 'data-edit-cutoff': '' },
      isPolish(context.locale) ? 'Termin zmiany bieżącego cyklu ' : 'Current cycle edit deadline ',
      el('time', { datetime: cutoff }, dateText(context, cutoff, true))),
    el('ul', {}, ...subscription.lines.map(line => el('li', {}, `${line.qty} × ${line.title ?? line.sku ?? line.variantId}`))),
    el('p', {}, text(context, 'everyDays', { days: subscription.cadenceDays })));
}

export function quoteRows(context: PageContext,current: PackageEditMoney,next: PackageEditMoney,delta: PackageEditMoney,
  shipping?: { currentMinor: number; proposedMinor: number }, taxMinor?: number | null): HTMLElement {
  const money = (value: PackageEditMoney,signed = false) => new Intl.NumberFormat(context.locale,{ style: 'currency',currency: value.currency,
    ...(signed ? { signDisplay: 'always' as const } : {}) }).format(value.amountMinor/100);
  const pl = isPolish(context.locale);
  const rows = el('dl',{ class: 'response-fields','data-testid': 'price-review' },
    el('dt',{},text(context,'currentPrice')),el('dd',{},money(current)),
    el('dt',{},text(context,'newPrice')),el('dd',{},money(next)),
    el('dt',{},text(context,'delta')),el('dd',{ class: delta.amountMinor > 0 ? 'price-increase' : delta.amountMinor < 0 ? 'price-decrease' : '' },money(delta,true)));
  rows.append(el('dt', {}, pl ? 'Dostawa' : 'Shipping'), el('dd', {}, shipping
    ? `${money({ ...current, amountMinor: shipping.currentMinor })} → ${money({ ...next, amountMinor: shipping.proposedMinor })}`
    : pl ? 'Brak osobnej kwoty w wycenie' : 'Not itemized in this quote'));
  const deferred = taxMinor === null || taxMinor === undefined && context.config.purchase.taxBasis === 'tax_exclusive';
  rows.append(el('dt', {}, pl ? 'Podatek' : 'Tax'), el('dd', {}, deferred
    ? pl ? 'Do obliczenia przy odnowieniu' : 'Calculated at renewal'
    : (pl ? 'Podatek w cenie' : 'Tax included') + (taxMinor == null ? '' : ' · ' + money({ ...next, amountMinor: taxMinor }))));
  return rows;
}
/** Keep keyboard focus when a selected variant changes and the row is redrawn. */
export function replaceEditor(root: HTMLElement,child: HTMLElement): void {
  const active = root.contains(document.activeElement) ? document.activeElement?.getAttribute('data-focus') : null;
  root.replaceChildren(child);
  if (active) [...root.querySelectorAll<HTMLElement>('[data-focus]')].find(element => element.getAttribute('data-focus') === active)?.focus();
}
