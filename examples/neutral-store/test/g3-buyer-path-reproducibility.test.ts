import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';
import { readFixtureProof } from '../host/fixture-mode.ts';
import { market } from '../owned/market.config.ts';
import { configurations, defaultConfigurationId } from '../owned/store.config.ts';
import { productPath, routes } from '../shared/routes.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const proof = existsSync(new URL('../owned/storefront-proof.json', import.meta.url))
  ? await readFixtureProof()
  : undefined;

const visibleMarkup = (html: string) => html
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '')
  .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, '');

test('G3 reproducible fixture buyer path preserves header, clean copy, quote parity, and settled completion without /tmp artifacts (R-15)', {
  skip: !proof && 'Fixture journeys require the owned proof file.',
  timeout: 120_000,
}, async t => {
  const ownership = JSON.parse(await readFile(join(root, 'ownership.json'), 'utf8')) as {
    owned: string[];
    managed: string[];
    sourceMappings?: Record<string, string>;
  };
  await mkdir(join(root, '.context'), { recursive: true });
  const target = await realpath(await mkdtemp(join(root, '.context/starter-g3-repro-')));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const ownedSet = new Set(ownership.owned);
    for (const file of [...ownership.owned, ...ownership.managed]) {
      const mapped = ownership.sourceMappings?.[file];
      const src = mapped && !existsSync(join(root, file)) ? mapped : file;
      if (ownedSet.has(file) && !existsSync(join(root, src))) continue;
      await mkdir(dirname(join(target, file)), { recursive: true });
      copyFileSync(join(root, src), join(target, file));
    }

    const scaffold = spawnSync(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], {
      cwd: target,
      encoding: 'utf8',
    });
    assert.equal(scaffold.status, 0, scaffold.stderr);

    const unitDir = join(target, 'owned/client');
    const sharedDir = join(target, 'shared');
    await viteBuild({ root: target, logLevel: 'silent' });
    await viteBuild({
      root: unitDir,
      base: '/_owned-client/',
      resolve: { alias: { '@starter/shared': sharedDir } },
      logLevel: 'silent',
    });
    await viteBuild({
      root: unitDir,
      resolve: { alias: { '@starter/shared': sharedDir } },
      build: { ssr: 'src/entry-server.tsx', outDir: 'dist-server' },
      logLevel: 'silent',
    });

    const config = configurations[proof!.configurations[0] ?? defaultConfigurationId]
      ?? Object.values(configurations)[0]!;
    child = spawn(
      process.execPath,
      ['host/server.ts', '--configuration', config.id, '--data-mode', 'fixture', '--port', '0'],
      { cwd: target, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    const rl = createInterface({ input: child.stdout!, signal: t.signal });
    let origin = '';
    for await (const line of rl) {
      const match = /(http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
      if (match) {
        origin = match[1]!;
        break;
      }
    }
    assert.ok(origin, `host did not emit listening origin: ${stderr}`);

    const locale = market.defaultLocale;
    const product = config.offer.products[0]!;
    for (const [routePath, expectedStatus] of [
      [routes.home[locale], 200],
      [routes.catalog[locale], 200],
      [productPath(product.slug, locale), 200],
      [routes.returns[locale], 200],
      ['/unknown-buyer-route-404', 404],
    ] as const) {
      const response = await fetch(`${origin}${routePath}`);
      assert.equal(response.status, expectedStatus, routePath);
      const body = visibleMarkup(await response.text());
      assert.match(body, /<header class="store-header">/u, routePath);
      assert.doesNotMatch(body, /\b(?:starter|host)_[a-z0-9_]+\b/u, routePath);
      assert.doesNotMatch(body, /"ok"\s*:\s*(?:true|false)/u, routePath);
    }

    const sessionRes = await fetch(`${origin}/api/fixtures/state/cart.with_selection`, {
      redirect: 'manual',
    });
    assert.equal(sessionRes.status, 303);
    const cookie = sessionRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie, 'fixture session cookie missing');
    const selectionTarget = sessionRes.headers.get('location');
    assert.ok(selectionTarget, 'fixture redirect target missing');
    const selectionResponse = await fetch(new URL(selectionTarget, origin), { headers: { cookie } });
    assert.equal(selectionResponse.status, 200);
    const selectionBody = visibleMarkup(await selectionResponse.text());
    assert.match(selectionBody, /<div id="root"><\/div>/u);
    assert.match(selectionBody, /data-openlup-fixture-banner/u);
    assert.doesNotMatch(selectionBody, /\b(?:starter|host)_[a-z0-9_]+\b/u);
    assert.doesNotMatch(selectionBody, /"ok"\s*:\s*(?:true|false)/u);

    const selectionEntry = proof!.routes?.selectionEntry?.one_time;
    assert.ok(selectionEntry, 'proof missing one_time selection entry');
    const parsedSelection = parseSelectionEntry(config, new URL(selectionEntry, origin).searchParams);
    assert.equal(parsedSelection.kind, 'read');
    if (parsedSelection.kind !== 'read') throw new Error('expected read selection');

    const postAction = async (operation: string, input: unknown) => {
      const response = await fetch(`${origin}/api/actions/${operation}`, {
        method: 'POST',
        headers: {
          origin,
          cookie,
          'content-type': 'application/json',
          'x-starter-request': '1',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify(input),
      });
      assert.equal(response.status, 200, operation);
      return response.json() as Promise<{ ok: boolean; code?: string; value?: Record<string, unknown> }>;
    };

    const buyerEmail = 'buyer@example.test';
    const quotePayload = {
      cart: parsedSelection.candidate,
      email: buyerEmail,
      termsAccepted: true,
      termsRevision: config.legal.revision,
    };
    const quote = await postAction('offer.validate', quotePayload);
    assert.equal(quote.ok, true, quote.code);
    const totalMinor = quote.value?.totalMinor as number;
    const currency = quote.value?.currency as string;
    assert.equal(typeof totalMinor, 'number');
    assert.equal(typeof currency, 'string');

    const created = await postAction('checkout.create', {
      ...quotePayload,
      locale,
      configuration: config.id,
      country: config.market.country,
      firstName: 'Example',
      lastName: 'Buyer',
      phone: '12345',
      line1: '1 Example Lane',
      city: 'Example',
      postalCode: '12345',
      expectedTotal: { amountMinor: totalMinor, currency },
    });
    assert.equal(created.ok, true, created.code);
    const orderRef = created.value?.orderRef as string;
    const token = created.value?.token as string;
    assert.ok(orderRef && token, 'checkout.create must return orderRef and token');
    assert.deepEqual(created.value?.total, { amountMinor: totalMinor, currency });

    const pendingRead = await postAction('checkout.read', { orderRef, token });
    assert.equal(pendingRead.ok, true, pendingRead.code);
    assert.equal(pendingRead.value?.status, 'pending_payment');
    assert.equal(pendingRead.value?.orderRef, orderRef);
    assert.deepEqual(pendingRead.value?.total, { amountMinor: totalMinor, currency });

    const settled = await postAction('payment.simulate', { token, outcome: 'captured' });
    assert.equal(settled.ok, true, settled.code);

    const paidRead = await postAction('checkout.read', { orderRef, token });
    assert.equal(paidRead.ok, true, paidRead.code);
    assert.equal(paidRead.value?.orderRef, orderRef);
    assert.equal(paidRead.value?.status, 'paid');

    const observer = await fetch(`${origin}/api/fixtures/observer?subject=${encodeURIComponent(buyerEmail)}`, {
      headers: { cookie },
    });
    assert.equal(observer.status, 200);
    const observed = await observer.json() as { value: { orders: number; attempts: number } };
    assert.equal(observed.value.orders, 1);
    assert.equal(observed.value.attempts, 1);
  } finally {
    child?.kill('SIGTERM');
    await rm(target, { recursive: true, force: true });
  }
});
