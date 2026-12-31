import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StoreBrief, StoreBriefFinding } from '@openlup/platform/lifecycle';
import { assertConfig, type StoreConfig } from '../shared/config.ts';
import { briefGuidance, installationReport, refusal } from './refusals.ts';

const briefFile = 'owned/brief.ts';
/** By name, so the type check of a store without these files still passes. */
const owned = <Module>(root: string, file: string): Promise<Module> => import(pathToFileURL(resolve(root, 'owned', file)).href) as Promise<Module>;
const refused = (code: keyof typeof briefGuidance, path: string, observed: string) => {
  const { cause, fix, recheck } = briefGuidance[code];
  return refusal(code, path, observed, cause, fix, recheck);
};
export const briefRefusal = refused;

/** The brief did not pass its check. Nothing was written. */
export class StoreBriefRefusedError extends Error {
  readonly findings: readonly StoreBriefFinding[];
  readonly omitted: number;
  constructor(findings: readonly StoreBriefFinding[], omitted: number) {
    super('starter_brief_refused');
    this.findings = findings;
    this.omitted = omitted;
  }
}

const place = ({ location: { file, row, column, pointer } }: StoreBriefFinding) =>
  [file, row === null ? '' : `row ${row}`, column === null ? '' : `column ${column}`, pointer].filter(Boolean).join(', ');
export const briefReport = ({ findings, omitted }: StoreBriefRefusedError) =>
  ({ findings: findings.map(finding => ({ ...finding, path: place(finding) })), omittedFindings: omitted });
/** Each finding starts with its place, so an agent can correct the brief without the JSON report. */
export const briefText = (findings: ReturnType<typeof briefReport>['findings'], omitted: number) =>
  'The brief was refused. Nothing was written.\n\n' + findings.map(({ code, path, observed, cause, fix, recheck }) => `Where: ${path}\n`
    + installationReport(refusal(code, path, observed, cause, fix, recheck))).join('\n') + (omitted ? `\n${omitted} more findings are not shown.\n` : '');

/** One checked image and the file that it came from. Only one image is in memory at a time. */
type Media = { name: string; file: string; sha256: string; bytes: number };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** What the generated store runs without an external provider adapter. */
const builtIn = { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' } as const;
const unconnected = ({ providers, tax }: StoreBrief) => (Object.keys(builtIn) as (keyof typeof builtIn)[])
  .filter(kind => !(kind === 'tax' && tax.mode === 'us_exclusive_test_table' && providers.tax === 'local-test-table') && providers[kind] !== builtIn[kind])
  .map(kind => kind === 'payments' || kind === 'tax'
    ? `${kind} ${providers[kind]} (unbound; refuses until bound)`
    : `${kind} ${providers[kind]} (uses ${builtIn[kind]})`)
  .join(', ');

/** Reads and checks the brief and builds the complete store from it. Writes nothing. */
export async function prepareBrief(root: string, briefPath: string) {
  const { checkStoreBrief } = await import('@openlup/platform/lifecycle').catch(() => {
    throw refused('starter_brief_dependencies_missing', 'node_modules', 'The @openlup/platform package is not installed.');
  });
  const recheck = `./lifecycle up --brief ${/^[\w./-]+$/u.test(briefPath) ? briefPath : `'${briefPath.replaceAll("'", "'\\''")}'`}`;
  const path = resolve(briefPath), report = await checkStoreBrief({ briefPath: path, recheck });
  if (report.status === 'refused') throw new StoreBriefRefusedError(report.findings, report.omittedFindings);
  const { configurationFromBrief } = await owned<{ configurationFromBrief?: (brief: StoreBrief, key: string) => StoreConfig }>(root, 'store.config.ts');
  // An upgrade keeps the owned files of an earlier store, and those have no brief.
  const { brief: current } = await stat(resolve(root, briefFile)).then(() => owned<{ brief?: StoreBrief | null }>(root, 'brief.ts'), () => ({ brief: undefined }));
  if (typeof configurationFromBrief !== 'function' || current === undefined)
    throw refused('starter_brief_owned_files_missing', 'owned/store.config.ts', 'The owned configuration does not read a brief.');
  const images = new Map<string, Media>();
  // The check read each file once. Its digest names the image, so equal images are one file.
  const image = (name: string | undefined) => {
    if (!name) return undefined;
    const { sha256, bytes, format } = report.images[name]!;
    // The server sets the media type from the extension.
    const media = `/media/brief-${sha256.slice(0, 16)}.${format === 'jpeg' ? 'jpg' : format}`;
    images.set(media, { name, file: resolve(dirname(path), name), sha256, bytes });
    return media;
  };
  const brief: StoreBrief = structuredClone(report.brief);
  brief.brand.hero.image = image(brief.brand.hero.image);
  for (const product of brief.products) product.image = image(product.image);
  // A product without a GS1 number gets one that is valid only inside this store.
  const { catalogInternalGtin } = await import('@openlup/platform/catalog');
  brief.products.forEach((product, index) => { product.gtin ??= catalogInternalGtin(index + 1); });
  const key = createHash('sha256').update(JSON.stringify(kept(brief))).digest('hex').slice(0, 16);
  const config = configurationFromBrief(brief, key);
  assertConfig(config);
  const unprojected = unprojectedBriefFields(brief, config);
  if (unprojected.length) {
    throw refused('starter_brief_projection_outdated', 'owned/brief-store.ts',
      `owned/brief-store.ts did not project ${unprojected.join(', ')} from the brief onto StoreConfig.`);
  }
  return { config, unconnected: unconnected(brief), apply: (volume?: string) => applyBrief(root, brief, key, current, images, volume) };
}

/** Detects newer brief fields that an older `owned/brief-store.ts` silently dropped when projecting `StoreConfig`. */
function unprojectedBriefFields(brief: StoreBrief, config: StoreConfig): string[] {
  const missing: string[] = [];
  if (brief.offer?.leadingMode === 'subscription' && config.offer.leadingMode !== 'subscription') {
    missing.push('offer.leadingMode');
  }
  const bySku = new Map(config.offer.products.map(product => [product.sku, product]));
  for (const product of brief.products) {
    if (product.oneTime === false && bySku.get(product.sku)?.permittedPurchaseModes.includes('one_time') !== false) {
      missing.push(`products.${product.sku}.oneTime`);
    }
  }
  if (brief.tax.mode === 'us_exclusive_test_table' && config.purchase.taxBasis !== 'tax_exclusive') {
    missing.push('tax.mode');
  }
  if (brief.returns?.days !== undefined && config.legal?.returnsDays !== brief.returns.days) {
    missing.push('returns.days');
  }
  if (brief.returns?.reasons?.length) {
    const projected = config.returns?.reasons ?? [];
    const matches = projected.length === brief.returns.reasons.length
      && brief.returns.reasons.every((reason, index) =>
        projected[index]?.code === reason.code && projected[index]?.label.en === reason.label);
    if (!matches) missing.push('returns.reasons');
  }
  if (brief.operator?.email && config.intendedOperatorEmail !== brief.operator.email) {
    missing.push('operator.email');
  }
  return missing;
}

/** The part that the installed database keeps. Everything else may change with the next `up`. */
function kept({ store, market, plans, products, tax }: StoreBrief): Record<string, unknown> {
  const facts: Record<string, unknown> = {
    'store.id': store.id,
    'store.mode': store.mode,
    market,
    plans: plans ?? null,
    ...(tax.mode !== 'not_calculated_test_only' ? { 'tax.mode': tax.mode } : {}),
    'products (order or number)': products.map(({ sku }) => sku),
  };
  for (const { sku, slug, priceMinor, subscribable, oneTime, stock, netWeightG, gtin } of products) {
    for (const [name, value] of Object.entries({
      slug, price: priceMinor, subscribable, ...(oneTime === false ? { oneTime: false } : {}), stock, netWeightG, gtin,
    })) {
      facts[`products.${sku}.${name}`] = value;
    }
  }
  return facts;
}

/** Selects the first sellable product (`stock > 0`) for each purchase mode offered by the brief, falling back to the first offered SKU when stock is zero so the store still boots while checkout and storefront proof fail closed until stock is replenished. */
function selectionEntryForBrief(brief: StoreBrief): Record<string, string> {
  const sellable = (product: StoreBrief['products'][number]) => product.stock > 0;
  const entries: [mode: 'one_time' | 'subscription', sku: string][] = [];
  const oneTimeProducts = brief.products.filter(product => product.oneTime ?? true);
  if (oneTimeProducts.length) {
    entries.push(['one_time', (oneTimeProducts.find(sellable) ?? oneTimeProducts[0]!).sku]);
  }
  const subscriptionProducts = brief.products.filter(product => product.subscribable);
  if (subscriptionProducts.length) {
    entries.push(['subscription', (subscriptionProducts.find(sellable) ?? subscriptionProducts[0]!).sku]);
  }
  return Object.fromEntries(entries.map(([mode, sku]) => [mode, `/cart?${new URLSearchParams({ mode, line: `${sku}:1` })}`]));
}

async function applyBrief(root: string, brief: StoreBrief, key: string, current: StoreBrief | null, images: ReadonlyMap<string, Media>, volume?: string) {
  if (volume && !current) throw refused('starter_brief_store_exists', 'database', `The database volume ${volume} already exists, and this directory has no store from a brief.`);
  if (volume && current) {
    const before = kept(current), after = kept(brief);
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    if (fields.length) throw refused('starter_brief_change_refused', briefFile,
      `The brief changes ${fields.slice(0, 10).join(', ')}${fields.length > 10 ? ` and ${fields.length - 10} more fields` : ''}.`);
  }
  // The browser proof opens the store by its ID and one sellable product per offered mode until the database exists.
  // Resolve it before writing anything, so a refusal leaves every file unchanged.
  const proofFile = resolve(root, 'owned/storefront-proof.json'), proofText = await readFile(proofFile, 'utf8').catch(() => undefined);
  const proof = proofText === undefined ? undefined : JSON.parse(proofText);
  const selectionEntry = proof && !volume ? selectionEntryForBrief(brief) : undefined;
  const source = `import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';

/** \`./lifecycle up --brief <file>\` writes this file. Change the brief and run that command again. */
export const hasBrief: boolean = true;
export const brief: StoreBrief | null = ${JSON.stringify(brief, null, 2)};
/** The digest of the fields that the database keeps. It is part of the database marker. */
export const briefKey: string = '${key}';
`;
  const file = resolve(root, briefFile), media = (name: string) => resolve(root, `public${name}`);
  let changed = false;
  async function write(target: string, bytes: Buffer | string) {
    if (await readFile(target).then(old => old.equals(Buffer.from(bytes)), () => false)) return;
    changed = true;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(`${target}.new`, bytes);
    await rename(`${target}.new`, target);
  }
  // The images come first, so an interrupted run never leaves a store that names a missing image.
  if (await copyImages(images, media)) changed = true;
  await write(file, source);
  if (proof && selectionEntry) {
    await write(proofFile, JSON.stringify({ ...proof, configurations: [brief.store.id],
      // Checkout in the United States needs a state.
      buyer: { ...proof.buyer, address_region: 'NY' }, routes: { ...proof.routes, selectionEntry } }, null, 2) + '\n');
  }
  const old = current ? [current.brand.hero.image, ...current.products.map(({ image }) => image)] : [];
  for (const name of old) if (name && !images.has(name)) { changed = true; await rm(media(name), { force: true }); }
  return changed;
}

/** Copies the images that the store does not have yet. It moves them into place only when each one still has the checked bytes. */
async function copyImages(images: ReadonlyMap<string, Media>, place: (name: string) => string) {
  const staged: string[] = [];
  try {
    for (const [media, { name, file, sha256, bytes }] of images) {
      const target = place(media);
      if (await readFile(target).then(old => digest(old) === sha256, () => false)) continue;
      const content = await stat(file).then(({ size }) => size === bytes ? readFile(file) : undefined).catch(() => undefined);
      if (!content || digest(content) !== sha256) throw refused('starter_brief_image_changed', name, `The image ${name} is not the file that was checked.`);
      await mkdir(dirname(target), { recursive: true });
      staged.push(target);
      await writeFile(`${target}.new`, content);
    }
    for (const target of staged) await rename(`${target}.new`, target);
  } catch (error) {
    for (const target of staged) await rm(`${target}.new`, { force: true });
    throw error;
  }
  return staged.length > 0;
}
