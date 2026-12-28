import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

test('starter editor host and browser consumers fit the selected public package contracts', () => {
  const root = fileURLToPath(new URL('../',import.meta.url));
  const configuration = ts.readConfigFile(root+'tsconfig.json',ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configuration.config,ts.sys,root);
  const files = ['host/subscription-editors.ts','host/editor-ports.ts','host/editor-mail.ts','installation/install.ts','owned/store.config.ts',
    'client/pages/classic-editor.ts','client/pages/sized-editor.ts','client/editors/entries.ts',
    'browser/editor-components.spec.ts','browser/subscription-journeys.spec.ts','browser/subscription-api.spec.ts',
    'playwright.editors.config.ts','playwright.database.config.ts'].map(path => root+path);
  const program = ts.createProgram(files,parsed.options);
  const errors = ts.getPreEmitDiagnostics(program);
  assert.equal(errors.length,0,ts.formatDiagnosticsWithColorAndContext(errors,{ getCurrentDirectory: () => root,getCanonicalFileName: path => path,getNewLine: () => '\n' }));
});

test('starter editor cadence configuration uses number representation bounds instead of a business cap', async () => {
  const { configurations } = await import('../owned/store.config.ts');
  const { assertEditorConfig } = await import('../shared/subscription-edit.ts');
  const config = structuredClone(Object.values(configurations)[0]!.subscriptionEditing);
  config.planDays = [180]; config.sized.allowedCadences = [180];
  assert.doesNotThrow(() => assertEditorConfig(config));
  for (const days of [0, 1.5, 2_147_483_648]) {
    config.planDays = [days]; assert.throws(() => assertEditorConfig(config), /starter_subscription_configuration_invalid/u);
  }
});

test('classic edits require the current template and the issued variant, even in a mixed package', async () => {
  const { configurations } = await import('../owned/store.config.ts');
  const { demoIdentifier } = await import('../host/editor-catalogue.ts');
  const { starterTermsAdmission } = await import('../host/editor-ports.ts');
  const { recurringTemplateVersion } = await import('../shared/subscription-offer.ts');
  const config = configurations.supplements!, seed = config.offer.products[0]!.sku;
  const sku = 'ARTICLE-TWO', skuId = '00000000-0000-4000-8000-000000000001';
  const productId = '00000000-0000-4000-8000-000000000002', digest = 'a'.repeat(64);
  const member = { skuId, skuCode: sku, productId, productSlug: 'article', netWeightG: 100,
    sellableStandalone: true, sellableInSubscription: true, presentation: { title: 'Article' }, logisticsRef: null,
    head: { publicationId: productId, revision: 1, documentDigest: digest },
    document: { id: productId, productId, revisionNo: 1, schemaId: 'test:doc', documentRef: 'test:doc', sourceRef: 'test:source', digest },
    skuRevision: { skuId, revisionId: skuId, revision: 1, digest } };
  let template = [member], installed = [{ id: demoIdentifier(config,'sku',seed), sku: seed }];
  const db = { async query(sql: string, values?: unknown[]) {
    assert.match(sql.trim(), /^SELECT /u);
    if (sql.includes('catalog_offer_memberships_page')) {
      const items = values?.[0] === recurringTemplateVersion ? template : [member];
      return { rows: [{ result: { kind: 'page', value: { protocol: 'governed', headDigest: digest, items, nextCursor: null } } }] };
    }
    if (sql.includes('min_order_qty')) return { rows: [{ id: skuId, sku, min_order_qty: 2 }] };
    // A listed product that was published earlier keeps the ID of its publication.
    if (sql.includes('FROM public.catalog_skus')) return { rows: installed };
    assert.match(sql, /subscription_minimum_base_units/u);
    return { rows: [{ value_text: '6' }] };
  } };
  const admit = starterTermsAdmission(db, config, 'classic');
  const issued = { sku, variantId: skuId, qty: 2 }, seeded = { sku: seed, variantId: demoIdentifier(config,'sku',seed), qty: 6 };
  const terms = { subscriptionId: 'fixture', nominalPlanDays: 28, cadenceDays: 28, base: [seeded, issued], addons: [] };
  await admit(terms);
  const kept = '00000000-0000-4000-8000-000000000003', calculated = installed;
  installed = [{ id: kept, sku: seed }];
  await admit({ ...terms, base: [{ ...seeded, variantId: kept }, issued] });
  await assert.rejects(async () => admit(terms), /subscription_reprice_terms_not_admitted/u);
  installed = [];
  await assert.rejects(async () => admit(terms), /subscription_reprice_terms_not_admitted/u, 'a listed product without a row is not offered');
  installed = calculated;
  const refused = /subscription_reprice_terms_not_admitted/u;
  for (const invalid of [{ ...issued, variantId: demoIdentifier(config,'sku',sku) }, { ...issued, qty: 1 }])
    await assert.rejects(async () => admit({ ...terms, base: [seeded, invalid] }), refused);
  await assert.rejects(async () => admit({ ...terms, cadenceDays: 33 }), refused);
  await assert.rejects(async () => admit({ ...terms, base: [seeded], addons: [issued] }), refused);
  await assert.rejects(async () => starterTermsAdmission(db, config, 'sized')(terms), refused);
  template = [{ ...member, skuRevision: { ...member.skuRevision, revision: 2 } }];
  await assert.rejects(async () => admit(terms), refused);
  template = [];
  await assert.rejects(async () => admit(terms), refused);
  await admit({ ...terms, base: [seeded] });
});
