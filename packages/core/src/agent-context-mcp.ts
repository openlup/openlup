// Opt-in stdio development tool. Kernel exports never import this module.
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { formatContextResult, installedPackageRoots, searchContext } from "./agent-context-cli.js";
import { analyzeUpgradeImpact, formatUpgradeImpactMarkdown } from "./upgrade-impact.js";

const versions = ["2025-06-18", "2024-11-05"];
const maxFileBytes = 200_000;
const maxMessageBytes = 1024 * 1024;
const maxTaskCharacters = 1_000;
const tools = [
  {
    name: "search_openlup_context",
    description: "Locate installed OpenLup owners, seams and public symbols offline. Search concise English terms when the owner is unclear, then read cited files and follow callers and tests. Declaration occurrences are unverified import leads; read installed exports and examples for public specifiers and type/value usage. In a symbol's export hit, maturity is the declared maturity (stable, experimental or testing) and deprecated: true marks a deprecated symbol; maturity is absent when the declaration is not found or when no subpath maturity is known and no `@experimental` tag applies, so read the declaration. Code scans are opt-in and bounded; ranked hits are starting points, not complete contract coverage. Tasks are limited to 1,000 characters; incoming message lines to 1 MiB.",
    inputSchema: {
      type: "object", properties: {
        task: { type: "string" },
        includeApplicationCode: { type: "boolean", default: false },
        includePackageCode: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 8 },
      }, required: ["task"], additionalProperties: false,
    },
  },
  {
    name: "read_openlup_file",
    description: "Read numbered lines from a selected installed OpenLup package file, using the exact application-relative search path, including hoisted or sibling installations. Inclusive line numbers start at 1. Only ordinary files up to 200,000 bytes are allowed; symlinked package roots are supported, while other traversal, repository URLs and file realpaths outside the resolved package root are refused. Checks apply to the filesystem as it stands at read time, not to concurrent rewrites of node_modules. Application source hits must be read with the client's own file tool. Incoming message lines are limited to 1 MiB; search tasks to 1,000 characters.",
    inputSchema: {
      type: "object", properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      }, required: ["path"], additionalProperties: false,
    },
  },
  {
    name: "impact_openlup_upgrade",
    description: "Analyze the impact of upgrading installed @openlup/* packages from a starting SemVer version to a target version against this application's static imports (including wildcard export * barrels). Returns deterministic 4-bucket structured impact (actionRequiredOnYourImports, freeFixesOnYourImports, newOptInInYourDomains, sqlAndSettingsDelta) and Markdown summary offline from the installed @openlup/core release index.",
    inputSchema: {
      type: "object", properties: {
        from: { type: "string" },
        to: { type: "string" },
        rail: { type: "string", enum: ["managed", "native"] },
        excludeStarter: { type: "boolean", default: false },
        includeDormant: { type: "boolean", default: false },
      }, required: ["from"], additionalProperties: false,
    },
  },
];

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => typeof value === "object" && value !== null && !Array.isArray(value);
class InvalidParams extends Error {}
function requireParams(condition: unknown): asserts condition {
  if (!condition) throw new InvalidParams("Invalid params");
}

// Confinement checks the installed tree as it stands when read. A writer that rewrites
// node_modules during a read already controls the code the application loads, so racing
// directory swaps are outside this tool's boundary; the checks narrow, not close, that window.
// Module-only test seam; no kernel or package export exposes these hooks.
type ReadHooks = { beforeFileOpen?: (path: string) => void; afterFileOpen?: (path: string) => void };

function readOrdinaryFile(path: string, packagePath: string, packageRoot: string, kind: "Manifest" | "File", hooks: ReadHooks): string {
  hooks.beforeFileOpen?.(path);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = fstatSync(descriptor, { bigint: true });
    if (!state.isFile()) throw new Error("Installed path must be an ordinary file");
    hooks.afterFileOpen?.(path);
    // Trust stays with the root whose manifest was validated; a root that now resolves elsewhere is refused.
    if (realpathSync(packagePath) !== packageRoot) throw new Error("Installed package root changed while opening; retry the read");
    const verifiedPath = realpathSync(path);
    if (!verifiedPath.startsWith(`${packageRoot}${sep}`)) throw new Error(`${kind} realpath escapes the installed package root`);
    const verifiedState = statSync(verifiedPath, { bigint: true });
    if (verifiedState.dev !== state.dev || verifiedState.ino !== state.ino) throw new Error(`${kind} changed while opening; retry the read`);
    if (state.size > BigInt(maxFileBytes)) throw new Error(`Installed file exceeds ${maxFileBytes} bytes`);
    // Bound the actual read too, in case the file grows after stat.
    const buffer = Buffer.alloc(maxFileBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxFileBytes) throw new Error(`Installed file exceeds ${maxFileBytes} bytes`);
    return buffer.subarray(0, length).toString("utf8");
  } finally { closeSync(descriptor); }
}

function readInstalledFile(cwd: string, path: string, startLine = 1, endLine?: number, hooks: ReadHooks = {}): string {
  if (/^https?:\/\//iu.test(path)) throw new Error("This source URL is not installed. Read an installed file using its application-relative path; no URL is fetched.");
  const pathError = "Use the exact application-relative search path for a selected node_modules/@openlup/<name> file; other traversal is refused";
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\\") || path.includes("\0")) {
    throw new Error(pathError);
  }
  const installed = installedPackageRoots(cwd).map(item => {
    const prefix = relative(cwd, item.root).split(sep).join("/");
    return { ...item, prefix: prefix ? `${prefix}/` : "" };
  }).sort((left, right) => right.prefix.length - left.prefix.length).find(item => path.startsWith(item.prefix));
  if (!installed) throw new Error(pathError);
  const parts = path.slice(installed.prefix.length).split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new Error(pathError);
  }
  const packagePath = installed.root;
  const packageRoot = realpathSync(packagePath);
  const manifestPath = realpathSync(join(packageRoot, "package.json"));
  if (!manifestPath.startsWith(`${packageRoot}${sep}`)) throw new Error("Manifest realpath escapes the installed package root");
  const manifest = JSON.parse(readOrdinaryFile(manifestPath, packagePath, packageRoot, "Manifest", hooks)) as { name?: unknown; version?: unknown };
  if (manifest.name !== installed.name || typeof manifest.version !== "string" || !manifest.version) throw new Error("Invalid installed package manifest");
  const filePath = realpathSync(join(packagePath, ...parts));
  if (!filePath.startsWith(`${packageRoot}${sep}`)) throw new Error("File realpath escapes the installed package root");
  const content = readOrdinaryFile(filePath, packagePath, packageRoot, "File", hooks);
  const lines = content ? content.replace(/\r?\n$/u, "").split(/\r?\n/u) : [];
  const end = endLine ?? lines.length;
  if (endLine !== undefined && endLine < startLine) throw new Error("endLine must be at least startLine");
  if (!lines.length && startLine === 1 && endLine === undefined) return `${path} (empty file)`;
  if (startLine > lines.length) throw new Error(`startLine exceeds file length (${lines.length} lines)`);
  return `${path}:${startLine}-${Math.min(end, lines.length)}\n${lines.slice(startLine - 1, end).map((line, index) => `${startLine + index}: ${line}`).join("\n")}`;
}

function callTool(cwd: string, params: ObjectValue, hooks: ReadHooks): ObjectValue {
  requireParams(typeof params.name === "string" && object(params.arguments));
  const args = params.arguments;
  if (params.name === "search_openlup_context") {
    requireParams(typeof args.task === "string" &&
      ["includeApplicationCode", "includePackageCode"].every(key => args[key] === undefined || typeof args[key] === "boolean") &&
      (args.limit === undefined || (Number.isSafeInteger(args.limit) && (args.limit as number) >= 1 && (args.limit as number) <= 50)) &&
      Object.keys(args).every(key => ["task", "includeApplicationCode", "includePackageCode", "limit"].includes(key)));
  } else if (params.name === "read_openlup_file") {
    requireParams(typeof args.path === "string" &&
      ["startLine", "endLine"].every(key => args[key] === undefined || (Number.isSafeInteger(args[key]) && (args[key] as number) >= 1)) &&
      Object.keys(args).every(key => ["path", "startLine", "endLine"].includes(key)));
  } else if (params.name === "impact_openlup_upgrade") {
    requireParams(typeof args.from === "string" &&
      (args.to === undefined || typeof args.to === "string") &&
      (args.rail === undefined || args.rail === "managed" || args.rail === "native") &&
      ["excludeStarter", "includeDormant"].every(key => args[key] === undefined || typeof args[key] === "boolean") &&
      Object.keys(args).every(key => ["from", "to", "rail", "excludeStarter", "includeDormant"].includes(key)));
  } else { throw new InvalidParams(`Unknown tool: ${params.name}`); }
  try {
    if (params.name === "search_openlup_context") {
      if ((args.task as string).length > maxTaskCharacters) throw new Error(`Search task exceeds ${maxTaskCharacters} characters`);
      const limit = args.limit as number | undefined;
      const result = searchContext(
        cwd,
        args.task as string,
        args.includeApplicationCode as boolean | undefined,
        args.includePackageCode as boolean | undefined,
        limit === undefined ? undefined : { limit },
      );
      return {
        content: [{ type: "text", text: formatContextResult(cwd, result) }],
        structuredContent: { ...result, hits: result.hits.map(hit => ({ ...hit, file: relative(cwd, hit.file).split(sep).join("/") })) },
      };
    }
    if (params.name === "impact_openlup_upgrade") {
      const report = analyzeUpgradeImpact({
        root: cwd,
        from: args.from as string,
        ...(args.to !== undefined ? { to: args.to as string } : {}),
        ...(args.rail !== undefined ? { rail: args.rail as "managed" | "native" } : {}),
        excludeStarter: args.excludeStarter === true,
        includeDormant: args.includeDormant === true,
      });
      return {
        content: [{ type: "text", text: formatUpgradeImpactMarkdown(report) }],
        structuredContent: report,
      };
    }
    return { content: [{ type: "text", text: readInstalledFile(cwd, args.path as string, args.startLine as number | undefined, args.endLine as number | undefined, hooks) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
  }
}

type Dispatch = (method: string, params: unknown) => ObjectValue | Promise<ObjectValue>;
type ToolHandler = (params: ObjectValue) => ObjectValue | Promise<ObjectValue>;

function dispatch(
  method: string,
  params: unknown,
  serverTools: readonly unknown[],
  instructions: string,
  handler: ToolHandler,
): ObjectValue | Promise<ObjectValue> {
  if (!["initialize", "ping", "tools/list", "tools/call"].includes(method)) throw new Error("Method not found");
  requireParams(params === undefined || object(params));
  const input = params ?? {};
  switch (method) {
    case "initialize": {
      requireParams(typeof input.protocolVersion === "string");
      const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
      return {
        protocolVersion: versions.includes(input.protocolVersion) ? input.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: "openlup-context", version: manifest.version },
        instructions,
      };
    }
    case "ping": return {};
    case "tools/list":
      requireParams(input.cursor === undefined);
      return { tools: serverTools };
    default: return handler(input);
  }
}

const repoTool = {
  name: "search_openlup_repository",
  description: "Search the selected OpenLup checkout. Read returned relative paths and inclusive line spans using your workspace file reader. Search covers tracked working copies by default. Set hybrid to use locally prepared vectors on descriptive queries.",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object", properties: {
      task: { type: "string", minLength: 1, maxLength: maxTaskCharacters },
      includeWorkingFiles: { type: "boolean", default: false },
      hybrid: { type: "boolean", default: false },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 8 },
    }, required: ["task"], additionalProperties: false,
  },
};

type RepositorySearch = (
  task: string,
  options: { limit: number; includeWorkingFiles: boolean; hybrid?: boolean },
) => ObjectValue | Promise<ObjectValue>;

async function callRepositoryTool(params: ObjectValue, search: RepositorySearch): Promise<ObjectValue> {
  requireParams(params.name === repoTool.name && object(params.arguments));
  const { task, includeWorkingFiles, hybrid, limit = 8 } = params.arguments;
  requireParams(typeof task === "string" && task.trim().length > 0 && task.length <= maxTaskCharacters &&
    (includeWorkingFiles === undefined || typeof includeWorkingFiles === "boolean") &&
    (hybrid === undefined || typeof hybrid === "boolean") &&
    typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 50 &&
    Object.keys(params.arguments).every(key => Object.hasOwn(repoTool.inputSchema.properties, key)));
  try {
    const result = await search(task.trim(), { includeWorkingFiles: includeWorkingFiles === true, limit, ...(hybrid ? { hybrid: true } : {}) });
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
  }
}

const checkoutTool = {
  name: "read_checkout_verification",
  description: "Read checkout requirements, proof limits and corrections from the openlup verify --checkout report selected at startup. Rerun verify to check the current build.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

function readCheckoutReport(cwd: string, file: string): ObjectValue {
  try {
    const path = join(cwd, file);
    const value: unknown = JSON.parse(readOrdinaryFile(path, cwd, realpathSync(cwd), "File", {}));
    requireParams(object(value) && value.formatVersion === 1 && value.command === "verify" && object(value.storefront));
    const report = value.storefront.checkoutGoal;
    requireParams(object(report) && object(report.goal) && typeof report.goal.configuration === "string" &&
      typeof report.ok === "boolean" && Array.isArray(report.findings));
    const findings = report.findings.map((row: unknown) => {
      requireParams(object(row) && ["code", "observed", "cause", "fix", "recheck"].every(field => typeof row[field] === "string"));
      const { code, observed, cause, fix, recheck, file } = row;
      return { code, observed, cause, fix, recheck, ...(typeof file === "string" ? { file } : {}) };
    });
    const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string");
    requireParams(report.scope === undefined || report.scope === "local_profile");
    requireParams(report.limitations === undefined || strings(report.limitations));
    requireParams(Array.isArray(report.requirements));
    const requirements = report.requirements.map((row: unknown) => {
      requireParams(object(row) && strings(row.flows)
        && ["id", "support", "configuration", "proof", "action", "guide"].every(key => typeof row[key] === "string"));
      const { id, support, configuration, proof, action, guide, flows } = row;
      return { id, support, configuration, proof, action, guide, flows };
    });
    return { snapshot: true, currentReadiness: "unverified", configuration: report.goal.configuration, ok: report.ok, findings, requirements,
      ...(report.goal.client === "managed" || report.goal.client === "owned" ? { client: report.goal.client } : {}),
      ...(typeof report.recheck === "string" ? { recheck: report.recheck } : {}),
      ...(report.scope ? { scope: report.scope } : {}), ...(report.limitations ? { limitations: report.limitations } : {}) };
  } catch {
    throw new Error("Provide an application-relative JSON report from openlup verify --app <module> --checkout <selection> --json.");
  }
}

export function runMcp(cwd: string, input: Readable, output: Writable, hooks: ReadHooks = {}, checkoutFile?: string): Promise<void> {
  const snapshot = checkoutFile === undefined ? undefined : readCheckoutReport(cwd, checkoutFile);
  const instructions = "Search concise English OpenLup terms or exact public symbols when an installed package owner or extension seam is unclear. Read cited installed files and follow exports, callers and tests; ranked hits do not prove complete coverage. The application's own instructions govern.";
  return runSession(input, output, (method, params) =>
    dispatch(method, params, snapshot ? [...tools, checkoutTool] : tools, instructions, async args => {
      if (!snapshot || args.name !== checkoutTool.name) return callTool(cwd, args, hooks);
      requireParams(args.arguments === undefined || (object(args.arguments) && !Object.keys(args.arguments).length));
      return { content: [{ type: "text", text: JSON.stringify(snapshot) }], structuredContent: snapshot };
    }));
}

export function runRepoMcp(root: string, input: Readable, output: Writable, search: RepositorySearch): Promise<void> {
  const instructions = `Read relative citations against the selected OpenLup worktree at ${root}.`;
  return runSession(input, output, (method, params) =>
    dispatch(method, params, [repoTool], instructions, args => callRepositoryTool(args, search)));
}

/** Buffer at most one bounded line; undefined marks one discarded oversized line. */
async function* messageLines(input: Readable): AsyncGenerator<string | undefined> {
  const buffer = Buffer.alloc(maxMessageBytes);
  let length = 0;
  let discarding = false;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk as Buffer;
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline < 0 ? bytes.length : newline;
      if (!discarding) {
        if (length + end - offset > maxMessageBytes) {
          length = 0;
          discarding = true;
          yield undefined;
        } else {
          bytes.copy(buffer, length, offset, end);
          length += end - offset;
        }
      }
      if (newline >= 0) {
        if (!discarding) yield buffer.subarray(0, length).toString("utf8");
        length = 0;
        discarding = false;
      }
      offset = newline < 0 ? bytes.length : newline + 1;
    }
  }
  if (length && !discarding) yield buffer.subarray(0, length).toString("utf8");
}

/** One JSON-RPC message per line; stream completion leaves no server or timer running. */
async function runSession(input: Readable, output: Writable, handler: Dispatch): Promise<void> {
  const reply = async (value: ObjectValue): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      output.write(`${JSON.stringify(value)}\n`, error => error ? reject(error) : resolve());
    });
  };
  for await (const line of messageLines(input)) {
    if (line === undefined) {
      await reply({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 1 MiB" } });
      continue;
    }
    if (!line.trim()) continue;
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { await reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
        (Object.hasOwn(message, "id") && typeof message.id !== "string" && !(typeof message.id === "number" && Number.isFinite(message.id)))) {
      await reply({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      continue;
    }
    if (!Object.hasOwn(message, "id")) continue;
    try {
      const result = await handler(message.method, message.params);
      await reply({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const code = error instanceof InvalidParams ? -32602 : error instanceof Error && error.message === "Method not found" ? -32601 : -32603;
      await reply({ jsonrpc: "2.0", id: message.id, error: { code, message: (error as Error).message } });
    }
  }
}
