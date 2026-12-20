import { useEffect, useRef, useState } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { readRecoveryView, recoveryDetail, recoveryStateText, type RecoveryView } from '@starter/shared/account-client';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { routes } from '@starter/shared/routes';

const { attribute, action, state: anchorState } = storefrontAnchor;

const repairCopy = {
  repairTitle: ['Payment recovery', 'Naprawa płatności'],
  loading: ['Loading account details…', 'Wczytywanie danych konta…'],
  signIn: ['Sign in', 'Zaloguj się'],
  authorizeRetry: ['Authorize payment retry', 'Zatwierdź ponowienie płatności'],
  refreshStatus: ['Refresh status', 'Odśwież status'],
  supportLink: ['Contact support', 'Pomoc'],
  invariantNote: [
    'If a shipment arrives late, the next subscription renewal shifts forward — renewals never stack earlier.',
    'W razie opóźnionej dostawy kolejny cykl subskrypcji przesuwa się do przodu i nigdy nie przyspiesza.',
  ],
} as const;

const tr = (locale: Locale, key: keyof typeof repairCopy) => repairCopy[key][(locale as string) === 'pl' ? 1 : 0];

export function PaymentRepairView({ config, locale }: { config: StoreConfig; locale: Locale }) {
  const [view, setView] = useState<RecoveryView | null>(null);
  const state = view?.state;
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const run = (mode: 'read' | 'authorize') => {
    const seq = ++reqSeqRef.current;
    setView(null);
    void readRecoveryView(mode, locale, mode === 'authorize' ? view?.renewal?.orderRef : undefined,
      mode === 'authorize' ? view?.renewal?.failedAttempts : undefined).then(next => {
      if (mountedRef.current && seq === reqSeqRef.current) setView(next);
    });
  };

  useEffect(() => {
    mountedRef.current = true;
    run('read');
    return () => {
      mountedRef.current = false;
    };
  }, []);

  return (
    <main className="checkout-layout">
      <h1>{tr(locale, 'repairTitle')}</h1>
      <section
        className="panel"
        aria-live="polite"
        {...(state === 'login_required' ? { [attribute.state]: anchorState.sign_in_required } : {})}
      >
        <p>{state ? recoveryStateText(config, state, locale) : tr(locale, 'loading')}</p>
        {view && recoveryDetail(view, locale) && <p>{recoveryDetail(view, locale)}</p>}
        <div className="actions">
          {state === 'login_required' && (
            <a className="button-link" {...{ [attribute.action]: action.sign_in }} href={routes.auth[locale]}>
              {tr(locale, 'signIn')}
            </a>
          )}
          {(state === 'awaiting_confirmation' || state === 'exhausted') && (
            <button type="button" {...{ [attribute.action]: action.repair_payment }} onClick={() => run('authorize')}>
              {tr(locale, 'authorizeRetry')}
            </button>
          )}
          <button type="button" className="secondary" disabled={!view} onClick={() => run('read')}>
            {tr(locale, 'refreshStatus')}
          </button>
          <a href={routes.support[locale]}>{tr(locale, 'supportLink')}</a>
        </div>
      </section>
      <p className="notice">{tr(locale, 'invariantNote')}</p>
    </main>
  );
}
