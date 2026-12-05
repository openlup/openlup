import { useCallback, useEffect, useRef, useState } from 'react';
import { routes } from '@starter/shared/routes';
import type { ActionResult } from '@starter/shared/api';
import { createCheckout, inspectRecovery, purchaseFrom, recoveryStatus, type Locale } from './bindings';
import { PaymentStatus } from './payment-status';

export function RecoveryView({ token, locale, configuration, sandboxPayments }: {
  token: string; locale: Locale; configuration: string; sandboxPayments: boolean;
}) {
  const [checkout] = useState(() => createCheckout(configuration, locale));
  const [result, setResult] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const read = useCallback(async () => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try { setResult(await inspectRecovery(token)); }
    finally { locked.current = false; setBusy(false); }
  }, [token]);
  useEffect(() => { void read(); }, [read]);
  return <main className="recovery">
    <h1>Complete payment</h1>
    {result?.ok === false && <p className="refusal" role="alert">{result.fix ?? result.code}</p>}
    <PaymentStatus reading={{ result, status: recoveryStatus(result), busy }}
      reference={result?.ok ? purchaseFrom(result.value) : null} read={read}
      continuation={checkout.controller} sandboxPayments={sandboxPayments} />
    <a href={routes.account[locale]}>Your account</a>
  </main>;
}
