// Static @openlup/* import extraction and application tree scanning.
// Kernel exports never import this file.
import { lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { readSortedEntries } from "../agent-context-cli/packages.js";
import { parseNamedClause, tokenizeSource } from "./importLexer.js";
import {
  asciiCompare,
  sortedUnique,
  type DeepImportViolation,
  type ImportKind,
  type ScanImportsResult,
  type ScannedImport,
  type WildcardReexport,
} from "./types.js";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", ".next", "build", "coverage", ".turbo", ".cache"]);
const MAX_SOURCE_BYTES = 512_000;
const FORBIDDEN_DEEP_IMPORT_PATTERN = /^@openlup\/[a-z0-9][a-z0-9-]*\/(?:src|dist)(?:\/|$)/u;
const OPENLUP_SPECIFIER_PATTERN = /^@openlup\/[a-z0-9][a-z0-9-]*(?:\/.*)?$/u;

export function extractImportsFromSource(file: string, source: string): {
  imports: ScannedImport[];
  wildcardReexports: WildcardReexport[];
  deepImports: DeepImportViolation[];
} {
  const tokens = tokenizeSource(source);
  const imports: ScannedImport[] = [];
  const wildcardReexports: WildcardReexport[] = [];
  const deepImports: DeepImportViolation[] = [];

  const recordSpecifier = (line: number, specifier: string, kind: ImportKind, symbols: string[]): void => {
    if (!OPENLUP_SPECIFIER_PATTERN.test(specifier)) return;
    if (FORBIDDEN_DEEP_IMPORT_PATTERN.test(specifier)) {
      deepImports.push({ file, line, specifier });
    }
    if (kind === "reexport-wildcard") {
      wildcardReexports.push({ file, line, subpath: specifier });
    }
    imports.push({ file, line, subpath: specifier, kind, symbols: sortedUnique(symbols) });
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const isMemberAccess = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
    const isStatementStart =
      !prev ||
      (prev.kind === "punct" && (prev.value === ";" || prev.value === "{" || prev.value === "}")) ||
      (tok.lineBreakBefore && !isMemberAccess);

    // Dynamic import expression
    if (tok.kind === "ident" && tok.value === "import" && !isMemberAccess && tokens[i + 1]?.kind === "punct" && tokens[i + 1]?.value === "(") {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg && (arg.kind === "string" || arg.kind === "template") && close?.kind === "punct" && (close.value === ")" || close.value === ",")) {
        recordSpecifier(tok.line, arg.value, "dynamic", []);
        i += 2;
      }
      continue;
    }

    // CommonJS require("...")
    if (tok.kind === "ident" && tok.value === "require" && !isMemberAccess && tokens[i + 1]?.kind === "punct" && tokens[i + 1]?.value === "(") {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg && (arg.kind === "string" || arg.kind === "template") && close?.kind === "punct" && close.value === ")") {
        recordSpecifier(tok.line, arg.value, "require", []);
        i += 2;
      }
      continue;
    }

    // Static `import ...`
    if (isStatementStart && tok.kind === "ident" && tok.value === "import") {
      const next = tokens[i + 1];
      const validContinuation =
        next !== undefined &&
        (next.kind === "string" ||
          next.kind === "ident" ||
          (next.kind === "punct" && (next.value === "{" || next.value === "*")));
      if (!validContinuation) continue;
      // Side-effect import statement
      if (next.kind === "string") {
        recordSpecifier(tok.line, next.value, "side-effect", []);
        i += 1;
        continue;
      }
      let cursor = i + 1;
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "type") {
        const afterType = tokens[cursor + 1];
        if (afterType && !(afterType.kind === "ident" && afterType.value === "from")) {
          cursor++;
        }
      }
      let kind: ImportKind = "default";
      let symbols: string[] = [];
      let foundFrom = false;
      while (cursor < tokens.length) {
        const cur = tokens[cursor]!;
        if (cur.kind === "punct" && (cur.value === ";" || cur.value === "}" || cur.value === ":" || cur.value === "=")) break;
        if (cur.kind === "punct" && cur.value === "{") {
          const parsed = parseNamedClause(tokens, cursor);
          symbols = parsed.symbols;
          kind = "named";
          cursor = parsed.closeBraceIndex + 1;
          continue;
        }
        if (cur.kind === "punct" && cur.value === "*") {
          kind = "namespace";
          cursor++;
          continue;
        }
        if (cur.kind === "ident" && cur.value === "from" && tokens[cursor + 1]?.kind === "string") {
          recordSpecifier(tok.line, tokens[cursor + 1]!.value, kind, symbols);
          i = cursor + 1;
          foundFrom = true;
          break;
        }
        cursor++;
      }
      if (!foundFrom) continue;
      continue;
    }

    // Static re-exports (named, wildcard, and namespace re-export clauses)
    if (isStatementStart && tok.kind === "ident" && tok.value === "export") {
      let cursor = i + 1;
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "type") {
        const afterType = tokens[cursor + 1];
        if (afterType && (afterType.kind === "punct" && (afterType.value === "{" || afterType.value === "*"))) {
          cursor++;
        }
      }
      const clause = tokens[cursor];
      if (!clause) continue;
      if (clause.kind === "punct" && clause.value === "*") {
        const afterStar = tokens[cursor + 1];
        if (afterStar?.kind === "ident" && afterStar.value === "from" && tokens[cursor + 2]?.kind === "string") {
          recordSpecifier(tok.line, tokens[cursor + 2]!.value, "reexport-wildcard", []);
          i = cursor + 2;
        } else if (
          afterStar?.kind === "ident" &&
          afterStar.value === "as" &&
          tokens[cursor + 2]?.kind === "ident" &&
          tokens[cursor + 3]?.kind === "ident" &&
          tokens[cursor + 3]?.value === "from" &&
          tokens[cursor + 4]?.kind === "string"
        ) {
          recordSpecifier(tok.line, tokens[cursor + 4]!.value, "reexport-namespace", []);
          i = cursor + 4;
        }
        continue;
      }
      if (clause.kind === "punct" && clause.value === "{") {
        const parsed = parseNamedClause(tokens, cursor);
        const afterBrace = tokens[parsed.closeBraceIndex + 1];
        if (afterBrace?.kind === "ident" && afterBrace.value === "from" && tokens[parsed.closeBraceIndex + 2]?.kind === "string") {
          recordSpecifier(tok.line, tokens[parsed.closeBraceIndex + 2]!.value, "reexport-named", parsed.symbols);
          i = parsed.closeBraceIndex + 2;
        }
      }
    }
  }

  return { imports, wildcardReexports, deepImports };
}

export function scanApplicationImports(root: string): ScanImportsResult {
  const resolvedRoot = resolve(root);
  const imports: ScannedImport[] = [];
  const wildcardReexports: WildcardReexport[] = [];
  const deepImports: DeepImportViolation[] = [];
  let scannedFiles = 0;

  const pending = [resolvedRoot];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const subdirs: string[] = [];
    for (const entry of readSortedEntries(directory)) {
      if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const fullPath = join(directory, entry.name);
      const state = lstatSync(fullPath);
      if (state.isSymbolicLink()) continue;
      if (state.isDirectory()) {
        subdirs.push(fullPath);
        continue;
      }
      if (!state.isFile()) continue;
      const dot = entry.name.lastIndexOf(".");
      if (dot < 0 || !SOURCE_EXTENSIONS.has(entry.name.slice(dot))) continue;
      if (state.size > MAX_SOURCE_BYTES) continue;
      scannedFiles++;
      const relFile = relative(resolvedRoot, fullPath).split(sep).join("/");
      const content = readFileSync(fullPath, "utf8");
      if (!content.includes("@openlup/")) continue;
      const extracted = extractImportsFromSource(relFile, content);
      imports.push(...extracted.imports);
      wildcardReexports.push(...extracted.wildcardReexports);
      deepImports.push(...extracted.deepImports);
    }
    for (let idx = subdirs.length - 1; idx >= 0; idx--) pending.push(subdirs[idx]!);
  }

  const compareLocation = <T extends { file: string; line: number }>(a: T, b: T, keyA: string, keyB: string) =>
    asciiCompare(a.file, b.file) || a.line - b.line || asciiCompare(keyA, keyB);

  imports.sort((a, b) => compareLocation(a, b, `${a.subpath}:${a.kind}`, `${b.subpath}:${b.kind}`));
  wildcardReexports.sort((a, b) => compareLocation(a, b, a.subpath, b.subpath));
  deepImports.sort((a, b) => compareLocation(a, b, a.specifier, b.specifier));

  return { scannedFiles, imports, wildcardReexports, deepImports };
}
