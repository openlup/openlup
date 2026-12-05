import { createRoot } from 'react-dom/client';
import { configuration } from '@starter/shared/transport';
import { captureCompletionEntry, currentPurchase } from '@starter/shared/storefront-bindings';
import { routes } from '@starter/shared/routes';
import { CheckoutClient } from './checkout';
import { RecoveryView } from './recovery';

const root = createRoot(document.getElementById('root')!);
captureCompletionEntry();
const path = location.pathname.replace(/\/+$/u, '');

void configuration().then(({ config, sandboxPayments }) => {
  const locale = config.market.locales.find(item => path === routes.completion[item]
    || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`) ?? config.market.defaultLocale;
  const completion = path === routes.completion[locale];
  document.documentElement.lang = locale;
  const credential = completion ? currentPurchase(config.id) : null;
  root.render(completion && credential?.token
    ? <RecoveryView credential={{ ...credential, token: credential.token }} locale={locale} configuration={config.id} sandboxPayments={sandboxPayments === true} />
    : <CheckoutClient config={config} locale={locale} completion={completion} sandboxPayments={sandboxPayments === true} statusPath={`${routes.checkout[locale]}/status`} />);
}).catch(() => root.render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
