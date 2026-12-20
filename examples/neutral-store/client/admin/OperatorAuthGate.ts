import { createElement as h, useEffect, useState, type FormEvent } from 'react';
import type { HostCapabilities } from '../../shared/api.ts';
import type { Locale } from '../../shared/locales.ts';
import { fetchHostAuthCapabilities, operatorOtp } from './api.ts';

const copy = {
  heading: ['Operator Sign-In', 'Logowanie operatora'],
  subtitle: ['Sign in with a 6-digit operator code.', 'Zaloguj się 6-cyfrowym kodem operatora.'],
  unavailable: ['Operator sign-in is unavailable. Contact your administrator.', 'Logowanie operatora jest niedostępne. Skontaktuj się z administratorem.'],
  emailLabel: ['Operator email', 'E-mail operatora'],
  codeLabel: ['6-digit verification code', '6-cyfrowy kod weryfikacyjny'],
  sendOtp: ['Send 6-digit operator code', 'Wyślij 6-cyfrowy kod'],
  verifyOtp: ['Verify operator code', 'Zweryfikuj kod operatora'],
  otpSent: ['If an authorized operator exists for that email, a 6-digit code has been issued.', 'Jeśli istnieje uprawniony operator, wysłano 6-cyfrowy kod.'],
} as const;

const t = (locale: Locale, key: keyof typeof copy) => copy[key][(locale as string) === 'pl' ? 1 : 0];

export function OperatorAuthGate({
  locale,
  onAuthenticated,
}: {
  readonly locale: Locale;
  readonly onAuthenticated: () => void;
}) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [status, setStatus] = useState<string | null>(null);
  const [authCaps, setAuthCaps] = useState<HostCapabilities['auth'] | null>();

  useEffect(() => {
    let active = true;
    void fetchHostAuthCapabilities().then(caps => {
      if (active) setAuthCaps(caps);
    });
    return () => { active = false; };
  }, []);

  async function handleRequest(event: FormEvent) {
    event.preventDefault();
    setStatus(null);
    const res = await operatorOtp(email, undefined, locale);
    if (!res.ok) {
      setStatus(res.code ?? 'otp_request_failed');
      return;
    }
    setStep('code');
    setStatus(t(locale, 'otpSent'));
  }

  async function handleVerify(event: FormEvent) {
    event.preventDefault();
    setStatus(null);
    const res = await operatorOtp(email, code);
    if (!res.ok) {
      setStatus(res.code ?? 'otp_invalid_or_expired');
      return;
    }
    onAuthenticated();
  }

  // OAuth issues customer sessions only.
  if (authCaps?.operatorOtp !== true) return h('section', { className: 'panel', 'data-testid': 'operator-otp-auth' },
    h('h2', null, t(locale, 'heading')),
    authCaps === undefined ? null : h('p', { role: 'status' }, t(locale, 'unavailable')));

  return h('section', { className: 'panel', 'data-testid': 'operator-otp-auth' },
    h('h2', null, t(locale, 'heading')),
    h('p', null, t(locale, 'subtitle')),
    h('form', { onSubmit: handleRequest },
      h('label', null,
        t(locale, 'emailLabel'),
        h('input', {
          type: 'email',
          required: true,
          value: email,
          onChange: (e: { target: { value: string } }) => setEmail(e.target.value),
          placeholder: 'admin@example.test',
        }),
      ),
      h('button', { type: 'submit', className: 'button' }, t(locale, 'sendOtp')),
    ),
    step === 'code'
      ? h('form', { onSubmit: handleVerify },
        h('label', null,
          t(locale, 'codeLabel'),
          h('input', {
            type: 'text',
            inputMode: 'numeric',
            pattern: '\\d{6}',
            maxLength: 6,
            required: true,
            value: code,
            onChange: (e: { target: { value: string } }) => setCode(e.target.value),
            placeholder: '000000',
          }),
        ),
        h('button', { type: 'submit', className: 'button' }, t(locale, 'verifyOtp')),
      )
      : null,
    status ? h('p', { role: 'status' }, status) : null,
  );
}
