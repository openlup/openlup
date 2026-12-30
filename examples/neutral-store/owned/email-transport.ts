import {
  createGuardedEmailTransport,
  createInMemoryEmailTransport,
  guardEmailTransport,
  type EmailEgressPolicy,
  type EmailTransport,
  type InMemoryEmailTransport,
} from '@openlup/platform/communications';

export interface OwnedEmailTransportComposition {
  readonly mode: 'sandbox' | 'provider';
  readonly transport: EmailTransport;
  /** Captured in-memory sink when running in sandbox mode; null when a provider transport is mounted. */
  readonly captured: InMemoryEmailTransport | null;
}

export interface OwnedEmailTransportOptions {
  /** Optional provider email transport mounted by the adopter (e.g. `owned/adapters/communications/postmark`). */
  readonly transport?: EmailTransport;
}

/**
 * Application-owned email transport composition seam.
 *
 * By default (no provider transport supplied), the starter runs with a zero-credential
 * in-memory capture transport. To mount an external communications recipe, pass its
 * `EmailTransport` here; it is automatically wrapped with `guardEmailTransport`.
 */
export function createOwnedEmailTransport(
  options: OwnedEmailTransportOptions = {},
): OwnedEmailTransportComposition {
  if (!options.transport) {
    const captured = createInMemoryEmailTransport();
    return {
      mode: 'sandbox',
      transport: captured,
      captured,
    };
  }
  return {
    mode: 'provider',
    transport: guardEmailTransport(options.transport),
    captured: null,
  };
}

interface TestEmailSender {
  providerKind: string;
  sendTest: Parameters<typeof createGuardedEmailTransport>[0]['send'];
}

/**
 * One setting chooses a ready test sender of the installed package. `null` chooses none.
 * To choose one, return the import of its entry under `@openlup/platform/communications/`:
 * `() => import('@openlup/platform/communications/<provider>')`. The entry must export
 * `createTestEmailSender`. The OPENLUP_EMAIL_* settings of the process then supply the
 * sender address, the one approved recipient and the key. The host adds its own policy.
 */
export const testEmailProvider: (() => Promise<{
  createTestEmailSender(input: { settings: Readonly<Record<string, string | undefined>> }): TestEmailSender;
}>) | null = null;

/**
 * Without a ready sender, replace the null default with your test sender, or configure
 * `OPENLUP_EMAIL_TEST_WEBHOOK_URL` in test mode so the host wires its guarded webhook sender.
 * Send directly to message.to with the decision credential and the message idempotency key.
 * A transport with its own recipient policy could redirect an approved message.
 */
export function createOwnedTestEmailTransport(
  policy: EmailEgressPolicy,
  sender: TestEmailSender | null = null,
): EmailTransport | null {
  if (!sender) return null;
  return createGuardedEmailTransport({ policy, providerKind: sender.providerKind,
    send: (message, decision) => sender.sendTest(message, decision) });
}
