import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, posix, resolve } from "node:path";
import ts from "typescript";
import {
  REPOSITORY_ROOT,
  compareCodeUnits,
  isExistingFile,
} from "./shared.mjs";

const VITEST_MOCK_METHODS = new Set(["mock", "doMock", "importActual", "importMock"]);
const DYNAMIC_OR_MOCK_HINT = /\b(?:import\s*\(|require\s*\(|vi\.(?:mock|doMock|importActual|importMock)\s*(?:<|\())/u;

function scriptKindForPath(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) {
    return ts.ScriptKind.TSX;
  }
  return ts.ScriptKind.TS;
}

function addSpecifier(specifiers, node) {
  if (!node || !ts.isStringLiteralLike(node)) {
    return;
  }
  const value = node.text.trim();
  if (value) {
    specifiers.add(value);
  }
}

export function extractStaticImports(sourceText, filePath = "module.ts") {
  const specifiers = new Set();
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKindForPath(filePath),
  );

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause) {
        addSpecifier(specifiers, statement.moduleSpecifier);
      } else if (!clause.isTypeOnly) {
        const nb = clause.namedBindings;
        const hasRuntimeBinding = Boolean(clause.name)
          || !nb
          || ts.isNamespaceImport(nb)
          || (ts.isNamedImports(nb) && (nb.elements.length === 0 || nb.elements.some((el) => !el.isTypeOnly)));
        if (hasRuntimeBinding) {
          addSpecifier(specifiers, statement.moduleSpecifier);
        }
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      if (!statement.isTypeOnly) {
        const clause = statement.exportClause;
        const hasRuntimeExport = !clause
          || ts.isNamespaceExport(clause)
          || (ts.isNamedExports(clause) && (clause.elements.length === 0 || clause.elements.some((el) => !el.isTypeOnly)));
        if (hasRuntimeExport) {
          addSpecifier(specifiers, statement.moduleSpecifier);
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(statement)
      && !statement.isTypeOnly
      && ts.isExternalModuleReference(statement.moduleReference)
    ) {
      addSpecifier(specifiers, statement.moduleReference.expression);
    }
  }

  if (DYNAMIC_OR_MOCK_HINT.test(sourceText)) {
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const expr = node.expression;
        if (
          expr.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(expr) && expr.text === "require")
          || (
            ts.isPropertyAccessExpression(expr)
            && ts.isIdentifier(expr.expression)
            && expr.expression.text === "vi"
            && VITEST_MOCK_METHODS.has(expr.name.text)
          )
        ) {
          addSpecifier(specifiers, node.arguments[0]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return [...specifiers].sort(compareCodeUnits);
}

function pickExportTarget(target) {
  if (typeof target === "string") {
    return target;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const picked = pickExportTarget(item);
      if (picked) {
        return picked;
      }
    }
    return null;
  }
  if (target && typeof target === "object") {
    for (const key of ["core-source", "import", "default", "module", "node", "types"]) {
      if (key in target) {
        const picked = pickExportTarget(target[key]);
        if (picked) {
          return picked;
        }
      }
    }
    for (const value of Object.values(target)) {
      const picked = pickExportTarget(value);
      if (picked) {
        return picked;
      }
    }
  }
  return null;
}

function matchSubpathMapEntry(specifier, mapping) {
  if (!mapping || typeof mapping !== "object") {
    return null;
  }
  if (specifier in mapping) {
    return pickExportTarget(mapping[specifier]);
  }
  for (const [patternKey, patternValue] of Object.entries(mapping)) {
    if (!patternKey.includes("*")) {
      continue;
    }
    const [prefix, suffix] = patternKey.split("*");
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      const captured = specifier.slice(prefix.length, specifier.length - suffix.length);
      const rawTarget = pickExportTarget(patternValue);
      if (rawTarget) {
        return rawTarget.replace("*", captured);
      }
    }
  }
  return null;
}

export function loadWorkspacePackageExports(rootDir = REPOSITORY_ROOT) {
  const packagesDir = resolve(rootDir, "packages");
  const packages = new Map();
  if (!existsSync(packagesDir)) {
    return packages;
  }

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const pkgJsonPath = resolve(packagesDir, entry.name, "package.json");
    if (!existsSync(pkgJsonPath)) {
      continue;
    }
    try {
      const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (typeof manifest.name !== "string" || !manifest.name) {
        continue;
      }
      const exportsMap = manifest.exports && typeof manifest.exports === "object" ? manifest.exports : {};
      packages.set(manifest.name, {
        dir: `packages/${entry.name}`,
        exports: exportsMap,
      });
    } catch {
      // Ignore malformed package manifests during discovery.
    }
  }

  return packages;
}

export function loadSubpathImportsMaps(rootDir = REPOSITORY_ROOT) {
  const maps = new Map();

  const readImports = (manifestRelDir) => {
    const manifestPath = manifestRelDir
      ? resolve(rootDir, manifestRelDir, "package.json")
      : resolve(rootDir, "package.json");
    if (!existsSync(manifestPath)) {
      return;
    }
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.imports && typeof manifest.imports === "object") {
        maps.set(manifestRelDir, manifest.imports);
      }
    } catch {
      // Ignore malformed manifests during discovery.
    }
  };

  readImports("");
  const packagesDir = resolve(rootDir, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        readImports(`packages/${entry.name}`);
      }
    }
  }

  return maps;
}

function resolveCandidateFile(candidatePosix, rootDir, existingFileCache = null) {
  const normalized = posix.normalize(candidatePosix);
  if (!normalized || normalized.startsWith("..") || normalized.startsWith("/")) {
    return null;
  }

  const ext = extname(normalized);
  const candidates = [];

  if (ext === ".js") {
    const stem = normalized.slice(0, -3);
    candidates.push(normalized, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.mjs`);
  } else if (ext === ".jsx") {
    const stem = normalized.slice(0, -4);
    candidates.push(normalized, `${stem}.tsx`, `${stem}.ts`, `${stem}.js`);
  } else if (ext === ".mjs") {
    const stem = normalized.slice(0, -4);
    candidates.push(normalized, `${stem}.mts`, `${stem}.ts`);
  } else if (ext === ".cjs") {
    const stem = normalized.slice(0, -4);
    candidates.push(normalized, `${stem}.cts`, `${stem}.ts`);
  } else if (normalized.endsWith(".d.ts")) {
    const stem = normalized.slice(0, -5);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.js`, normalized);
  } else if (ext) {
    candidates.push(normalized);
  } else {
    candidates.push(
      `${normalized}.ts`,
      `${normalized}.tsx`,
      `${normalized}.js`,
      `${normalized}.mjs`,
      `${normalized}.cjs`,
      `${normalized}/index.ts`,
      `${normalized}/index.tsx`,
      `${normalized}/index.js`,
      `${normalized}/index.mjs`,
    );
  }

  for (const candidate of candidates) {
    if (isExistingFile(rootDir, candidate, existingFileCache)) {
      return candidate;
    }
  }
  return null;
}

function resolveMappedTarget(baseDir, rawTarget, rootDir, existingFileCache = null) {
  const cleanedTarget = rawTarget.replace(/^\.\//u, "");
  const sourceTarget = cleanedTarget.startsWith("dist/")
    ? `src/${cleanedTarget.slice("dist/".length)}`
    : cleanedTarget;
  const fromSrc = resolveCandidateFile(
    baseDir ? posix.join(baseDir, sourceTarget) : sourceTarget,
    rootDir,
    existingFileCache,
  );
  if (fromSrc) {
    return fromSrc;
  }
  return resolveCandidateFile(
    baseDir ? posix.join(baseDir, cleanedTarget) : cleanedTarget,
    rootDir,
    existingFileCache,
  );
}

function resolveWorkspacePackageImport(specifier, rootDir, packageExportsMap, existingFileCache = null) {
  for (const [pkgName, pkgInfo] of packageExportsMap.entries()) {
    if (specifier !== pkgName && !specifier.startsWith(`${pkgName}/`)) {
      continue;
    }
    const subpath = specifier === pkgName ? "." : `./${specifier.slice(pkgName.length + 1)}`;
    const target = matchSubpathMapEntry(subpath, pkgInfo.exports);
    if (target) {
      const resolved = resolveMappedTarget(pkgInfo.dir, target, rootDir, existingFileCache);
      if (resolved) {
        return resolved;
      }
    }

    if (subpath !== ".") {
      const fallbackRel = subpath.slice(2);
      const fromSrcFallback = resolveCandidateFile(
        posix.join(pkgInfo.dir, "src", fallbackRel),
        rootDir,
        existingFileCache,
      );
      if (fromSrcFallback) {
        return fromSrcFallback;
      }
    } else {
      const fromIndexFallback = resolveCandidateFile(
        posix.join(pkgInfo.dir, "src", "index"),
        rootDir,
        existingFileCache,
      );
      if (fromIndexFallback) {
        return fromIndexFallback;
      }
    }
    return null;
  }
  return null;
}

function resolveSubpathImport(specifier, fromFile, rootDir, subpathImportsMaps, existingFileCache = null) {
  const normalizedFrom = fromFile.split("\\").join("/");
  const candidateDirs = [];
  const packageMatch = /^(packages\/[^/]+)\//u.exec(normalizedFrom);
  if (packageMatch) {
    candidateDirs.push(packageMatch[1]);
  }
  candidateDirs.push("");

  for (const manifestDir of candidateDirs) {
    const mapping = subpathImportsMaps.get(manifestDir);
    if (!mapping) {
      continue;
    }
    const target = matchSubpathMapEntry(specifier, mapping);
    if (target) {
      const resolved = resolveMappedTarget(manifestDir, target, rootDir, existingFileCache);
      if (resolved) {
        return resolved;
      }
    }
  }
  return null;
}

export function resolveImportPath(
  specifier,
  fromFile,
  rootDir = REPOSITORY_ROOT,
  packageExportsMap = null,
  subpathImportsMaps = null,
  existingFileCache = null,
) {
  if (!specifier || specifier.startsWith("node:")) {
    return null;
  }

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const fromDir = posix.dirname(fromFile.split("\\").join("/"));
    const joined = posix.join(fromDir, specifier);
    return resolveCandidateFile(joined, rootDir, existingFileCache);
  }

  if (specifier.startsWith("@/")) {
    return resolveCandidateFile(`src/${specifier.slice(2)}`, rootDir, existingFileCache);
  }

  if (specifier.startsWith("#")) {
    const importsMaps = subpathImportsMaps ?? loadSubpathImportsMaps(rootDir);
    return resolveSubpathImport(specifier, fromFile, rootDir, importsMaps, existingFileCache);
  }

  const exportsMap = packageExportsMap ?? loadWorkspacePackageExports(rootDir);
  if (specifier.startsWith("@openlup/")) {
    return resolveWorkspacePackageImport(specifier, rootDir, exportsMap, existingFileCache);
  }

  return null;
}
