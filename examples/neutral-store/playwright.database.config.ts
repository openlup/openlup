import { defineConfig } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from 'node:process';
import type { SubscriptionProofOptions } from './browser/subscription-native-fixture.ts';
import { applicationRoot, readClientUnit } from './client-unit.mjs';
import { installExternalGateImportGuard } from './browser/external-gate-guard.ts';
import { loadProofConfigurations, readStorefrontProof } from './browser/storefront-proof-kit.ts';

const targetUrl = env.OPENLUP_STOREFRONT_TARGET_URL;
installExternalGateImportGuard(process.cwd(), Boolean(targetUrl));
const unit = readClientUnit();
const selected = targetUrl || unit
  ? (await readStorefrontProof(process.cwd(), 'postgres_sandbox', undefined, targetUrl)).proofFile.configurations
  : undefined;

// The proof wrapper starts installed/seeded PostgreSQL hosts with --database-url.
// No implicit fallback to the database-less preview or a running developer host.
// One host per installed configuration: every browser group installs all of them, the storefront proof group one.
const hosts: { id: string; baseURL: string; composeProject?: string }[] = targetUrl
  ? (selected ?? []).map(id => ({ id, baseURL: targetUrl }))
  : (() => {
    const raw: unknown = JSON.parse(readFileSync('.context/database-ui-hosts.json', 'utf8'));
    if (!Array.isArray(raw) || raw.length === 0) throw new Error('starter_database_ui_hosts_required');
    return raw as { id: string; baseURL: string; composeProject?: string }[];
  })();
if (!targetUrl) {
  const configurations = await loadProofConfigurations(process.cwd(), targetUrl);
  if (hosts.some(host =>
    !host || !Object.hasOwn(configurations, host.id)
    || (selected && !selected.includes(host.id))
    || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(host.baseURL))) throw new Error('starter_database_ui_hosts_required');
}
if (new Set(hosts.map(host => host.id)).size !== hosts.length) throw new Error('starter_database_ui_hosts_required');
// Editor journeys own Compose fixtures; lifecycle browser retains its process-hosted care recipe.
const editorProofs = !targetUrl && hosts.every(host => typeof host.composeProject === 'string')
  ? ['browser/subscription-journeys.spec.ts', 'browser/subscription-api.spec.ts'] : [];
const testRoot = applicationRoot.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const runner = existsSync(resolve(applicationRoot, '_managed/browser/storefront-runner.spec.ts')) ? '_managed/browser/storefront-runner.spec.ts' : 'browser/storefront-runner.spec.ts';
export default defineConfig<SubscriptionProofOptions>({
  // The application root, so the store's own proofs under owned/browser/ run beside the managed specs.
  testDir: applicationRoot, testMatch: targetUrl ? [runner]
    : ['browser/journey.spec.ts', 'browser/acquisition.spec.ts', 'browser/catalogue-products.spec.ts', 'browser/us-exclusive-tax.spec.ts', 'browser/card-payment-webhook-tax.spec.ts', 'browser/us-subscription-rosca-cx1.spec.ts', 'browser/us-renewal-full-loop.spec.ts', 'browser/checkout-expected-total.spec.ts', 'browser/lost-response.spec.ts', 'browser/page-handle.spec.ts', 'browser/storefront-anchors.spec.ts', 'browser/checkout-controller.spec.ts', 'browser/native-operator.proof.ts', runner, 'owned/browser/**/*.spec.ts', ...editorProofs],
  testIgnore: ['**/node_modules/**', new RegExp('^' + testRoot + '/(?:\\.context|dist|artifacts)/', 'u')], workers: 1, fullyParallel: false,
  // Explicit budgets for shared hosted runners instead of the 30 s / 5 s defaults.
  timeout: 60_000, expect: { timeout: 10_000 },
  use: { headless: true, actionTimeout: 10_000, trace: 'off', screenshot: 'off', video: 'off' },
  // Captured request bodies contain private capabilities; never persist traces.
  projects: hosts.map(host => ({ name: host.id, metadata: { configuration: host.id, dataMode: 'database' }, use: { baseURL: host.baseURL,...(typeof host.composeProject === 'string' ? { composeProject: host.composeProject } : {}) } })),
});
