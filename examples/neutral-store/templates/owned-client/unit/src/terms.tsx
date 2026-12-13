import type { Locale } from '@starter/shared/locales';
import { routes } from '@starter/shared/routes';

const termsCopy = {
  termsTitle: ['Terms & Subscription Policy', 'Regulamin i zasady subskrypcji'],
  returnsLink: ['Returns policy', 'Zasady zwrotów'],
  limitsLink: ['Storefront limits', 'Ograniczenia sklepu'],
  privacyTitle: ['Privacy & Data', 'Prywatność i dane'],
  termsIntro: [
    'Purchases on this store follow transparent recurring terms and late-delivery protection.',
    'Zakupy podlegają jawnym warunkom cyklicznym oraz ochronie przed opóźnionymi dostawami.',
  ],
  privacyBody: [
    'Account, payment and order records remain scoped to your store customer session.',
    'Dane konta, płatności i zamówień są przypisane do Twojej sesji klienta.',
  ],
  invariantNote: [
    'If a shipment arrives late, the next subscription renewal shifts forward — renewals never stack earlier.',
    'W razie opóźnionej dostawy kolejny cykl subskrypcji przesuwa się do przodu i nigdy nie przyspiesza.',
  ],
} as const;

const tr = (locale: Locale, key: keyof typeof termsCopy) => termsCopy[key][(locale as string) === 'pl' ? 1 : 0];

export function TermsView({ locale, returnsDays }: { locale: Locale; returnsDays: number }) {
  return (
    <main className="checkout-layout">
      <article className="panel prose">
        <h1>{tr(locale, 'termsTitle')}</h1>
        <p>{tr(locale, 'termsIntro')}</p>
        <p className="notice">{tr(locale, 'invariantNote')}</p>
        <h2>{tr(locale, 'privacyTitle')}</h2>
        <p>{tr(locale, 'privacyBody')}</p>
        <p>{(locale as string) === 'pl' ? `Termin zwrotu: ${returnsDays} dni. Subskrypcję możesz pominąć lub anulować w dowolnym momencie w koncie klienta.` : `Returns window: ${returnsDays} days. You can skip or cancel a subscription anytime in your account.`}</p>
        <div className="actions">
          <a href={routes.returns[locale]}>{tr(locale, 'returnsLink')}</a>
          <a href={`${routes.account[locale]}#subscriptions`}>{(locale as string) === 'pl' ? 'Zarządzaj subskrypcją / anuluj' : 'Manage or cancel subscription'}</a>
        </div>
      </article>
    </main>
  );
}

export function ReturnsView({ locale, returnsDays }: { locale: Locale; returnsDays: number }) {
  const pl = (locale as string) === 'pl';
  return (
    <main className="checkout-layout">
      <article className="panel prose">
        <h1>{pl ? 'Zwroty i wymiana' : 'Returns & Exchanges'}</h1>
        <p>{pl ? `Możesz zwrócić nieuszkodzony produkt w ciągu ${returnsDays} dni od dostawy.` : `You may return eligible items within ${returnsDays} days of delivery.`}</p>
        <p>{pl ? 'Aby rozpocząć zwrot lub zarządzać aktywną subskrypcją, przejdź do swojego konta.' : 'Visit your customer account to review recent orders or manage your subscription.'}</p>
        <div className="actions">
          <a href={routes.account[locale]}>{pl ? 'Przejdź do konta' : 'Customer account'}</a>
          <a href={routes.terms[locale]}>{pl ? 'Regulamin' : 'Terms & Policy'}</a>
        </div>
      </article>
    </main>
  );
}
