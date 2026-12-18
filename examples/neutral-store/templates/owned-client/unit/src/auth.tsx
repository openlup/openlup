import { useEffect, useState } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import {
  friendlyAccountError,
  requestAuthCode,
  requestCustomerOtp,
  resolvePostAuthDestination,
  verifyAuthCallback,
  verifyAuthCode,
  verifyCustomerOtp,
} from '@starter/shared/account-client';
import type { SocialAuthProviderCapability } from '@starter/shared/api';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { configuration } from '@starter/shared/transport';

const { attribute, action, field } = storefrontAnchor;

const authCopy = {
  signIn: ['Sign in', 'Zaloguj się'],
  email: ['Email', 'Adres e-mail'],
  fallbackEmail: ['Email for sign-in link', 'Adres e-mail dla linku logowania'],
  otpLabel: ['6-digit code', 'Kod 6-cyfrowy'],
  sendOtp: ['Send 6-digit sign-in code', 'Wyślij 6-cyfrowy kod logowania'],
  verifyOtp: ['Verify 6-digit code', 'Zweryfikuj kod'],
  retryIn: ['Send a new code in', 'Ponowne wysłanie za'],
  otpSent: ['If an account exists for that email, a 6-digit code was sent (valid for 10 minutes).', 'Jeśli istnieje konto dla tego adresu, wysłano 6-cyfrowy kod (ważny 10 minut).'],
  otpLocked: ['Too many incorrect attempts. Request a new code after waiting.', 'Zbyt wiele błędnych prób. Odczekaj przed wygenerowaniem nowego kodu.'],
  code: ['Sign-in token', 'Token logowania'],
  sendCode: ['Request a sandbox sign-in link', 'Poproś o testowy link logowania'],
  verify: ['Verify code', 'Sprawdź kod'],
  useTokenFallback: ['Or sign in with a direct token', 'Lub zaloguj się tokenem bezpośrednim'],
  socialHeading: ['Continue with a connected account', 'Kontynuuj z połączonym kontem'],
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
  const [otpCode, setOtpCode] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [customerOtpEnabled, setCustomerOtpEnabled] = useState(true);
  const [socialProviders, setSocialProviders] = useState<readonly SocialAuthProviderCapability[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [isErr, setIsErr] = useState(false);

  useEffect(() => {
    let mounted = true;
    void configuration().then(cfg => {
      if (!mounted) return;
      if (cfg.capabilities?.auth) {
        setCustomerOtpEnabled(cfg.capabilities.auth.customerOtp);
        setSocialProviders(cfg.capabilities.auth.socialProviders);
      }
    }).catch(() => { /* fallback keeps OTP form usable */ });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown(c => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const finish = () => {
    const returnTo = new URLSearchParams(location.search).get('returnTo');
    onNavigate(resolvePostAuthDestination(locale, returnTo));
  };

  const nextDestination = resolvePostAuthDestination(locale, new URLSearchParams(location.search).get('returnTo'));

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
          {customerOtpEnabled && (
            <section className="panel" data-testid="customer-otp-auth">
              <form
                className="fields"
                onSubmit={async event => {
                  event.preventDefault();
                  const result = await requestCustomerOtp(email);
                  if (result.ok) {
                    setOtpRequested(true);
                    setCooldown(30);
                    setIsErr(false);
                    setMsg(tr(locale, 'otpSent'));
                  } else {
                    setIsErr(true);
                    setMsg(result.status === 429 && result.retryAfterSeconds
                      ? `${tr(locale, 'otpLocked')} (${result.retryAfterSeconds}s)`
                      : friendlyAccountError(result.code, locale));
                  }
                }}
              >
                <label>
                  {tr(locale, 'email')}
                  <input
                    required
                    type="email"
                    autoComplete="email"
                    {...{ [attribute.field]: field.email }}
                    value={email}
                    onChange={event => setEmail(event.target.value)}
                  />
                </label>
                <button type="submit" disabled={cooldown > 0} {...(!otpRequested ? { [attribute.action]: action.sign_in } : {})}>
                  {cooldown > 0 ? `${tr(locale, 'retryIn')} ${cooldown}s` : tr(locale, 'sendOtp')}
                </button>
              </form>
              {otpRequested && (
                <form
                  className="fields"
                  onSubmit={async event => {
                    event.preventDefault();
                    const res = await verifyCustomerOtp(email, otpCode);
                    if (res.ok) {
                      finish();
                    } else {
                      setIsErr(true);
                      setMsg(res.code === 'otp_locked' ? tr(locale, 'otpLocked') : friendlyAccountError(res.code, locale));
                    }
                  }}
                >
                  <label>
                    {tr(locale, 'otpLabel')}
                    <input
                      required
                      type="text"
                      inputMode="numeric"
                      pattern="\d{6}"
                      maxLength={6}
                      autoComplete="one-time-code"
                      value={otpCode}
                      onChange={event => setOtpCode(event.target.value.replace(/\D/gu, '').slice(0, 6))}
                    />
                  </label>
                  <button type="submit" {...{ [attribute.action]: action.sign_in }}>
                    {tr(locale, 'verifyOtp')}
                  </button>
                </form>
              )}
            </section>
          )}
          {socialProviders.length > 0 && (
            <section className="panel" data-testid="customer-social-auth">
              <h2>{tr(locale, 'socialHeading')}</h2>
              <div className="actions">
                {socialProviders.map(provider => (
                  <a
                    key={provider.id}
                    className="button-link secondary"
                    href={`/api/auth/oauth/${encodeURIComponent(provider.id)}/start?next=${encodeURIComponent(nextDestination)}`}
                  >
                    {provider.label}
                  </a>
                ))}
              </div>
            </section>
          )}
          <details className="panel" open>
            <summary>{tr(locale, 'useTokenFallback')}</summary>
            <form
              className="fields"
              onSubmit={async event => {
                event.preventDefault();
                const result = await requestAuthCode(email, locale);
                setIsErr(!result.ok);
                setMsg(result.ok ? tr(locale, 'codeSent') : friendlyAccountError(result.code, locale));
              }}
            >
              <label>
                {customerOtpEnabled ? tr(locale, 'fallbackEmail') : tr(locale, 'email')}
                <input
                  required
                  type="email"
                  {...(!customerOtpEnabled ? { [attribute.field]: field.email } : {})}
                  value={email}
                  onChange={event => setEmail(event.target.value)}
                />
              </label>
              <button type="submit">{tr(locale, 'sendCode')}</button>
            </form>
            <form
              className="fields"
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
              <button type="submit" {...(!customerOtpEnabled ? { [attribute.action]: action.sign_in } : {})}>
                {tr(locale, 'verify')}
              </button>
            </form>
          </details>
        </>
      )}
    </main>
  );
}
