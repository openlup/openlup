import { createElement as h, useCallback, useEffect, useState } from 'react';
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

/** `code` means signed out with the code form on screen; `token` leaves sign-in to the token form of the page. */
export type OperatorAccess = 'open' | 'code' | 'token';

type WorkspaceMeta = OperationValue<'operator.workspaceMetadata'>;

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
  onAccess,
}: {
  readonly locale: Locale;
  readonly config: StoreConfig;
  readonly extensions?: AdminWorkspaceExtensions;
  readonly onAccess?: (access: OperatorAccess) => void;
}) {
  const [meta, setMeta] = useState<WorkspaceMeta | 'loading' | 'sign-in' | 'error'>('loading');
  const [tab, setTab] = useState<AdminTabId>(initialTab);

  const refreshMetadata = useCallback(async (signal?: AbortSignal) => {
    const res = await callAdminOp('operator.workspaceMetadata', { locale }, { ...(signal ? { signal } : {}) });
    if (isAbortedResult(res, signal)) return;
    if (!res.ok) setMeta(res.code === 'operator_required' ? 'sign-in' : 'error');
    else setMeta(isOperationValue('operator.workspaceMetadata', res.value) ? res.value : 'error');
  }, [locale]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshMetadata(controller.signal);
    return () => controller.abort();
  }, [refreshMetadata]);

  const access = typeof meta === 'string' ? null : 'open';
  useEffect(() => { if (access) onAccess?.(access); }, [access, onAccess]);
  const onMethod = useCallback((code: boolean) => onAccess?.(code ? 'code' : 'token'), [onAccess]);

  if (meta === 'error') {
    const pl = (locale as string) === 'pl';
    return h('section', { className: 'panel' },
      h('p', { role: 'alert' }, pl ? 'Nie udało się wczytać panelu operatora.' : 'Could not load the operator workspace.'),
      h('button', { type: 'button', onClick: () => { setMeta('loading'); void refreshMetadata(); } },
        pl ? 'Spróbuj ponownie' : 'Try again'));
  }
  if (meta === 'sign-in') {
    return h(OperatorAuthGate, { locale, onMethod, onAuthenticated: () => { void refreshMetadata(); } });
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

  const onUnauthorized = () => { setTab(initialTab()); setMeta('sign-in'); };
  const customExt = tab.startsWith('ext:') ? (extensions.customTabs ?? []).find(e => `ext:${e.id}` === tab) : undefined;

  return h('div', { 'data-testid': 'admin-workspace-shell' },
    h('header', { className: 'panel' },
      h('strong', null, (locale as string) === 'pl' ? 'Panel Operacyjny OMS' : 'Admin OMS & Operations Portal'),
      h('span', null, ` · ${meta.operator.email ?? meta.operator.principalId} (${meta.operator.role})`),
    ),
    h('nav', { className: 'section-nav', role: 'tablist', 'aria-label': 'Admin Workspace' },
      tabs.filter(t => t.visible).map(item => h('button', {
        key: item.id,
        type: 'button',
        role: 'tab',
        'aria-selected': tab === item.id,
        'data-testid': `admin-tab-${item.id}`,
        onClick: () => { if (item.id !== tab) clearAdminTarget(); setTab(item.id); },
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
