import { createElement as h, useCallback, useEffect, useState } from 'react';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions, StoreAdminActionDescriptor } from './admin-extensions.ts';
import { callAdminOp } from './api.ts';

export function ReturnsView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [rows, setRows] = useState<Array<{ returnRequestId: string; orderId: string; status: string; reasonCode: string }>>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await callAdminOp('operator.returnsList', { page: 1, pageSize: 25, locale });
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setRows((res.value as { returns: typeof rows }).returns);
  }, [locale, onUnauthorized]);

  useEffect(() => { void load(); }, [load]);

  async function transition(op: 'operator.returnApprove' | 'operator.returnRecordReceipt' | 'operator.returnIssueRefund', returnRef: string) {
    const input = op === 'operator.returnApprove'
      ? { returnRef, refundMode: 'full' as const, locale }
      : op === 'operator.returnRecordReceipt'
        ? { returnRef, receivedCondition: 'intact' as const, locale }
        : { returnRef, reason: 'Approved return refund', locale };
    const res = await callAdminOp(op, input as never);
    setMsg(res.ok ? `${op} succeeded` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-returns-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Zwroty (RMA)' : 'Returns (RMA)'),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      rows.map(r => h('li', { key: r.returnRequestId },
        `${r.returnRequestId} · order ${r.orderId.slice(0, 8)} · ${r.status} · ${r.reasonCode} `,
        h('button', { type: 'button', onClick: () => void transition('operator.returnApprove', r.returnRequestId) }, 'Approve'),
        h('button', { type: 'button', onClick: () => void transition('operator.returnRecordReceipt', r.returnRequestId) }, 'Record receipt'),
        h('button', { type: 'button', onClick: () => void transition('operator.returnIssueRefund', r.returnRequestId) }, 'Issue refund'),
      )),
    ),
  );
}

export function CommunicationsView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [items, setItems] = useState<Array<{ outboxId: string; eventType: string; status: string; attempts: number }>>([]);
  const [preview, setPreview] = useState<{ subject: string; textBody: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await callAdminOp('operator.commsOutboxList', { limit: 25, locale });
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setItems((res.value as { items: typeof items }).items);
  }, [locale, onUnauthorized]);

  useEffect(() => { void load(); }, [load]);

  async function previewTpl() {
    const res = await callAdminOp('operator.commsPreview', { templateKey: 'order.paid', locale });
    if (res.ok) setPreview(res.value as { subject: string; textBody: string });
  }

  async function replay(outboxId: string) {
    const res = await callAdminOp('operator.commsOutboxReplay', { outboxId, locale });
    setMsg(res.ok ? `Replayed ${outboxId}` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-comms-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Komunikacja i Outbox' : 'Communications & Outbox'),
    h('button', { type: 'button', onClick: () => void previewTpl() }, 'Preview order.paid template'),
    preview ? h('pre', null, `${preview.subject}\n${preview.textBody}`) : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      items.map(i => h('li', { key: i.outboxId },
        `${i.eventType} · ${i.status} · attempts: ${i.attempts} `,
        h('button', { type: 'button', onClick: () => void replay(i.outboxId) }, 'Replay'),
      )),
    ),
  );
}

export function PrivacyDsarView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [requests, setRequests] = useState<Array<{ requestId: string; kind: string; subjectId: string; status: string }>>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await callAdminOp('operator.privacyListRequests', { locale });
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setRequests((res.value as { requests: typeof requests }).requests);
  }, [locale, onUnauthorized]);

  useEffect(() => { void load(); }, [load]);

  async function actRequest(op: 'operator.privacyApproveExport' | 'operator.privacyExecuteErasure', requestId: string) {
    const res = await callAdminOp(op, { requestId, locale });
    setMsg(res.ok ? `${op} completed` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-privacy-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Prywatność i RODO (DSAR)' : 'Privacy & DSAR'),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      requests.map(r => h('li', { key: r.requestId },
        `${r.kind} · subject ${r.subjectId.slice(0, 8)} · ${r.status} `,
        h('button', { type: 'button', onClick: () => void actRequest('operator.privacyApproveExport', r.requestId) }, 'Approve export'),
        h('button', { type: 'button', onClick: () => void actRequest('operator.privacyExecuteErasure', r.requestId) }, 'Execute erasure'),
      )),
    ),
  );
}

export function SettingsAndStockView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [settings, setSettings] = useState<{ configurationId: string; marketCountry: string; currency: string; defaultCadenceDays: number } | null>(null);
  const [stock, setStock] = useState<Array<{ sku: string; availableQuantity: number | null; stale: boolean }>>([]);

  useEffect(() => {
    void Promise.all([
      callAdminOp('operator.settingsRead', { locale }),
      callAdminOp('operator.catalogStockList', { locale }),
    ]).then(([sRes, stRes]) => {
      if (!sRes.ok) { if (sRes.code === 'operator_required') onUnauthorized(); return; }
      setSettings(sRes.value as typeof settings);
      if (stRes.ok) setStock((stRes.value as { items: typeof stock }).items);
    });
  }, [locale, onUnauthorized]);

  return h('section', { className: 'panel', 'data-testid': 'admin-settings-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Ustawienia i stany magazynowe' : 'Settings & Catalog Stock'),
    settings ? h('p', null, `Config: ${settings.configurationId} · Market: ${settings.marketCountry} (${settings.currency}) · Default cadence: ${settings.defaultCadenceDays}d`) : null,
    h('ul', null, stock.map(s => h('li', { key: s.sku }, `${s.sku}: ${s.availableQuantity ?? 'unlimited'}`))),
  );
}

export function DiagnosticsAndActionsView({
  locale,
  storeAdminActions,
  extensions,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly storeAdminActions: readonly StoreAdminActionDescriptor[];
  readonly extensions: AdminWorkspaceExtensions;
  readonly onUnauthorized: () => void;
}) {
  const [diag, setDiag] = useState<{ checkedAt: string; pendingOutboxCount: number; failedRenewalCount: number; activeHoldsCount: number; activeOperatorsCount: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const loadDiag = useCallback(async () => {
    const res = await callAdminOp('operator.systemDiagnostics', { locale });
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); return; }
    setDiag(res.value as typeof diag);
  }, [locale, onUnauthorized]);

  useEffect(() => { void loadDiag(); }, [loadDiag]);

  const runAction = async (descriptor: StoreAdminActionDescriptor) => {
    const res = await callAdminOp(descriptor.operation as never, { locale } as never);
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMsg(`Action "${descriptor.label}" failed: ${res.code}`);
      return;
    }
    setMsg(`Executed action "${descriptor.label}" (${descriptor.operation})`);
    await loadDiag();
  };

  return h('section', { className: 'panel', 'data-testid': 'admin-diagnostics-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Diagnostyka i akcje sklepu' : 'Operations Diagnostics & Store Actions'),
    diag
      ? h('p', null, `Outbox pending: ${diag.pendingOutboxCount} · Failed renewals: ${diag.failedRenewalCount} · Active holds: ${diag.activeHoldsCount} · Operators: ${diag.activeOperatorsCount}`)
      : null,
    extensions.storeActionsRenderer
      ? extensions.storeActionsRenderer({ actions: storeAdminActions, locale, runAction })
      : h('div', { className: 'actions' },
        storeAdminActions.map(action => h('button', {
          key: action.id,
          type: 'button',
          onClick: () => void runAction(action),
        }, action.label)),
      ),
    msg ? h('p', { role: 'status' }, msg) : null,
  );
}
