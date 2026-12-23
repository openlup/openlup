// Decides whether the store in front of the command calls the seam a recipe names.
// The store owns the answer: `providerSeams` in its managed ownership.json. Without that record,
// or when the store runs code of its own around the seam, the answer is "unknown", never a failure.
import { promises as fs } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { SOURCE_CODE_EXT } from "./constants.mjs";
import { canonicalizePathWithMissingTail, isContained, statOrNull } from "./fsUtils.mjs";
import { lexSourceForStaticScan } from "./sourceLexer.mjs";

export const SEAM_NOT_CALLED = "OPENLUP_E_RECIPE_SEAM_NOT_CALLED";
export const SEAM_NOT_CALLED_WARNING = "OPENLUP_W_RECIPE_SEAM_NOT_CALLED";
export const SEAM_RENAMED = "OPENLUP_W_RECIPE_SEAM_RENAMED";
export const SEAM_LIMITED = "OPENLUP_W_RECIPE_SEAM_LIMITED";
export const SEAM_UNVERIFIED = "OPENLUP_W_RECIPE_SEAM_UNVERIFIED";
export const SEAM_UNKNOWN = "OPENLUP_W_RECIPE_SEAM_UNKNOWN";

const MOUNT_FILE = "owned/host-mount.ts";
export const SEAM_OTHER_USE = `To use a recipe whose seam is not called, call it from your own storeOperations or storeJobs in ${MOUNT_FILE}, or from a host that you compose from the @openlup/* packages.`;
const MOUNT_EXPORT = "providerBindings";
const TEST_FILE = /(?:^|[\\/])tests?[\\/]|\.(?:test|spec|proof)\.[cm]?[jt]sx?$/u;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build"]);
const STATEMENT_STARTS = new Set(["import", "export", "const", "let", "var", "function", "async", "class", "interface", "type", "enum"]);

const withoutExt = (path) => path.replace(SOURCE_CODE_EXT, "");
const isText = (value) => typeof value === "string" && value.length > 0;
const isPunct = (token, ...values) => token?.kind === "punct" && values.includes(token.value);
const isIdent = (token, ...values) => token?.kind === "ident" && (values.length === 0 || values.includes(token.value));
const depthStep = (token) => (isPunct(token, "{", "(", "[", "${") ? 1 : isPunct(token, "}", ")", "]") ? -1 : 0);
/** An entry that cannot be read, or that vanished during the scan, counts as absent. */
const orNull = (read) => read.catch(() => null);

async function readTokens(path) {
  if (!(await orNull(fs.lstat(path)))?.isFile()) return null;
  const source = await orNull(fs.readFile(path, "utf8"));
  return source === null ? null : lexSourceForStaticScan(source).tokens;
}

function validRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isText(value.host) &&
    Array.isArray(value.called) &&
    value.called.every((seam) => isText(seam?.symbol) && isText(seam.file) && isText(seam.host)) &&
    Array.isArray(value.refused) &&
    value.refused.every((seam) => isText(seam?.symbol) && isText(seam.file) && isText(seam.binding) && isText(seam.code))
  );
}

/** Finds the store record in `startDir` or a parent inside `cwd`. */
export async function readStoreSeams(startDir, cwd) {
  const stop = await fs.realpath(cwd);
  const start = await canonicalizePathWithMissingTail(resolve(cwd, startDir));
  let dir = start;
  if (dir !== stop && !isContained(stop, dir)) dir = stop;
  for (;;) {
    const path = join(dir, "ownership.json");
    if ((await statOrNull(path))?.isFile()) {
      let inventory;
      try {
        inventory = JSON.parse(await fs.readFile(path, "utf8"));
      } catch {
        return { record: null, reason: `${path} is not readable JSON.` };
      }
      const managed = Array.isArray(inventory?.managed) ? inventory.managed : [];
      if (managed.includes("ownership.json") && managed.includes("lifecycle.mjs")) {
        if (inventory.providerSeams === undefined) {
          return { record: null, reason: "This store's ownership.json has no providerSeams record. Starters older than this check do not write one." };
        }
        if (!validRecord(inventory.providerSeams)) {
          return { record: null, reason: `The providerSeams record in ${path} is malformed.` };
        }
        return { record: inventory.providerSeams, root: dir, managed: new Set(managed) };
      }
    }
    if (dir === stop) break;
    dir = dirname(dir);
  }
  return { record: null, reason: `No starter ownership.json was found from ${start}, so this may be a custom host.` };
}

/** First index from `from` that `stops` accepts outside nested brackets, or the end of the enclosing block. */
function endIndex(tokens, from, stops = () => false) {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    if (depth === 0 && stops(tokens[i], tokens[i - 1])) return i;
    depth += depthStep(tokens[i]);
    if (depth < 0) return i;
  }
  return tokens.length;
}

/** End index of the statement whose first name or keyword is just before `from`. */
const statementEnd = (tokens, from) =>
  endIndex(tokens, from, (token, previous) => {
    if (isPunct(token, ";")) return true;
    const afterBlock = isPunct(previous, "}") && token.kind !== "punct";
    return token.lineBreakBefore && (afterBlock || (isIdent(token) && STATEMENT_STARTS.has(token.value)));
  });

/** Top-level functions and variables by name, each with the token range that starts at its name. */
function topLevelDeclarations(tokens) {
  const found = new Map();
  let depth = 0;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (depth === 0 && isIdent(tokens[i], "function", "const", "let", "var") && isIdent(tokens[i + 1])) {
      found.set(tokens[i + 1].value, [i + 1, statementEnd(tokens, i + 2)]);
    }
    depth += depthStep(tokens[i]);
  }
  return found;
}

/** Names that a token range declares itself: variables, destructured names and parameters. */
function localNames(tokens, [from, to]) {
  const names = new Set();
  for (let i = from; i < to; i += 1) {
    if (isIdent(tokens[i]) && isPunct(tokens[i + 1], "=>")) names.add(tokens[i].value);
    const parameters =
      isPunct(tokens[i], "(") && (isIdent(tokens[i - 2], "function") || isPunct(tokens[endIndex(tokens, i + 1) + 1], "=>"));
    if (!parameters && !isIdent(tokens[i], "const", "let", "var")) continue;
    const isPattern = isPunct(tokens[i + 1], "{", "[");
    const end = parameters ? endIndex(tokens, i + 1) : isPattern ? endIndex(tokens, i + 2) : i + 2;
    // Skip default values and type annotations: they can use the recipe, but declare nothing.
    let depth = 0;
    let skipFrom = null;
    for (let j = i + 1; j < end; j += 1) {
      depth += depthStep(tokens[j]);
      if (skipFrom !== null && (depth < skipFrom || (depth === skipFrom && isPunct(tokens[j], ",")))) skipFrom = null;
      if (skipFrom !== null) continue;
      if (isPunct(tokens[j], "=") || (depth === 0 && isPunct(tokens[j], ":"))) skipFrom = depth;
      else if (isIdent(tokens[j]) && (depth === 0 || !isPunct(tokens[j + 1], ":"))) names.add(tokens[j].value);
    }
  }
  return names;
}

/** The value of `key: value` or shorthand `key` inside a token range. */
function propertyRange(tokens, [from, to], key) {
  for (let i = from; i < to; i += 1) {
    if (!isIdent(tokens[i], key) || !isPunct(tokens[i - 1], "{", ",")) continue;
    if (isPunct(tokens[i + 1], ",", "}")) return [i, i + 1];
    if (isPunct(tokens[i + 1], ":")) return [i + 2, endIndex(tokens, i + 2, (token) => isPunct(token, ","))];
  }
  return null;
}

/**
 * A test for use of the recipe in a token range of one file. Names imported from the recipe and
 * top-level variables built from it carry the recipe, unless the range declares the name itself.
 */
function recipeUse(tokens, declarations, isRecipeSpecifier) {
  const names = new Set();
  const imports = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind !== "string" || tokens[i - 1]?.value !== "from" || !isRecipeSpecifier(tokens[i].value)) continue;
    let start = i - 1;
    while (start > 0 && !isIdent(tokens[start], "import", "export")) start -= 1;
    // A re-export hands the recipe to other code, so its specifier counts as use.
    if (tokens[start].value !== "import") continue;
    imports.push([start, i]);
    for (const token of tokens.slice(start + 1, i - 1)) {
      if (isIdent(token) && token.value !== "type" && token.value !== "as") names.add(token.value);
    }
  }
  const usedIn = (range, hidden = localNames(tokens, range)) =>
    tokens.slice(range[0], range[1]).some((token, offset) => {
      const i = range[0] + offset;
      if (imports.some(([start, end]) => i >= start && i <= end)) return false;
      if (token.kind === "string") return isRecipeSpecifier(token.value);
      const isKey = isPunct(tokens[i + 1], ":") && !isPunct(tokens[i - 1], "?");
      return isIdent(token) && names.has(token.value) && !hidden.has(token.value) && !isPunct(tokens[i - 1], ".", "?.") && !isKey;
    });
  // A constant built from the recipe carries it: `const adapter = createRecipeAdapter(...)`.
  for (const [name, [start, end]] of declarations) {
    if (!isIdent(tokens[start - 1], "function") && usedIn([start + 1, end])) names.add(name);
  }
  return usedIn;
}

/** The first source file outside owned/ that imports `target`. Managed files count only when asked. */
async function importedOutsideOwned(store, target, includeManaged, dir = store.root) {
  const wanted = withoutExt(target);
  for (const entry of (await orNull(fs.readdir(dir, { withFileTypes: true }))) ?? []) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name) || path === join(store.root, "owned") || path === target) continue;
      const found = await importedOutsideOwned(store, target, includeManaged, path);
      if (found) return found;
      continue;
    }
    const shown = relative(store.root, path).replaceAll("\\", "/");
    if (!entry.isFile() || !SOURCE_CODE_EXT.test(entry.name) || TEST_FILE.test(shown)) continue;
    if (!includeManaged && store.managed.has(shown)) continue;
    const source = await orNull(fs.readFile(path, "utf8"));
    if (!source?.includes(basename(wanted))) continue;
    const { tokens } = lexSourceForStaticScan(source);
    const hit = tokens.some((token) => {
      if (token.kind !== "string" || !/^\.\.?\//u.test(token.value)) return false;
      return isContained(wanted, withoutExt(resolve(dirname(path), token.value)));
    });
    if (hit) return shown;
  }
  return null;
}

function hostStillRefuses(tokens, seam) {
  const call = tokens.findIndex((token, i) => token.value === "refuseUnusedProviderSeams" && isPunct(tokens[i + 1], "("));
  return call !== -1 && tokens.slice(call, statementEnd(tokens, call + 1)).some((token) => isIdent(token, seam.binding));
}

/**
 * True when the host calls the factory, or reads it from the loaded module to pass it on.
 * An import, a type, a string or a bare `if (module.factory)` test is not a call.
 */
function hostStillCalls(tokens, name) {
  return tokens.some((token, i) => {
    if (!isIdent(token, name)) return false;
    let start = i;
    while (isPunct(tokens[start - 1], ".", "?.")) start -= 2;
    const before = tokens[start - 1];
    const isMember = start !== i;
    if (isIdent(before, "typeof") || (isMember && isIdent(tokens[start - 3], "import"))) return false;
    // `name(` after these tokens is a declaration: a function, or a method in a type.
    if (!isMember && (isPunct(before, "{", "}", ";") || (isIdent(before) && !isIdent(before, "return", "await")))) return false;
    const next = tokens[i + 1];
    return isPunct(next, "(", "<", "?.") || (isMember && isPunct(next, ":", ",", ";"));
  });
}

function findSeam(record, wiring) {
  const all = [
    ...record.called.map((seam) => ({ ...seam, called: true })),
    ...record.refused.map((seam) => ({ ...seam, called: false })),
  ];
  const exact = all.find((seam) => seam.symbol === wiring.starterMountSymbol);
  if (exact) return { seam: exact };
  // starterFile keeps the full starter's path in a layout that merges owned files.
  const sameFile = all.filter((seam) => (seam.starterFile ?? seam.file) === wiring.starterSeam);
  if (sameFile.length > 1) return { ambiguous: true };
  return sameFile.length === 1 ? { seam: sameFile[0], renamed: true } : {};
}

const at = (file, symbol) => `${file}#${symbol}`;

/** The shared verdict for one recipe: called, not-called or unknown. Null when it names no seam. */
export async function resolveSeamSupport(store, wiring, recipeId) {
  if (!wiring) return null;
  const declared = at(wiring.starterSeam, wiring.starterMountSymbol);
  const unknown = (reason) => ({
    status: "unknown",
    code: SEAM_UNKNOWN,
    declared,
    message: `Cannot tell whether this store calls ${declared} for "${recipeId}": ${reason} Check that your host calls the seam before you connect the recipe.`,
  });
  if (!store.record) return unknown(store.reason);

  const { seam, renamed, ambiguous } = findSeam(store.record, wiring);
  if (ambiguous) return unknown(`${wiring.starterSeam} holds more than one seam and none is named ${wiring.starterMountSymbol}.`);
  const host = seam?.called ? seam.host : store.record.host;
  const hostTokens = await readTokens(join(store.root, host));
  if (!hostTokens || (seam && !(seam.called ? hostStillCalls(hostTokens, seam.symbol) : hostStillRefuses(hostTokens, seam)))) {
    return unknown(`${host} differs from the starter host that the providerSeams record describes.`);
  }
  if (seam?.called) {
    const working = { file: seam.file, symbol: seam.symbol };
    const base = { status: "called", declared, seam: working };
    if (renamed) {
      return {
        ...base,
        code: SEAM_RENAMED,
        message: `Recipe "${recipeId}" names ${declared}. This store's seam is ${at(seam.file, seam.symbol)}. Connect the recipe there.`,
      };
    }
    return seam.limit
      ? { ...base, code: SEAM_LIMITED, limit: seam.limit, message: `${at(seam.file, seam.symbol)} is limited: ${seam.limit}` }
      : { ...base, code: null, message: null };
  }

  const seamFile = seam?.file ?? wiring.starterSeam;
  const loader = await importedOutsideOwned(store, join(store.root, seamFile), !seam);
  if (loader) return unknown(`${loader} imports ${seamFile}, and the providerSeams record does not cover that use.`);

  const cause = seam
    ? `The starter host refuses to start with a provider on ${at(seam.file, seam.symbol)} (${seam.code}).`
    : `The starter host has no seam ${declared} and never loads that file.`;
  const alternative = seam?.instead ?? null;
  return {
    status: "not-called",
    code: SEAM_NOT_CALLED_WARNING,
    declared,
    seam: null,
    seamFile,
    refused: seam ? { symbol: seam.symbol, binding: seam.binding, code: seam.code } : null,
    alternative,
    otherUse: SEAM_OTHER_USE,
    message:
      `This store does not call the seam for "${recipeId}". ${cause} ` +
      (alternative
        ? `Working seam: ${at(alternative.file, alternative.symbol)}. ${alternative.note}`
        : "This store has no other seam for it."),
  };
}

/** For a seam that is not called: the store's own files that use the recipe instead, or null. */
export async function ownRecipeUse(store, support, lexedSeams, importsRecipe, recipeDirAbs) {
  const seamPath = join(store.root, support.seamFile);
  const mountPath = join(store.root, MOUNT_FILE);
  const files = lexedSeams.filter((file) => !TEST_FILE.test(relative(store.root, file.absPath)));
  const importers = files.filter((file) => importsRecipe(file));
  const inspect = (file) => {
    const declarations = topLevelDeclarations(file.tokens);
    return { declarations, usedIn: recipeUse(file.tokens, declarations, (specifier) => importsRecipe({ ...file, specifiers: [specifier] })) };
  };

  if (support.refused) {
    for (const file of importers) {
      const { declarations, usedIn } = inspect(file);
      const factory = file.absPath === seamPath && declarations.get(support.refused.symbol);
      if (factory && usedIn(factory)) return null;
      const bindings = file.absPath === mountPath && declarations.get(MOUNT_EXPORT);
      const binding = bindings && propertyRange(file.tokens, bindings, support.refused.binding);
      if (binding && usedIn(binding)) return null;
    }
  }
  const importsSeamFile = (file) =>
    [...file.specifiers].some(
      (specifier) => /^\.\.?\//u.test(specifier) && withoutExt(resolve(dirname(file.absPath), specifier)) === withoutExt(seamPath),
    );
  const used = importers.filter((file) => {
    if (file.absPath !== seamPath) return true;
    // A dead seam file counts once other owned code loads it. A refused one counts when it uses the recipe elsewhere.
    return support.refused ? inspect(file).usedIn([0, file.tokens.length], new Set()) : files.some((other) => other !== file && importsSeamFile(other));
  });
  if (used.length > 0) return used.map((file) => file.relDisplay);
  const outside = await importedOutsideOwned(store, recipeDirAbs, true);
  return outside ? [outside] : null;
}
