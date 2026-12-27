import {
  createCheckoutPaymentContinuationCodec,
  type CheckoutCookieResponse,
  type CheckoutPaymentContinuationMinter,
} from "../../domains/commerce/checkoutPaymentContinuationCredential.js";
export function composeCheckoutPaymentContinuationMinter(): CheckoutPaymentContinuationMinter | undefined {
  const codec = createCheckoutPaymentContinuationCodec(
    process.env.COMMERCE_CHECKOUT_RESUME_TOKEN_SECRET,
  );
  if (!codec) return undefined;
  return (res, input) => appendSetCookie(res, codec.issue(input).setCookie);
}

export function logCheckoutAccountLinkResult(result:
  | { ok: false; code: string }
  | { ok: true; created: boolean; alreadyLinked: boolean; adminSelfLink: boolean }
): void {
  if (result.ok === false) {
    console.warn("checkout_account_link_refused", JSON.stringify({ code: result.code }));
    return;
  }
  console.info("checkout_account_link_succeeded", JSON.stringify({
    created: result.created,
    alreadyLinked: result.alreadyLinked,
    adminSelfLink: result.adminSelfLink,
  }));
}

export type ConfirmedCheckoutAccountLinkResult =
  | { ok: false; code: string }
  | { ok: true; created: boolean; alreadyLinked: boolean; adminSelfLink: boolean };

/**
 * Best-effort post-payment `afterProcessed` hook for linking the payer's
 * account when checkout-start linking failed or timed out. Never throws so
 * webhook settlement remains idempotent and unblocked.
 */
export async function runPostPaymentAccountLinkAfterProcessed(input: {
  resultStatus: "succeeded" | "failed" | "refunded" | "partially_refunded" | "disputed" | null;
  customerEmail: string | null | undefined;
  linkCustomerAccount?: (email: string) => Promise<ConfirmedCheckoutAccountLinkResult | void>;
}): Promise<void> {
  if (input.resultStatus !== "succeeded") return;
  const email = input.customerEmail?.trim().toLowerCase();
  if (!email || !input.linkCustomerAccount) return;
  try {
    const result = await input.linkCustomerAccount(email);
    if (result) logCheckoutAccountLinkResult(result);
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error);
    logCheckoutAccountLinkResult({ ok: false, code });
  }
}

function appendSetCookie(res: CheckoutCookieResponse, cookie: string): void {
  const current = res.getHeader?.("Set-Cookie");
  if (Array.isArray(current)) {
    res.setHeader("Set-Cookie", [...current.map(String), cookie]);
  } else if (typeof current === "string") {
    res.setHeader("Set-Cookie", [current, cookie]);
  } else {
    res.setHeader("Set-Cookie", cookie);
  }
}
