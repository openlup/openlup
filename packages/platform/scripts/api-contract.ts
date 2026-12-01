import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = resolve(packageRoot, "dist");
const gates = readJson("release-gates.json");
const update = process.argv.includes("--update");

const manifest = readJson("package.json");
const { "./package.json": manifestExport, ...codeExports } = manifest.exports;
assert(manifestExport === "./package.json", "the manifest is exported as ./package.json for tooling");
assert(gates.kind === "rail", "platform foundation must remain a rail");
assert(JSON.stringify(Object.keys(codeExports).sort()) === JSON.stringify(Object.keys(gates.packageSurface).sort()), "every exact export needs a snapshot");
for (const [subpath, target] of Object.entries(codeExports)) {
  const contract = gates.packageSurface[subpath];
  assert(JSON.stringify(Object.keys(target)) === JSON.stringify(["types", "import", "default"]), "platform export condition order drift");
  assert(target.types === `./${contract.entrypoint}` && target.import === target.default && target.import === target.types.replace(/\.d\.ts$/, ".js"), "declarations and runtime exports differ");
}

// Same mapping as packages/core/scripts/public-api-config.ts; scripts/packages/release-gates-policy.test.ts pins both copies.
const compatibilityByMaturity = { stable: "stable", experimental: "experimental", testing: "testing" };
for (const [subpath, contract] of Object.entries(gates.packageSurface)) {
  assert(Object.hasOwn(compatibilityByMaturity, contract.maturity), `packages/platform/release-gates.json: ${subpath} declares unknown maturity ${JSON.stringify(contract.maturity)}; use one of ${Object.keys(compatibilityByMaturity).join(", ")}`);
  const policy = compatibilityByMaturity[contract.maturity];
  assert(contract.compatibilityPolicy === policy, `packages/platform/release-gates.json: ${subpath} declares maturity ${contract.maturity} with compatibilityPolicy ${JSON.stringify(contract.compatibilityPolicy)}; set compatibilityPolicy to "${policy}" or change maturity to match`);
}

const maturityRank = { testing: 0, experimental: 1, stable: 2 };
const subpathByDir = new Map();
const declaredSubpathRoots = Object.entries(gates.packageSurface)
  .map(([subpath, contract]) => {
    const dir = dirname(resolveInsidePackage(contract.entrypoint));
    assert(!subpathByDir.has(dir), `duplicate declaration entrypoint directory ${toPosix(relative(packageRoot, dir))} for ${subpathByDir.get(dir)} and ${subpath}; give each subpath its own entrypoint directory`);
    subpathByDir.set(dir, subpath);
    return { subpath, dir };
  })
  .sort((left, right) => right.dir.length - left.dir.length || left.dir.localeCompare(right.dir));

const entrypoints = new Map(Object.entries(gates.packageSurface).map(([subpath, contract]) => {
  const entrypoint = resolveInsidePackage(contract.entrypoint);
  assert(existsSync(entrypoint), `missing declaration entrypoint ${contract.entrypoint}; run npm run build`);
  return [subpath, entrypoint];
}));
const declarationsBySubpath = new Map([...entrypoints].map(([subpath, entrypoint]) => [subpath, collectDeclarationGraph(subpath, [entrypoint])]));
const scopedFiles = new Set([...declarationsBySubpath.values()].flat());
const missingFiles = collectDeclarationGraph(null, [...entrypoints.values()])
  .filter((file) => !scopedFiles.has(file)).map((file) => toPosix(relative(packageRoot, file)));
assert(missingFiles.length === 0, `API snapshots omit declarations: ${missingFiles.join(", ")}; make each missing declaration reachable from its owning subpath entrypoint or move it to a shared directory outside declared subpath roots`);

for (const [subpath, contract] of Object.entries(gates.packageSurface)) {
  const snapshotPath = resolveInsidePackage(contract.snapshot);
  const snapshot = renderSnapshot(subpath, contract, declarationsBySubpath.get(subpath));
  if (update) {
    mkdirSync(dirname(snapshotPath), { recursive: true });
    writeFileSync(snapshotPath, snapshot);
    console.log(`updated ${contract.snapshot}`);
    continue;
  }

  const label = `packages/platform/${contract.snapshot}`;
  const remedy = "run npm run api:update --workspace=@openlup/platform";
  assert(existsSync(snapshotPath), `missing API snapshot ${label}; ${remedy}`);
  const expected = readFileSync(snapshotPath, "utf8");
  assert(
    expected === snapshot,
    `${label}: ${contract.maturity} package surface drift for ${subpath}; ${remedy}`,
  );
  console.log(`${contract.maturity} package surface ok ${subpath}`);
}


function renderSnapshot(subpath, contract, declarations) {
  const sections = declarations.map((file) => {
    const path = toPosix(relative(packageRoot, file));
    const source = readFileSync(file, "utf8").replace(/^\/\/# sourceMappingURL=.*$/gm, "").split("\n").map(line => line.trimEnd()).join("\n").trimEnd();
    return `## ${path}\n\n\`\`\`ts\n${source}\n\`\`\``;
  });

  return [
    `# ${subpath} API declaration snapshot`,
    "",
    `Maturity: **${contract.maturity}**.`,
    "",
    gates.compatibilityPolicies[contract.compatibilityPolicy],
    "",
    "Generated by `node --experimental-strip-types ./scripts/api-contract.ts --update`. Every change requires explicit review.",
    "",
    ...sections,
    "",
  ].join("\n");
}

function ownerSubpathOf(file) {
  for (const entry of declaredSubpathRoots) {
    if (file === entry.dir || file.startsWith(`${entry.dir}${sep}`)) {
      return entry.subpath;
    }
  }
  return null;
}

function collectDeclarationGraph(subpath, entrypoints) {
  const found = new Set();
  const pending = [...entrypoints];

  while (pending.length > 0) {
    const file = pending.pop();
    if (found.has(file)) continue;
    assert(file.startsWith(`${distRoot}${sep}`), `declaration escaped dist: ${file}`);
    assert(existsSync(file), `missing referenced declaration ${toPosix(relative(packageRoot, file))}`);
    found.add(file);

    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const localReexports = collectLocalReexportedNames(source);

    visit(source, localReexports, ({ specifier, reexport }) => {
      if (!specifier.startsWith(".")) return;
      const target = resolveDeclaration(file, specifier);
      assert(target, `cannot resolve ${specifier} from ${toPosix(relative(packageRoot, file))}`);
      assert(target.startsWith(`${distRoot}${sep}`), `declaration escaped dist: ${target}`);
      // Follow every edge for the full graph and every re-export for each snapshot.
      if (subpath === null || reexport) {
        pending.push(target);
        return;
      }
      const targetOwner = ownerSubpathOf(target);
      // A less mature sibling's snapshot cannot carry the importing subpath's compatibility promise.
      if (targetOwner === null || targetOwner === subpath ||
          maturityRank[gates.packageSurface[targetOwner].maturity] < maturityRank[gates.packageSurface[subpath].maturity]) {
        pending.push(target);
      }
    });
  }

  return [...found].sort((left, right) => left.localeCompare(right));
}

function collectLocalReexportedNames(source) {
  const names = new Set();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        names.add((element.propertyName ?? element.name).text);
      }
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals && ts.isIdentifier(statement.expression)) {
      names.add(statement.expression.text);
    }
  }
  return names;
}

function importReexportsLocalName(node, localReexports) {
  const clause = node.importClause;
  if (!clause || localReexports.size === 0) return false;
  if (clause.name && localReexports.has(clause.name.text)) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return localReexports.has(bindings.name.text);
  return bindings.elements.some((element) => localReexports.has(element.name.text));
}

function visit(node, localReexports, onModuleSpecifier) {
  if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    onModuleSpecifier({ specifier: node.moduleSpecifier.text, reexport: true });
  } else if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    onModuleSpecifier({ specifier: node.moduleSpecifier.text, reexport: importReexportsLocalName(node, localReexports) });
  } else if (ts.isImportTypeNode(node)) {
    const argument = node.argument;
    if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
      onModuleSpecifier({ specifier: argument.literal.text, reexport: false });
    }
  }
  ts.forEachChild(node, (child) => visit(child, localReexports, onModuleSpecifier));
}

function resolveDeclaration(fromFile, specifier) {
  const raw = resolve(dirname(fromFile), specifier);
  const candidates = specifier.endsWith(".js")
    ? [raw.slice(0, -3) + ".d.ts"]
    : [raw, `${raw}.d.ts`, resolve(raw, "index.d.ts")];
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveInsidePackage(path) {
  const absolute = resolve(packageRoot, path);
  assert(
    absolute === packageRoot || absolute.startsWith(`${packageRoot}${sep}`),
    `path escapes package root: ${path}`,
  );
  return absolute;
}

function readJson(path) {
  return JSON.parse(readFileSync(resolveInsidePackage(path), "utf8"));
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
