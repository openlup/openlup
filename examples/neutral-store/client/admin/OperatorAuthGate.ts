import { createElement as h, useEffect, useState, type FormEvent } from 'react';
import type { HostCapabilities } from '../../shared/api.ts';
import type { Locale } from '../../shared/locales.ts';
import { fetchHostAuthCapabilities, operatorOtp } from './api.ts';

const copy = {
  heading: ['Operator Sign-In', 'Logowanie operatora'],
  subtitle: ['Sign in with a 6-digit operator code.', 'Zaloguj się 6-cyfrowym kodem operatora.'],
  unavailable: ['This store sends no 6-digit codes. Sign in with the token form on this page.', 'Ten sklep nie wysyła 6-cyfrowych kodów. Zaloguj się formularzem tokenu na tej stronie.'],
  local: ['On your computer: `./lifecycle operator <e-mail>` creates the first operator, and `./lifecycle sign-in-code <e-mail>` shows the code.',
    'Na Twoim komputerze: `./lifecycle operator <e-mail>` tworzy pierwszego operatora, a `./lifecycle sign-in-code <e-mail>` pokazuje kod.'],
  emailLabel: ['Operator email', 'E-mail operatora'],
  codeLabel: ['6-digit verification code', '6-cyfrowy kod weryfikacyjny'],
  sendOtp: ['Send 6-digit operator code', 'Wyślij 6-cyfrowy kod'],
  resendIn: ['Send a new code in', 'Ponowne wysłanie za'],
  verifyOtp: ['Verify operator code', 'Zweryfikuj kod operatora'],
  otpSent: ['If an authorized operator exists for that email, a 6-digit code has been issued.', 'Jeśli istnieje uprawniony operator, wysłano 6-cyfrowy kod.'],
} as const;

const t = (locale: Locale, key: keyof typeof copy) => copy[key][(locale as string) === 'pl' ? 1 : 0];

export function OperatorAuthGate({
  locale,
  onAuthenticated,
  onMethod,
}: {
  readonly locale: Locale;
  readonly onAuthenticated: () => void;
  readonly onMethod?: (code: boolean) => void;
}) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [status, setStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [authCaps, setAuthCaps] = useState<HostCapabilities['auth'] | null>();

  useEffect(() => {
    let active = true;
    void fetchHostAuthCapabilities().then(caps => {
      if (!active) return;
      setAuthCaps(caps);
      onMethod?.(caps?.operatorOtp === true);
    });
    return () => { active = false; };
  }, [onMethod]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown(remaining => Math.max(0, remaining - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  async function handleRequest(event: FormEvent) {
    event.preventDefault();
    if (sending || cooldown > 0) return;
    setSending(true);
    setStatus(null);
    try {
      const res = await operatorOtp(email, undefined, locale);
      if (!res.ok) {
        setStatus(res.code ?? 'otp_request_failed');
        return;
      }
      setStep('code');
      setCooldown(60);
      setStatus(t(locale, 'otpSent'));
    } finally {
      setSending(false);
    }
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
    ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? h('p', { className: 'small muted' }, t(locale, 'local')) : null,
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
      h('button', { type: 'submit', className: 'button', disabled: sending || cooldown > 0 },
        cooldown > 0 ? `${t(locale, 'resendIn')} ${cooldown}s` : t(locale, 'sendOtp')),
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
