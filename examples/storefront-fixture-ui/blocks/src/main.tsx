import { createRoot } from 'react-dom/client';
import { captureCompletionEntry } from '@starter/shared/checkout-browser';
import { configuration } from '@starter/shared/transport';
import { routes } from '@starter/shared/routes';
import { CheckoutView } from './checkout';
import { CompletionView } from './recovery';

// Before configuration is read or anything renders: a completion token or account handoff moves into the document's
// credentials and leaves the address.
captureCompletionEntry();
const root = createRoot(document.getElementById('root')!);
const path = location.pathname.replace(/\/+$/u, '');

void configuration().then(({ config, sandboxPayments }) => {
  const locale = config.market.locales.find(item => path === routes.completion[item]
    || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`) ?? config.market.defaultLocale;
  document.documentElement.lang = locale;
  const sandbox = sandboxPayments === true;
  if (path === routes.completion[locale] || path === `${routes.checkout[locale]}/status`) {
    root.render(<CompletionView config={config} locale={locale} sandboxPayments={sandbox}
      title={path === routes.completion[locale] ? 'Complete payment' : 'Payment status'} />);
  } else root.render(<CheckoutView config={config} locale={locale} sandboxPayments={sandbox} />);
}).catch(() => root.render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
