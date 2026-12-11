import { createRequire, registerHooks } from 'node:module';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';

let installedRoot: string | undefined;
let hooksRegistered = false;

function normalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isForbiddenMerchantPath(resolvedPath: string, storeRoot: string): boolean {
  const target = normalizePath(resolvedPath);
  const ownedDir = normalizePath(resolve(storeRoot, 'owned')) + sep;
  const clientDir = normalizePath(resolve(storeRoot, 'client')) + sep;
  return target.startsWith(ownedDir) || target.startsWith(clientDir);
}

/**
 * Installs a hard V8 loader block preventing the external proof runner from importing
 * any merchant module under `owned/` or `client/` when running against `--target-url`.
 */
export function installExternalGateImportGuard(storeRoot: string, force = Boolean(env.OPENLUP_STOREFRONT_TARGET_URL)): void {
  if (!force) return;
  const canonicalRoot = normalizePath(storeRoot);
  installedRoot = canonicalRoot;
  if (hooksRegistered) return;
  hooksRegistered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (installedRoot && result.url.startsWith('file://')) {
        const target = fileURLToPath(result.url);
        if (isForbiddenMerchantPath(target, installedRoot)) {
          throw new Error(`external_gate_merchant_import_forbidden: ${target} (from ${context.parentURL ?? 'unknown'})`);
        }
      }
      return result;
    },
  });

  const require = createRequire(import.meta.url);
  const Module = require('node:module') as {
    _resolveFilename: (request: string, parent: unknown, isMain: boolean, options: unknown) => string;
  };
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function guardedResolve(request, parent, isMain, options) {
    const target = originalResolve.call(this, request, parent, isMain, options);
    if (installedRoot && target.startsWith(sep) && isForbiddenMerchantPath(target, installedRoot)) {
      throw new Error(`external_gate_merchant_import_forbidden: ${target}`);
    }
    return target;
  };
}
