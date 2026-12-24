import { type FormEvent, createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import { act, createBrowserIdentifier, isOperationValue, uncertainAction, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions, StoreAdminActionDescriptor } from './admin-extensions.ts';
import { refundFacts } from '../../shared/account-client.ts';
import { RefundForm } from './RefundForm.ts';
import { stockCountAdvice, stockCountFacts, stockCountOutdated, stockCountOutdatedCode } from '../forms.ts';
import { SupportRequests } from './SupportRequests.ts';
import { adminTarget, callAdminOp, isAbortedResult } from './api.ts';

export function ReturnsView({ locale, onUnauthorized, canDecideStock, canRefund }: { readonly canDecideStock: boolean; readonly canRefund: boolean; readonly locale: Locale; readonly onUnauthorized: () => void }) {
  type List = OperationValue<'operator.returnsList'>;
  type Request = List['returns'][number] & Partial<OperationValue<'operator.returnInspect'>>;
  type Queue = Omit<List, 'returns'> & { returns: Request[] };
  const target = adminTarget('return');
  const exact = new URLSearchParams(location.search).has('return');
  const panel = useRef<HTMLElement>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [queue, setQueue] = useState<Queue>({ returns: [], page: 1, pageSize: 25, totalCount: 0 });
  const pl = (locale as string) === 'pl';
  const conditionLabels = {
    intact: pl ? 'Nienaruszony' : 'Intact',
    opened: pl ? 'Otwarty' : 'Opened',
    damaged: pl ? 'Uszkodzony' : 'Damaged',
  };
  const [refunding, setRefunding] = useState<string | null>(null);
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
    setQueue({ returns: [], page, pageSize: 25, totalCount: 0 });
    if (exact && !target) return setFailure('starter_input_invalid');
    setFailure(null);
    setBusy(true);
    const options = { signal: controller.signal };
    const res = target
      ? await callAdminOp('operator.returnInspect', { returnRef: target, includeReceiptAndHandoff: true, locale }, options)
      : await callAdminOp('operator.returnsList', { page, pageSize: 25, locale }, options);
    if (!mountedRef.current || controller.signal.aborted) return;
    setBusy(false);
    if (!res.ok) return res.code === 'operator_required' ? onUnauthorized() : setFailure(res.code);
    if (target) {
      if (!isOperationValue('operator.returnInspect', res.value) || res.value.returnRequestId !== target) {
        return setFailure('starter_response_invalid');
      }
      setQueue({ returns: [res.value], page: 1, pageSize: 1, totalCount: 1 });
    } else if (isOperationValue('operator.returnsList', res.value) && res.value.page === page) {
      setQueue(res.value);
    } else setFailure('starter_response_invalid');
  }, [exact, target, locale, onUnauthorized]);

  useEffect(() => {
    // The legacy #returns anchor points to the manual decision forms below this workspace.
    if (exact) panel.current?.scrollIntoView();
    void load(1);
  }, [exact, load]);

  async function decideStock(event: FormEvent<HTMLFormElement>, returnRef: string, orderItemId: string) {
    event.preventDefault();
    if (busy) return;
    const disposition = new FormData(event.currentTarget).get('disposition');
    setBusy(true);
    const res = await callAdminOp('operator.returnDecideStock', { returnRef, orderItemId, disposition, locale });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok ? (pl ? 'Zapisano decyzję magazynową' : 'Stock decision recorded') + ' · ' + orderItemId
      : res.code === 'return_stock_ineligible' ? (pl ? 'Stan towaru nie pozwala na tę decyzję.' : 'The item is ineligible for this decision.')
      : res.code === 'return_stock_unknown' ? (pl ? 'Sprawdź wynik w magazynie przed ponowieniem.' : 'Check the warehouse outcome before retrying.')
      : res.code);
    await load(queue.page);
  }

  async function transition(op: 'operator.returnApprove' | 'operator.returnReject' | 'operator.returnRecordReceipt' | 'operator.returnIssueRefund',
    row: Request, condition?: string, partialMinor?: number) {
    if (busy) return;
    setBusy(true);
    const target = { returnRef: row.returnRequestId, locale };
    const res = await callAdminOp(op, {
      ...target,
      ...(op === 'operator.returnApprove' && (partialMinor === undefined
        ? { refundMode: 'full' } : { refundMode: 'partial', refundAmountCents: partialMinor })),
      ...(op === 'operator.returnRecordReceipt' && { receivedCondition: condition,
        lines: row.lines.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })) }),
      ...(op === 'operator.returnIssueRefund' && { reason: 'Approved return refund' }),
    });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    const status = res.ok ? (res.value as { status: string }).status : res.code;
    const refundLabels: Record<string, string> = {
      return_refund_review_required: pl ? 'Sprawdź zwrot ręcznie.' : 'Review this refund manually.',
      pending: pl ? 'Zwrot oczekuje na potwierdzenie.' : 'Refund awaiting confirmation.',
      unknown: pl ? 'Sprawdź wynik u dostawcy płatności.' : 'Check the outcome with the payment provider.',
      refused: pl ? 'Odmowa zwrotu. Sprawdź płatność.' : 'Refund refused. Review the payment.',
      settled: pl ? 'Zwrot potwierdzony. Sprawdź korektę podatku.' : 'Refund confirmed. Check the tax correction.',
    };
    setMsg(op === 'operator.returnIssueRefund' ? refundLabels[status] ?? status : status);
    await load(queue.page);
  }

  function reviewReturn(row: Request) {
    const review = row.review;
    if (!review) return null;
    const { balance, finance, decision, mode } = review;
    const unknown = pl ? 'brak potwierdzenia' : 'unknown';
    const decisions = {
      review: pl ? 'Finanse muszą sprawdzić przelew i potwierdzić jego wynik. Nie ponawiaj wypłaty.'
        : 'Finance must verify the transfer and its outcome. Do not retry a payout.',
      settled: pl ? 'Zwrot rozliczony' : 'Refund reconciled',
      awaiting_receipt: pl ? 'Oczekiwanie na towar' : 'Awaiting goods',
      none: pl ? 'Brak zgody na wypłatę' : 'No payout approved',
      request_remaining: pl ? 'Przed wypłatą system sprawdzi płatność.' : 'Payment will be checked before payout.',
    };
    return h('div', { 'data-refund-decision': decision },
      mode && h('p', null, pl ? 'Decyzja' : 'Approval', ' · ', mode, ' · ', review.approvedBy ?? unknown, ' · ',
        row.refundAmountMinor == null ? unknown : row.refundAmountMinor + ' ' + row.currency + (pl ? ' w jednostkach mniejszych' : ' minor units')),
      h('p', null, decisions[decision]),
      finance && h('p', null, pl ? 'Finanse' : 'Finance', ' · ', finance.reference, ' · ',
        pl ? 'Opiekun ' : 'Owner ', finance.ownerId ?? unknown,
        finance.proposedId && (pl ? ' · Proponowany odbiorca ' : ' · Proposed recipient ') + finance.proposedId,
        ' · ', pl ? 'Termin ' : 'Due ', finance.dueAt ?? unknown,
        ' · ', h('a', { href: '?' + new URLSearchParams({ exceptions: 'order', caseId: row.orderId, reference: finance.reference }) },
          pl ? 'Otwórz sprawę refundacji' : 'Open refund case')),
      h('strong', null, pl ? 'Rozliczenie zamówienia' : 'Order settlement'),
      refundFacts({ refunds: review.refunds, ...(balance && { refundBalance: balance }) }, locale)
        .map((text, index) => h('p', { key: index }, text)),
      !balance && h('p', null, pl ? 'Saldo do zwrotu niepotwierdzone' : 'Refundable balance unknown'),
      h('a', { href: '?orderTools=' + row.orderId + '#orders' }, pl ? 'Sprawdź korektę i doręczenie dokumentu' : 'Check correction and document delivery'));
  }

  function paidPosition(row: Request, item: string) {
    const position = row.review?.positions.find(p => p.orderItemId === item);
    if (!position) return null;
    const unknown = pl ? 'brak potwierdzenia' : 'unknown';
    return h('p', { 'data-paid-position': position.sourceOrdinal },
      pl ? 'Pozycja ' : 'Position ', position.sourceOrdinal, ' · ', position.lineKey ?? unknown,
      position.box && ' · ' + position.box, pl ? ' · Zakupiono ' : ' · Purchased ', position.paidQuantity,
      row.receivedAt && [pl ? ' · Decyzja magazynu ' : ' · Disposition ', position.stock?.disposition ?? unknown,
        pl ? ' · Ruch magazynowy ' : ' · Stock movement ', position.stock?.movement ?? unknown]);
  }

  return h('section', { ref: panel, className: 'panel', 'data-testid': 'admin-returns-view' },
    h('h2', null, pl ? 'Zwroty (RMA)' : 'Returns (RMA)'),
    exact && h('a', { href: '?returns=1' }, pl ? 'Wszystkie zwroty' : 'All returns'),
    h('button', { type: 'button', disabled: busy, onClick: () => { setMsg(null); void load(queue.page); } },
      pl ? 'Odśwież' : 'Refresh'),
    failure && h('p', { role: 'alert' }, pl ? 'Nie udało się sprawdzić zwrotu. ' : 'Could not verify return. ', failure),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      queue.returns.map(r => h('li', { key: r.returnRequestId, 'data-return-id': r.returnRequestId },
        exact ? r.returnRequestId : h('a', { href: '?return=' + r.returnRequestId + '#returns' }, r.returnRequestId),
        ` · ${r.status} · ${r.reasonCode}`,
        h('p', null, h('a', { href: '?order=' + r.orderId }, pl ? 'Sprawdź refundację i wysyłkę · ' : 'Check refund and shipment · ', r.orderId)),
        reviewReturn(r),
        r.lines.map(line => h('div', { key: line.orderItemId },
          paidPosition(r, line.orderItemId),
          h('p', null, `${line.sku ?? ''} × ${line.quantity} · ${line.orderItemId}`),
          canDecideStock && r.receivedAt ? h('form', {
            onSubmit: (event: FormEvent<HTMLFormElement>) => void decideStock(event, r.returnRequestId, line.orderItemId),
          }, h('label', null, pl ? 'Decyzja magazynowa' : 'Stock decision',
            h('select', { name: 'disposition', required: true, defaultValue: '' },
              h('option', { value: '' }, pl ? 'Wybierz' : 'Select'),
              h('option', { value: 'quarantine' }, pl ? 'Kwarantanna' : 'Quarantine'),
              h('option', { value: 'write_off' }, pl ? 'Odpisz ze stanu' : 'Write off'),
              h('option', { value: 'restock' }, pl ? 'Przywróć tylko nienaruszony towar' : 'Restock intact goods only'))),
          h('button', { type: 'submit', disabled: busy }, pl ? 'Zapisz decyzję' : 'Record decision')) : null)),
        r.receivedAt && h('p', null, canDecideStock
          ? (pl ? 'Sprawdź wynik decyzji w magazynie.' : 'Verify the stock decision in the warehouse.')
          : (pl ? 'Obsłuż towar w magazynie.' : 'Handle stock in the warehouse.')),
        r.status === 'requested' ? h('div', null,
          h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnApprove', r) },
            pl ? 'Zatwierdź z pełną refundacją' : 'Approve for full refund'),
          r.review && r.currency && h('form', {
            onSubmit(event: FormEvent<HTMLFormElement>) {
              event.preventDefault();
              const amount = Number(new FormData(event.currentTarget).get('partialMinor'));
              if (Number.isSafeInteger(amount) && amount > 0) void transition('operator.returnApprove', r, undefined, amount);
            },
          }, h('label', null, pl ? 'Kwota w jednostkach mniejszych ' : 'Amount in minor units ', r.currency,
            h('input', { type: 'number', name: 'partialMinor', min: 1, step: 1, required: true })),
          h('button', { type: 'submit', disabled: busy }, pl ? 'Zatwierdź częściowy zwrot' : 'Approve partial refund')),
          h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnReject', r) },
            pl ? 'Odrzuć' : 'Reject')) : null,
        r.receivedAt ? h('p', { 'data-received-at': r.receivedAt }, pl ? 'Przyjęto ' : 'Received ', r.receivedAt,
          exact && (pl ? ' · Stan przy odbiorze · ' : ' · Condition at receipt · '),
          exact && (r.review?.receivedCondition ? conditionLabels[r.review.receivedCondition] : pl ? 'brak potwierdzenia' : 'unknown'))
          : r.status === 'approved' && r.lines.length ? h('form', {
            onSubmit(event: FormEvent<HTMLFormElement>) {
              event.preventDefault();
              void transition('operator.returnRecordReceipt', r, String(new FormData(event.currentTarget).get('condition')));
            },
          }, h('label', null, pl ? 'Stan towaru' : 'Condition',
            h('select', { name: 'condition', required: true, defaultValue: '' },
              h('option', { value: '' }, pl ? 'Wybierz' : 'Select'),
              h('option', { value: 'intact' }, conditionLabels.intact),
              h('option', { value: 'opened' }, conditionLabels.opened),
              h('option', { value: 'damaged' }, conditionLabels.damaged))),
          h('button', { type: 'submit', disabled: busy }, pl ? 'Potwierdź odbiór wszystkich pozycji' : 'Confirm receipt of all listed items')) : null,
        canRefund && r.status === 'approved' && r.receivedAt && r.review?.decision === 'request_remaining'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void transition('operator.returnIssueRefund', r) }, pl ? 'Zleć zwrot salda zamówienia' : 'Request remaining order refund')
          : r.status === 'approved' && r.receivedAt ? refunding === r.returnRequestId
            ? h(RefundForm, { orderId: r.orderId, returnId: r.returnRequestId, locale, disabled: busy, onDone: () => load(queue.page), onUnauthorized })
            : h('button', { type: 'button', disabled: busy, onClick: () => setRefunding(r.returnRequestId) }, pl ? 'Zwróć pieniądze' : 'Refund') : null,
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

function MessageHistory({ locale, onUnauthorized }: { locale: Locale; onUnauthorized: () => void }) {
  type History = OperationValue<'operator.commsHistory'>;
  const [history, setHistory] = useState<History | null>(null);
  const [lookup, setLookup] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const pl = (locale as string) === 'pl';
  const eligibility = {
    eligible: pl ? 'Można wysłać kopię' : 'Copy available',
    readback: pl ? 'Sprawdź wynik u dostawcy przed dalszym działaniem' : 'Check provider status before taking further action',
    closed: pl ? 'Wysyłka niedostępna' : 'Sending unavailable',
    requested: pl ? 'Zlecono kopię' : 'Copy requested',
    superseded: pl ? 'Wiadomość nieaktualna' : 'Message no longer current',
  };
  const labels: Record<string, string> = {
    none: 'Brak potwierdzenia', captured: 'Zapis lokalny', deferred: 'Wysyłka odroczona', accepted: 'Przyjęto', sent: 'Wysłano',
    delivered: 'Doręczono', delayed: 'Opóźnienie', bounced: 'Odbito', complained: 'Skarga',
    refused: 'Odmowa', failed: 'Błąd', unknown: 'Wynik nieznany',
  };
  const time = (stamp: string) => new Date(stamp).toLocaleString(locale);
  const proof = (attempt: History['items'][number]['evidence']) =>
    [attempt.attemptedAt && time(attempt.attemptedAt), pl ? labels[attempt.state] : attempt.state,
      attempt.observedAt && time(attempt.observedAt)].filter(Boolean).join(' · ');
  async function load(query: Record<string, unknown>, copy?: Record<string, unknown>) {
    setBusy(true);
    setError(false);
    setHistory(null);
    setLookup(query);
    try {
      if (copy) {
        const action = await callAdminOp('operator.commsCopy', copy);
        if (!action.ok && action.code === 'operator_required') return onUnauthorized();
        if (!action.ok) setError(true);
      }
      const result = await callAdminOp('operator.commsHistory', query);
      if (result.ok) setHistory(result.value as History);
      else if (result.code === 'operator_required') onUnauthorized();
      else setError(true);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return h('section', null,
    h('h2', null, pl ? 'Historia wiadomości' : 'Message history'),
    h('form', { onSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void load({ ...Object.fromEntries(new FormData(event.currentTarget)), locale });
    } },
    h('label', null, pl ? 'Szukaj według' : 'Search by', h('select', { name: 'scope', disabled: busy },
      h('option', { value: 'order' }, pl ? 'Zamówienie' : 'Order'),
      h('option', { value: 'agreement' }, pl ? 'Subskrypcja' : 'Agreement'),
      h('option', { value: 'delivery' }, pl ? 'Przesyłka' : 'Delivery'))),
    h('label', null, 'UUID', h('input', { name: 'reference', required: true, disabled: busy })),
    h('button', { type: 'submit', disabled: busy }, pl ? 'Pokaż historię' : 'Show history')),
    error ? h('p', { role: 'alert' }, pl ? 'Nie udało się potwierdzić wyniku. Sprawdź historię.' : 'Result unconfirmed. Check history.') : null,
    history?.items.length === 0 ? h('p', null, pl ? 'Brak wiadomości' : 'No messages') : null,
    h('ol', null, history?.items.map(item => h('li', { key: item.messageId },
      h('strong', null, item.preview),
      h('p', null, time(item.createdAt), ' · ', item.messageId),
      h('p', null, item.status, pl ? ' · próby przetwarzania ' : ' · processing attempts ', item.attempts,
        pl ? ' · wynik wysyłki ' : ' · delivery evidence ', proof(item.evidence)),
      item.suppression ? h('p', null, pl ? 'Wstrzymano · ' : 'Suppressed · ', item.suppression) : null,
      item.copy ? h('p', null, item.copy.id, ' · ', item.copy.reason, ' · ', proof(item.copy.evidence)) : null,
      h('p', null, eligibility[item.eligibility]),
      item.eligibility === 'eligible' && lookup ? h('form', { onSubmit: (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        void load(lookup, { locale, messageId: item.messageId, reason: fields.get('reason'), confirmed: fields.has('confirmed') });
      } },
      h('label', null, pl ? 'Powód' : 'Reason', h('select', { name: 'reason', required: true },
        h('option', { value: '' }, pl ? 'Wybierz' : 'Choose'),
        h('option', { value: 'customer_request' }, pl ? 'Prośba klienta' : 'Customer request'),
        h('option', { value: 'missing_copy' }, pl ? 'Brak kopii' : 'Missing copy'))),
      h('label', null, h('input', { type: 'checkbox', name: 'confirmed', required: true }),
        pl ? 'Potwierdzam wysłanie jednej kopii do pierwotnego odbiorcy testowego' : 'I confirm one copy to the original test recipient'),
      h('button', { type: 'submit', disabled: busy }, pl ? 'Wyślij ponownie' : 'Send again')) : null))),
  );
}

export function CommunicationsView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [items, setItems] = useState<Array<{ outboxId: string; eventType: string; status: string; attempts: number }>>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const pl = (locale as string) === 'pl';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setMsg(null);
    setItems([]);
    void callAdminOp('operator.commsOutboxList', { limit: 25, locale }, { signal }).then(res => {
      if (isAbortedResult(res, signal)) return;
      if (!res.ok) {
        if (res.code === 'operator_required') onUnauthorized();
        else setMsg(res.code);
        return;
      }
      setItems((res.value as { items: typeof items }).items);
    });
    return () => controller.abort();
  }, [locale, onUnauthorized]);

  return h('section', { className: 'panel', 'data-testid': 'admin-comms-view' },
    h(MessageHistory, { locale, onUnauthorized }),
    h('h2', null, pl ? 'Kolejka zdarzeń' : 'Event outbox'),
    h('p', null, pl
      ? 'Tylko do odczytu. Stan zdarzenia nie potwierdza doręczenia.'
      : 'Read only. Event processing does not confirm delivery.'),
    msg ? h('p', { role: 'alert' }, msg) : null,
    h('ul', null, items.map(i => h('li', { key: i.outboxId },
      `${i.eventType} · ${i.status} · ${pl ? 'próby' : 'attempts'}: ${i.attempts}`,
    ))),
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

  const load = useCallback(async (message: string | null = null) => {
    abortRef.current?.abort();
    const controller = abortRef.current = new AbortController();
    const res = await callAdminOp('operator.privacyListRequests', { locale }, { signal: controller.signal });
    if (!mountedRef.current || isAbortedResult(res, controller.signal)) return;
    if (!res.ok) {
      setRequests([]);
      if (res.code === 'operator_required') onUnauthorized();
      else setMsg(res.code);
      return;
    }
    setMsg(message);
    setRequests((res.value as { requests: typeof requests }).requests);
  }, [locale, onUnauthorized]);

  useEffect(() => { void load(); }, [load]);

  async function actRequest(op: 'operator.privacyApproveExport' | 'operator.privacyExecuteErasure', requestId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp(op, { requestId, locale });
    if (!mountedRef.current) return;
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    await load(res.ok ? (res.value as { status: string }).status : res.code);
    if (mountedRef.current) setBusy(false);
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-privacy-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Prywatność i RODO (DSAR)' : 'Privacy & DSAR'),
    h(SupportRequests, { pl: (locale as string) === 'pl', onUnauthorized, busy, setBusy, refreshPrivacy: load }),
    !canApprove ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano akceptacji eksportu.' : 'Export approval is not connected.') : null,
    !canErase ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano usuwania danych.' : 'Erasure is not connected.') : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      requests.map(r => h('li', { key: r.requestId },
        `${r.requestId} · ${r.kind} · subject ${r.subjectId.slice(0, 8)} · ${r.status} `,
        canApprove && r.kind === 'export' && r.status === 'pending'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void actRequest('operator.privacyApproveExport', r.requestId) }, 'Approve export') : null,
        canErase && r.kind === 'erasure' && r.status === 'pending'
          ? h('button', { type: 'button', disabled: busy, onClick: () => void actRequest('operator.privacyExecuteErasure', r.requestId) }, 'Execute erasure') : null,
      )),
    ),
  );
}

type Basis = OperationValue<'operator.catalogStockList'>['items'][number]['basis'];

/** One count for one SKU. The key stays with the input, so a retry after a lost answer records nothing twice. */
function StockCount({ locale, items, onUnauthorized, onRead }: { readonly locale: Locale; readonly items: OperationValue<'operator.catalogStockList'>['items'];
  readonly onUnauthorized: () => void; readonly onRead: (sku: string) => void }) {
  const pl = (locale as string) === 'pl';
  const [sku, setSku] = useState('');
  // A count belongs to the facts that the form showed when it was entered. A reload of the list does not change them.
  const [{ quantity, basis }, setCount] = useState<{ quantity: string; basis?: Basis }>({ quantity: '' });
  const [status, setStatus] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const attempt = useRef<{ input: string; key: string } | null>(null);
  const row = items.find(item => item.sku === sku.trim());
  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = { sku: sku.trim(), quantity: Number(quantity), ...(basis && { basis }), locale }, body = JSON.stringify(input);
    if (attempt.current?.input !== body) {
      const key = createBrowserIdentifier();
      if (!key) { setStatus('starter_identifier_unavailable'); return; }
      attempt.current = { input: body, key };
    }
    setBusy(true);
    const result = await act('operator.stockCount', input, attempt.current.key);
    setBusy(false);
    if (!uncertainAction(result)) attempt.current = null;
    if (result.ok) { setCount({ quantity: '' }); setStatus(pl ? `Zapisano stan ${input.sku}: ${input.quantity}` : `Recorded ${input.sku}: ${input.quantity}`); onRead(input.sku); }
    else if (result.code === 'operator_required') onUnauthorized();
    else if (result.code === stockCountOutdatedCode) { setCount({ quantity: '' }); setStatus(stockCountOutdated(pl)); onRead(input.sku); }
    else setStatus(result.code);
  }
  return h('form', { onSubmit: submit, 'data-testid': 'stock-count' },
    h('h3', null, pl ? 'Zapisz policzony stan' : 'Record a stock count'),
    h('p', null, stockCountAdvice(pl)),
    h('label', null, 'SKU', h('input', { name: 'sku', list: 'stock-skus', required: true, maxLength: 160, value: sku,
      onChange: (event: { target: { value: string } }) => { setSku(event.target.value); setCount({ quantity: '' }); } })),
    h('datalist', { id: 'stock-skus' }, items.map(({ sku: value }) => h('option', { key: value, value }))),
    row ? h('p', { 'data-testid': 'stock-count-facts' }, stockCountFacts(row, locale)) : null,
    h('label', null, pl ? 'Sztuki' : 'Units', h('input', { name: 'quantity', type: 'number', min: 0, max: 1_000_000, step: 1, required: true, value: quantity,
      onChange: (event: { target: { value: string } }) => setCount({ quantity: event.target.value, basis: quantity ? basis : row?.basis }) })),
    h('button', { type: 'submit', disabled: busy }, pl ? 'Zapisz stan' : 'Record stock'),
    status ? h('p', { role: 'status' }, status) : null);
}

export function SettingsAndStockView({ locale, onUnauthorized }: { readonly locale: Locale; readonly onUnauthorized: () => void }) {
  const [settings, setSettings] = useState<{ configurationId: string; marketCountry: string; currency: string; defaultCadenceDays: number } | null>(null);
  const pl = (locale as string) === 'pl';
  const unknown = pl ? 'brak danych' : 'unknown';
  const [report, setReport] = useState<OperationValue<'operator.catalogStockList'> | null>(null);
  const [page, setPage] = useState(1);
  const stock = report?.items ?? [];
  const waiting = report?.waiting;
  const [failure, setFailure] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  // A SKU that only the count form named stays in the list, so its count has a basis too.
  const [includeSku, setIncludeSku] = useState<string | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    setFailure(null);
    setReport(null);
    setSettings(null);
    void Promise.all([
      callAdminOp('operator.settingsRead', { locale }, { signal: controller.signal }),
      callAdminOp('operator.catalogStockList', { locale, page, ...(includeSku && { includeSku }) }, { signal: controller.signal }),
    ]).then(([sRes, stRes]) => {
      if (controller.signal.aborted) return;
      if ((!sRes.ok && sRes.code === 'operator_required') || (!stRes.ok && stRes.code === 'operator_required')) return onUnauthorized();
      if (sRes.ok) setSettings(sRes.value as typeof settings);
      if (stRes.ok) setReport(stRes.value as OperationValue<'operator.catalogStockList'>);
      if (!stRes.ok) setFailure(stRes.code);
      else if (!sRes.ok) setFailure(sRes.code);
    });
    return () => controller.abort();
  }, [locale, onUnauthorized, revision, page, includeSku]);

  return h('section', { className: 'panel', 'data-testid': 'admin-settings-view' },
    h('h2', null, pl ? 'Ustawienia i stany magazynowe' : 'Settings & Catalog Stock'),
    settings ? h('p', null, `Config: ${settings.configurationId} · Market: ${settings.marketCountry} (${settings.currency}) · Default cadence: ${settings.defaultCadenceDays}d`) : null,
    failure ? h('p', { role: 'alert' }, failure, pl ? ' · Sprawdź dostęp do katalogu i magazynu.' : ' · Check catalogue and inventory access.') : null,
    waiting ? h('p', null, pl ? 'Ochrona odnowień (dni) · ' : 'Renewal protection (days) · ', waiting.protectionDays)
      : report && h('p', null, pl ? 'Brak danych o oczekujących odnowieniach.' : 'Waiting renewal data unavailable.'),
    h(StockCount, { locale, items: stock, onUnauthorized, onRead: sku => { setIncludeSku(sku); refresh(i => i + 1); } }),
    h('ul', null, stock.map(s => h('li', { key: s.sku, id: 'stock-' + s.sku },
      h('strong', null, s.sku),
      s.allocation && h('p', null,
        pl ? 'Stan do sprzedaży według magazynu · ' : 'Reported for sale by warehouse · ', s.allocation.observed ?? unknown,
        s.allocation.sellable != null && s.allocation.sellable !== s.allocation.observed
          && (pl ? ' · Z tego jeszcze do sprzedaży · ' : ' · Of these, still sellable · ') + s.allocation.sellable,
        pl ? ' · Rezerwacje · ' : ' · Reserved · ', s.allocation.held,
        pl ? ' · Odnowienia bez pokrycia w rezerwacjach · ' : ' · Renewal demand after reservations · ', s.allocation.renewalDemand),
      pl ? ' · Dostępne dla nowych zakupów · ' : ' · Available for new purchases · ',
      `${s.availableQuantity ?? unknown} · ${pl ? 'Źródło' : 'Source'}: ${s.source ?? unknown} · ${pl ? 'Synchronizacja' : 'Last sync'}: ${s.updatedAt ?? unknown}`,
      s.stale ? h('strong', null, ` · ${pl ? 'Nieaktualne' : 'Stale'} (${s.ageSeconds == null ? unknown : s.ageSeconds + ' s'})`) : null))),
    stock.some(s => s.stale || s.availableQuantity == null) ? h('p', null,
      pl ? 'Zapisz stan danego SKU albo sprawdź jego synchronizację z magazynem i odśwież widok.' : 'Record a count for the affected SKU, or check its warehouse sync and refresh.') : null,
    waiting && h('section', null,
      h('h3', null, pl ? 'Odnowienia oczekujące na towar · ' : 'Renewals waiting for stock · ', waiting.totalCount),
      waiting.cases.map(row => h('article', { key: row.id },
        h('p', null, h('a', { href: '?exceptions=subscription&caseId=' + row.subscriptionId },
          pl ? 'Subskrypcja ' : 'Subscription ', row.subscriptionId), pl ? ' · Cykl ' : ' · Cycle ', row.cycleNumber,
          pl ? ' · Ostatnia kontrola ' : ' · Last checked ', row.lastCheckedAt),
        row.deficits.map((line, index) => h('p', { key: index },
          h('a', { href: '#stock-' + encodeURIComponent(line.sku) }, line.sku, pl ? ' · Sprawdź stan' : ' · Check stock'),
          pl ? ' · Potrzeba ' : ' · Required ', line.required, pl ? ' · Zarezerwowano ' : ' · Reserved ', line.reserved,
          pl ? ' · Brakuje ' : ' · Missing ', line.missing)),
        h('a', { href: '?customer=' + row.clientId }, row.reviewBlock
          ? (pl ? 'Sprawdź blokadę subskrypcji' : 'Review subscription block')
          : (pl ? 'Sprawdź subskrypcję klienta' : 'Inspect customer subscription')))),
      page > 1 && h('button', { type: 'button', onClick: () => setPage(page - 1) }, pl ? 'Wstecz' : 'Previous'),
      page * waiting.pageSize < waiting.totalCount && h('button', { type: 'button', onClick: () => setPage(page + 1) }, pl ? 'Dalej' : 'Next')),
    h('button', { type: 'button', onClick: () => { setPage(1); refresh(i => i + 1); } }, pl ? 'Odśwież' : 'Refresh'),
  );
}

export function DiagnosticsAndActionsView({
  locale,
  workspace,
  extensions,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly workspace: OperationValue<'operator.workspaceMetadata'>;
  readonly extensions: AdminWorkspaceExtensions;
  readonly onUnauthorized: () => void;
}) {
  const pl = (locale as string) === 'pl';
  const { operator, capabilities, storeAdminActions } = workspace;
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

  const loadDiag = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setDiagFailed(false);
    setDiag(null);
    const res = await callAdminOp('operator.systemDiagnostics', { locale, expectedPrincipalId: operator.principalId },
      { signal: controller.signal });
    if (!mountedRef.current || isAbortedResult(res, controller.signal)) return;
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    if (!res.ok) return setDiagFailed(true);
    setDiag(res.value as typeof diag);
  }, [locale, operator.principalId, onUnauthorized]);

  useEffect(() => {
    void loadDiag();
  }, [loadDiag]);

  const runAction = async (descriptor: StoreAdminActionDescriptor) => {
    if (busy) return;
    if (descriptor.operation === 'operator.systemDiagnostics') return loadDiag();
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
    diag?.access ? h('section', null,
      h('h3', null, pl ? 'Dostęp na zmianie' : 'Shift access'),
      h('p', null, pl ? 'Aktywne konto · ' : 'Active account · ', operator.email && operator.email + ' · ', operator.role, ' · ', operator.principalId, ' · ', diag.checkedAt),
      h('p', null,
        diag.access.mode === 'fixture' ? (pl ? 'Symulacja' : 'Scripted fixture') : 'PostgreSQL',
        ` · ${pl ? 'Notatki do zamówień' : 'Order notes'}: ${permission(diag.access.omsAddNote)}`,
        ` · ${pl ? 'Korekta e-maila' : 'Email correction'}: ${permission(diag.access.customerCorrectEmail)}`,
        ` · ${pl ? 'Operator powiadomień' : 'Notification operator'}: ${permission(diag.access.notificationOperator)}`),
      h('p', null, pl ? 'Blokady zamówień' : 'Order holds', ' · ', permission(diag.access.omsAddNote)),
      diag.access.mode === 'fixture' ? h('p', null, pl ? 'Sprawdź dostęp w sklepie z PostgreSQL.' : 'Verify access in the PostgreSQL store.')
        : h('ul', null,
          !diag.access.omsAddNote ? h('li', null, pl
            ? 'Poproś administratora bazy danych o dodanie tego identyfikatora do rejestru Commerce dla notatek i blokad.'
            : 'Ask the database owner to add this ID to the Commerce roster for notes and holds.') : null,
          !diag.access.notificationOperator ? h('li', null, pl
            ? 'Poproś administratora bazy danych o aktywację tego identyfikatora w rejestrze powiadomień dla obsługi klienta.'
            : 'Ask the database owner to activate this ID on the communications roster for notifications and support reads.') : null),
      !capabilities.communications ? h('p', null, pl
        ? 'Poproś integratora sklepu o włączenie panelu Komunikacja.'
        : 'Ask the store integrator to enable the Communications tab.') : null,
      h('h4', null, pl ? 'Połączone funkcje' : 'Connected actions'),
      h('p', null, pl ? 'Zaproszenia' : 'Invitations', ' · ', permission(capabilities.adminInvite),
        pl ? ' / Odbieranie dostępu' : ' / Access removal', ' · ', permission(capabilities.adminRemove)),
      !capabilities.adminInvite || !capabilities.adminRemove ? h('p', null, pl
        ? 'Poproś administratora tożsamości o zaproszenie pracownika lub odebranie dostępu. Integrator sklepu może podłączyć panel Personel.'
        : 'Ask the identity administrator to invite staff or revoke access. The store integrator can connect Staff.') : null,
      h('p', null, pl ? 'Ponawianie płatności za odnowienie' : 'Renewal retry', ' · ', permission(capabilities.dunningRetry),
        pl ? ' / Zwroty w trybie live' : ' / Live return refunds', ' · ', permission(capabilities.returnIssueRefund)),
      !capabilities.dunningRetry ? h('p', null, pl
        ? 'Poproś integratora sklepu o podłączenie ponawiania odnowień.'
        : 'Ask the store integrator to connect renewal retry.') : null,
      h('p', null, pl
        ? 'Po zmianach odśwież stronę i otwórz Diagnostykę. Dostępność akcji sprawdź w konkretnej sprawie.'
        : 'After changes, reload and reopen Diagnostics. Check each case for eligible actions.')) : null,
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
