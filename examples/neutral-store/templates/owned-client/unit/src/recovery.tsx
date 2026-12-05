import { useCallback, useEffect, useRef, useState } from 'react';
import { routes } from '@starter/shared/routes';
import { currentPurchase, inspectRecovery, type PurchaseCredential } from '@starter/shared/storefront-bindings';
import type { ActionResult } from '@starter/shared/api';
import { createCheckout, purchaseFrom, recoveryStatus, type Locale } from './bindings';
import { PaymentStatus } from './payment-status';

export function RecoveryView({ credential, locale, configuration, sandboxPayments }: {
  credential: PurchaseCredential & { token: string }; locale: Locale; configuration: string; sandboxPayments: boolean;
}) {
  const [checkout] = useState(() => createCheckout(configuration, locale));
  const [result, setResult] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const read = useCallback(async () => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      const current = currentPurchase(configuration);
      const orderRef = current?.token === credential.token ? current.orderRef : credential.orderRef;
      setResult(await inspectRecovery(configuration, credential.token, orderRef,
        orderRef !== undefined && checkout.returned.has(orderRef)));
    }
    finally { locked.current = false; setBusy(false); }
  }, [checkout, configuration, credential]);
  useEffect(() => { void read(); }, [read]);
  const saved = currentPurchase(configuration);
  const reference = result?.ok ? purchaseFrom(result.value) ?? purchaseFrom(saved) : purchaseFrom(saved);
  return <main className="recovery">
    <h1>Complete payment</h1>
    {result?.ok === false && <p className="refusal" role="alert">{result.fix ?? result.code}</p>}
    <PaymentStatus reading={{ result, status: recoveryStatus(result), busy }}
      reference={reference} recoveryToken={credential.token} read={read}
      continuation={checkout.controller} returned={checkout.returned} sandboxPayments={sandboxPayments} />
    <a href={routes.account[locale]}>Your account</a>
  </main>;
}
