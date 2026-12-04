import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { configurations } from './owned/store.config.ts';
import { env } from 'node:process';
import { isConfigurationId } from './shared/config.ts';
import { readStorefrontProof } from './browser/storefront-proof-kit.ts';

const standaloneProof = env.OPENLUP_STOREFRONT_FIXTURE_ONLY === '1';
const fixtureProof = standaloneProof || existsSync('owned/storefront-proof.json') ? await readStorefrontProof(process.cwd(), 'fixture_preview') : null;
if (fixtureProof) env.OPENLUP_STOREFRONT_FIXTURE_PROJECT = '1';
const previews = standaloneProof ? [] : fixtureProof?.client ? fixtureProof.proofFile.configurations : Object.keys(configurations).filter(isConfigurationId);
const hosts = previews.map(id => ({ id, key: id, project: id, fixture: false }));
if (fixtureProof) for (const id of fixtureProof.proofFile.configurations) {
  const multiple = fixtureProof.proofFile.configurations.length > 1;
  const project = multiple ? `fixture_preview-${id}` : 'fixture_preview';
  hosts.push({ id, key: multiple ? `fixture_${id}` : 'fixture', project, fixture: true });
}
const urlKey = (key: string) => `OPENLUP_BROWSER_${key.toUpperCase().replaceAll('-', '_')}_URL`;
const runner = 'browser/storefront-runner.spec.ts';
const testRoot = process.cwd().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

export default defineConfig({
  workers: standaloneProof ? 4 : 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: { headless: true, trace: 'off', screenshot: 'off', video: 'off' },
  projects: hosts.map(({ id, key, project, fixture }) => {
    const baseURL = env[urlKey(key)];
    return {
      name: project,
      metadata: { dataMode: fixture ? 'fixture' : 'preview', configuration: id },
      use: { ...(baseURL ? { baseURL } : {}) },
      ...(fixture ? {
        testDir: '.',
        testMatch: [runner, 'owned/browser/**/*.spec.ts', ...(standaloneProof || fixtureProof?.client ? [] : ['browser/fixture-mode.spec.ts'])],
        // The extracted store itself can live under a scratch directory with one of these names.
        testIgnore: ['**/node_modules/**', new RegExp('^' + testRoot + '/(?:\\.context|dist|artifacts)/', 'u')],
        fullyParallel: standaloneProof,
      } : {
        testDir: '.',
        testMatch: fixtureProof?.client ? ['owned/browser/**/*.spec.ts'] : ['browser/**/*.spec.ts', 'owned/browser/**/*.spec.ts'],
        testIgnore: ['**/editor-components.spec.ts', '**/subscription-journeys.spec.ts', '**/subscription-api.spec.ts', '**/catalogue-products.spec.ts', '**/us-exclusive-tax.spec.ts', '**/card-payment-webhook-tax.spec.ts', '**/us-subscription-rosca-cx1.spec.ts', '**/us-renewal-full-loop.spec.ts', '**/checkout-expected-total.spec.ts', '**/lost-response.spec.ts', '**/page-handle.spec.ts', '**/storefront-anchors.spec.ts', '**/checkout-controller.spec.ts', '**/fixture-mode.spec.ts', runner],
        grepInvert: /database subscription care/,
      }),
    };
  }),
  webServer: hosts.map(({ id, key, fixture }) => ({
    command: `node --experimental-strip-types host/server.ts --configuration ${id} --port 0 --listen 127.0.0.1${fixture ? ' --data-mode fixture' : ''}`,
    wait: { stdout: new RegExp(`(?<${urlKey(key)}>http://127\\.0\\.0\\.1:[0-9]+)\\n`) },
    stdout: fixture ? 'pipe' : 'ignore',
    timeout: 30_000,
  })),
});
