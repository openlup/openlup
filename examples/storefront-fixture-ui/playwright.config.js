import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from 'node:process';

const defaultStarter = fileURLToPath(new URL('../../../storefront-fixture-host/', import.meta.url));
const starter = resolve(env.OPENLUP_FIXTURE_STARTER || defaultStarter);
const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const exclusiveHost = fileURLToPath(new URL('./exclusive-fixture-host.js', import.meta.url));
const { configurations: [configuration], widths: [width] } = JSON.parse(
  readFileSync(new URL('./storefront-proof.json', import.meta.url), 'utf8'),
);
const shellWord = value => `'${value.replaceAll("'", "'\\''")}'`;

export default defineConfig({
  testMatch: '**/*.spec.js',
  workers: 1,
  use: { browserName: 'chromium', viewport: { width, height: 800 }, serviceWorkers: 'block' },
  webServer: [{
    cwd: starter,
    command: `npm start -- --data-mode fixture --configuration ${shellWord(configuration)} --port 0 --static-root ${shellWord(dist)}`,
    wait: { stdout: /Fixture preview: (?<fixture_origin>http:\/\/127\.0\.0\.1:\d+)/ },
    reuseExistingServer: false,
  }, {
    cwd: starter,
    command: `node ${shellWord(exclusiveHost)} --static-root ${shellWord(dist)}`,
    wait: { stdout: /Exclusive fixture preview: (?<exclusive_fixture_origin>http:\/\/127\.0\.0\.1:\d+)/ },
    reuseExistingServer: false,
  }],
});
