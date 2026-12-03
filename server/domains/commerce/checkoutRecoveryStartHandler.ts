import {
  CheckoutLinkNotRecoverableError,
  createCheckoutRecoveryStartHandler as createPlatformHandler,
} from "@openlup/platform/commerce/server";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { bffResponder } from "../../_lib/bff/response.js";
import {
  generateCheckoutRecoveryToken,
  type CheckoutRecoveryTokenPort,
} from "./checkoutRecoveryToken.js";
import type { CheckoutRecoveryStartReadPort } from "./checkoutRecoveryStartPort.js";

/** Minimal auth result the BFF route adapts `authenticateCustomerUser` into. */
export type CheckoutRecoveryStartAuthResult =
  | { ok: true; userId: string }
  | { ok: false };

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export interface CheckoutRecoveryStartHandlerDeps {
  authenticateUser: () => Promise<CheckoutRecoveryStartAuthResult>;
  readPort: CheckoutRecoveryStartReadPort;
  tokenPort: CheckoutRecoveryTokenPort;
  recoveryEnabled: () => boolean;
  generateToken?: () => string;
  now?: () => Date;
}

export function createCheckoutRecoveryStartHandler({
  authenticateUser,
  readPort,
  tokenPort,
  recoveryEnabled,
  generateToken = generateCheckoutRecoveryToken,
  now,
}: CheckoutRecoveryStartHandlerDeps) {
  const handler = createPlatformHandler<VercelResponse>({
    recoveryEnabled,
    authenticateUser,
    respond: bffResponder,
    lifetimeMs: TOKEN_TTL_MS,
    generateToken,
    now,
    createPort: ({ userId }) => ({
      find: (request) =>
        "orderId" in request
          ? readPort.findRecoverableOrderById({ userId, orderId: request.orderId })
          : readPort.findRecoverableOrder({ userId, subscriptionId: request.subscriptionId }),
      async context(orderId) {
        const order = await readPort.findOwnedOrderContextById({ userId, orderId });
        if (order) return order;
        return {
          orderId: null,
          mode: null,
          subscriptionId: null,
          clientHasLiveOrPendingSubscription: await readPort.clientHasLiveOrPendingSubscription({ userId }),
        };
      },
      async issue(input) {
        try {
          return await tokenPort.issue(input);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error ?? "");
          if (/order_not_recoverable|order_not_found/.test(message)) {
            throw new CheckoutLinkNotRecoverableError();
          }
          throw error;
        }
      },
    }),
  });
  return (req: VercelRequest, res: VercelResponse): Promise<void> => handler(req, res);
}
