import { createRoot } from 'react-dom/client';
import { configuration } from '@starter/shared/transport';
import { routes } from '@starter/shared/routes';
import { CheckoutClient } from './checkout';
import { RecoveryView } from './recovery';

const root = createRoot(document.getElementById('root')!);
const url = new URL(location.href);
const path = url.pathname.replace(/\/+$/u, '');
const token = url.searchParams.get('token');
if (token !== null) {
  url.searchParams.delete('token');
  history.replaceState(null, '', url.pathname + url.search + url.hash);
}

void configuration().then(({ config, sandboxPayments }) => {
  const locale = config.market.locales.find(item => path === routes.completion[item]
    || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`) ?? config.market.defaultLocale;
  const completion = path === routes.completion[locale];
  document.documentElement.lang = locale;
  const recoveryKey = `owned-client:recovery:${config.id}`;
  let retained = token;
  if (completion) {
    try {
      if (token) sessionStorage.setItem(recoveryKey, token);
      else retained = sessionStorage.getItem(recoveryKey);
    } catch { /* The active document still has the token. */ }
  }
  root.render(completion && retained ? <RecoveryView token={retained} locale={locale} configuration={config.id} sandboxPayments={sandboxPayments === true} />
    : <CheckoutClient config={config} locale={locale} completion={completion} sandboxPayments={sandboxPayments === true} statusPath={`${routes.checkout[locale]}/status`} />);
}).catch(() => root.render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
