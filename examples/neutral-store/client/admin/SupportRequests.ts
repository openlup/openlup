import { createElement as h, useEffect, useRef, useState } from 'react';
import { describeRequest, supportResult, type SupportCursor, type SupportRequest } from '../../shared/support.ts';
import { callAdminOp } from './api.ts';

export function SupportRequests({ pl, onUnauthorized, busy, setBusy, refreshPrivacy }: {
  pl: boolean; onUnauthorized: () => void; busy: boolean;
  setBusy: (busy: boolean) => void; refreshPrivacy: () => Promise<void>;
}) {
  const [rows, setRows] = useState<SupportRequest[]>([]);
  const [next, setNext] = useState<SupportCursor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);
  const search = useRef<HTMLInputElement>(null);
  async function run(action: 'list' | 'declined' | 'forwarded', requestId?: string, initial = false, after?: SupportCursor) {
    current.current?.abort();
    const controller = current.current = new AbortController();
    setBusy(true);
    setError(null);
    const response = await callAdminOp('operator.support', after ? { action, after } : { action, requestId }, { signal: controller.signal });
    if (controller.signal.aborted) return;
    // A lost decision reply can still mean the outstanding list changed.
    if (!initial && !after && (response.ok || response.code !== 'operator_required')) await refreshPrivacy();
    if (controller.signal.aborted) return;
    setBusy(false);
    if (!response.ok && response.code === 'operator_required') return onUnauthorized();
    const parsed = response.ok && supportResult.safeParse(response.value);
    // A failed next page keeps the rows already shown and the cursor for a retry.
    if (!parsed || !parsed.success) {
      if (!response.ok && response.code === 'starter_shipment_review_unavailable') {
        setError(pl ? 'Przesyłka jest niedostępna. Sprawdź termin przed zapisaniem odmowy.' :
          'Shipment unavailable. Check the renewal date before recording a refusal.');
        return;
      }
      if (!after) { setRows([]); setNext(null); }
      setError(pl ? 'Nie potwierdzono. Sprawdź numer i odśwież.' : 'Unconfirmed. Check the reference and refresh.');
      return;
    }
    const page = parsed.data.requests;
    // A row decided between page loads can come back on the next page; keep the first copy.
    setRows(after ? previous => {
      const shown = new Set(previous.map(row => row.requestId));
      return [...previous, ...page.filter(row => !shown.has(row.requestId))];
    } : page);
    setNext(parsed.data.next);
  }
  useEffect(() => {
    void run('list', undefined, true);
    return () => current.current?.abort();
  }, []);
  return h('section', { 'data-support-queue': '' },
    h('h2', null, pl ? 'Zgłoszenia klientów' : 'Customer requests'),
    h('p', null, pl ? 'Sprawdź dane w systemie źródłowym. Zapisz decyzję po rozpatrzeniu. Nie zmienia to danych klienta.' :
      'Check the source records. Record the decision after review. This leaves customer data unchanged.'),
    h('label', null, pl ? 'Numer zgłoszenia' : 'Request reference', h('input', { ref: search })),
    h('button', { type: 'button', disabled: busy, onClick: () => void run('list', search.current?.value.trim() || undefined) },
      pl ? 'Szukaj lub odśwież' : 'Find or refresh'),
    error ? h('p', { role: 'alert' }, error) : null,
    h('ul', null, rows.map(row => h('li', { key: row.requestId }, describeRequest(row, pl),
      row.kind === 'shipment' && row.status === 'pending' && h('p', null,
        pl ? 'Sprawdź subskrypcję i termin. Przekaż sprawę do obsługi jednej przesyłki. Zmianę musi potwierdzić klient.' :
          'Check the subscription and renewal date. Forward only for this shipment. The buyer must confirm any change.'),
      row.kind === 'invoice' && (row.invoiceOrderRef
        ? h('a', { href: '?orderTools=' + row.invoiceOrderRef + '#orders' },
          pl ? 'Sprawdź fakturę i płatność' : 'Review invoice and payment')
        : h('span', null, pl ? ' Sprawdź dokument ręcznie.' : ' Check the document manually.')),
      row.status === 'pending' && h('button', { type: 'button', disabled: busy,
        onClick: () => void run('forwarded', row.requestId) }, pl ? 'Zapisz przekazanie' : 'Record handoff'),
      row.status === 'pending' && h('button', { type: 'button', disabled: busy,
        onClick: () => void run('declined', row.requestId) }, pl ? 'Zapisz odmowę' : 'Record refusal')))),
    next && h('button', { type: 'button', disabled: busy, onClick: () => void run('list', undefined, false, next) },
      pl ? 'Pokaż więcej' : 'Load more'));
}
