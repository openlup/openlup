import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { relative, resolve, sep } from "node:path";
import { env as runtimeEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { normalizeRuntimeDeploymentUrl, normalizeRuntimeReleaseSha } from "../../_lib/observability/runtimeProvenance.ts";
import { loadSiteRouteManifest } from "../../../scripts/site-routes.mjs";

export const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive, nosnippet",
};

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

type Runtime = {
  pages: Map<string, string>;
  assets: Map<string, string>;
  dist: string;
  env: NodeJS.ProcessEnv;
};

type PublicReferenceRouteManifest = {
  siteLifecycle: string;
  routes: Array<{ path: string }>;
};

export function readStaticReference(options: { root?: string; distDir?: string; env?: NodeJS.ProcessEnv } = {}): Runtime {
  const root = resolve(options.root ?? process.cwd());
  const manifest = loadSiteRouteManifest(root) as PublicReferenceRouteManifest;
  if (manifest.siteLifecycle !== "public-reference") {
    throw new Error("Public reference server requires the projected public reference route manifest");
  }
  const env = options.env ?? runtimeEnvironment;
  const dist = resolve(root, options.distDir ?? runtimeEnvironment.OPENLUP_BUILD_OUT_DIR ?? "dist");
  const pages = new Map<string, string>(manifest.routes.map((route) => [route.path, route.path === "/"
    ? resolve(dist, "index.html")
    : resolve(dist, route.path.slice(1), "index.html")]));
  return { pages, assets: staticAssets(dist), dist, env };
}

export function response(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string> = {},
  headOnly = false,
) {
  res.writeHead(status, { ...SECURITY_HEADERS, "cache-control": "no-store", ...headers, "content-length": String(Buffer.byteLength(body)) });
  res.end(headOnly ? undefined : body);
}

export function requestPath(request: IncomingMessage): string | null {
  const raw = request.url ?? "/";
  const rawPath = raw.split("?", 1)[0];
  if (!raw.startsWith("/") || raw.startsWith("//") || rawPath.includes("%")
    || raw.includes("\\") || raw.includes("#")
    || rawPath.split("/").some((segment) => segment === "." || segment === "..")) return null;
  try {
    // Validate once without rewriting the query used by downstream handlers.
    decodeURIComponent(raw.slice(rawPath.length));
    return new URL(raw, "https://public-reference.invalid").pathname;
  } catch {
    return null;
  }
}

function staticAssets(dist: string): Map<string, string> {
  const assets = new Map<string, string>();
  const directory = resolve(dist, "assets");
  try {
    if (!realpathSync(directory).startsWith(`${realpathSync(dist)}${sep}`)) return assets;
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const file = resolve(entry.parentPath, entry.name);
      assets.set(`/${relative(dist, file).split(sep).join("/")}`, file);
    }
  } catch {
    // Missing build output leaves the health route available.
  }
  return assets;
}

export function confinedFile(dist: string, candidate: string): string | null {
  try {
    const root = realpathSync(dist);
    const file = realpathSync(candidate);
    if (!file.startsWith(`${root}${sep}`) || !statSync(file).isFile()) return null;
    return file;
  } catch {
    return null;
  }
}

function contentType(path: string): string {
  const extension = path.slice(path.lastIndexOf("."));
  return MIME_TYPES[extension] ?? "application/octet-stream";
}

function health(env: NodeJS.ProcessEnv): string {
  return JSON.stringify({
    status: "ok",
    releaseSha: normalizeRuntimeReleaseSha(env.APP_RELEASE_SHA),
    deploymentUrl: normalizeRuntimeDeploymentUrl(env.APP_DEPLOYMENT_URL),
  });
}

export function allowStaticMethod(request: IncomingMessage, res: ServerResponse): boolean {
  if (request.method === "GET" || request.method === "HEAD") return true;
  response(res, 405, "Method not allowed\n", { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
  return false;
}

export function serveStaticResponse(current: Runtime, request: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (pathname === "/healthz") {
    const body = health(current.env);
    return response(res, 200, body, { "content-type": "application/json; charset=utf-8" }, request.method === "HEAD");
  }

  const page = current.pages.get(pathname);
  const candidate = page ?? current.assets.get(pathname);
  const file = candidate && confinedFile(current.dist, candidate);
  if (!candidate || !file) return response(res, 404, "Not found\n", { "content-type": "text/plain; charset=utf-8" });
  const body = readFileSync(file);
  return response(res, 200, body, {
    "cache-control": page ? "no-store" : "public, max-age=31536000, immutable",
    "content-type": contentType(candidate),
  }, request.method === "HEAD");
}

function startStaticReference(): void {
  if (runtimeEnvironment.OPENLUP_REFERENCE_PROFILE) throw new Error("The OCI public reference supports only the static profile");
  const current = readStaticReference();
  const port = Number(runtimeEnvironment.PORT ?? "8080");
  const server = createServer((request, res) => {
    const pathname = requestPath(request);
    if (!pathname) return response(res, 404, "Not found\n", { "content-type": "text/plain; charset=utf-8" });
    if (allowStaticMethod(request, res)) serveStaticResponse(current, request, res, pathname);
  });
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.requestTimeout = 70_000;
  server.listen(Number.isSafeInteger(port) && port > 0 ? port : 8080, "0.0.0.0");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startStaticReference();
