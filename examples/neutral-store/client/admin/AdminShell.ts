import { createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import { isOperationValue, type OperationValue } from '../api.ts';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';
import {
  defaultAdminExtensions,
  type AdminWorkspaceExtensions,
} from './admin-extensions.ts';
import { adminTarget, clearAdminTarget, callAdminOp, isAbortedResult } from './api.ts';
import { ExceptionsView } from './ExceptionsView.ts';
import { CustomersView } from './CustomersView.ts';
import { DunningView, StaffAccessView } from './DunningAndStaffView.ts';
import { OperatorAuthGate } from './OperatorAuthGate.ts';
import { OrdersView } from './OrdersView.ts';
import {
  CommunicationsView,
  DiagnosticsAndActionsView,
  PrivacyDsarView,
  ReturnsView,
  SettingsAndStockView,
} from './SecondaryOperationsViews.ts';

type AdminTabId =
  | 'exceptions'
  | 'orders'
  | 'customers'
  | 'dunning'
  | 'staff'
  | 'returns'
  | 'communications'
  | 'privacy'
  | 'settings'
  | 'diagnostics'
  | `ext:${string}`;

type WorkspaceMeta = OperationValue<'operator.workspaceMetadata'>;

const backgroundWorkCopy = {
  renewals_off: {
    en: 'Subscription renewals are off. Subscriptions are sold, but no renewal is charged or shipped. Order mail does not depend on this setting. To start renewals, set enabled to true in owned/renewal.config.ts and start the store again.',
    pl: 'Odnowienia subskrypcji są wyłączone. Subskrypcje są sprzedawane, ale żadne odnowienie nie jest pobierane ani wysyłane. Maile o zamówieniach nie zależą od tego ustawienia. Aby włączyć odnowienia, ustaw enabled na true w owned/renewal.config.ts i uruchom sklep ponownie.',
  },
  stopped: {
    en: 'This host runs no background work now. Order mail, reminders and renewals need a host started with --worker, or your own schedule for ./lifecycle renewal, ./lifecycle care and ./lifecycle checkout-recovery. If this host has --worker, its worker ended and starts again: read the host output.',
    pl: 'Ten host nie wykonuje teraz pracy w tle. Maile o zamówieniach, przypomnienia i odnowienia wymagają hosta uruchomionego z opcją --worker albo własnego harmonogramu poleceń ./lifecycle renewal, ./lifecycle care i ./lifecycle checkout-recovery. Jeśli ten host ma opcję --worker, jego proces się zakończył i startuje ponownie: sprawdź komunikaty hosta.',
  },
} as const;

function initialTab(): AdminTabId {
  const query = new URLSearchParams(location.search);
  if (query.has('renewal') || query.has('dunning')) return 'dunning';
  if (query.has('exceptions')) return 'exceptions';
  if (query.has('return') || query.has('returns')) return 'returns';
  return adminTarget('customer') ? 'customers' : 'orders';
}

export function AdminShell({
  locale,
  config,
  extensions = defaultAdminExtensions,
}: {
  readonly locale: Locale;
  readonly config: StoreConfig;
  readonly extensions?: AdminWorkspaceExtensions;
}) {
  const [meta, setMeta] = useState<WorkspaceMeta | 'loading' | 'sign-in' | 'error'>('loading');
  const [tab, setTab] = useState<AdminTabId>(initialTab);

  const reading = useRef<AbortController | null>(null);

  /** Every read of the workspace goes through here. A new one cancels the previous one, so only the latest answer shows. */
  const refreshMetadata = useCallback(async (background = false) => {
    reading.current?.abort();
    const { signal } = reading.current = new AbortController();
    const res = await callAdminOp('operator.workspaceMetadata', { locale }, { signal });
    if (isAbortedResult(res, signal)) return;
    const next = !res.ok ? res.code === 'operator_required' ? 'sign-in' as const : 'error' as const
      : isOperationValue('operator.workspaceMetadata', res.value) ? res.value : 'error' as const;
    // A read behind an open page keeps that page, and what is typed there, unless the sign-in ended or changed.
    setMeta(shown => {
      if (!background || typeof shown === 'string') return next;
      if (next === 'error') return shown;
      if (next === 'sign-in' || next.operator.principalId !== shown.operator.principalId) return 'sign-in';
      return JSON.stringify(next) === JSON.stringify(shown) ? shown : next;
    });
  }, [locale]);
  // The views load their data again when this function changes, so it stays the same one.
  const onUnauthorized = useCallback(() => { reading.current?.abort(); setTab(initialTab()); setMeta('sign-in'); }, []);
  const open = typeof meta === 'object';

  useEffect(() => {
    void refreshMetadata();
    return () => reading.current?.abort();
  }, [refreshMetadata]);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void refreshMetadata(true), 60_000);
    return () => clearInterval(timer);
  }, [open, refreshMetadata]);

  if (meta === 'error') {
    const pl = (locale as string) === 'pl';
    return h('section', { className: 'panel' },
      h('p', { role: 'alert' }, pl ? 'Nie udało się wczytać panelu operatora.' : 'Could not load the operator workspace.'),
      h('button', { type: 'button', onClick: () => { setMeta('loading'); void refreshMetadata(); } },
        pl ? 'Spróbuj ponownie' : 'Try again'));
  }
  if (meta === 'sign-in') {
    return h(OperatorAuthGate, { locale, onAuthenticated: () => { void refreshMetadata(); } });
  }
  if (meta === 'loading') {
    return h('section', { className: 'panel', 'data-testid': 'admin-workspace-loading' },
      h('p', null, (locale as string) === 'pl' ? 'Ładowanie panelu operacyjnego…' : 'Loading Admin Operations workspace…'),
    );
  }

  const tabs: Array<{ id: AdminTabId; label: string; visible: boolean }> = [
    { id: 'orders', label: (locale as string) === 'pl' ? 'Zamówienia' : 'Orders', visible: true },
    { id: 'exceptions', label: (locale as string) === 'pl' ? 'Wyjątki' : 'Exceptions', visible: true },
    { id: 'customers', label: (locale as string) === 'pl' ? 'Klienci' : 'Customers', visible: true },
    { id: 'dunning', label: (locale as string) === 'pl' ? 'Windykacja' : 'Dunning', visible: true },
    { id: 'staff', label: (locale as string) === 'pl' ? 'Personel' : 'Staff', visible: true },
    { id: 'returns', label: (locale as string) === 'pl' ? 'Zwroty' : 'Returns', visible: meta.capabilities.returns },
    { id: 'communications', label: (locale as string) === 'pl' ? 'Komunikacja' : 'Communications', visible: meta.capabilities.communications },
    { id: 'privacy', label: (locale as string) === 'pl' ? 'RODO / DSAR' : 'Privacy / DSAR', visible: meta.capabilities.privacyDsar },
    { id: 'settings', label: (locale as string) === 'pl' ? 'Ustawienia' : 'Settings', visible: meta.capabilities.settings },
    { id: 'diagnostics', label: (locale as string) === 'pl' ? 'Diagnostyka' : 'Diagnostics', visible: meta.capabilities.diagnostics },
    ...(extensions.customTabs ?? []).map(ext => ({ id: `ext:${ext.id}` as AdminTabId, label: ext.label, visible: true })),
  ];

  const customExt = tab.startsWith('ext:') ? (extensions.customTabs ?? []).find(e => `ext:${e.id}` === tab) : undefined;

  return h('div', { 'data-testid': 'admin-workspace-shell' },
    h('header', { className: 'panel' },
      h('strong', null, (locale as string) === 'pl' ? 'Panel Operacyjny OMS' : 'Admin OMS & Operations Portal'),
      h('span', null, ` · ${meta.operator.email ?? meta.operator.principalId} (${meta.operator.role})`),
    ),
    meta.backgroundWork?.map(notice => h('p', { key: notice, className: 'notice', role: 'note', 'data-testid': 'background-work-notice' },
      backgroundWorkCopy[notice][(locale as string) === 'pl' ? 'pl' : 'en'])),
    h('nav', { className: 'section-nav', role: 'tablist', 'aria-label': 'Admin Workspace' },
      tabs.filter(t => t.visible).map(item => h('button', {
        key: item.id,
        type: 'button',
        role: 'tab',
        'aria-selected': tab === item.id,
        'data-testid': `admin-tab-${item.id}`,
        onClick: () => {
          if (item.id !== tab) { clearAdminTarget(); void refreshMetadata(true); }
          setTab(item.id);
        },
      }, item.label)),
    ),
    tab === 'exceptions' ? h(ExceptionsView, { locale, onUnauthorized, canViewReturns: meta.capabilities.returns }) : null,
    tab === 'orders' ? h(OrdersView, { locale, orderControls: config.orderControls, extensions, onUnauthorized }) : null,
    tab === 'customers' ? h(CustomersView, { locale, extensions, onUnauthorized }) : null,
    tab === 'dunning' ? h(DunningView, { locale, onUnauthorized, canRetry: meta.capabilities.dunningRetry }) : null,
    tab === 'staff' ? h(StaffAccessView, { locale, onUnauthorized, canInvite: meta.capabilities.adminInvite,
      canRemove: meta.capabilities.adminRemove, principalId: meta.operator.principalId }) : null,
    tab === 'returns' && !meta.capabilities.returns
      ? h('p', { role: 'alert' }, (locale as string) === 'pl' ? 'Zwroty są niedostępne.' : 'Returns are unavailable.') : null,
    tab === 'returns' && meta.capabilities.returns ? h(ReturnsView, { locale, onUnauthorized, canDecideStock: meta.capabilities.returnDecideStock, canRefund: meta.capabilities.returnIssueRefund }) : null,
    tab === 'communications' ? h(CommunicationsView, { locale, onUnauthorized }) : null,
    tab === 'privacy' ? h(PrivacyDsarView, { locale, onUnauthorized, canApprove: meta.capabilities.privacyApproveExport,
      canErase: meta.capabilities.privacyExecuteErasure }) : null,
    tab === 'settings' ? h(SettingsAndStockView, { locale, onUnauthorized }) : null,
    tab === 'diagnostics' ? h(DiagnosticsAndActionsView, {
      locale,
      workspace: meta,
      extensions,
      onUnauthorized,
    }) : null,
    customExt ? h('section', { className: 'panel' }, customExt.render({ locale, config })) : null,
  );
}
