import { createElement as h, useEffect, useRef, useState } from 'react';
import { describeRequest, supportResult, type SupportRequest } from '../../shared/support.ts';
import { callAdminOp } from './api.ts';

export function SupportRequests({ pl, onUnauthorized, busy, setBusy, refreshPrivacy }: {
  pl: boolean; onUnauthorized: () => void; busy: boolean;
  setBusy: (busy: boolean) => void; refreshPrivacy: () => Promise<void>;
}) {
  const [rows, setRows] = useState<SupportRequest[]>([]);
  const [error, setError] = useState(false);
  const current = useRef<AbortController | null>(null);
  const search = useRef<HTMLInputElement>(null);
  async function run(action: 'list' | 'declined' | 'forwarded', requestId?: string, initial = false) {
    current.current?.abort();
    const controller = current.current = new AbortController();
    setBusy(true);
    setError(false);
    const response = await callAdminOp('operator.support', { action, requestId }, { signal: controller.signal });
    if (controller.signal.aborted) return;
    // A lost decision reply can still mean the outstanding list changed.
    if (!initial && (response.ok || response.code !== 'operator_required')) await refreshPrivacy();
    if (controller.signal.aborted) return;
    setBusy(false);
    if (!response.ok && response.code === 'operator_required') return onUnauthorized();
    const parsed = response.ok && supportResult.safeParse(response.value);
    if (!parsed || !parsed.success) { setRows([]); setError(true); return; }
    setRows(parsed.data.requests);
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
    error ? h('p', { role: 'alert' }, pl ? 'Nie potwierdzono. Sprawdź numer i odśwież.' : 'Unconfirmed. Check the reference and refresh.') : null,
    h('ul', null, rows.map(row => h('li', { key: row.requestId }, describeRequest(row, pl),
      row.status === 'pending' && h('button', { type: 'button', disabled: busy,
        onClick: () => void run('forwarded', row.requestId) }, pl ? 'Zapisz przekazanie' : 'Record handoff'),
      row.status === 'pending' && h('button', { type: 'button', disabled: busy,
        onClick: () => void run('declined', row.requestId) }, pl ? 'Zapisz odmowę' : 'Record refusal')))));
}
