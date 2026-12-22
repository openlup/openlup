import { actWithNewKey } from '../api.ts';
import type { ActionResult, HostCapabilities } from '../../shared/api.ts';
import type { OperationInput, TypedOperation } from '../../shared/operation-types.ts';
import { configuration } from '../../shared/transport.ts';

// The page router remounts this workspace on query navigation. Only an opaque ID selects a read.
export function adminTarget(kind: 'order' | 'customer' | 'return' | 'renewal') {
  const ids = new URLSearchParams(location.search).getAll(kind);
  const id = ids.length === 1 ? ids[0] : null;
  return id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id) ? id.toLowerCase() : null;
}

export function clearAdminTarget() {
  const query = new URLSearchParams(location.search);
  if (['exceptions', 'orders', 'order', 'customer', 'returns', 'return', 'renewal', 'dunning'].some(key => query.has(key))) {
    history.replaceState(null, '', location.pathname);
  }
}

export async function callAdminOp<K extends TypedOperation>(
  operation: K,
  input: OperationInput<K> | Record<string, unknown>,
  options?: { readonly signal?: AbortSignal },
): Promise<ActionResult> {
  return actWithNewKey(operation, input as never, undefined, options?.signal);
}

export function isAbortedResult(result: ActionResult, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (!result.ok && result.code === 'starter_request_aborted');
}

const focusableSelector = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function visibleFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(focusableSelector))
    .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
}

export function focusFirstInDialog(dialog: HTMLElement): void {
  if (!dialog.hasAttribute('tabindex')) dialog.tabIndex = -1;
  (visibleFocusables(dialog)[0] ?? dialog).focus();
}

export function attachDialogFocusTrap(
  dialog: HTMLElement,
  onClose: () => void,
  options?: { readonly restoreFocusTo?: () => HTMLElement | null },
): () => void {
  const fallbackFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  focusFirstInDialog(dialog);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = visibleFocusables(dialog);
    if (focusables.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!active || !dialog.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    const target = options?.restoreFocusTo ? options.restoreFocusTo() : fallbackFocus;
    if (target?.isConnected) target.focus();
  };
}

export async function operatorOtp(email: string, code?: string, locale?: string): Promise<{ ok: boolean; code?: string }> {
  const step = code === undefined ? 'request' : 'verify';
  try {
    const res = await fetch(`/api/auth/operator/otp/${step}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
      body: JSON.stringify({ email, code, locale }),
    });
    const data = await res.json();
    if (res.ok && data?.ok === true && (step === 'request' ? data.accepted === true : typeof data.user?.id === 'string')) {
      return { ok: true };
    }
    return { ok: false, code: typeof data?.code === 'string' ? data.code : 'starter_response_invalid' };
  } catch {
    return { ok: false, code: 'starter_transport_unavailable' };
  }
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
