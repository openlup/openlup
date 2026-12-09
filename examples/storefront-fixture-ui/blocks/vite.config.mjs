import { readFileSync } from 'node:fs';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { addFixtureBanner } from '../../shared/fixture-banner.ts';

export default defineConfig(({ command }) => {
  const host = env.OPENLUP_DEV_HOST;
  const proxy = {};
  if (command === 'serve' && host) {
    const { host: { client: { paths } } } = JSON.parse(readFileSync(new URL('../storefront-proof.json', import.meta.url), 'utf8'));
    proxy['/api'] = { target: host };
    if (Array.isArray(paths)) {
      const exact = paths.filter(path => ['/', '/pl', '/account', '/konto'].includes(path));
      const exactPattern = exact.map(path => path === '/' ? '(?:$|\\?)' : `${RegExp.escape(path.slice(1))}/?(?:$|\\?)`).join('|');
      const owned = paths.filter(path => !exact.includes(path)).map(path => RegExp.escape(path.slice(1))).join('|');
      // Serve Vite modules and owned pages locally. Forward managed pages and assets with the original origin and cookies.
      proxy[`^/(?!${exactPattern ? `${exactPattern}|` : ''}@|(?:src|node_modules${owned ? `|${owned}` : ''})(?:[/?]|$))`] = { target: host };
    }
  }
  const shared = fileURLToPath(new URL('../../shared', import.meta.url));
  return {
    cacheDir: '../../node_modules/.vite/owned-client',
    base: command === 'build' ? '/_owned-client/' : '/',
    resolve: { alias: { '@starter/shared': shared } },
    plugins: [{
      name: 'starter-payment-element',
      resolveId: id => id === 'openlup-store-payment-element' ? { id: '/api/payment-element.js', external: true } : null,
    }, {
      name: 'starter-owned-fixture-banner',
      apply: 'serve',
      transformIndexHtml(html) {
        if (env.OPENLUP_DEV_DATA_MODE !== 'fixture') return;
        const labeled = addFixtureBanner(html);
        if (labeled === undefined) throw new Error('starter_fixture_banner_unplaceable');
        return labeled;
      },
    }],
    server: { host: '127.0.0.1', port: 4321, strictPort: true, proxy,
      fs: { allow: ['.', '../..'] } },
  };
});
