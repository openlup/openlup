import { createElement as h, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Locale } from '../../shared/locales.ts';
import { callAdminOp, isAbortedResult } from './api.ts';

interface DunningItem {
  readonly operationId: string;
  readonly subscriptionId: string;
  readonly customerEmail: string | null;
  readonly state: string;
  readonly failureCode: string | null;
  readonly attemptCount: number;
  readonly nextRetryAt: string | null;
}

interface StaffItem {
  readonly principalId: string;
  readonly email: string;
  readonly role: string;
  readonly membershipState: string;
}

export function DunningView({
  locale,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly onUnauthorized: () => void;
}) {
  const [items, setItems] = useState<readonly DunningItem[]>([]);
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
    const res = await callAdminOp('operator.dunningList', { page: 1, pageSize: 25, locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMsg(res.code);
      return;
    }
    setItems((res.value as { items: DunningItem[] }).items);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function retry(operationId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.dunningRetry', { operationId, reason: 'Manual retry from Admin', locale });
    if (!mountedRef.current) return;
    setBusy(false);
    setMsg(res.ok ? `Retry queued (${operationId})` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-dunning-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Windykacja i ponawianie płatności (Dunning)' : 'Dunning & Failed Renewals'),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      items.map(item => h('li', { key: item.operationId },
        `${item.customerEmail ?? item.subscriptionId} · ${item.state} · ${item.failureCode ?? 'none'} · attempts: ${item.attemptCount} `,
        h('button', {
          type: 'button',
          disabled: busy,
          'data-testid': `dunning-retry-${item.operationId}`,
          onClick: () => void retry(item.operationId),
        }, (locale as string) === 'pl' ? 'Ponów próbę' : 'Retry renewal'),
      )),
    ),
  );
}

export function StaffAccessView({
  locale,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly onUnauthorized: () => void;
}) {
  const [operators, setOperators] = useState<readonly StaffItem[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'distributor'>('admin');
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
    const res = await callAdminOp('operator.adminList', { locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMsg(res.code);
      return;
    }
    setOperators((res.value as { operators: StaffItem[] }).operators);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function submitInvite(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.adminInvite', { email: inviteEmail.trim(), role: inviteRole, locale });
    if (!mountedRef.current) return;
    setBusy(false);
    setMsg(res.ok ? `Invited ${inviteEmail.trim()} (${inviteRole})` : res.code);
    if (res.ok) { setInviteEmail(''); await load(); }
  }

  async function removeOperator(principalId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.adminRemove', { principalId, reason: 'Revoked from Staff Access panel', locale });
    if (!mountedRef.current) return;
    setBusy(false);
    setMsg(res.ok ? `Operator revoked & sessions invalidated` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-staff-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Personel i uprawnienia' : 'Staff & Access'),
    h('form', { onSubmit: submitInvite, className: 'actions', 'data-testid': 'admin-invite-form' },
      h('input', {
        type: 'email',
        required: true,
        value: inviteEmail,
        onChange: (e: { target: { value: string } }) => setInviteEmail(e.target.value),
        placeholder: 'teammate@example.test',
      }),
      h('select', {
        value: inviteRole,
        onChange: (e: { target: { value: string } }) => setInviteRole(e.target.value as 'admin' | 'distributor'),
      },
        h('option', { value: 'admin' }, 'admin'),
        h('option', { value: 'distributor' }, 'distributor'),
      ),
      h('button', { type: 'submit', disabled: busy }, (locale as string) === 'pl' ? 'Zaproś operatora' : 'Invite operator'),
    ),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      operators.map(op => h('li', { key: op.principalId },
        `${op.email} · ${op.role} · ${op.membershipState} `,
        op.membershipState !== 'revoked'
          ? h('button', {
            type: 'button',
            disabled: busy,
            onClick: () => void removeOperator(op.principalId),
          }, (locale as string) === 'pl' ? 'Odbierz dostęp' : 'Revoke')
          : null,
      )),
    ),
  );
}
