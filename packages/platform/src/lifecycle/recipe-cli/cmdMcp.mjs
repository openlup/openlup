// Read-only stdio JSON-RPC 2.0 MCP server for `openlup recipe mcp`.
// Mirrors `openlup settings mcp` framing and handshake with zero third-party dependencies.
import { Console } from "node:console";
import { runListSubcommand, runShowSubcommand } from "./cmdListShow.mjs";
import { runPlanSubcommand } from "./cmdPlan.mjs";
import { parseRegistryBase } from "./registry.mjs";
import { readOwnPlatformVersion } from "./semverCompat.mjs";

const MAX_LINE_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-06-18";

const RECIPE_MCP_TOOLS = Object.freeze([
  {
    name: "list_openlup_providers",
    description:
      "List available OpenLup provider recipes (Tier 3) and optionally built-in platform providers (Tier 2), with optional domain, region, and capability filters.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        domain: { type: "string", description: "Filter by provider domain (e.g., payments, shipping, tax, fulfillment)." },
        region: { type: "string", description: "Filter by supported region code (e.g., US, EU, global)." },
        capability: { type: "string", description: "Filter by capability tag (e.g., dropin, webhooks, recurring-unattended)." },
        includePlatform: { type: "boolean", description: "Include built-in Tier 2 platform providers alongside Tier 3 recipes." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "inspect_openlup_recipe",
    description:
      "Inspect a single OpenLup provider recipe manifest or Tier 2 built-in platform provider by canonical <domain>/<provider> id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "Canonical lowercase <domain>/<provider> recipe id (e.g., payments/adyen)." },
        includePlatform: { type: "boolean", description: "Allow inspecting Tier 2 built-in platform providers." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "plan_openlup_recipes",
    description:
      "Compute a merged Store Wiring Plan (env vars, egress origins, CSP directives, webhook routes, starter seams, and conflict detection) for a list of OpenLup provider ids.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ids"],
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "List of canonical <domain>/<provider> ids to compose into a Store Wiring Plan.",
        },
        env: { type: "string", enum: ["test", "live"], description: "Target environment mode (defaults to test)." },
        includePlatform: { type: "boolean", description: "Include Tier 2 platform providers in composition hints." },
      },
    },
    annotations: { readOnlyHint: true },
  },
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasUnknownKeys(obj, allowedKeys) {
  return Object.keys(obj).some((k) => !allowedKeys.has(k));
}

function validateInitializeParams(params) {
  if (!isPlainObject(params)) return false;
  if (typeof params.protocolVersion !== "string") return false;
  if (!isPlainObject(params.capabilities)) return false;
  if (!isPlainObject(params.clientInfo)) return false;
  if (typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") return false;
  return true;
}

function validateToolsListParams(params) {
  if (params === undefined) return true;
  if (!isPlainObject(params)) return false;
  if (hasUnknownKeys(params, new Set(["_meta"]))) return false;
  if (params._meta !== undefined && !isPlainObject(params._meta)) return false;
  return true;
}

function validateToolArguments(toolName, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return { ok: false, message: "Invalid tool or arguments. See tools/list." };
  }

  if (toolName === "list_openlup_providers") {
    const allowed = new Set(["domain", "region", "capability", "includePlatform"]);
    if (hasUnknownKeys(args, allowed)) {
      return { ok: false, message: "Invalid tool or arguments. See tools/list." };
    }
    if (args.domain !== undefined && typeof args.domain !== "string") {
      return { ok: false, message: "Invalid arguments for list_openlup_providers: domain must be a string." };
    }
    if (args.region !== undefined && typeof args.region !== "string") {
      return { ok: false, message: "Invalid arguments for list_openlup_providers: region must be a string." };
    }
    if (args.capability !== undefined && typeof args.capability !== "string") {
      return { ok: false, message: "Invalid arguments for list_openlup_providers: capability must be a string." };
    }
    if (args.includePlatform !== undefined && typeof args.includePlatform !== "boolean") {
      return { ok: false, message: "Invalid arguments for list_openlup_providers: includePlatform must be a boolean." };
    }
    return { ok: true, args };
  }

  if (toolName === "inspect_openlup_recipe") {
    const allowed = new Set(["id", "includePlatform"]);
    if (hasUnknownKeys(args, allowed)) {
      return { ok: false, message: "Invalid tool or arguments. See tools/list." };
    }
    if (!Object.hasOwn(args, "id")) {
      return { ok: false, message: "Invalid arguments for inspect_openlup_recipe: id is required. See tools/list." };
    }
    if (typeof args.id !== "string" || !args.id.trim()) {
      return { ok: false, message: "Invalid arguments for inspect_openlup_recipe: id must be a non-empty string." };
    }
    if (args.includePlatform !== undefined && typeof args.includePlatform !== "boolean") {
      return { ok: false, message: "Invalid arguments for inspect_openlup_recipe: includePlatform must be a boolean." };
    }
    return { ok: true, args };
  }

  if (toolName === "plan_openlup_recipes") {
    const allowed = new Set(["ids", "env", "includePlatform"]);
    if (hasUnknownKeys(args, allowed)) {
      return { ok: false, message: "Invalid tool or arguments. See tools/list." };
    }
    if (!Object.hasOwn(args, "ids")) {
      return { ok: false, message: "Invalid arguments for plan_openlup_recipes: ids is required. See tools/list." };
    }
    if (!Array.isArray(args.ids) || args.ids.length === 0 || args.ids.some((item) => typeof item !== "string" || !item.trim())) {
      return { ok: false, message: "Invalid arguments for plan_openlup_recipes: ids must be a non-empty string array." };
    }
    if (args.env !== undefined && args.env !== "test" && args.env !== "live") {
      return { ok: false, message: 'Invalid arguments for plan_openlup_recipes: env must be "test" or "live".' };
    }
    if (args.includePlatform !== undefined && typeof args.includePlatform !== "boolean") {
      return { ok: false, message: "Invalid arguments for plan_openlup_recipes: includePlatform must be a boolean." };
    }
    return { ok: true, args };
  }

  return { ok: false, message: "Invalid tool or arguments. See tools/list." };
}

async function* readLines(input) {
  let line = Buffer.alloc(0);
  for await (const rawChunk of input) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf8");
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (line && line.length + end - start > MAX_LINE_BYTES) {
        line = undefined;
        yield undefined;
      }
      if (line) {
        line = Buffer.concat([line, chunk.subarray(start, end)]);
      }
      if (newline !== -1) {
        if (line) yield line;
        line = Buffer.alloc(0);
      }
      start = end + 1;
    }
  }
  if (line && line.length > 0) {
    yield line;
  }
}

async function executeRecipeMcpTool(toolName, args, serverContext) {
  let captured = null;
  const emit = (value) => {
    captured = { exitCode: value.exitCode ?? 0, value };
  };
  const refuse = (exitCode, code, observed, fix, cause) => {
    const finding = {
      code,
      observed,
      cause: cause ?? (exitCode === 64 ? "Invalid command or input syntax." : "Operation failed."),
      fix,
      recheck: "Retry the MCP tool call with valid parameters.",
      evidence: {
        declared: "Recipe MCP tool invocation",
        bound: serverContext.registry ? `Remote registry ${serverContext.registry}` : "Offline local catalog",
        checked: "Recipe MCP tool execution",
        unknown: ["Stage 4 live provider account credentials and remote API state"],
      },
    };
    captured = {
      exitCode,
      value: {
        command: toolName,
        state: exitCode === 64 ? "refused" : "failed",
        exitCode,
        findings: [finding],
      },
    };
  };
  const renderFinding = (finding) => `${finding.code}: ${finding.observed}`;

  const baseValues = {
    ...(serverContext.catalog !== undefined ? { catalog: serverContext.catalog } : {}),
    ...(serverContext.registry !== undefined ? { registry: serverContext.registry } : {}),
    ...(serverContext.ref !== undefined ? { ref: serverContext.ref } : {}),
  };

  if (toolName === "list_openlup_providers") {
    await runListSubcommand({
      values: {
        ...baseValues,
        ...(args.domain !== undefined ? { domain: args.domain } : {}),
        ...(args.region !== undefined ? { region: args.region } : {}),
        ...(args.capability !== undefined ? { capability: args.capability } : {}),
        ...(args.includePlatform === true ? { "include-platform": true } : {}),
      },
      positionals: ["list"],
      isJson: true,
      cwd: serverContext.cwd,
      fetchImpl: serverContext.fetchImpl,
      emit,
      refuse,
      renderFinding,
    });
  } else if (toolName === "inspect_openlup_recipe") {
    await runShowSubcommand({
      values: {
        ...baseValues,
        ...(args.includePlatform === true ? { "include-platform": true } : {}),
      },
      positionals: ["show", args.id],
      isJson: true,
      cwd: serverContext.cwd,
      fetchImpl: serverContext.fetchImpl,
      emit,
      refuse,
      renderFinding,
    });
  } else if (toolName === "plan_openlup_recipes") {
    await runPlanSubcommand({
      values: {
        ...baseValues,
        ...(args.env !== undefined ? { env: args.env } : {}),
        ...(args.includePlatform === true ? { "include-platform": true } : {}),
      },
      positionals: ["plan", ...args.ids],
      isJson: true,
      cwd: serverContext.cwd,
      fetchImpl: serverContext.fetchImpl,
      emit,
      refuse,
      renderFinding,
    });
  }

  if (!captured) {
    return {
      isError: true,
      content: [{ type: "text", text: "The recipe MCP tool returned no result." }],
    };
  }

  const document = { formatVersion: 1, ...captured.value };
  return {
    isError: captured.exitCode !== 0,
    structuredContent: document,
    content: [{ type: "text", text: JSON.stringify(document) }],
  };
}

export async function runRecipeMcpServer({
  input,
  write,
  catalog,
  registry,
  ref,
  adaptersDir,
  seamRoot,
  cwd,
  fetchImpl,
}) {
  const version = readOwnPlatformVersion();
  const reply = (id, payload) => write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
  const replyError = (id, code, message) => reply(id, { error: { code, message } });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const serverContext = { catalog, registry, ref, adaptersDir, seamRoot, cwd, fetchImpl };

  for await (const line of readLines(input)) {
    if (line === undefined) {
      replyError(null, -32600, "Message exceeds 1 MiB");
      continue;
    }
    let msg;
    try {
      msg = JSON.parse(decoder.decode(line));
    } catch {
      replyError(null, -32700, "Parse error");
      continue;
    }
    if (
      !isPlainObject(msg) ||
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string" ||
      (msg.id !== undefined && typeof msg.id !== "string" && typeof msg.id !== "number")
    ) {
      replyError(null, -32600, "Invalid request");
      continue;
    }

    const { id, method, params } = msg;
    if (id === undefined) {
      // Notifications (such as `notifications/initialized`) produce no response.
      continue;
    }

    try {
      if (method === "initialize") {
        if (!validateInitializeParams(params)) {
          replyError(id, -32602, "Invalid params");
          continue;
        }
        reply(id, {
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "openlup-recipes", version },
          },
        });
      } else if (method === "ping") {
        if (params !== undefined && !isPlainObject(params)) {
          replyError(id, -32602, "Invalid params");
          continue;
        }
        reply(id, { result: {} });
      } else if (method === "tools/list") {
        if (!validateToolsListParams(params)) {
          replyError(id, -32602, "Invalid params");
          continue;
        }
        reply(id, { result: { tools: RECIPE_MCP_TOOLS } });
      } else if (method === "tools/call") {
        if (
          !isPlainObject(params) ||
          typeof params.name !== "string" ||
          hasUnknownKeys(params, new Set(["name", "arguments", "_meta"])) ||
          (params._meta !== undefined && !isPlainObject(params._meta))
        ) {
          replyError(id, -32602, "Invalid tool or arguments. See tools/list.");
          continue;
        }
        const tool = RECIPE_MCP_TOOLS.find((item) => item.name === params.name);
        if (!tool) {
          replyError(id, -32602, "Invalid tool or arguments. See tools/list.");
          continue;
        }
        const validation = validateToolArguments(tool.name, params.arguments);
        if (!validation.ok) {
          replyError(id, -32602, validation.message);
          continue;
        }
        const result = await executeRecipeMcpTool(tool.name, validation.args, serverContext);
        reply(id, { result });
      } else {
        replyError(id, -32601, "Method not found");
      }
    } catch {
      replyError(id, -32603, "Internal error");
    }
  }
}

export async function runMcpSubcommand({ values, positionals, cwd, fetchImpl, stdin, stdout, refuse }) {
  if (
    positionals.length !== 1 ||
    values.json !== undefined ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.capability !== undefined ||
    values["include-platform"] !== undefined ||
    values["allow-unverified"] !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined ||
    values["skip-typecheck"] !== undefined ||
    values["allow-scaffold"] !== undefined ||
    values.env !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe mcp`.",
      "Usage: openlup recipe mcp [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--adapters-dir <dir>] [--seam-root <dir>]",
    );
    return;
  }

  if (values.catalog !== undefined && values.registry !== undefined) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Cannot pass both --catalog and --registry in `openlup recipe mcp`.",
      "Choose either local `--catalog <dir>` or remote `--registry official|<https-url>`.",
    );
    return;
  }
  if (values.registry === undefined && values.ref !== undefined) {
    refuse(64, "OPENLUP_E_CLI_INPUT", "`--ref` requires `--registry`.", "Pass `--registry official --ref <sha|tag>`.");
    return;
  }
  if (values.registry !== undefined) {
    const parsed = parseRegistryBase(values.registry, values.ref);
    if (!parsed.ok) {
      refuse(parsed.exitCode, parsed.code, parsed.message, parsed.fix);
      return;
    }
  }

  let write;
  let restoreStdout = null;
  if (stdout) {
    write = typeof stdout === "function" ? stdout : (text) => stdout.write(text);
  } else {
    const origWrite = process.stdout.write.bind(process.stdout);
    const origConsole = globalThis.console;
    process.stdout.write = process.stderr.write.bind(process.stderr);
    globalThis.console = new Console(process.stderr);
    write = origWrite;
    restoreStdout = () => {
      process.stdout.write = origWrite;
      globalThis.console = origConsole;
    };
  }

  try {
    await runRecipeMcpServer({
      input: stdin ?? process.stdin,
      write,
      catalog: values.catalog,
      registry: values.registry,
      ref: values.ref,
      adaptersDir: values["adapters-dir"],
      seamRoot: values["seam-root"],
      cwd,
      fetchImpl,
    });
  } finally {
    if (restoreStdout) restoreStdout();
  }
}
