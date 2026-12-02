import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const paymentElementEntry = 'openlup-store-payment-element';

export default defineConfig({
  build: {
    rolldownOptions: {
      input: {
        store: fileURLToPath(new URL('./index.html', import.meta.url)),
        'fixture-payment-element': fileURLToPath(new URL('./fixture-browser/payment-element.ts', import.meta.url)),
      },
      external: [paymentElementEntry],
      preserveEntrySignatures: 'strict',
      output: {
        paths: { [paymentElementEntry]: '/api/payment-element.js' },
        entryFileNames: entry => entry.name === 'fixture-payment-element'
          ? 'assets/fixture-payment-element.js' : 'assets/[name]-[hash].js',
      },
    },
  },
});
