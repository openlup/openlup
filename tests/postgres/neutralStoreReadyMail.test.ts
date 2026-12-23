import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeIdentifier } from 'pg';
import { expect, it, vi } from 'vitest';
import { demonstrationMarker } from '../../examples/neutral-store/host/demonstration-marker.ts';
import type { OwnedTestEmail } from '../../examples/neutral-store/host/email-delivery.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { active, admin, api, deps, now, requireIsolatedRenewalContainer, retire, runtimeUrl, stock } from './subscriptionPublicRenewalFixture.js';

// The proof adds a login role, which a shared database cluster refuses.
requireIsolatedRenewalContainer();

// Only the owned value changes. The scheduled commands still load the owned file themselves.
const ownedEmail = vi.hoisted(() => ({ testEmailProvider: null as unknown }));
vi.mock('../../examples/neutral-store/owned/email-transport.ts', async original => ({ ...await original<object>(),
  get testEmailProvider() { return ownedEmail.testEmailProvider; } }));

/** Every published provider entry with a ready test sender, found by its export and not by a provider's name. */
async function readyTestEmailProviders() {
  const entries = Object.keys(JSON.parse(readFileSync('packages/platform/package.json', 'utf8')).exports as object);
  const loaded = await Promise.all(entries.filter(entry => entry.startsWith('./communications/')).map(async entry =>
    ({ entry, module: await import(pathToFileURL(resolve('packages/platform/src', entry, 'index.ts')).href) as {
      createTestEmailSender?: (input: { settings: Readonly<Record<string, string | undefined>>; fetch: typeof fetch }) =>
      ReturnType<Awaited<ReturnType<NonNullable<OwnedTestEmail['testEmailProvider']>>>['createTestEmailSender']>;
    } })));
  return loaded.flatMap(({ entry, module }) => module.createTestEmailSender ? [{ entry, create: module.createTestEmailSender }] : []);
}

it('a ready sender chosen by the owned setting sends one message each for a paid order, a renewal and a failed payment', async () => {
  const providers = await readyTestEmailProviders();
  expect(providers).toHaveLength(1);
  // The stand-in is a real local HTTP server. Nothing leaves this machine.
  const requests: { authorization?: string; key?: string; body: { from: string; to: string | string[]; subject: string; text: string } }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      requests.push({ authorization: request.headers.authorization, key: request.headers['idempotency-key']?.toString(), body: JSON.parse(body) });
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ id: 'stand-in-' + requests.length }));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const standIn = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await mkdir('.context/scratch', { recursive: true });
  const directory = await mkdtemp(resolve('.context/scratch/ready-mail-')), capture = createPrivateCapture(directory);
  const owned = structuredClone(configurations.supplements!);
  owned.renewal.notices.locale = 'en';
  owned.renewal.recovery.activeGraceSeconds = 20000000;
  const emailOf = async (clientId: string) => String((await admin.query('SELECT email FROM public.clients WHERE id=$1', [clientId])).rows[0].email);
  const profile = (recipient: string) => ({ env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
    OPENLUP_EMAIL_TEST_RECIPIENT: recipient, OPENLUP_EMAIL_API_KEY: 're_synthetic' } });
  const chosen: OwnedTestEmail['testEmailProvider'] = async () => ({
    createTestEmailSender: input => providers[0]!.create({ ...input, fetch: (_url, init) => fetch(standIn, init) }),
  });
  ownedEmail.testEmailProvider = chosen;
  // The scheduled commands accept only the store's own runtime login. This file has its own database cluster.
  const password = randomBytes(24).toString('hex'), login = new URL(runtimeUrl);
  await admin.query(`CREATE ROLE starter_runtime LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}' IN ROLE service_role`);
  // They also refuse a database without the marker of their store.
  await admin.query(`COMMENT ON DATABASE ${escapeIdentifier(login.pathname.slice(1))} IS '${demonstrationMarker}'`);
  login.username = 'starter_runtime'; login.password = password; login.search = '';
  const storeUrl = login.toString();
  const { runScheduledCare, runScheduledRenewal } = await import('../../examples/neutral-store/host/scheduled-renewal.ts');
  try {
    await retire(); await stock(1000);
    await admin.query('DELETE FROM public.outbox_events');
    const paying = await active(), recipient = await emailOf(paying.clientId);
    const paidMail = async () => (await runScheduledRenewal(storeUrl, { ...owned, renewal: { ...owned.renewal, enabled: false } },
      { diagnostics: true, capture, email: profile(recipient) }))!.paidMail;
    expect(await paidMail()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await paidMail()).toMatchObject({ claimed: 0 });
    expect(requests).toHaveLength(1);

    const renewing = await deps(paying.subscriptionId, 'succeeded');
    expect((await api.runOneAutomaticSubscriptionRenewal(renewing.input, renewing.due, now)).status).toBe('succeeded');
    expect(await paidMail()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await paidMail()).toMatchObject({ claimed: 0 });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.body.text).toContain(paying.subscriptionId);

    const failing = await active(), failed = await emailOf(failing.clientId);
    const care = () => runScheduledCare(storeUrl, owned, { publicOrigin: 'http://localhost:4319', capture, email: profile(failed) });
    // A new subscription has its own confirmation. Send it first, so that only the failed payment is left.
    await care();
    expect(requests).toHaveLength(3);
    const declining = await deps(failing.subscriptionId, 'declined');
    expect((await api.runOneAutomaticSubscriptionRenewal(declining.input, declining.due, now)).status).toBe('refused');
    await care(); await care();
    expect(requests).toHaveLength(4);

    expect(requests.map(request => [request.body.to].flat())).toEqual([[recipient], [recipient], [failed], [failed]]);
    expect(requests.map(request => request.body.subject)).toEqual([owned.renewal.notices.copy.en.paid.subject,
      'Subscription renewal receipt', 'Subscription enrollment confirmation', 'Payment needs attention']);
    expect(new Set(requests.map(request => request.key)).size).toBe(4);
    for (const request of requests) {
      expect(request).toMatchObject({ authorization: 'Bearer re_synthetic', key: expect.stringMatching(/^store-email:[a-f0-9]{64}$/),
        body: { from: 'store@example.test' } });
    }

    // Another run holds the lease. The answer still names what is wrong with the mail settings.
    const holder = await admin.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [`subscription-care:${owned.id}`]);
      const { env } = profile(failed);
      expect(await runScheduledCare(storeUrl, owned, { publicOrigin: 'http://localhost:4319', capture,
        email: { env: { ...env, OPENLUP_EMAIL_API_KEY: '' } } })).toMatchObject({ kind: 'refused', code: 'busy',
        emailMode: 'unavailable', emailIssue: { code: 'missing_credential' } });
    } finally { holder.release(true); }
    // The same holds when the owner has switched the schedule off. Sound settings keep the short answer.
    const off = structuredClone(owned); off.renewal.subscriptionCare.enabled = false;
    const { env } = profile(failed);
    const refuse = (key: string) => runScheduledCare(storeUrl, off, { publicOrigin: 'http://localhost:4319', capture,
      email: { env: { ...env, OPENLUP_EMAIL_API_KEY: key } } });
    expect(await refuse('')).toMatchObject({ kind: 'refused', code: 'disabled', emailMode: 'unavailable', emailIssue: { code: 'missing_credential' } });
    expect(await refuse(env.OPENLUP_EMAIL_API_KEY!)).toEqual({ kind: 'refused', code: 'disabled' });
    expect(requests).toHaveLength(4);
  } finally {
    ownedEmail.testEmailProvider = null;
    server.close(); await rm(directory, { recursive: true, force: true });
  }
}, 30000);
