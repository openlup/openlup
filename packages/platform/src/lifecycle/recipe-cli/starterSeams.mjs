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

function validRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isText(value.host) &&
    Array.isArray(value.called) &&
    value.called.every((seam) => isText(seam?.symbol) && isText(seam.file)) &&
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

/** End index of the top-level statement that starts at or contains `from`. */
function statementEnd(tokens, from) {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (i > from && depth === 0 && token.lineBreakBefore && token.kind === "ident" && STATEMENT_STARTS.has(token.value)) return i;
    if (isPunct(token, "{", "(", "[", "${")) depth += 1;
    if (isPunct(token, "}", ")", "]")) depth -= 1;
  }
  return tokens.length;
}

function declaration(tokens, name) {
  const start = tokens.findIndex(
    (token, i) => token.kind === "ident" && token.value === name && tokens[i - 1]?.kind === "ident" &&
      ["function", "const", "let", "var"].includes(tokens[i - 1].value),
  );
  return start === -1 ? null : [start, statementEnd(tokens, start)];
}

/** The value of `key: value` or shorthand `key` inside a token range. */
function propertyRange(tokens, [from, to], key) {
  for (let i = from; i < to; i += 1) {
    if (tokens[i].kind !== "ident" || tokens[i].value !== key || !isPunct(tokens[i - 1], "{", ",")) continue;
    if (isPunct(tokens[i + 1], ",", "}")) return [i, i + 1];
    if (!isPunct(tokens[i + 1], ":")) continue;
    let depth = 0;
    let end = i + 2;
    for (; end < to; end += 1) {
      if (depth === 0 && isPunct(tokens[end], ",", "}")) break;
      if (isPunct(tokens[end], "{", "(", "[", "${")) depth += 1;
      if (isPunct(tokens[end], "}", ")", "]")) depth -= 1;
    }
    return [i + 2, end];
  }
  return null;
}

/** Local names that hold the recipe in one file, and a test for their use in a token range. */
function recipeUse(tokens, isRecipeSpecifier) {
  const names = new Set();
  const imports = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind !== "string" || tokens[i - 1]?.value !== "from" || !isRecipeSpecifier(tokens[i].value)) continue;
    let start = i - 1;
    while (start > 0 && !(tokens[start].kind === "ident" && ["import", "export"].includes(tokens[start].value))) start -= 1;
    imports.push([start, i]);
    if (tokens[start].value !== "import") continue;
    for (const token of tokens.slice(start + 1, i - 1)) {
      if (token.kind === "ident" && token.value !== "type" && token.value !== "as") names.add(token.value);
    }
  }
  const usedIn = (range) =>
    range !== null &&
    tokens.slice(range[0], range[1]).some((token, offset) => {
      const i = range[0] + offset;
      if (imports.some(([start, end]) => i >= start && i <= end)) return false;
      if (token.kind === "string") return isRecipeSpecifier(token.value);
      return token.kind === "ident" && names.has(token.value) && !isPunct(tokens[i - 1], ".", "?.") && !isPunct(tokens[i + 1], ":");
    });
  // A constant built from the recipe carries it: `const adapter = createRecipeAdapter(...)`.
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i].kind !== "ident" || !["const", "let"].includes(tokens[i].value) || tokens[i + 1].kind !== "ident") continue;
    if (tokens[i + 1].value !== MOUNT_EXPORT && usedIn([i + 2, statementEnd(tokens, i + 2)])) names.add(tokens[i + 1].value);
  }
  return usedIn;
}

/** The first source file outside owned/ that imports `target`. Managed files count only when asked. */
async function importedOutsideOwned(store, target, includeManaged, dir = store.root) {
  const wanted = withoutExt(target);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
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
    const source = await fs.readFile(path, "utf8");
    if (!source.includes(basename(wanted))) continue;
    const { tokens } = lexSourceForStaticScan(source);
    const hit = tokens.some((token) => {
      if (token.kind !== "string" || !/^\.\.?\//u.test(token.value)) return false;
      return isContained(wanted, withoutExt(resolve(dirname(path), token.value)));
    });
    if (hit) return shown;
  }
  return null;
}

async function hostStillRefuses(store, seam) {
  const path = join(store.root, store.record.host);
  if (!(await statOrNull(path))?.isFile()) return false;
  const { tokens } = lexSourceForStaticScan(await fs.readFile(path, "utf8"));
  const call = tokens.findIndex((token, i) => token.value === "refuseUnusedProviderSeams" && isPunct(tokens[i + 1], "("));
  if (call === -1) return false;
  const end = statementEnd(tokens, call);
  return tokens.slice(call, end).some((token) => token.kind === "ident" && token.value === seam.binding);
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
  if (!(await statOrNull(join(store.root, store.record.host)))?.isFile() || (seam && !(await hostStillRefuses(store, seam)))) {
    return unknown(`${store.record.host} differs from the starter host that the providerSeams record describes.`);
  }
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
  const useIn = (file) => recipeUse(file.tokens, (specifier) => importsRecipe({ ...file, specifiers: [specifier] }));

  if (support.refused) {
    for (const file of importers) {
      const usedIn = useIn(file);
      if (file.absPath === seamPath && usedIn(declaration(file.tokens, support.refused.symbol))) return null;
      if (file.absPath !== mountPath) continue;
      const bindings = declaration(file.tokens, MOUNT_EXPORT);
      if (bindings && usedIn(propertyRange(file.tokens, bindings, support.refused.binding))) return null;
    }
  }
  const importsSeamFile = (file) =>
    [...file.specifiers].some(
      (specifier) => /^\.\.?\//u.test(specifier) && withoutExt(resolve(dirname(file.absPath), specifier)) === withoutExt(seamPath),
    );
  const used = importers.filter((file) => {
    if (file.absPath !== seamPath) return true;
    // A dead seam file counts once other owned code loads it. A refused one counts when it uses the recipe elsewhere.
    return support.refused ? useIn(file)([0, file.tokens.length]) : files.some((other) => other !== file && importsSeamFile(other));
  });
  if (used.length > 0) return used.map((file) => file.relDisplay);
  const outside = await importedOutsideOwned(store, recipeDirAbs, true);
  return outside ? [outside] : null;
}
