import { useState } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import {
  friendlyAccountError, requestAuthCode, resolvePostAuthDestination, verifyAuthCallback, verifyAuthCode,
} from '@starter/shared/account-client';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';

const { attribute, action, field } = storefrontAnchor;

const authCopy = {
  signIn: ['Sign in', 'Zaloguj się'],
  email: ['Email', 'Adres e-mail'],
  code: ['Sign-in token', 'Token logowania'],
  sendCode: ['Request a sandbox sign-in link', 'Poproś o testowy link logowania'],
  verify: ['Verify code', 'Sprawdź kod'],
  callbackBody: ['Confirming your sign-in session…', 'Potwierdzanie sesji logowania…'],
  continueLabel: ['Continue', 'Kontynuuj'],
  codeSent: ['Sign-in request accepted. Check your email for the sign-in token.', 'Żądanie logowania (accepted) wysłane — sprawdź skrzynkę e-mail.'],
} as const;

const tr = (locale: Locale, key: keyof typeof authCopy) => authCopy[key][(locale as string) === 'pl' ? 1 : 0];

export function AuthView({ locale, isCallback, onNavigate }: {
  config: StoreConfig;
  locale: Locale;
  isCallback: boolean;
  onNavigate: (p: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [isErr, setIsErr] = useState(false);

  const finish = () => {
    const returnTo = new URLSearchParams(location.search).get('returnTo');
    onNavigate(resolvePostAuthDestination(locale, returnTo));
  };

  return (
    <main className="checkout-layout">
      <h1>{tr(locale, 'signIn')}</h1>
      {msg && (
        <p className={isErr ? 'refusal' : 'notice action-result'} role={isErr ? 'alert' : 'status'}>
          {msg}
        </p>
      )}
      {isCallback ? (
        <section className="panel">
          <p>{tr(locale, 'callbackBody')}</p>
          <button
            type="button"
            {...{ [attribute.action]: action.sign_in }}
            onClick={async () => {
              const query = new URLSearchParams(location.search);
              const result = await verifyAuthCallback(query.get('token') ?? '', query.get('state') ?? '', locale);
              if (result.ok) {
                finish();
              } else {
                setIsErr(true);
                setMsg(friendlyAccountError(result.code, locale));
              }
            }}
          >
            {tr(locale, 'continueLabel')}
          </button>
        </section>
      ) : (
        <>
          <form
            className="panel fields"
            onSubmit={async event => {
              event.preventDefault();
              const result = await requestAuthCode(email, locale);
              setIsErr(!result.ok);
              setMsg(result.ok ? tr(locale, 'codeSent') : friendlyAccountError(result.code, locale));
            }}
          >
            <label>
              {tr(locale, 'email')}
              <input
                required
                type="email"
                {...{ [attribute.field]: field.email }}
                value={email}
                onChange={event => setEmail(event.target.value)}
              />
            </label>
            <button type="submit">{tr(locale, 'sendCode')}</button>
          </form>
          <form
            className="panel fields"
            onSubmit={async event => {
              event.preventDefault();
              const submitted = String(new FormData(event.currentTarget).get('token') ?? '');
              const result = await verifyAuthCode(submitted, locale);
              if (result.ok) {
                finish();
              } else {
                setIsErr(true);
                setMsg(friendlyAccountError(result.code, locale));
              }
            }}
          >
            <label>
              {tr(locale, 'code')}
              <input name="token" required type="password" maxLength={43} defaultValue="" />
            </label>
            <button type="submit" {...{ [attribute.action]: action.sign_in }}>
              {tr(locale, 'verify')}
            </button>
          </form>
        </>
      )}
    </main>
  );
}
