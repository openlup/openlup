import { posix } from 'node:path';
import ts from 'typescript';
import { ownedClientImportGuidance, ownedClientImportRefusalCode } from '../shared/refusals.ts';

export const ownedClientExcludedDirectories = ['node_modules', 'dist', 'build', 'out', 'coverage'];

const shared = ['routes', 'api', 'transport', 'storefront-bindings', 'cart-draft'].map(name => `shared/${name}`);
const owned = ['store.config', 'market.config', 'copy', 'editor-copy', 'quote-copy'].map(name => `owned/${name}`);
const platformEntries = 'account-support/read-contracts|pricing/browser|commerce|marketing|operations|storefront';
const browserPackage = new RegExp(`^@openlup/(?:platform/(?:(?:[a-z-]+/)+contracts|${platformEntries})|ui(?:/tokens|/primitives|/a11y)?|core/bundle)$`, 'u');
const pricingBrowser = '@openlup/platform/pricing/browser';
const pricingNames = [
  'acquisitionCapabilitySchema', 'acquisitionTermsExpectationSchema', 'acquisitionTermsSchema',
  'createCommerceQuotePrimitives', 'resolvedAcquisitionTermsSchema', 'shippingTermsSchema',
];
const commerceAmountExports = ['deriveOrderMoney', 'deriveOmsOrderMoney', 'mapOmsOrderLine', 'pricingSummaryForOrder', 'summarizeOmsListTotals'];
const offerNames = ['parseCart', 'validateCart'];
const allowed = `${shared.join(', ')}, ${owned.join(', ')}, shared/offer (${offerNames.join(', ')} and named types), `
  + 'browser-safe @openlup entries, browser framework dependencies and files inside owned/client/';

export function ownedClientImportViolations(file: string, text: string): { start: number; end: number; message: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: { start: number; end: number; message: string }[] = [];

  function check(node: ts.Node, specifier: ts.Node | undefined, names?: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[], typeOnly = false) {
    let reason: string;
    let alternatives = allowed;
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      reason = 'The starter needs a literal module specifier to check the import.';
    } else if (specifier.text === pricingBrowser) {
      if (typeOnly) return;
      const forbidden = names?.find(name => !name.isTypeOnly && !pricingNames.includes((name.propertyName ?? name.name).text));
      if (names?.length && !forbidden) return;
      reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} is outside the pricing browser allow-list.`
        : 'The pricing browser entry requires named value imports or named re-exports.';
      alternatives += `. From ${pricingBrowser}, use ${pricingNames.join(', ')} or type-only imports`;
    } else if (specifier.text === '@openlup/platform/commerce') {
      const forbidden = names?.find(name => !typeOnly && !name.isTypeOnly && commerceAmountExports.includes((name.propertyName ?? name.name).text));
      if (names?.length && !forbidden) return;
      reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} computes amounts.`
        : 'The commerce entry requires named imports or named re-exports.';
    } else if (specifier.text.startsWith('@openlup/')) {
      if (browserPackage.test(specifier.text)) return;
      reason = 'This package entry is outside the browser-safe list (Platform contracts and '
        + `${platformEntries.replaceAll('|', ', ')}, UI entries, and Core bundle).`;
    } else if (/^\.{1,2}\//u.test(specifier.text)) {
      const target = posix.join(posix.dirname(file), specifier.text);
      const module = target.replace(/\.[cm]?[jt]sx?$/u, '');
      if (target.startsWith('owned/client/') || shared.includes(module) || owned.includes(module)) return;
      if (module === 'shared/offer') {
        const forbidden = names?.find(name => !typeOnly && !name.isTypeOnly && !offerNames.includes((name.propertyName ?? name.name).text));
        if (names?.length && !forbidden) return;
        reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} is outside the offer allow-list. Amounts come from the host.`
          : 'Use named imports or named re-exports for the allowed offer exports.';
      } else reason = 'This application file is outside the owned client import surface.';
    } else {
      // The client chooses its own framework and browser dependencies. Use relative paths for application modules.
      if (/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/u.test(specifier.text)
        && !specifier.text.split('/').some(part => part === '.' || part === '..')) return;
      reason = 'Use a relative application path or a browser package entry.';
    }
    const literal = specifier && ts.isStringLiteralLike(specifier) ? specifier.text : 'computed module';
    const { fix, recheck } = ownedClientImportGuidance;
    const message = `${ownedClientImportRefusalCode}\nObserved: Import ${literal}.\nCause: ${reason}\nFix: ${fix} Allowed: ${alternatives}.\nRecheck: ${recheck}`;
    violations.push({ start: node.getStart(source), end: node.getEnd(), message });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      check(node, node.moduleSpecifier, !clause?.name && bindings && ts.isNamedImports(bindings) ? bindings.elements : undefined, clause?.isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      check(node, node.moduleSpecifier, node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined, node.isTypeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      check(node, node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      check(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, undefined, true);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')
        || (ts.isPropertyAccessExpression(callee) && callee.expression.getText(source) === 'module' && callee.name.text === 'require')) {
        check(node, node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}
