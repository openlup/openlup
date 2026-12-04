import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const starter = fileURLToPath(new URL('../../.context/blind/store/', import.meta.url));
const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const { configurations: [configuration], widths: [width] } = JSON.parse(
  readFileSync(new URL('./storefront-proof.json', import.meta.url), 'utf8'),
);
const shellWord = value => `'${value.replaceAll("'", "'\\''")}'`;

export default defineConfig({
  testMatch: '**/*.spec.js',
  workers: 1,
  use: { browserName: 'chromium', viewport: { width, height: 800 }, serviceWorkers: 'block' },
  webServer: {
    cwd: starter,
    command: `npm start -- --data-mode fixture --configuration ${shellWord(configuration)} --port 0 --static-root ${shellWord(dist)}`,
    wait: { stdout: /Fixture preview: (?<fixture_origin>http:\/\/127\.0\.0\.1:\d+)/ },
    reuseExistingServer: false,
  },
});
