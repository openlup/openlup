// Recipe-contract static isolation scanner (imports, ambient env, ambient fetch).
import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AMBIENT_ENV_DOT_PATTERN,
  AMBIENT_FETCH_PATTERN,
  CONTRACT_IMPORT_PATTERN,
  ENV_KEY,
  PROC_IDENT,
  SOURCE_CODE_EXT,
} from "./constants.mjs";
import { isContained } from "./fsUtils.mjs";
import { lexSourceForStaticScan } from "./sourceLexer.mjs";

const ALLOWED_SERVER_NODE_BUILTINS = new Set([
  "node:crypto",
  "node:buffer",
  "node:url",
  "node:util",
]);

export function extractModuleSpecifiers(tokens) {
  const specifiers = new Set();
  let hasDynamicNonLiteralImport = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const isMemberAccess = prev && prev.kind === "punct" && (prev.value === "." || prev.value === "?.");
    const isStatementStart =
      !prev ||
      (prev.kind === "punct" && (prev.value === ";" || prev.value === "{" || prev.value === "}")) ||
      (tok.lineBreakBefore && !isMemberAccess);

    // Static import declaration
    if (isStatementStart && tok.kind === "ident" && tok.value === "import") {
      const next = tokens[i + 1];
      if (next && !(next.kind === "punct" && (next.value === "(" || next.value === "."))) {
        if (next.kind === "string") {
          specifiers.add(next.value);
          i += 1;
          continue;
        }
        let j = i + 1;
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.kind === "punct" && cur.value === ";") break;
          if (cur.kind === "ident" && cur.value === "from" && tokens[j + 1]?.kind === "string") {
            specifiers.add(tokens[j + 1].value);
            i = j + 1;
            break;
          }
          j += 1;
        }
        continue;
      }
    }

    // Static re-export declaration: `export [type] * [as id] from "spec"` or `export [type] { ... } from "spec"`
    if (isStatementStart && tok.kind === "ident" && tok.value === "export") {
      let j = i + 1;
      if (tokens[j]?.kind === "ident" && tokens[j].value === "type") j += 1;
      if (tokens[j]?.kind === "punct" && tokens[j].value === "*") {
        j += 1;
        if (tokens[j]?.kind === "ident" && tokens[j].value === "as") j += 2;
        if (tokens[j]?.kind === "ident" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
          specifiers.add(tokens[j + 1].value);
          i = j + 1;
        }
        continue;
      }
      if (tokens[j]?.kind === "punct" && tokens[j].value === "{") {
        let depth = 0;
        while (j < tokens.length) {
          if (tokens[j].kind === "punct" && tokens[j].value === "{") depth += 1;
          else if (tokens[j].kind === "punct" && tokens[j].value === "}") {
            depth -= 1;
            if (depth === 0) {
              j += 1;
              break;
            }
          }
          j += 1;
        }
        if (tokens[j]?.kind === "ident" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
          specifiers.add(tokens[j + 1].value);
          i = j + 1;
        }
        continue;
      }
    }

    // Dynamic import(...) or require(...)
    if (
      !isMemberAccess &&
      tok.kind === "ident" &&
      (tok.value === "import" || tok.value === "require") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "("
    ) {
      const arg = tokens[i + 2];
      const afterArg = tokens[i + 3];
      const isSimpleLiteralArg =
        arg &&
        (arg.kind === "string" || arg.kind === "template") &&
        afterArg?.kind === "punct" &&
        (afterArg.value === ")" || afterArg.value === ",");
      if (isSimpleLiteralArg) {
        specifiers.add(arg.value);
      } else if (arg && !(arg.kind === "punct" && arg.value === ")")) {
        hasDynamicNonLiteralImport = true;
      }
    }
  }

  return { specifiers, hasDynamicNonLiteralImport };
}

function hasAmbientBracketAccess(tokens) {
  let hasEnvBracket = false;
  let hasFetchBracket = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.kind === "punct" && (prev.value === "." || prev.value === "?.")) continue;

    // Match process["env"], Deno?.["env"], Bun["env"], or import.meta?.["env"]
    let afterBase = -1;
    if (tok.kind === "ident" && (tok.value === PROC_IDENT || tok.value === "Deno" || tok.value === "Bun")) {
      afterBase = i + 1;
    } else if (
      tok.kind === "ident" &&
      tok.value === "import" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2].value === "meta"
    ) {
      afterBase = i + 3;
    }
    if (afterBase !== -1) {
      let j = afterBase;
      if (tokens[j]?.kind === "punct" && tokens[j].value === "?.") j += 1;
      if (
        tokens[j]?.kind === "punct" &&
        tokens[j].value === "[" &&
        (tokens[j + 1]?.kind === "string" || tokens[j + 1]?.kind === "template") &&
        tokens[j + 1].value === ENV_KEY &&
        tokens[j + 2]?.kind === "punct" &&
        tokens[j + 2].value === "]"
      ) {
        hasEnvBracket = true;
      }
    }

    // Match globalThis["fetch"](...), window?.["fetch"]?.(...), self["fetch"](...)
    if (tok.kind === "ident" && (tok.value === "globalThis" || tok.value === "window" || tok.value === "self")) {
      let j = i + 1;
      if (tokens[j]?.kind === "punct" && tokens[j].value === "?.") j += 1;
      if (
        tokens[j]?.kind === "punct" &&
        tokens[j].value === "[" &&
        (tokens[j + 1]?.kind === "string" || tokens[j + 1]?.kind === "template") &&
        tokens[j + 1].value === "fetch" &&
        tokens[j + 2]?.kind === "punct" &&
        tokens[j + 2].value === "]"
      ) {
        let k = j + 3;
        if (tokens[k]?.kind === "punct" && tokens[k].value === "?.") k += 1;
        if (tokens[k]?.kind === "punct" && tokens[k].value === "(") {
          hasFetchBracket = true;
        }
      }
    }
  }

  return { hasEnvBracket, hasFetchBracket };
}

export async function runStaticIsolationScan(recipeDir, allFiles) {
  const violations = [];
  // Scan ALL runtime source files outside tests/ (including any helper outside server/ and browser/).
  const runtimeFiles = allFiles.filter((rel) => !rel.startsWith("tests/") && SOURCE_CODE_EXT.test(rel));

  for (const rel of runtimeFiles) {
    const isBrowser = rel.startsWith("browser/");
    const absFile = join(recipeDir, ...rel.split("/"));
    const raw = await fs.readFile(absFile, "utf8");
    const { tokens, codeWithMaskedLiterals } = lexSourceForStaticScan(raw);
    const { hasEnvBracket, hasFetchBracket } = hasAmbientBracketAccess(tokens);

    if (AMBIENT_ENV_DOT_PATTERN.test(codeWithMaskedLiterals) || hasEnvBracket) {
      violations.push(`${rel}: ambient runtime environment read is forbidden by the provider recipe contract.`);
    }
    if (AMBIENT_FETCH_PATTERN.test(codeWithMaskedLiterals) || hasFetchBracket) {
      violations.push(`${rel}: ambient global fetch() call is forbidden by the provider recipe contract (inject fetchImpl).`);
    }

    const { specifiers, hasDynamicNonLiteralImport } = extractModuleSpecifiers(tokens);
    if (hasDynamicNonLiteralImport) {
      violations.push(`${rel}: non-literal dynamic import()/require() is forbidden by recipe-contract static isolation.`);
    }

    for (const spec of specifiers) {
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const resolved = resolve(dirname(absFile), spec);
        if (!isContained(recipeDir, resolved)) {
          violations.push(`${rel}: relative import "${spec}" escapes recipe directory (recipe-contract isolation violation).`);
          continue;
        }
        if (isBrowser && isContained(join(recipeDir, "server"), resolved)) {
          violations.push(`${rel}: browser/ file must never import from server/ ("${spec}").`);
        }
        continue;
      }
      if (CONTRACT_IMPORT_PATTERN.test(spec)) {
        continue;
      }
      if (spec.startsWith("node:")) {
        if (isBrowser) {
          violations.push(`${rel}: browser/ file must never import Node built-in "${spec}".`);
        } else if (!ALLOWED_SERVER_NODE_BUILTINS.has(spec)) {
          violations.push(
            `${rel}: disallowed Node built-in "${spec}" (only node:crypto, node:buffer, node:url, and node:util are permitted in recipe server/ code).`,
          );
        }
        continue;
      }
      violations.push(
        `${rel}: disallowed external/SDK import "${spec}" (only public @openlup/*, allowed node:* built-ins in server/, and local relative imports are permitted).`,
      );
    }
  }

  return {
    passed: violations.length === 0,
    filesScanned: runtimeFiles.length,
    violations,
  };
}
