import { posix } from 'node:path';
import ts from 'typescript';

const shared = ['routes', 'api', 'transport', 'operation-types', 'storefront-bindings', 'cart-draft'].map(name => `shared/${name}`);
const owned = ['store.config', 'market.config', 'copy', 'editor-copy', 'quote-copy'].map(name => `owned/${name}`);
const platformEntries = 'account-support/read-contracts|pricing/browser|commerce|marketing|operations|storefront';
const browserPackage = new RegExp(`^@openlup/(?:platform/(?:(?:[a-z-]+/)+contracts|${platformEntries})|ui(?:/tokens|/primitives|/a11y)?|core/bundle)$`, 'u');
const amountExports = new Map([
  ['@openlup/platform/pricing/browser', ['deriveSubscriptionUnitPrice']],
  ['@openlup/platform/commerce', ['deriveOrderMoney', 'deriveOmsOrderMoney', 'mapOmsOrderLine', 'pricingSummaryForOrder', 'summarizeOmsListTotals']],
]);
const offerNames = ['parseCart', 'validateCart'];
const sharedTypeNames = new Map([
  ['shared/config', ['StoreConfig']],
  ['shared/locales', ['Locale', 'LocaleMarket']],
]);
const sourceExtension = /\.[cm]?[jt]sx?$/u;
const toolingModule = /\.(?:test|spec|config)$/u;
const allowed = `${shared.join(', ')}, ${owned.join(', ')}, shared/offer (${offerNames.join(', ')} and named types), `
  + 'shared/config (type StoreConfig), shared/locales (types Locale and LocaleMarket), '
  + 'browser-safe @openlup entries, browser framework dependencies and files inside owned/client/';

export function ownedClientImportViolations(file: string, text: string): { start: number; end: number; message: string }[] {
  if (toolingModule.test(file.replace(sourceExtension, ''))) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: { start: number; end: number; message: string }[] = [];

  function check(node: ts.Node, specifier: ts.Node | undefined, names?: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[], typeOnly = false) {
    let reason: string;
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      reason = 'Use a literal module specifier so the starter can check the import.';
    } else if (specifier.text.startsWith('@openlup/')) {
      const amounts = amountExports.get(specifier.text);
      if (amounts) {
        const forbidden = names?.find(name => !typeOnly && !name.isTypeOnly && amounts.includes((name.propertyName ?? name.name).text));
        if (names?.length && !forbidden) return;
        reason = forbidden ? `The export ${(forbidden.propertyName ?? forbidden.name).text} computes amounts. Use amounts returned by the host.`
          : 'Use named imports or named re-exports to keep amount calculations out of the client.';
      } else {
        if (browserPackage.test(specifier.text)) return;
        reason = 'This package entry is outside the browser-safe list (Platform contracts and '
          + `${platformEntries.replaceAll('|', ', ')}, UI entries, and Core bundle).`;
      }
    } else if (/^(?:\.{1,2}\/|@starter\/)/u.test(specifier.text)) {
      const target = specifier.text.startsWith('@starter/')
        ? specifier.text.slice('@starter/'.length) : posix.join(posix.dirname(file), specifier.text);
      const module = target.replace(sourceExtension, '');
      const types = sharedTypeNames.get(module);
      if (shared.includes(module) || owned.includes(module)) return;
      if (!specifier.text.startsWith('@starter/') && target.startsWith('owned/client/')) {
        if (!toolingModule.test(target.split(/[?#]/u, 1)[0]!.replace(sourceExtension, ''))) return;
        reason = 'Keep test, spec and config modules out of browser imports.';
      } else if (types) {
        if (typeOnly && names?.length && names.every(name => types.includes((name.propertyName ?? name.name).text))) return;
        reason = `Use a named import type or export type for ${types.join(', ')}.`;
      } else if (module === 'shared/offer') {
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
    violations.push({ start: node.getStart(source), end: node.getEnd(), message: `Import ${literal}: ${reason} Allowed: ${allowed}.` });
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
      check(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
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
