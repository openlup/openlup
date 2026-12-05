import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { assertPackageSurfaceConfig, compatibilityByMaturity } from "./public-api-config.ts";

const supportedPackages = ["@openlup/core", "@openlup/outbox", "@openlup/platform"] as const;
type SupportedPackage = (typeof supportedPackages)[number];

type SurfaceContract = {
  maturity: "testing" | "experimental" | "stable";
  compatibilityPolicy: string;
  entrypoint: string;
  snapshot: string;
};

type SubpathRoot = {
  subpath: string;
  dir: string;
};

type SpecifierEdge = {
  specifier: string;
  reexport: boolean;
};

const args = process.argv.slice(2);
const packageRoot = resolvePackageRoot(args);
const distRoot = resolve(packageRoot, "dist");
assert(existsSync(join(packageRoot, "package.json")), `missing package.json in ${packageRoot}`);
assert(existsSync(join(packageRoot, "release-gates.json")), `missing release-gates.json in ${packageRoot}`);

const manifest = readJson("package.json");
const gates = readJson("release-gates.json");
assert(
  typeof manifest?.name === "string" && (supportedPackages as readonly string[]).includes(manifest.name),
  `unsupported package ${JSON.stringify(manifest?.name)}; expected one of ${supportedPackages.join(", ")}`,
);
const packageName = manifest.name as SupportedPackage;
const shortName = packageName.slice("@openlup/".length);
const isCore = packageName === "@openlup/core";
const isOutbox = packageName === "@openlup/outbox";
const isPlatform = packageName === "@openlup/platform";

const update = args.includes("--update");
const landing = args.find((arg) => arg.startsWith("--landing="));
const derivedProof = args.includes("--derived-proof");
if (landing && !update) throw new Error("--landing requires --update");
if (derivedProof && (!update || landing)) throw new Error("--derived-proof requires --update without --landing");

validatePackageConfig();

const maturityRank: Record<string, number> = { testing: 0, experimental: 1, stable: 2 };
const packageSurface = gates.packageSurface as Record<string, SurfaceContract>;
const subpathByFile = new Map<string, string>();
const subpathByDir = new Map<string, string>();
const declaredSubpathRoots: SubpathRoot[] = [];

if (!isOutbox) {
  for (const [subpath, contract] of Object.entries(packageSurface)) {
    const entrypoint = resolveInsidePackage(contract.entrypoint);
    const dir = dirname(entrypoint);
    if (isCore && dir === distRoot) {
      assert(!subpathByFile.has(entrypoint), `duplicate declaration entrypoint file ${toPosix(relative(packageRoot, entrypoint))} for ${subpathByFile.get(entrypoint)} and ${subpath}`);
      subpathByFile.set(entrypoint, subpath);
    } else {
      assert(!subpathByDir.has(dir), `duplicate declaration entrypoint directory ${toPosix(relative(packageRoot, dir))} for ${subpathByDir.get(dir)} and ${subpath}; give each subpath its own entrypoint directory`);
      subpathByDir.set(dir, subpath);
      declaredSubpathRoots.push({ subpath, dir });
    }
  }
  declaredSubpathRoots.sort((left, right) => right.dir.length - left.dir.length || left.dir.localeCompare(right.dir));
}

const entrypoints = new Map(Object.entries(packageSurface).map(([subpath, contract]) => {
  const entrypoint = resolveInsidePackage(contract.entrypoint);
  assert(existsSync(entrypoint), `missing declaration entrypoint ${contract.entrypoint}; run npm run build`);
  return [subpath, entrypoint];
}));

const ownerByFile = new Map<string, string>();
if (isOutbox) {
  const sortedSubpaths = [...entrypoints.keys()].sort((left, right) => {
    const rankDiff = maturityRank[packageSurface[right].maturity] - maturityRank[packageSurface[left].maturity];
    return rankDiff !== 0 ? rankDiff : left.localeCompare(right);
  });
  for (const subpath of sortedSubpaths) {
    for (const file of collectReexportedFiles(entrypoints.get(subpath)!)) {
      if (!ownerByFile.has(file)) ownerByFile.set(file, subpath);
    }
  }
}

const declarationsBySubpath = new Map([...entrypoints].map(([subpath, entrypoint]) => [subpath, collectDeclarationGraph(subpath, [entrypoint])]));
const scopedFiles = new Set([...declarationsBySubpath.values()].flat());
const missingFiles = collectDeclarationGraph(null, [...entrypoints.values()])
  .filter((file) => !scopedFiles.has(file)).map((file) => toPosix(relative(packageRoot, file)));
const missingHint = isOutbox
  ? "make each missing declaration reachable from its owning subpath entrypoint"
  : "make each missing declaration reachable from its owning subpath entrypoint or move it to a shared directory outside declared subpath roots";
assert(missingFiles.length === 0, `API snapshots omit declarations: ${missingFiles.join(", ")}; ${missingHint}`);

const reports = Object.entries(packageSurface).map(([subpath, contract]) => {
  const snapshotPath = resolveInsidePackage(contract.snapshot);
  const snapshot = renderSnapshot(subpath, contract, declarationsBySubpath.get(subpath)!);
  const previous = (update ? existsSync(snapshotPath) : lstatSync(snapshotPath, { throwIfNoEntry: false })?.isFile())
    ? readFileSync(snapshotPath, "utf8") : undefined;
  return { subpath, contract, snapshotPath, snapshot, previous };
});

const changed = reports.some(({ snapshot, previous }) => snapshot !== previous);
if (!isPlatform && landing) assertLandingChangelog(landing.slice("--landing=".length), changed);
for (const { subpath, contract, snapshotPath, snapshot, previous } of reports) {
  if (update) {
    mkdirSync(dirname(snapshotPath), { recursive: true });
    writeFileSync(snapshotPath, snapshot);
    console.log(`updated ${contract.snapshot}`);
    continue;
  }

  const label = `packages/${shortName}/${contract.snapshot}`;
  const remedy = `run npm run api:update --workspace=${packageName}`;
  assert(previous !== undefined, `missing API snapshot ${label}; ${remedy}`);
  assert(previous === snapshot, `${label}: ${contract.maturity} package surface drift for ${subpath}; ${remedy}`);
  console.log(`${contract.maturity} package surface ok ${subpath}`);
}

if (!isPlatform && update && !landing && !derivedProof && changed) assertChangelogChanged();

function resolvePackageRoot(argv: string[]): string {
  const index = argv.indexOf("--package");
  if (index !== -1) {
    const dir = argv[index + 1];
    assert(dir && !dir.startsWith("-"), "--package requires a directory path");
    return resolve(process.cwd(), dir);
  }
  const flag = argv.find((arg) => arg.startsWith("--package="));
  if (flag !== undefined) {
    const dir = flag.slice("--package=".length);
    assert(dir.length > 0 && !dir.startsWith("-"), "--package requires a directory path");
    return resolve(process.cwd(), dir);
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function validatePackageConfig(): void {
  if (isCore) {
    assertPackageSurfaceConfig({
      manifest,
      gates,
      packageRoot,
      requireSnapshots: false,
    });
    return;
  }

  const { "./package.json": manifestExport, ...codeExports } = manifest.exports as Record<string, string | Record<string, string>>;
  assert(manifestExport === "./package.json", "the manifest is exported as ./package.json for tooling");
  assert(gates.kind === "rail", isOutbox ? "outbox must remain a rail" : "platform foundation must remain a rail");
  assert(
    JSON.stringify(Object.keys(codeExports).sort()) === JSON.stringify(Object.keys(gates.packageSurface).sort()),
    "every exact export needs a snapshot",
  );
  const conditionOrderError = isOutbox ? "rail export condition order drift" : "platform export condition order drift";
  for (const [subpath, target] of Object.entries(codeExports)) {
    const contract = (gates.packageSurface as Record<string, SurfaceContract>)[subpath];
    assert(JSON.stringify(Object.keys(target)) === JSON.stringify(["types", "import", "default"]), conditionOrderError);
    const typedTarget = target as Record<string, string>;
    assert(
      typedTarget.types === `./${contract.entrypoint}` &&
        typedTarget.import === typedTarget.default &&
        typedTarget.import === typedTarget.types.replace(/\.d\.ts$/, ".js"),
      "declarations and runtime exports differ",
    );
  }

  for (const [subpath, contract] of Object.entries(gates.packageSurface as Record<string, SurfaceContract>)) {
    assert(
      Object.hasOwn(compatibilityByMaturity, contract.maturity),
      `packages/${shortName}/release-gates.json: ${subpath} declares unknown maturity ${JSON.stringify(contract.maturity)}; use one of ${Object.keys(compatibilityByMaturity).join(", ")}`,
    );
    const policy = compatibilityByMaturity[contract.maturity];
    assert(
      contract.compatibilityPolicy === policy,
      `packages/${shortName}/release-gates.json: ${subpath} declares maturity ${contract.maturity} with compatibilityPolicy ${JSON.stringify(contract.compatibilityPolicy)}; set compatibilityPolicy to "${policy}" or change maturity to match`,
    );
  }
}

function renderSnapshot(subpath: string, contract: SurfaceContract, declarations: string[]): string {
  const sections = declarations.map((file) => {
    const path = toPosix(relative(packageRoot, file));
    const rawSource = readFileSync(file, "utf8").replace(/^\/\/# sourceMappingURL=.*$/gm, "");
    const source = isPlatform
      ? rawSource.split("\n").map((line) => line.trimEnd()).join("\n").trimEnd()
      : rawSource.trimEnd();
    return `## ${path}\n\n\`\`\`ts\n${source}\n\`\`\``;
  });

  const generatorBanner = isPlatform
    ? "Generated by `node --experimental-strip-types ./scripts/api-contract.ts --update`. Every change requires explicit review."
    : "Generated by `npm run api:update`. Every change requires explicit review.";

  return [
    `# ${subpath} API declaration snapshot`,
    "",
    `Maturity: **${contract.maturity}**.`,
    "",
    gates.compatibilityPolicies[contract.compatibilityPolicy],
    "",
    generatorBanner,
    "",
    ...sections,
    "",
  ].join("\n");
}

function ownerSubpathOf(file: string): string | null {
  if (isOutbox) return ownerByFile.get(file) ?? null;
  if (isCore) {
    const exact = subpathByFile.get(file);
    if (exact) return exact;
  }
  for (const entry of declaredSubpathRoots) {
    if (file === entry.dir || file.startsWith(`${entry.dir}${sep}`)) {
      return entry.subpath;
    }
  }
  return null;
}

function collectReexportedFiles(entrypoint: string): Set<string> {
  const found = new Set<string>();
  const pending = [entrypoint];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (found.has(file)) continue;
    assert(file.startsWith(`${distRoot}${sep}`), `declaration escaped dist: ${file}`);
    assert(existsSync(file), `missing referenced declaration ${toPosix(relative(packageRoot, file))}`);
    found.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const localReexports = collectLocalReexportedNames(source);
    visit(source, localReexports, ({ specifier, reexport }) => {
      if (!reexport || !specifier.startsWith(".")) return;
      const target = resolveDeclaration(file, specifier);
      assert(target, `cannot resolve ${specifier} from ${toPosix(relative(packageRoot, file))}`);
      assert(target.startsWith(`${distRoot}${sep}`), `declaration escaped dist: ${target}`);
      pending.push(target);
    });
  }
  return found;
}

function collectDeclarationGraph(subpath: string | null, entrypointsList: string[]): string[] {
  const found = new Set<string>();
  const pending = [...entrypointsList];

  while (pending.length > 0) {
    const file = pending.pop()!;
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
          maturityRank[packageSurface[targetOwner].maturity] < maturityRank[packageSurface[subpath].maturity]) {
        pending.push(target);
      }
    });
  }

  return [...found].sort((left, right) => left.localeCompare(right));
}

function collectLocalReexportedNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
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

function importReexportsLocalName(node: ts.ImportDeclaration, localReexports: Set<string>): boolean {
  const clause = node.importClause;
  if (!clause || localReexports.size === 0) return false;
  if (clause.name && localReexports.has(clause.name.text)) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return localReexports.has(bindings.name.text);
  return bindings.elements.some((element) => localReexports.has(element.name.text));
}

function visit(node: ts.Node, localReexports: Set<string>, onModuleSpecifier: (edge: SpecifierEdge) => void): void {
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

function resolveDeclaration(fromFile: string, specifier: string): string | undefined {
  const raw = resolve(dirname(fromFile), specifier);
  const candidates = specifier.endsWith(".js")
    ? [raw.slice(0, -3) + ".d.ts"]
    : [raw, `${raw}.d.ts`, resolve(raw, "index.d.ts")];
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveInsidePackage(path: string): string {
  const absolute = resolve(packageRoot, path);
  assert(
    absolute === packageRoot || absolute.startsWith(`${packageRoot}${sep}`),
    `path escapes package root: ${path}`,
  );
  return absolute;
}

function assertLandingChangelog(context: string, hasChanged: boolean): void {
  const git = (...gitArgs: string[]) => execFileSync("git", ["--no-replace-objects", ...gitArgs], { cwd: packageRoot, encoding: "utf8" });
  const [head, main, ...extra] = context.split(",");
  assert(
    extra.length === 0 && /^[a-f0-9]{40}$/.test(head ?? "") && /^[a-f0-9]{40}$/.test(main ?? "") &&
      git("rev-parse", "HEAD", "MERGE_HEAD").trim() === `${head}\n${main}`,
    "landing API update requires the exact HEAD and MERGE_HEAD",
  );
  const conflicts = git("--literal-pathspecs", "ls-files", "--unmerged", "-z", "--", ...reports.map(({ contract }) => contract.snapshot));
  if (!hasChanged && !conflicts) return;
  const base = git("merge-base", "--all", head, main).trim();
  assert(/^[a-f0-9]{40}$/.test(base), "landing API update requires a single merge base");
  const notes = [":(glob)changes/*.md", "CHANGELOG.md"];
  const firstParentNotes = new Set(
    git("diff", "--relative", "--no-renames", "--diff-filter=AM", "--name-only", "-z", base, head, "--", ...notes)
      .split("\0").filter(Boolean),
  );
  const mergedNotes = git("ls-files", "--stage", "-z", "--", ...notes).split("\0");
  assert(
    mergedNotes.some((row) => /^100(?:644|755) [a-f0-9]+ 0\t/.test(row) && firstParentNotes.has(row.slice(row.indexOf("\t") + 1))),
    `landing: ${packageName} API snapshots changed; add or modify packages/${shortName}/changes/*.md or packages/${shortName}/CHANGELOG.md on the first parent and retain it in the merge`,
  );
}

function assertChangelogChanged(): void {
  const status = execFileSync("git", ["status", "--porcelain=v1", "--", ":(glob)changes/*.md", "CHANGELOG.md"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  assert(
    status.split("\n").some((line) => /[AM?]/.test(line.slice(0, 2))),
    "API snapshots changed; add or modify changes/*.md (or update CHANGELOG.md) before completing npm run api:update",
  );
}

function readJson(path: string) {
  return JSON.parse(readFileSync(resolveInsidePackage(path), "utf8"));
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
