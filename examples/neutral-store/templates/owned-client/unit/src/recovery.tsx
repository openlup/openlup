import { useRef } from 'react';
import { isPolish, routes } from '@starter/shared/routes';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { createCheckoutFlow } from './bindings';
import { useCheckoutFlow } from './use-snapshot';
import { CardPayment, PaymentState, StateLine, displayAmount, usePaymentRegionFocus } from './payment-status';

/**
 * Payment completion: the flow reads the order with the document's credential (a completion link, the account handoff
 * or this tab's purchase) and shows only what an authoritative read established.
 */
export function CompletionView({ config, locale, sandboxPayments, title }: {
  config: StoreConfig; locale: Locale; sandboxPayments: boolean; title: string;
}) {
  const region = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [flow, snapshot] = useCheckoutFlow(() => createCheckoutFlow({
    config, locale, money: minor => displayAmount(minor, config.market.currency, locale),
    cancelPath: `${routes.account[locale]}#subscriptions`, entry: { kind: 'completion' }, sandboxPayments,
    // Sandbox outcome controls follow the host's answer as well as the configuration; a replacement follows only the answer.
    sandboxEligibility: 'answer',
  }));
  const { payment } = snapshot;
  const paid = payment.kind === 'paid' || payment.kind === 'paid_pending_activation';
  const headingTitle = paid ? (isPolish(locale) ? 'Zamówienie potwierdzone' : 'Order confirmed') : title;
  const actionKey = 'actions' in payment ? payment.actions.map(item => `${item.id}:${item.kind}:${'state' in item ? item.state.busy : 'idle'}`).join(',') : payment.kind;
  usePaymentRegionFocus(region, heading, true, `${snapshot.paymentView}:${actionKey}`);
  return <main className="recovery">
    <h1 ref={heading} tabIndex={-1}>{headingTitle}</h1>
    <StateLine anchor={payment.kind === 'none' ? null : payment.anchor} locale={locale} />
    <section ref={region} className="payment-status" aria-live="polite">
      {'view' in payment && payment.view === 'card'
        ? <CardPayment key={payment.card.id} card={payment.card} locale={locale} />
        : <PaymentState key={snapshot.paymentView} flow={flow} payment={payment} locale={locale} currency={config.market.currency} />}
    </section>
    <a href={routes.account[locale]}>Your account</a>
  </main>;
}
