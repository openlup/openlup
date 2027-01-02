// Remote HTTPS registry client, unified catalog source, compatibility-matrix evaluation, and Tier 2 helpers.
import { promises as fs, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recipeGuardrails } from "./manifest.mjs";
import {
  DEFAULT_REGISTRY_REF,
  OFFICIAL_REGISTRY_BASE,
  RECIPE_ID_PATTERN,
  REGISTRY_REF_PATTERN,
  REGISTRY_TIMEOUT_MS,
  SCAFFOLD_DOMAINS,
  SHA256_HEX_PATTERN,
} from "./constants.mjs";
import { readOwnPlatformPackageJson } from "./semverCompat.mjs";
import {
  assertNoSymlinkSegments,
  displayPath,
  isContained,
  isSafeRelativePosixPath,
  readIndexJson,
  resolveCatalogDir,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";

export function parseRegistryBase(registryInput, refInput) {
  if (typeof registryInput !== "string" || !registryInput.trim()) {
    return {
      ok: false,
      exitCode: 64,
      code: "OPENLUP_E_CLI_INPUT",
      message: "Empty --registry value.",
      fix: 'Pass `--registry official` or an explicit `https://...` registry base URL.',
    };
  }

  let validatedRef = null;
  if (refInput !== undefined) {
    if (
      typeof refInput !== "string" ||
      !REGISTRY_REF_PATTERN.test(refInput) ||
      refInput.startsWith("/") ||
      refInput.endsWith("/") ||
      refInput.includes("//") ||
      refInput.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      return {
        ok: false,
        exitCode: 64,
        code: "OPENLUP_E_CLI_INPUT",
        message: `Invalid --ref value: ${String(refInput)}`,
        fix: "Pass a valid Git commit SHA, tag, or branch name (e.g. `--ref main` or `--ref v1.0.0`).",
      };
    }
    validatedRef = refInput;
  }

  const trimmed = registryInput.trim();
  if (trimmed === "official") {
    const resolvedRef = validatedRef ?? DEFAULT_REGISTRY_REF;
    const baseUrl = `${OFFICIAL_REGISTRY_BASE}/${resolvedRef}`;
    return {
      ok: true,
      baseUrl,
      origin: new URL(OFFICIAL_REGISTRY_BASE).origin,
      ref: resolvedRef,
      isOfficial: true,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      exitCode: 64,
      code: "OPENLUP_E_CLI_INPUT",
      message: `Invalid --registry URL: ${trimmed}`,
      fix: 'Pass `--registry official` or a valid `https://` registry URL.',
    };
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return {
      ok: false,
      exitCode: 64,
      code: "OPENLUP_E_CLI_INPUT",
      message: `Refused non-HTTPS or parameterized --registry URL: ${trimmed}`,
      fix: "Registry URLs must use https:// with no embedded credentials, query string, or fragment.",
    };
  }

  const normalized = trimmed.replace(/\/+$/u, "");
  const baseUrl = validatedRef !== null ? `${normalized}/${validatedRef}` : normalized;
  return {
    ok: true,
    baseUrl,
    origin: parsed.origin,
    ref: validatedRef,
    isOfficial: false,
  };
}

async function fetchRemoteBytes(baseUrl, origin, relPosixPath, fetchImpl) {
  if (!isSafeRelativePosixPath(relPosixPath)) {
    const err = new Error(`UNSAFE_REMOTE_PATH:${relPosixPath}`);
    err.code = "OPENLUP_E_RECIPE_UNSAFE_PATH";
    throw err;
  }
  const targetUrl = `${baseUrl}/${relPosixPath}`;
  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    const err = new Error(`INVALID_REMOTE_URL:${relPosixPath}`);
    err.code = "OPENLUP_E_RECIPE_UNSAFE_PATH";
    throw err;
  }
  if (parsedTarget.protocol !== "https:" || parsedTarget.origin !== origin) {
    const err = new Error(`ORIGIN_ESCAPE:${relPosixPath}`);
    err.code = "OPENLUP_E_RECIPE_UNSAFE_PATH";
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(targetUrl, {
      method: "GET",
      redirect: "error",
      headers: { accept: "*/*" },
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => undefined);
      const err = new Error(`HTTP redirect (${response.status}) refused for ${relPosixPath}`);
      err.code = "OPENLUP_E_RECIPE_REGISTRY_REDIRECT";
      throw err;
    }
    if (response.status === 404) {
      await response.body?.cancel?.().catch(() => undefined);
      return { found: false, bytes: null, status: 404 };
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      const err = new Error(`Registry HTTP ${response.status} for ${relPosixPath}`);
      err.code = "OPENLUP_E_RECIPE_REGISTRY_UNAVAILABLE";
      throw err;
    }
    const arrayBuffer = await response.arrayBuffer();
    return { found: true, bytes: Buffer.from(arrayBuffer), status: response.status };
  } catch (error) {
    if (error && typeof error === "object" && typeof error.code === "string" && error.code.startsWith("OPENLUP_E_")) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    const isRedirect =
      /redirect/iu.test(msg) ||
      (error instanceof TypeError && /redirect/iu.test(String(error.cause?.message ?? "")));
    const err = new Error(isRedirect ? `HTTP redirect refused for ${relPosixPath}` : `Failed to fetch ${relPosixPath}: ${msg}`);
    err.code = isRedirect ? "OPENLUP_E_RECIPE_REGISTRY_REDIRECT" : "OPENLUP_E_RECIPE_REGISTRY_UNAVAILABLE";
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveCatalogSource({ catalog, registry, ref, cwd, fetchImpl }) {
  if (catalog !== undefined && registry !== undefined) {
    return {
      ok: false,
      exitCode: 64,
      code: "OPENLUP_E_CLI_INPUT",
      message: "Cannot pass both --catalog and --registry in the same command.",
      fix: "Choose either local `--catalog <dir>` or remote `--registry official|<https-url>`.",
    };
  }
  if (registry === undefined && ref !== undefined) {
    return {
      ok: false,
      exitCode: 64,
      code: "OPENLUP_E_CLI_INPUT",
      message: "`--ref` requires `--registry`.",
      fix: "Pass `--registry official --ref <sha|tag>` or omit `--ref` for local catalogs.",
    };
  }

  if (registry !== undefined) {
    const parsed = parseRegistryBase(registry, ref);
    if (!parsed.ok) return parsed;
    const effectiveFetch = fetchImpl ?? globalThis.fetch;
    if (typeof effectiveFetch !== "function") {
      return {
        ok: false,
        exitCode: 74,
        code: "OPENLUP_E_RECIPE_REGISTRY_UNAVAILABLE",
        message: "No fetch implementation is available in this runtime.",
        fix: "Use Node.js >= 20 or pass a local `--catalog <dir>`.",
      };
    }

    return {
      ok: true,
      kind: "remote",
      baseUrl: parsed.baseUrl,
      origin: parsed.origin,
      ref: parsed.ref,
      registryInput: registry,
      label: parsed.baseUrl,
      async readIndex() {
        const res = await fetchRemoteBytes(parsed.baseUrl, parsed.origin, "index.json", effectiveFetch);
        if (!res.found || !res.bytes) {
          const err = new Error(`Registry index.json not found (HTTP 404) at ${parsed.baseUrl}/index.json`);
          err.code = "OPENLUP_E_RECIPE_CATALOG_NOT_FOUND";
          throw err;
        }
        let data;
        try {
          data = JSON.parse(res.bytes.toString("utf8"));
        } catch {
          const err = new Error("INVALID_INDEX_JSON");
          err.code = "OPENLUP_E_RECIPE_CATALOG_INVALID";
          throw err;
        }
        if (!data || typeof data !== "object" || data.schemaVersion !== 1 || !Array.isArray(data.recipes)) {
          const err = new Error("INVALID_INDEX_JSON");
          err.code = "OPENLUP_E_RECIPE_CATALOG_INVALID";
          throw err;
        }
        return data;
      },
      async readCompatibilityMatrix() {
        try {
          const res = await fetchRemoteBytes(parsed.baseUrl, parsed.origin, "compatibility-matrix.json", effectiveFetch);
          if (!res.found || !res.bytes) return null;
          const parsedMatrix = JSON.parse(res.bytes.toString("utf8"));
          return parsedMatrix && typeof parsedMatrix === "object" ? parsedMatrix : null;
        } catch (error) {
          if (error?.code === "OPENLUP_E_RECIPE_REGISTRY_REDIRECT") throw error;
          return null;
        }
      },
      async readFileBytes(relPosixPath) {
        return fetchRemoteBytes(parsed.baseUrl, parsed.origin, relPosixPath, effectiveFetch);
      },
    };
  }

  const local = await resolveCatalogDir(catalog, cwd);
  if (!local.ok) return local;
  return {
    ok: true,
    kind: "local",
    dir: local.dir,
    label: displayPath(cwd, local.dir),
    async readIndex() {
      return readIndexJson(local.dir);
    },
    async readCompatibilityMatrix() {
      const matrixPath = join(local.dir, "compatibility-matrix.json");
      const st = await statOrNull(matrixPath);
      if (!st || !st.isFile() || st.isSymbolicLink()) return null;
      try {
        const parsedMatrix = JSON.parse(await fs.readFile(matrixPath, "utf8"));
        return parsedMatrix && typeof parsedMatrix === "object" ? parsedMatrix : null;
      } catch {
        return null;
      }
    },
    async readFileBytes(relPosixPath) {
      if (!isSafeRelativePosixPath(relPosixPath)) {
        const err = new Error(`UNSAFE_PATH:${relPosixPath}`);
        err.code = "OPENLUP_E_RECIPE_UNSAFE_PATH";
        throw err;
      }
      await assertNoSymlinkSegments(local.dir, relPosixPath);
      const absPath = resolve(local.dir, ...relPosixPath.split("/"));
      const st = await statOrNull(absPath);
      if (!st) return { found: false, bytes: null, status: 404 };
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`SYMLINK_REFUSED:${relPosixPath}`);
      }
      const realPath = await fs.realpath(absPath);
      if (!isContained(local.dir, realPath)) {
        throw new Error(`SYMLINK_REFUSED:${relPosixPath}`);
      }
      return { found: true, bytes: await fs.readFile(realPath), status: 200 };
    },
  };
}

export function evaluateCompatibilityMatrix(matrix, recipeId, installedPlatformVersion) {
  if (!matrix || typeof matrix !== "object" || !installedPlatformVersion) {
    return { unverified: false, status: null, verifiedCommitSha: null };
  }

  let record = null;
  if (matrix.recipes && typeof matrix.recipes === "object" && !Array.isArray(matrix.recipes)) {
    record = matrix.recipes[recipeId] ?? null;
  } else if (Array.isArray(matrix.recipes)) {
    record = matrix.recipes.find((r) => r && r.id === recipeId) ?? null;
  }
  if (!record || typeof record !== "object") {
    return { unverified: false, status: null, verifiedCommitSha: null };
  }

  const majorMinorMatch = /^(\d+\.\d+)/u.exec(installedPlatformVersion);
  const majorMinor = majorMinorMatch ? majorMinorMatch[1] : null;
  const versionEntry =
    record.byPlatformVersion?.[installedPlatformVersion] ??
    (majorMinor ? record.byPlatformVersion?.[majorMinor] : null) ??
    (majorMinor ? record.byPlatformMinor?.[majorMinor] : null) ??
    record.versions?.[installedPlatformVersion] ??
    record;

  const status = typeof versionEntry?.status === "string" ? versionEntry.status : typeof record.status === "string" ? record.status : null;
  const verifiedCommitSha =
    typeof versionEntry?.verifiedCommitSha === "string"
      ? versionEntry.verifiedCommitSha
      : typeof record.verifiedCommitSha === "string"
        ? record.verifiedCommitSha
        : typeof matrix.verifiedCommitSha === "string"
          ? matrix.verifiedCommitSha
          : null;

  const unverifiedExact = status === `unverified-for-${installedPlatformVersion}`;
  const unverifiedMinor = majorMinor !== null && status === `unverified-for-${majorMinor}`;
  const unverifiedGeneric = status === "unverified-for-version";

  return {
    unverified: unverifiedExact || unverifiedMinor || unverifiedGeneric,
    status,
    verifiedCommitSha,
  };
}

export function normalizeSha256Digest(raw) {
  if (typeof raw !== "string") return null;
  const hex = raw.startsWith("sha256:") ? raw.slice("sha256:".length) : raw;
  return SHA256_HEX_PATTERN.test(hex) ? hex : null;
}

let packageSurface;
export function getTier2PlatformProviders() {
  if (typeof recipeGuardrails.discoverTier2PlatformProviders === "function") {
    const pkg = readOwnPlatformPackageJson();
    packageSurface ??= JSON.parse(readFileSync(new URL("../../../release-gates.json", import.meta.url), "utf8")).packageSurface;
    return recipeGuardrails.discoverTier2PlatformProviders(pkg?.exports ?? {}).map((provider) => {
      const recipe = packageSurface[`./${provider.id}`]?.recipe;
      if (!recipe) return provider;
      const { factoryExport, configTypeExport, testSetup } = recipe;
      return { ...provider, wiring: { ...provider.wiring, factoryExport, configTypeExport }, testSetup };
    });
  }
  if (Array.isArray(recipeGuardrails.TIER2_PLATFORM_PROVIDERS)) {
    return recipeGuardrails.TIER2_PLATFORM_PROVIDERS;
  }
  return [];
}

export function findTier2Provider(recipeId) {
  return getTier2PlatformProviders().find((provider) => provider.id === recipeId) ?? null;
}

export function findTier2AlternativesForDomain(domain) {
  return getTier2PlatformProviders()
    .filter((provider) => provider.domain === domain)
    .map((provider) => ({
      id: provider.id,
      tier: 2,
      installMethod: "platform-subpath",
      displayName: provider.displayName,
      importPath: provider.importPath,
    }));
}

export function buildSuggestedScaffoldCommand(recipeId) {
  if (!RECIPE_ID_PATTERN.test(recipeId)) return null;
  const [domain, provider] = recipeId.split("/");
  if (!Object.prototype.hasOwnProperty.call(SCAFFOLD_DOMAINS, domain)) return null;
  return shellCommand(["recipe", "scaffold", "--domain", domain, "--provider", provider]);
}

export function formatSourceFlags(values) {
  return [
    ...(values.catalog ? ["--catalog", values.catalog] : []),
    ...(values.registry ? ["--registry", values.registry] : []),
    ...(values.ref ? ["--ref", values.ref] : []),
  ];
}
