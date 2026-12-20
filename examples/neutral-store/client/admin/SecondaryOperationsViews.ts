import { type FormEvent, createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import type { OperationValue } from '../../shared/api.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions, StoreAdminActionDescriptor } from './admin-extensions.ts';
import { callAdminOp, isAbortedResult } from './api.ts';

export function ReturnsView({ locale, onUnauthorized, canRefund }: { readonly canRefund: boolean; readonly locale: Locale; readonly onUnauthorized: () => void }) {
  type Queue = OperationValue<'operator.returnsList'>;
  type Request = Queue['returns'][number];
  const [queue, setQueue] = useState<Queue>({ returns: [], page: 1, pageSize: 25, totalCount: 0 });
  const pl = (locale as string) === 'pl';
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (page: number) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    const res = await callAdminOp('operator.returnsList', { page, pageSize: 25, locale }, { signal: controller.signal });
    if (!mountedRef.current || controller.signal.aborted) return;
    setBusy(false);
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setQueue(res.value as Queue);
  }, [locale, onUnauthorized]);

  useEffect(() => { void load(1); }, [load]);

  async function transition(op: 'operator.returnApprove' | 'operator.returnReject' | 'operator.returnRecordReceipt' | 'operator.returnIssueRefund',
    row: Request, condition?: string) {
    if (busy) return;
    setBusy(true);
    const target = { returnRef: row.returnRequestId, locale };
    const res = await callAdminOp(op, {
      ...target,
      ...(op === 'operator.returnApprove' && { refundMode: 'full' }),
      ...(op === 'operator.returnRecordReceipt' && { receivedCondition: condition,
        lines: row.lines.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })) }),
      ...(op === 'operator.returnIssueRefund' && { reason: 'Approved return refund' }),
    });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok ? (res.value as { status: string }).status : res.code);
    if (res.ok) await load(queue.page);
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-returns-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Zwroty (RMA)' : 'Returns (RMA)'),
    !canRefund ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano zwrotów pieniędzy.' : 'Refund settlement is not connected.') : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      queue.returns.map(r => h('li', { key: r.returnRequestId, 'data-return-id': r.returnRequestId },
        `${r.returnRequestId} · ${r.orderId} · ${r.status} · ${r.reasonCode}`,
        r.lines.map(line => h('p', { key: line.orderItemId }, `${line.sku ?? ''} × ${line.quantity} · ${line.orderItemId}`)),
        r.status === 'requested' ? h('div', null,
          h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnApprove', r) },
            pl ? 'Zatwierdź z pełną refundacją' : 'Approve for full refund'),
          h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnReject', r) },
            pl ? 'Odrzuć' : 'Reject')) : null,
        r.receivedAt ? h('p', { 'data-received-at': r.receivedAt }, pl ? 'Przyjęto ' : 'Received ', r.receivedAt)
          : r.status === 'approved' && r.lines.length ? h('form', {
            onSubmit(event: FormEvent<HTMLFormElement>) {
              event.preventDefault();
              void transition('operator.returnRecordReceipt', r, String(new FormData(event.currentTarget).get('condition')));
            },
          }, h('label', null, pl ? 'Stan towaru' : 'Condition',
            h('select', { name: 'condition', required: true, defaultValue: '' },
              h('option', { value: '' }, pl ? 'Wybierz' : 'Select'),
              h('option', { value: 'intact' }, pl ? 'Nienaruszony' : 'Intact'),
              h('option', { value: 'opened' }, pl ? 'Otwarty' : 'Opened'),
              h('option', { value: 'damaged' }, pl ? 'Uszkodzony' : 'Damaged'))),
          h('button', { type: 'submit', disabled: busy }, pl ? 'Potwierdź odbiór wszystkich pozycji' : 'Confirm receipt of all listed items')) : null,
        canRefund && r.status === 'approved'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnIssueRefund', r) }, 'Issue refund') : null,
      )),
    ),
    queue.page > 1 || queue.totalCount > queue.pageSize ? h('nav', { className: 'section-nav', 'aria-label': pl ? 'Strony zwrotów' : 'Return pages' },
      h('button', { type: 'button', disabled: busy || queue.page === 1, onClick: () => void load(queue.page - 1) },
        pl ? 'Poprzednia' : 'Previous'),
      h('span', null, queue.page),
      h('button', { type: 'button', disabled: busy || queue.page * queue.pageSize >= queue.totalCount, onClick: () => void load(queue.page + 1) },
        pl ? 'Następna' : 'Next')) : null,
  );
}

export function CommunicationsView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [items, setItems] = useState<Array<{ outboxId: string; eventType: string; status: string; attempts: number }>>([]);
  const [preview, setPreview] = useState<{ subject: string; textBody: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? null : new AbortController();
    const effective = signal ?? controller!.signal;
    if (controller) {
      abortRef.current?.abort();
      abortRef.current = controller;
    }
    const res = await callAdminOp('operator.commsOutboxList', { limit: 25, locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setItems((res.value as { items: typeof items }).items);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function previewTpl() {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.commsPreview', { templateKey: 'order.paid', locale });
    if (!mountedRef.current) return;
    setBusy(false);
    if (res.ok) setPreview(res.value as { subject: string; textBody: string });
  }

  async function replay(outboxId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.commsOutboxReplay', { outboxId, locale });
    if (!mountedRef.current) return;
    setBusy(false);
    setMsg(res.ok ? `Replayed ${outboxId}` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-comms-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Komunikacja i Outbox' : 'Communications & Outbox'),
    h('button', { type: 'button', disabled: busy, onClick: () => void previewTpl() }, 'Preview order.paid template'),
    preview ? h('pre', null, `${preview.subject}\n${preview.textBody}`) : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      items.map(i => h('li', { key: i.outboxId },
        `${i.eventType} · ${i.status} · attempts: ${i.attempts} `,
        h('button', { type: 'button', disabled: busy, onClick: () => void replay(i.outboxId) }, 'Replay'),
      )),
    ),
  );
}

export function PrivacyDsarView({ locale, onUnauthorized, canApprove, canErase }: {
  readonly canApprove: boolean; readonly canErase: boolean; readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [requests, setRequests] = useState<Array<{ requestId: string; kind: string; subjectId: string; status: string }>>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? null : new AbortController();
    const effective = signal ?? controller!.signal;
    if (controller) {
      abortRef.current?.abort();
      abortRef.current = controller;
    }
    const res = await callAdminOp('operator.privacyListRequests', { locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok) { if (res.code === 'operator_required') onUnauthorized(); else setMsg(res.code); return; }
    setRequests((res.value as { requests: typeof requests }).requests);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function actRequest(op: 'operator.privacyApproveExport' | 'operator.privacyExecuteErasure', requestId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp(op, { requestId, locale });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok ? (res.value as { status: string }).status : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-privacy-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Prywatność i RODO (DSAR)' : 'Privacy & DSAR'),
    !canApprove ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano akceptacji eksportu.' : 'Export approval is not connected.') : null,
    !canErase ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano usuwania danych.' : 'Erasure is not connected.') : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      requests.map(r => h('li', { key: r.requestId },
        `${r.kind} · subject ${r.subjectId.slice(0, 8)} · ${r.status} `,
        canApprove && r.kind === 'export' && r.status === 'pending'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void actRequest('operator.privacyApproveExport', r.requestId) }, 'Approve export') : null,
        canErase && r.kind === 'erasure' && r.status === 'pending'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void actRequest('operator.privacyExecuteErasure', r.requestId) }, 'Execute erasure') : null,
      )),
    ),
  );
}

export function SettingsAndStockView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [settings, setSettings] = useState<{ configurationId: string; marketCountry: string; currency: string; defaultCadenceDays: number } | null>(null);
  const pl = (locale as string) === 'pl';
  const unknown = pl ? 'brak danych' : 'unknown';
  const [stock, setStock] = useState<OperationValue<'operator.catalogStockList'>['items']>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailure(null);
    setStock([]);
    setSettings(null);
    void Promise.all([
      callAdminOp('operator.settingsRead', { locale }, { signal: controller.signal }),
      callAdminOp('operator.catalogStockList', { locale }, { signal: controller.signal }),
    ]).then(([sRes, stRes]) => {
      if (controller.signal.aborted) return;
      if ((!sRes.ok && sRes.code === 'operator_required') || (!stRes.ok && stRes.code === 'operator_required')) return onUnauthorized();
      if (sRes.ok) setSettings(sRes.value as typeof settings);
      if (stRes.ok) setStock((stRes.value as OperationValue<'operator.catalogStockList'>).items);
      if (!stRes.ok) setFailure(stRes.code);
      else if (!sRes.ok) setFailure(sRes.code);
    });
    return () => controller.abort();
  }, [locale, onUnauthorized, revision]);

  return h('section', { className: 'panel', 'data-testid': 'admin-settings-view' },
    h('h2', null, pl ? 'Ustawienia i stany magazynowe' : 'Settings & Catalog Stock'),
    settings ? h('p', null, `Config: ${settings.configurationId} · Market: ${settings.marketCountry} (${settings.currency}) · Default cadence: ${settings.defaultCadenceDays}d`) : null,
    failure ? h('p', { role: 'alert' }, failure, pl ? ' · Sprawdź dostęp do katalogu i magazynu.' : ' · Check catalogue and inventory access.') : null,
    h('ul', null, stock.map(s => h('li', { key: s.sku },
      `${s.sku}: ${s.availableQuantity ?? unknown} · ${pl ? 'Źródło' : 'Source'}: ${s.source ?? unknown} · ${pl ? 'Synchronizacja' : 'Last sync'}: ${s.updatedAt ?? unknown}`,
      s.stale ? h('strong', null, ` · ${pl ? 'Nieaktualne' : 'Stale'} (${s.ageSeconds == null ? unknown : s.ageSeconds + ' s'})`) : null))),
    stock.some(s => s.stale || s.availableQuantity == null) ? h('p', null,
      pl ? 'Sprawdź synchronizację danego SKU i odśwież widok.' : 'Check the stock sync for the affected SKU and refresh.') : null,
    h('button', { type: 'button', onClick: () => refresh(i => i + 1) }, pl ? 'Odśwież' : 'Refresh'),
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
  const pl = (locale as string) === 'pl';
  const [diagFailed, setDiagFailed] = useState(false);
  const [diag, setDiag] = useState<OperationValue<'operator.systemDiagnostics'> | null>(null);
  const permission = (allowed: boolean) => allowed ? (pl ? 'tak' : 'yes') : (pl ? 'nie' : 'no');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const loadDiag = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? null : new AbortController();
    const effective = signal ?? controller!.signal;
    if (controller) {
      abortRef.current?.abort();
      abortRef.current = controller;
    }
    setDiagFailed(false);
    setDiag(null);
    const res = await callAdminOp('operator.systemDiagnostics', { locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    if (!res.ok) return setDiagFailed(true);
    setDiag(res.value as typeof diag);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void loadDiag(controller.signal);
    return () => controller.abort();
  }, [loadDiag]);

  const runAction = async (descriptor: StoreAdminActionDescriptor) => {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp(descriptor.operation as never, { locale } as never);
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMsg(`Action "${descriptor.label}" failed: ${res.code}`);
      return;
    }
    setMsg(`Executed action "${descriptor.label}" (${descriptor.operation})`);
    await loadDiag();
  };

  return h('section', { className: 'panel', 'data-testid': 'admin-diagnostics-view' },
    h('h2', null, pl ? 'Diagnostyka i akcje sklepu' : 'Operations Diagnostics & Store Actions'),
    diagFailed ? h('div', null,
      h('p', { role: 'alert' }, pl ? 'Nie udało się pobrać diagnostyki.' : 'Could not load diagnostics.'),
      h('button', { type: 'button', onClick: () => void loadDiag() }, pl ? 'Spróbuj ponownie' : 'Try again')) : null,
    diag
      ? h('p', null, `Outbox pending: ${diag.pendingOutboxCount} · Failed renewals: ${diag.failedRenewalCount} · Active holds: ${diag.activeHoldsCount} · Operators: ${diag.activeOperatorsCount}`)
      : null,
    diag?.access ? h('p', null,
      diag.access.mode === 'fixture' ? (pl ? 'Symulacja' : 'Scripted fixture') : 'PostgreSQL',
      ` · ${pl ? 'Notatki do zamówień' : 'Order notes'}: ${permission(diag.access.omsAddNote)}`,
      ` · ${pl ? 'Korekta e-maila' : 'Email correction'}: ${permission(diag.access.customerCorrectEmail)}`,
      ` · ${pl ? 'Operator powiadomień' : 'Notification operator'}: ${permission(diag.access.notificationOperator)}`) : null,
    extensions.storeActionsRenderer
      ? extensions.storeActionsRenderer({ actions: storeAdminActions, locale, runAction })
      : h('div', { className: 'actions' },
        storeAdminActions.map(action => h('button', {
          key: action.id,
          type: 'button',
          disabled: busy,
          onClick: () => void runAction(action),
        }, action.label)),
      ),
    msg ? h('p', { role: 'status' }, msg) : null,
  );
}
