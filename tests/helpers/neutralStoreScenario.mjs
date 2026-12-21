import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function bindScenarioServer() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('starter_scenario_port_required');
  // Recovery already supplies its bound forwarding port. The other scenarios
  // give the starter the port of this listener before server.ts loads.
  if (!process.argv.includes('--port')) process.argv.push('--port', String(address.port));
  return { server, port: address.port, base: `http://${address.address}:${address.port}` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const selection = process.argv[2] === '--fixture-v2-selection';
  if (selection) process.argv.splice(2, 1);
  const proof = process.argv[2] === '--sandbox-retry-proof';
  if (proof) process.argv.splice(2, 1);
  const withReporting = process.argv.at(-1) === '--fixture-recovery-reader';
  if (withReporting) process.argv.pop();
  const { server, base } = await bindScenarioServer();
  const { parseHostArguments } = await import('../../examples/neutral-store/shared/config.ts');
  const { selectConfiguration } = await import('../../examples/neutral-store/owned/store.config.ts');
  const { composeNativeBindings } = await import('../../examples/neutral-store/host/native-composition.ts');
  const { createOriginPolicy } = await import('../../examples/neutral-store/host/origin-policy.ts');
  const { readQuoteAcceptanceKeyring } = await import('../../examples/neutral-store/host/quote-secret.ts');
  const { createApplication } = await import('../../examples/neutral-store/host/server.ts');
  const options = parseHostArguments(process.argv.slice(2));
  const config = structuredClone(selectConfiguration(options.configuration));
  if (selection) config.offer.purchaseSelectionVersion = 2;
  if (proof) {
    config.renewal.enabled = true;
    config.renewal.sandbox.retry = 'ambiguous';
  }
  const keyring = await readQuoteAcceptanceKeyring(options.quoteAcceptanceKeyFile);
  let recoveryReporting;
  if (withReporting) {
    const { Pool } = await import('pg');
    const url = new URL(options.databaseUrl);
    url.username = 'recovery_reader';
    recoveryReporting = { pool: new Pool({ connectionString: url.toString() }),
      scope: { installation: config.id, provider: 'sandbox', mode: 'test' } };
  }
  const bindings = await composeNativeBindings(options.databaseUrl, createOriginPolicy(config, options.port), config, keyring,
    undefined, { recoveryReporting });
  server.on('request', createApplication(bindings, proof || selection ? config : undefined).listeners('request')[0]);
  server.requestTimeout = 25000;
  server.headersTimeout = 10000;

  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    server.close(() => { void Promise.all([bindings.close(), recoveryReporting?.pool.end()]).finally(() => { process.exitCode = 0; }); });
    server.closeIdleConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(`Neutral store local candidate: ${base}\n`);
}
