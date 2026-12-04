import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routes } from '../examples/neutral-store/shared/routes.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = 'examples/storefront-fixture-ui/blocks';
const starter = 'examples/neutral-store';
const target = `${starter}/templates/owned-client`;
const fixture = ['index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.mjs'];
const shared = ['src/bindings.ts', 'src/main.tsx', 'src/use-snapshot.ts'];
const blocks = [
  { id: 'checkout', files: ['src/checkout.tsx', 'src/payment-status.tsx', ...shared], anchors: {
    action: ['place_order', 'continue_payment', 'start_over'], state: ['awaiting_payment', 'details_changed'],
    field: ['email', 'first_name', 'last_name', 'phone', 'address_line1', 'address_line2', 'city', 'postal_code', 'address_region', 'terms_accepted'],
  }, fixtureStates: ['checkout.consent_required', 'checkout.price_changed'] },
  { id: 'payment-status', files: ['src/payment-status.tsx', 'src/checkout.tsx', ...shared], anchors: {
    action: ['continue_payment', 'retry_payment'], state: ['awaiting_payment', 'awaiting_authority', 'declined', 'paid', 'paid_pending_activation'],
  }, fixtureStates: ['checkout.awaiting_authority', 'checkout.pending_attempt', 'checkout.declined', 'checkout.paid_pending_activation'] },
  { id: 'recovery', files: ['src/recovery.tsx', 'src/payment-status.tsx', ...shared], anchors: {
    action: ['continue_payment', 'retry_payment'], state: ['awaiting_payment', 'awaiting_authority', 'declined', 'paid', 'paid_pending_activation'],
  }, fixtureStates: ['checkout.declined', 'checkout.awaiting_authority', 'checkout.recovery_link_expired', 'checkout.paid_pending_activation'] },
];

export async function generateOwnedClientTemplate(directory = root, { check = false } = {}) {
  const files = [...new Set([...fixture, ...blocks.flatMap(block => block.files)])].sort();
  const shipped = await readFile(join(directory, starter, 'owned/storefront-proof.json'));
  const proof = JSON.parse(shipped);
  const paths = [...Object.values(routes.checkout), ...Object.values(routes.completion)];
  if (proof.host !== undefined || !paths.includes(proof.routes.surfaces.checkout))
    throw new Error('Review the scaffold surface assignments against the shipped proof.');
  const host = { client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths,
    development: { origin: 'http://127.0.0.1:4321', command: 'npm run dev' } }, surfaceClients: { checkout: 'owned' } };
  const manifest = { files, host, shippedProofDigest: createHash('sha256').update(shipped).digest('hex'),
    blocks: blocks.map(block => ({ ...block, files: [...new Set([...fixture, ...block.files])].sort() })) };
  const expected = new Map(await Promise.all(files.map(async file => [`unit/${file}`, await readFile(join(directory, source, file))])));
  expected.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  const output = join(directory, target);
  const entries = await readdir(output, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const entry of entries.filter(item => !item.isDirectory())) {
    const path = relative(output, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (!expected.has(path)) throw new Error(`Unexpected scaffold template file ${path}. Remove it before regenerating.`);
  }
  for (const [file, bytes] of expected) {
    const path = join(output, file);
    if (check) {
      const current = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!current?.equals(bytes)) throw new Error(`Scaffold template drift at ${file}. Run node scripts/generate-owned-client-template.mjs.`);
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    }
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error('Use --check or supply no options.');
  await generateOwnedClientTemplate(root, { check: args.length === 1 });
}
