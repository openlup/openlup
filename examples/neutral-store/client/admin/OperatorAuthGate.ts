import { createElement as h, useEffect, useState, type FormEvent } from 'react';
import type { HostCapabilities } from '../../shared/api.ts';
import type { Locale } from '../../shared/locales.ts';
import { fetchHostAuthCapabilities, requestOperatorOtp, verifyOperatorOtp } from './api.ts';

const copy = {
  heading: ['Operator Sign-In', 'Logowanie operatora'],
  subtitle: [
    'Authenticate with a 6-digit operator code or a configured SSO provider to unlock OMS & Operations.',
    'Zaloguj się 6-cyfrowym kodem operatora lub skonfigurowanym dostawcą SSO, aby otworzyć panel OMS.',
  ],
  emailLabel: ['Operator email', 'E-mail operatora'],
  codeLabel: ['6-digit verification code', '6-cyfrowy kod weryfikacyjny'],
  sendOtp: ['Send 6-digit operator code', 'Wyślij 6-cyfrowy kod'],
  verifyOtp: ['Verify operator code', 'Zweryfikuj kod operatora'],
  otpSent: ['If an authorized operator exists for that email, a 6-digit code has been issued.', 'Jeśli istnieje uprawniony operator, wysłano 6-cyfrowy kod.'],
  ssoHeading: ['Single Sign-On', 'Logowanie SSO'],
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
  const [authCaps, setAuthCaps] = useState<HostCapabilities['auth'] | null>(null);

  useEffect(() => {
    let active = true;
    void fetchHostAuthCapabilities().then(caps => {
      if (active && caps) setAuthCaps(caps);
    });
    return () => { active = false; };
  }, []);

  async function handleRequest(event: FormEvent) {
    event.preventDefault();
    setStatus(null);
    const res = await requestOperatorOtp(email);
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
    const res = await verifyOperatorOtp(email, code);
    if (!res.ok) {
      setStatus(res.code ?? 'otp_invalid_or_expired');
      return;
    }
    onAuthenticated();
  }

  const providers = authCaps?.socialProviders ?? [];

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
    providers.length > 0
      ? h('div', { 'data-testid': 'operator-social-auth' },
        h('strong', null, t(locale, 'ssoHeading')),
        h('div', { className: 'actions' },
          providers.map(p => h('a', {
            key: p.id,
            className: 'button-link secondary',
            href: `/api/auth/oauth/${encodeURIComponent(p.id)}/start?next=${encodeURIComponent('/admin')}`,
          }, p.label)),
        ),
      )
      : null,
    status ? h('p', { role: 'status' }, status) : null,
  );
}
