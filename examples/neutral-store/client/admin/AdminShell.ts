import { createElement as h, useCallback, useEffect, useState } from 'react';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';
import {
  defaultAdminExtensions,
  type AdminWorkspaceExtensions,
  type StoreAdminActionDescriptor,
} from './admin-extensions.ts';
import { callAdminOp, isAbortedResult } from './api.ts';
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

interface WorkspaceMeta {
  readonly operator: { readonly principalId: string; readonly email: string | null; readonly role: string };
  readonly capabilities: {
    readonly returns: boolean;
    readonly communications: boolean;
    readonly privacyDsar: boolean;
    readonly settings: boolean;
    readonly diagnostics: boolean;
  };
  readonly storeAdminActions: readonly StoreAdminActionDescriptor[];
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
  const [meta, setMeta] = useState<WorkspaceMeta | null>(null);
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [tab, setTab] = useState<AdminTabId>('orders');

  const refreshMetadata = useCallback(async (signal?: AbortSignal) => {
    const res = await callAdminOp('operator.workspaceMetadata', { locale }, { ...(signal ? { signal } : {}) });
    if (isAbortedResult(res, signal)) return;
    if (!res.ok) {
      setAuthorized(false);
      setMeta(null);
      return;
    }
    setAuthorized(true);
    setMeta(res.value as WorkspaceMeta);
  }, [locale]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshMetadata(controller.signal);
    return () => controller.abort();
  }, [refreshMetadata]);

  if (authorized === false) {
    return h(OperatorAuthGate, { locale, onAuthenticated: () => { void refreshMetadata(); } });
  }
  if (authorized === null || !meta) {
    return h('section', { className: 'panel', 'data-testid': 'admin-workspace-loading' },
      h('p', null, (locale as string) === 'pl' ? 'Ładowanie panelu operacyjnego…' : 'Loading Admin Operations workspace…'),
    );
  }

  const tabs: Array<{ id: AdminTabId; label: string; visible: boolean }> = [
    { id: 'orders', label: (locale as string) === 'pl' ? 'Zamówienia' : 'Orders', visible: true },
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

  const onUnauthorized = () => { setAuthorized(false); setMeta(null); };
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
        onClick: () => setTab(item.id),
      }, item.label)),
    ),
    tab === 'orders' ? h(OrdersView, { locale, orderControls: config.orderControls, extensions, onUnauthorized }) : null,
    tab === 'customers' ? h(CustomersView, { locale, extensions, onUnauthorized }) : null,
    tab === 'dunning' ? h(DunningView, { locale, onUnauthorized }) : null,
    tab === 'staff' ? h(StaffAccessView, { locale, onUnauthorized }) : null,
    tab === 'returns' ? h(ReturnsView, { locale, onUnauthorized }) : null,
    tab === 'communications' ? h(CommunicationsView, { locale, onUnauthorized }) : null,
    tab === 'privacy' ? h(PrivacyDsarView, { locale, onUnauthorized }) : null,
    tab === 'settings' ? h(SettingsAndStockView, { locale, onUnauthorized }) : null,
    tab === 'diagnostics' ? h(DiagnosticsAndActionsView, {
      locale,
      storeAdminActions: meta.storeAdminActions,
      extensions,
      onUnauthorized,
    }) : null,
    customExt ? h('section', { className: 'panel' }, customExt.render({ locale, config })) : null,
  );
}
