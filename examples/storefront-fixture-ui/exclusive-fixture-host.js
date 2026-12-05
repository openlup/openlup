import { once } from 'node:events';
import { cwd } from 'node:process';
import { pathToFileURL } from 'node:url';

const starter = pathToFileURL(cwd() + '/');
const { selectConfiguration } = await import(new URL('owned/store.config.ts', starter));
const { createFixtureHost, readFixtureProof } = await import(new URL('host/fixture-mode.ts', starter));
const { createApplication } = await import(new URL('host/server.ts', starter));
const { configurations: [profile] } = await readFixtureProof();
const config = structuredClone(selectConfiguration(profile));
config.purchase.taxBasis = 'tax_exclusive';
config.offer.products[0].unitPrice.amountMinor = 4000;
config.offer.shippingMinor = 6;
config.offer.freeShippingFromMinor = 20_000;
const fixture = await createFixtureHost(config);
const server = createApplication(undefined, config, 0, { dataMode: 'fixture', fixture }).listen(0, '127.0.0.1');
await once(server, 'listening');
console.log(`Exclusive fixture preview: http://127.0.0.1:${server.address().port}`);
