import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const paymentElementEntry = 'openlup-store-payment-element';

export default defineConfig(({ mode }) => mode === 'fixture' ? {
  publicDir: false,
  build: {
    outDir: '.context/fixture-browser',
    lib: {
      entry: fileURLToPath(new URL('./fixture-browser/payment-element.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'fixture-payment-element.js',
    },
  },
} : {
  optimizeDeps: { exclude: [paymentElementEntry] },
  plugins: [{
    name: 'starter-payment-element',
    apply: 'serve',
    resolveId: id => id === paymentElementEntry ? { id: '/api/payment-element.js', external: true } : null,
  }],
  build: {
    rolldownOptions: {
      external: [paymentElementEntry],
      output: {
        paths: { [paymentElementEntry]: '/api/payment-element.js' },
      },
    },
  },
});
