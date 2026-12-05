import { readFileSync } from 'node:fs';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => {
  const host = env.OPENLUP_DEV_HOST;
  const proxy = {};
  if (command === 'serve' && host) {
    const { host: { client: { paths } } } = JSON.parse(readFileSync(new URL('../storefront-proof.json', import.meta.url), 'utf8'));
    proxy['/api'] = { target: host };
    if (Array.isArray(paths)) {
      const owned = paths.map(path => RegExp.escape(path.slice(1))).join('|');
      // Serve Vite modules and owned pages locally. Forward managed pages and assets with the original origin and cookies.
      proxy[`^/(?!@|(?:src|node_modules|${owned})(?:[/?]|$))`] = { target: host };
    }
  }
  const shared = fileURLToPath(new URL('../../shared', import.meta.url));
  return {
    base: command === 'build' ? '/_owned-client/' : '/',
    resolve: { alias: { '@starter/shared': shared } },
    plugins: [{
      name: 'starter-payment-element',
      resolveId: id => id === 'openlup-store-payment-element' ? { id: '/api/payment-element.js', external: true } : null,
    }],
    server: { host: '127.0.0.1', port: 4321, strictPort: true, proxy,
      fs: { allow: ['.', '../..'] } },
  };
});
