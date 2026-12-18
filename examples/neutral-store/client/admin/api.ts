import { actWithNewKey } from '../api.ts';
import type { ActionResult, HostCapabilities } from '../../shared/api.ts';
import type { OperationInput, TypedOperation } from '../../shared/operation-types.ts';
import { configuration } from '../../shared/transport.ts';

export async function callAdminOp<K extends TypedOperation>(
  operation: K,
  input: OperationInput<K> | Record<string, unknown>,
): Promise<ActionResult> {
  return actWithNewKey(operation, input as never);
}

export async function requestOperatorOtp(email: string): Promise<{ ok: boolean; code?: string }> {
  const res = await fetch('/api/auth/operator/otp/request', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
    body: JSON.stringify({ email }),
  });
  return res.json().catch(() => ({ ok: res.ok })) as Promise<{ ok: boolean; code?: string }>;
}

export async function verifyOperatorOtp(
  email: string,
  code: string,
): Promise<{ ok: boolean; code?: string; remainingAttempts?: number }> {
  const res = await fetch('/api/auth/operator/otp/verify', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
    body: JSON.stringify({ email, code }),
  });
  return res.json().catch(() => ({ ok: res.ok })) as Promise<{ ok: boolean; code?: string; remainingAttempts?: number }>;
}

export async function fetchHostAuthCapabilities(): Promise<HostCapabilities['auth'] | null> {
  try {
    const cfg = await configuration();
    return cfg.capabilities?.auth ?? null;
  } catch {
    return null;
  }
}

export function formatMinorMoney(amountMinor: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${currency}`;
  }
}
