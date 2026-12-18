import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routes } from '../examples/neutral-store/shared/routes.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = 'examples/storefront-fixture-ui/blocks';
const starter = 'examples/neutral-store';
const target = `${starter}/templates/owned-client`;
const fixture = ['index.html', 'tsconfig.json', 'vite.config.mjs'];
const files = [...fixture, 'src/account.tsx', 'src/auth.tsx', 'src/bindings.ts', 'src/cart.tsx', 'src/checkout.tsx',
  'src/configurator.tsx', 'src/entry-server.tsx', 'src/env.d.ts', 'src/extensions.ts', 'src/main.tsx', 'src/payment-repair.tsx',
  'src/payment-status.tsx', 'src/recovery.tsx', 'src/storefront-views.tsx', 'src/style.css', 'src/terms.tsx',
  'src/use-snapshot.ts'].sort();
const blocks = [
  { id: 'cart', anchors: {
    action: ['proceed_to_checkout', 'refresh_quote', 'sign_in', 'choose_purchase_mode', 'edit_selection'],
    state: ['quote_ready', 'quote_expired', 'quote_price_changed', 'quote_unavailable', 'consent_required', 'sign_in_required', 'selection_empty', 'selection_unsellable', 'mode_switch_conflict'],
    field: ['terms_accepted'],
    value: ['tax_amount', 'payable_total'],
  }, fixtureStates: ['cart.quote_selection', 'cart.empty_selection', 'cart.unsellable_line', 'cart.mode_switch_conflict', 'cart.stale_quote', 'cart.quote_refused', 'cart.disclosures_and_consent', 'cart.sign_in_before_recurring_assent'] },
  { id: 'configurator', anchors: {
    value: ['tax_amount', 'payable_total'],
  }, fixtureStates: ['cart.quote_selection'] },
  { id: 'checkout', anchors: {
    action: ['place_order', 'continue_payment', 'start_over', 'submit_payment', 'reload_payment_form'], state: ['awaiting_payment', 'details_changed', 'payment_form_ready', 'payment_form_loading', 'payment_form_failed', 'payment_form_unavailable'],
    field: ['email', 'first_name', 'last_name', 'phone', 'address_line1', 'address_line2', 'city', 'postal_code', 'address_region', 'terms_accepted'],
    value: ['tax_amount', 'payable_total'],
  }, fixtureStates: ['checkout.consent_required', 'checkout.price_changed'] },
  { id: 'payment-status', anchors: {
    action: ['continue_payment', 'retry_payment'], state: ['awaiting_payment', 'awaiting_authority', 'declined', 'paid', 'paid_pending_activation'],
  }, fixtureStates: ['checkout.awaiting_authority', 'checkout.pending_attempt', 'checkout.declined', 'checkout.paid_pending_activation'] },
  { id: 'recovery', anchors: {
    action: ['continue_payment', 'retry_payment'], state: ['awaiting_payment', 'awaiting_authority', 'declined', 'paid', 'paid_pending_activation'],
  }, fixtureStates: ['checkout.declined', 'checkout.awaiting_authority', 'checkout.recovery_link_expired', 'checkout.paid_pending_activation'] },
  { id: 'account', anchors: {
    action: ['sign_in', 'pause_subscription', 'resume_subscription', 'skip_delivery', 'reschedule_delivery',
      'cancel_subscription', 'accept_save_offer', 'complete_order_payment', 'repair_payment'],
    state: ['sign_in_required', 'subscription_active', 'subscription_paused', 'subscription_cancelled',
      'subscription_payment_blocked', 'delivery_protected', 'save_offer_shown'],
    field: ['email', 'address_line1', 'city', 'postal_code', 'address_region', 'phone'],
    value: ['recurring_total', 'cadence'],
  }, fixtureStates: ['account.signed_in', 'account.renewal_upcoming', 'account.renewal_refused', 'account.repaired', 'account.delivery_late'] },
];

export async function generateOwnedClientTemplate(directory = root, { check = false } = {}) {
  const proofBytes = await readFile(join(directory, starter, 'owned/storefront-proof.json'));
  const proofDefaults = JSON.parse(proofBytes.toString('utf8'));
  const proofDefaultsSha256 = createHash('sha256').update(proofBytes).digest('hex');
  const paths = [
    ...Object.values(routes.home),
    ...Object.values(routes.catalog),
    ...Object.values(routes.cart),
    ...Object.values(routes.builder),
    ...Object.values(routes.checkout),
    ...Object.values(routes.completion),
    ...Object.values(routes.account),
    ...Object.values(routes.auth),
    ...Object.values(routes.callback),
    ...Object.values(routes.repair),
    ...Object.values(routes.returns),
    ...Object.values(routes.terms),
  ];
  if (proofDefaults.host !== undefined || !paths.includes(proofDefaults.routes.surfaces.checkout))
    throw new Error('Review the scaffold surface assignments against the shipped proof.');
  const host = { client: { directory: 'owned/client', dependencyMode: 'application', buildCommand: 'vite build', outputDirectory: 'dist', paths,
    development: { origin: 'http://127.0.0.1:4321', command: 'vite' } }, surfaceClients: { product: 'owned', cart: 'owned', checkout: 'owned', account: 'owned' } };
  const manifest = { files, host, proofDefaults, proofDefaultsSha256, blocks: blocks.map(block => ({ ...block, files })) };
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
