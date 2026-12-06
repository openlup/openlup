import { routes } from '@starter/shared/routes';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { createCheckoutFlow } from './bindings';
import { useCheckoutFlow } from './use-snapshot';
import { CardPayment, PaymentState, StateLine, displayAmount } from './payment-status';

/**
 * Payment completion: the flow reads the order with the document's credential (a completion link, the account handoff
 * or this tab's purchase) and shows only what an authoritative read established.
 */
export function CompletionView({ config, locale, sandboxPayments, title }: {
  config: StoreConfig; locale: Locale; sandboxPayments: boolean; title: string;
}) {
  const [flow, snapshot] = useCheckoutFlow(() => createCheckoutFlow({
    config, locale, money: minor => displayAmount(minor, config.market.currency, locale),
    cancelPath: `${routes.account[locale]}#subscriptions`, entry: { kind: 'completion' }, sandboxPayments,
    // Sandbox outcome controls follow the host's answer as well as the configuration; a replacement follows only the answer.
    sandboxEligibility: 'answer',
  }));
  const { payment } = snapshot;
  return <main className="recovery">
    <h1>{title}</h1>
    <StateLine anchor={payment.kind === 'none' ? null : payment.anchor} locale={locale} />
    <section className="payment-status" aria-live="polite">
      {'view' in payment && payment.view === 'card'
        ? <CardPayment key={payment.card.id} card={payment.card} locale={locale} />
        : <PaymentState key={snapshot.paymentView} flow={flow} payment={payment} locale={locale} />}
    </section>
    <a href={routes.account[locale]}>Your account</a>
  </main>;
}
