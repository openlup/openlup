/**
 * The purchase credential of one document: decoding, merge, tab storage and per-document memory under
 * `purchaseRecordKey`. Browser storage is a reload convenience. Only native inspection grants access, and nothing here
 * logs, reports or renders a credential.
 */
import { isRecord } from './offer.ts';
import { resolveRoute } from './routes.ts';

export interface PurchaseCredential { orderRef?: string; token?: string }

/** Tab storage as the credential store reads it. Every member may throw, and so may reaching the storage itself. */
export interface CredentialStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The purchase token used by payment-status pages and the sandbox outcome driver. */
export const purchaseRecordKey = (configuration: string) => `neutral-store:purchase:v2:${configuration}`;

/**
 * The reserved completion-only fragment that carries one account handoff when tab storage could not keep it. Both
 * bootstraps read and remove it synchronously, before any request, rendering or proof sampling. It never reaches an
 * HTTP request, the DOM or a log.
 */
export const completionHandoffFragment = 'purchase-handoff';

function decode(value: unknown): PurchaseCredential | null {
  if (!isRecord(value)) return null;
  return {
    ...(typeof value.orderRef === 'string' ? { orderRef: value.orderRef } : {}),
    ...(typeof value.token === 'string' ? { token: value.token } : {}),
  };
}

/** The completion path that carries `credential` in the reserved fragment. */
export function completionHandoffPath(path: string, credential: { orderRef: string; token: string }): string {
  return `${path}#${new URLSearchParams({ [completionHandoffFragment]: '1', orderRef: credential.orderRef, token: credential.token })}`;
}

export interface CheckoutCredentialStore {
  /** Run synchronously at bootstrap and navigation, before rendering, requests or query propagation. */
  capture(location: Pick<Location, 'pathname' | 'search' | 'hash'>, history: Pick<History, 'replaceState'>): void;
  /** Merges an answer's order and token into the credential of `configuration`. */
  remember(configuration: string, value: unknown): void;
  current(configuration: string): PurchaseCredential | null;
  /** Forgets the credential when it is the given order; true when it was. */
  forget(configuration: string, orderRef: string): boolean;
  /** Remembers an account handoff; true only when tab storage reads back the same order and token. */
  handoff(configuration: string, credential: { orderRef: string; token: string }): boolean;
}

/**
 * One store per document, keyed by configuration. The v2 record keeps its bytes: `{ orderRef?, token? }` in that
 * order. A token-only entry replaces the credential; an answer naming the remembered order without a token keeps its
 * token; an answer naming another order without a token drops the earlier token. A captured entry wins over stored
 * state.
 */
export function createCredentialStore(storage: () => CredentialStorage): CheckoutCredentialStore {
  const memory = new Map<string, PurchaseCredential>();
  let entry: PurchaseCredential | null = null;

  function remember(configuration: string, value: unknown): void {
    if (!isRecord(value)) return;
    let previous = memory.get(configuration);
    if (!previous) {
      try { previous = decode(JSON.parse(storage().getItem(purchaseRecordKey(configuration)) ?? 'null')) ?? undefined; }
      catch { /* Missing storage never grants access. */ }
    }
    const purchase = { ...(typeof value.orderRef === 'string' ? { orderRef: value.orderRef } : {}),
      ...(typeof value.token === 'string' ? { token: value.token }
        : typeof value.orderRef === 'string' && value.orderRef === previous?.orderRef && previous.token
          ? { token: previous.token } : {}) };
    memory.set(configuration, purchase);
    try { storage().setItem(purchaseRecordKey(configuration), JSON.stringify(purchase)); } catch { /* Memory still serves this tab. */ }
  }

  function current(configuration: string): PurchaseCredential | null {
    if (entry !== null) {
      remember(configuration, entry);
      entry = null;
    }
    const active = memory.get(configuration);
    if (active) return active;
    try {
      const value: unknown = JSON.parse(storage().getItem(purchaseRecordKey(configuration)) ?? 'null');
      if (isRecord(value)) {
        remember(configuration, value);
        return memory.get(configuration) ?? null;
      }
    } catch { /* Missing browser state never grants access. */ }
    return null;
  }

  return {
    capture(location, history) {
      if (resolveRoute(location.pathname).key !== 'completion') return;
      const query = new URLSearchParams(location.search);
      const token = query.get('token');
      const fragment = new URLSearchParams(location.hash.slice(1));
      const handoff = fragment.get(completionHandoffFragment) === '1';
      if (token === null && !handoff) return;
      // A query token wins over the fragment. Both leave the address before anything else reads it.
      if (token !== null) entry = { token };
      else {
        const orderRef = fragment.get('orderRef'), carried = fragment.get('token');
        if (orderRef && carried) entry = { orderRef, token: carried };
      }
      query.delete('token');
      history.replaceState(null, '', location.pathname + (query.size ? `?${query}` : '') + (handoff ? '' : location.hash));
    },
    remember,
    current,
    forget(configuration, orderRef) {
      if (current(configuration)?.orderRef !== orderRef) return false;
      memory.delete(configuration);
      try { storage().removeItem(purchaseRecordKey(configuration)); } catch { /* Memory no longer serves it. */ }
      return true;
    },
    handoff(configuration, credential) {
      remember(configuration, credential);
      try {
        const stored = decode(JSON.parse(storage().getItem(purchaseRecordKey(configuration)) ?? 'null'));
        return stored?.orderRef === credential.orderRef && stored.token === credential.token;
      } catch { return false; }
    },
  };
}

/**
 * The account handoff to completion: remember the pair, verify the tab write, and open completion as a same-origin
 * document request, so the host serves the declared client. Only when tab storage could not keep the pair does it
 * travel once in the reserved completion-only fragment.
 */
export function handoffToCompletion(store: CheckoutCredentialStore, configuration: string,
  credential: { orderRef: string; token: string }, completionPath: string, assign: (path: string) => void): void {
  assign(store.handoff(configuration, credential) ? completionPath : completionHandoffPath(completionPath, credential));
}

/** The document's credential store over tab storage. */
export const documentCredentials = createCredentialStore(() => sessionStorage);

/** Run synchronously at bootstrap and navigation, before rendering or query propagation. */
export function captureCompletionEntry(): void { documentCredentials.capture(location, history); }

/** Browser storage is a reload convenience. Only native inspection grants access. */
export function rememberPurchase(configuration: string, value: unknown): void { documentCredentials.remember(configuration, value); }

export function currentPurchase(configuration: string): PurchaseCredential | null { return documentCredentials.current(configuration); }

/** Forget the reload convenience when it is the given order; true when it was. */
export function forgetPurchase(configuration: string, orderRef: string): boolean { return documentCredentials.forget(configuration, orderRef); }

/** The answer without its credential and provider handoff, for display. */
export function visiblePurchase(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const { token: _credential, paymentHandoff: _handoff, ...visible } = value;
  return visible;
}
