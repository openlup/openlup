import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runMcp, runRepoMcp } from "../src/agent-context-mcp";
import { formatContextResult, searchContext } from "../src/agent-context-cli";

const roots: string[] = [];
const prefix = "node_modules/@openlup/core/";
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "openlup-mcp-"));
  roots.push(root);
  return root;
}
function install(root: string, name = "core", version = "0.37.0"): string {
  const directory = join(root, "node_modules/@openlup", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: `@openlup/${name}`, version }));
  mkdirSync(join(directory, "docs/guide"), { recursive: true });
  writeFileSync(join(directory, "docs/guide/retry.md"), "## Retry policy\nUse nextRetryAttemptAt for the retry schedule.\n");
  writeFileSync(join(directory, "README.md"), "# Installed package\r\nFirst line\r\nSecond line\r\nThird line\r\n");
  return directory;
}
function fixture(): string { const root = temporaryRoot(); install(root); return root; }
const request = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const call = (name: string, args: unknown, id = 1) => request("tools/call", { name, arguments: args }, id);
const read = (path = `${prefix}README.md`, args = {}) => call("read_openlup_file", { path, ...args });
const search = (args: Record<string, unknown> = { task: "retry" }) => call("search_openlup_context", args);
const initialize = (protocolVersion = "2025-06-18") => request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } });

// Capture the wire bytes, including a final partial line on EOF.
async function exchange(cwd: string, messages: unknown[], raw = false, hooks: Parameters<typeof runMcp>[3] = {}) {
  let stdout = "";
  const output = new Writable({ write(chunk, _encoding, callback) { stdout += chunk.toString(); callback(); } });
  const chunks = raw ? messages as (string | Buffer)[] : messages.map(message => `${JSON.stringify(message)}\n`);
  await runMcp(cwd, Readable.from(chunks), output, hooks);
  return stdout.trim() ? stdout.trim().split("\n").map(line => JSON.parse(line)) : [];
}
async function result(cwd: string, message: unknown, hooks: Parameters<typeof runMcp>[3] = {}) { return (await exchange(cwd, [message], false, hooks))[0]; }
async function toolError(cwd: string, message: unknown, expected: RegExp, hooks: Parameters<typeof runMcp>[3] = {}) {
  const response = await result(cwd, message, hooks);
  expect(response.error).toBeUndefined();
  expect(response.result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(expected) }] });
}

describe("installed context MCP protocol", () => {
  it.each(["node_modules/shop", "node_modules/@fixture/shop", "node_modules/@openlup/core/consumer", "node_modules/@openlup/core"])("reuses the selected installed path from %s and refuses siblings", async (location) => {
    const root = temporaryRoot();
    const core = install(root);
    const outbox = install(root, "outbox", "0.36.0");
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@openlup/core", version: "0.37.0", exports: { ".": "./dist/index.js" } }));
    const cwd = join(root, location);
    if (cwd !== core) {
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture-shop", private: true, dependencies: { "@openlup/core": "0.37.0" } }));
    }
    const found = (await result(cwd, search())).result.structuredContent;
    expect(found.packages).toEqual(["@openlup/core"]);
    const path = relative(cwd, join(core, "docs/guide/retry.md")).split("\\").join("/");
    expect(found.hits[0].file).toBe(path);
    expect((await result(cwd, read(path))).result.content[0].text).toContain("1: ## Retry policy");
    await toolError(cwd, read(relative(cwd, join(outbox, "README.md")).split("\\").join("/")), /relative.*node_modules/);
    await toolError(cwd, read(path.replace("retry.md", "../README.md")), /relative.*node_modules/);
  });

  it("binds a nested selected package to its most specific root", async () => {
    const outer = temporaryRoot();
    const core = install(outer);
    const platform = install(core, "platform");
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@openlup/core", version: "0.37.0", exports: { ".": "./dist/index.js" }, dependencies: { "@openlup/platform": "0.37.0" } }));
    writeFileSync(join(core, "core-only.md"), "Core-only content\n");
    symlinkSync(join(core, "core-only.md"), join(platform, "escape.md"));
    await toolError(core, read("node_modules/@openlup/platform/escape.md"), /escapes the installed package root/);
  });

  it.each([false, true])("refuses source-package self-resolution for search and read with an installed copy: %s", async (installed) => {
    const root = temporaryRoot();
    if (installed) install(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@openlup/core", version: "9.9.0", exports: { "./subscription": "./source.js" } }));
    writeFileSync(join(root, "README.md"), "# Checkout-only evidence\n");
    const nested = join(root, "nested");
    mkdirSync(nested);
    for (const cwd of [root, nested]) {
      await toolError(cwd, search({ task: "checkout-only evidence" }), /self-references are not installed package evidence/);
      await toolError(cwd, read(), /self-references are not installed package evidence/);
    }
  });

  it("searches and reads a nested installed guide page with the existing wire shape", async () => {
    const root = fixture();
    const file = `${prefix}docs/guide/nested/page.md`;
    mkdirSync(join(root, prefix, "docs/guide/nested"), { recursive: true });
    writeFileSync(join(root, file), "# Guide discovery\nRead this installed guide page.\n");
    const response = await result(root, search({ task: "guide discovery" }));
    const structured = response.result.structuredContent;
    expect(Object.keys(structured).sort()).toEqual(["hits", "packages", "scans", "version"]);
    expect(structured.hits).toHaveLength(1);
    expect(structured.hits[0]).toMatchObject({ file, title: "Guide discovery", reason: "installed docs/guide/nested/page.md" });
    expect(Object.keys(structured.hits[0]).sort()).toEqual(["end", "file", "packageName", "reason", "score", "start", "title"]);
    const readResponse = await result(root, read(file, { startLine: 1, endLine: 2 }));
    expect(readResponse.result.isError).toBeUndefined();
    expect(readResponse.result.content[0].text).toContain("1: # Guide discovery\n2: Read this installed guide page.");
  });

  it("follows current guide source links with explicit source consent and reads the cited span", async () => {
    const root = fixture();
    const core = join(root, prefix);
    mkdirSync(join(core, "src"));
    writeFileSync(join(core, "src/owner.ts"), "// owner\nexport function handler() {}\n");
    writeFileSync(join(core, "src/stale.ts"), "export const stale = true;\n");
    writeFileSync(join(root, "outside.ts"), "export const outside = true;\n");
    symlinkSync(join(root, "outside.ts"), join(core, "src/escape.ts"));
    const release = "https://github.com/openlup/openlup/blob/openlup-core-v";
    writeFileSync(join(core, "docs/guide/retry.md"), [
      "# Replay transaction",
      `[older source](${release}0.36.0/packages/core/src/stale.ts)`,
      `[escaped source](${release}0.37.0/packages/core/src/escape.ts)`,
      `[missing package](${release}0.37.0/packages/platform/src/owner.ts)`,
      `[out of bounds](${release}0.37.0/packages/core/src/owner.ts#L3)`,
      `[owner](${release}0.37.0/packages/core/src/owner.ts#L2)`,
    ].join("\n"));
    const task = "replay transaction";
    const plain = await result(root, search({ task }));
    expect(plain.result.structuredContent.hits).toHaveLength(1);
    const optedIn = await result(root, search({ task, includePackageCode: true, limit: 2 }));
    expect(optedIn.result.structuredContent.hits).toMatchObject([
      { file: `${prefix}docs/guide/retry.md` },
      { file: `${prefix}src/owner.ts`, start: 2, end: 2, reason: "linked installed source", owner: "docs/guide/retry.md:1" },
    ]);
    const exact = await result(root, search({ task: "src/owner.ts", includePackageCode: true, limit: 1 }));
    expect(exact.result.structuredContent.hits[0]).toMatchObject({ file: `${prefix}src/owner.ts`, reason: "exact installed source path" });
    const opened = await result(root, read(`${prefix}src/owner.ts`, { startLine: 2, endLine: 2 }));
    expect(opened.result.content[0].text).toContain("2: export function handler() {}");
  });

  it.each([["2025-06-18", "2025-06-18"], ["2024-11-05", "2024-11-05"], ["2025-03-26", "2025-06-18"], ["2099-01-01", "2025-06-18"]])("negotiates %s to %s and reads its own installed server version", async (version, expected) => {
    const response = await result(temporaryRoot(), initialize(version));
    expect(response).toMatchObject({ jsonrpc: "2.0", id: 1, result: {
      protocolVersion: expected,
      capabilities: { tools: {} },
      serverInfo: { name: "openlup-context", version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version },
      instructions: expect.stringContaining("Search concise English"),
    } });
  });

  it.each([
    {}, { capabilities: {} }, { clientInfo: {} }, { capabilities: {}, clientInfo: {} },
    { clientInfo: { name: "minimal" } }, { capabilities: { roots: {} }, clientInfo: { version: "1" } },
  ])("accepts missing or partial initialization metadata: %j", async metadata => {
    const response = await result(temporaryRoot(), request("initialize", { protocolVersion: "2024-11-05", ...metadata }));
    expect(response).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } });
    expect(response.error).toBeUndefined();
  });

  it("ignores blank and whitespace-only lines before, between and after messages", async () => {
    const replies = await exchange(fixture(), ["\n \t\r\n", `${JSON.stringify(request("ping"))}\n`, "   \n\t\n", `${JSON.stringify(request("ping", undefined, 2))}\n`, " \t"], true);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: 2, result: {} }]);
    expect(await exchange(fixture(), ["\n \t\r\n"], true)).toEqual([]);
  });

  it.each(["2025-06-18", "2024-11-05"])("rejects batches after negotiating %s and continues serving", async version => {
    const replies = await exchange(fixture(), [initialize(version), [request("ping", undefined, 2), request("ping", undefined, 3)], request("ping", undefined, 4)]);
    expect(replies[0].result.protocolVersion).toBe(version);
    expect(replies[1]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(replies[2]).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
    expect(replies).toHaveLength(3);
  });

  it("accepts a line of exactly 1 MiB and processes another message in the same chunk", async () => {
    const message = JSON.stringify(request("ping"));
    const replies = await exchange(fixture(), [message + " ".repeat(1024 * 1024 - Buffer.byteLength(message)) + "\n" + JSON.stringify(request("ping", undefined, 2)) + "\n"], true);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: 2, result: {} }]);
  });

  it.each([false, true])("refuses an oversized line once and resumes after its newline (chunked=%s)", async chunked => {
    const valid = JSON.stringify(request("ping", undefined, 2));
    const chunks = [" ".repeat(1024 * 1024), "x", valid, "discarded".repeat(150_000), `\n${valid}\n`];
    const replies = await exchange(fixture(), chunked ? chunks : [chunks.join("")], true);
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 1 MiB" } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it("counts UTF-8 bytes and emits one refusal per oversized line, including at EOF", async () => {
    const message = JSON.stringify(request("ping", { padding: "ż".repeat(600_000) }));
    expect(message.length).toBeLessThan(1024 * 1024);
    const replies = await exchange(fixture(), [Buffer.from(`${message}\n${message}`)], true);
    expect(replies).toHaveLength(2);
    for (const reply of replies) expect(reply).toMatchObject({ id: null, error: { code: -32600, message: "Message exceeds 1 MiB" } });
  });

  it("lists exact tool input schemas without an inexact output schema", async () => {
    const { result: response } = await result(fixture(), request("tools/list"));
    expect(response.tools.map((tool: { name: string }) => tool.name)).toEqual(["search_openlup_context", "read_openlup_file", "impact_openlup_upgrade"]);
    expect(response.tools[0].inputSchema).toEqual({ type: "object", properties: {
      task: { type: "string" }, includeApplicationCode: { type: "boolean", default: false }, includePackageCode: { type: "boolean", default: false },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 8 },
    }, required: ["task"], additionalProperties: false });
    expect(response.tools[1].inputSchema).toEqual({ type: "object", properties: {
      path: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 },
    }, required: ["path"], additionalProperties: false });
    expect(response.tools[2].inputSchema).toEqual({ type: "object", properties: {
      from: { type: "string" }, to: { type: "string" }, rail: { type: "string", enum: ["managed", "native"] },
      excludeStarter: { type: "boolean", default: false }, includeDormant: { type: "boolean", default: false },
    }, required: ["from"], additionalProperties: false });
    for (const tool of response.tools) expect(tool.outputSchema).toBeUndefined();
  });

  it("ignores all notifications, supports ping and string/zero IDs, and completes on EOF", async () => {
    const replies = await exchange(fixture(), [initialize(),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
      { jsonrpc: "2.0", method: "unknown-notification" },
      { jsonrpc: "2.0", method: "tools/call", params: "invalid notification params" },
      request("ping", {}, "client-ping"), request("ping", undefined, 0),
    ]);
    expect(replies.map(response => response.id)).toEqual([1, "client-ping", 0]);
    expect(replies.slice(1).map(response => response.result)).toEqual([{}, {}]);
    expect(await exchange(fixture(), [])).toEqual([]);
  });

  it("answers before stdin ends and handles split UTF-8 chunks and a final line without newline", async () => {
    const input = new PassThrough();
    let wire = "";
    let firstReply!: () => void;
    const first = new Promise<void>(resolve => { firstReply = resolve; });
    const output = new Writable({ write(chunk, _encoding, callback) { wire += chunk.toString(); firstReply(); callback(); } });
    const running = runMcp(fixture(), input, output);
    const bytes = Buffer.from(JSON.stringify(request("ping", {}, "żółw")) + "\r\n");
    const split = bytes.indexOf(Buffer.from("ż")) + 1;
    input.write(bytes.subarray(0, split));
    input.write(bytes.subarray(split));
    await first;
    expect(JSON.parse(wire).id).toBe("żółw");
    input.end(JSON.stringify(request("ping", undefined, 2)));
    await running;
    expect(wire.trim().split("\n").map(line => JSON.parse(line).id)).toEqual(["żółw", 2]);
  });

  it("reports unknown methods and recovers after parse and invalid-request errors", async () => {
    const raw = ["{bad\n", "[]\n", "null\n", "42\n", '{}\n', '{"jsonrpc":"1.0","id":1,"method":"ping"}\n',
      '{"jsonrpc":"2.0","id":{},"method":"ping"}\n', '{"jsonrpc":"2.0","id":null,"method":"ping"}\n',
      `${JSON.stringify(request("absent"))}\n`, `${JSON.stringify(request("ping"))}\n`];
    const replies = await exchange(fixture(), raw, true);
    expect(replies.map(response => response.error?.code ?? 0)).toEqual([-32700, -32600, -32600, -32600, -32600, -32600, -32600, -32600, -32601, 0]);
    expect(replies[0].id).toBeNull();
    expect(replies[8].id).toBe(1);
  });

  it.each([
    request("initialize"), request("initialize", { protocolVersion: 1 }),
    request("ping", []), request("tools/list", "bad"), request("tools/list", { cursor: "unsupported" }),
    request("tools/call"), request("tools/call", { name: "search_openlup_context" }),
    call("absent", {}), search({ task: 1 }), search({}), search({ task: "retry", extra: true }),
    search({ task: "retry", includeApplicationCode: "true" }), search({ task: "retry", includePackageCode: 1 }),
    search({ task: "retry", limit: 0 }), search({ task: "retry", limit: 51 }),
    search({ task: "retry", limit: 1.5 }), search({ task: "retry", limit: "5" }),
    call("read_openlup_file", { path: 1 }), call("read_openlup_file", {}),
    read(undefined, { startLine: 0 }), read(undefined, { endLine: -1 }), read(undefined, { startLine: 1.5 }),
    read(undefined, { endLine: "2" }), read(undefined, { extra: true }),
  ])("rejects invalid params: %j", async message => {
    expect(await result(fixture(), message)).toMatchObject({ id: 1, error: { code: -32602 } });
  });
});

describe("MCP installed context search", () => {
  it("reads only the selected hoisted package's returned ancestor prefix", async () => {
    const root = fixture();
    install(root, "outbox", "0.36.0");
    const app = join(root, "apps/store");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ dependencies: { "@openlup/core": "0.37.0" } }));
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: { "apps/store": {}, "node_modules/@openlup/core": { version: "0.37.0" }, "node_modules/@openlup/outbox": { version: "0.36.0" } } }));
    const response = (await result(app, search())).result;
    expect(response.content).toEqual([{ type: "text", text: formatContextResult(app, searchContext(app, "retry")) }]);
    expect(response.structuredContent).toMatchObject({ version: "0.37.0", packages: ["@openlup/core"] });
    const hit = response.structuredContent.hits[0];
    expect(hit.file).toBe(`../../${prefix}docs/guide/retry.md`);
    expect((await result(app, read(hit.file, { startLine: hit.start, endLine: hit.end }))).result.content[0].text).toContain("1: ## Retry policy");
    for (const path of [
      `${prefix}README.md`, `../../../${prefix}README.md`,
      "../../node_modules/@openlup/outbox/README.md", `../../${prefix}docs/../README.md`,
    ]) await toolError(app, read(path), /relative.*node_modules/);
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside secret");
    symlinkSync(outside, join(root, prefix, "escape.md"));
    await toolError(app, read(`../../${prefix}escape.md`), /File realpath escapes the installed package root/);
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: { "apps/store": {}, "node_modules/@openlup/core": { version: "0.36.0" } } }));
    await toolError(app, search(), /Lockfile and installed/);
  });

  it("describes declaration occurrences as unverified import evidence", async () => {
    const root = fixture();
    mkdirSync(join(root, prefix, "dist"));
    writeFileSync(join(root, prefix, "dist/private.d.ts"), "declare function privateNeedle(): void;\nexport {};\n");
    const response = (await result(root, search({ task: "privateNeedle" }))).result;
    expect(response.structuredContent.hits).toMatchObject([{ reason: "declaration occurrence; public import unverified" }]);
    expect(response.content[0].text).not.toContain("import {");
    const listed = (await result(root, request("tools/list"))).result;
    expect(listed.tools[0].description).toContain("Declaration occurrences are unverified import leads");
  });

  it.each([true, false])("returns maturity in structured search hits (release gates present: %s)", async (gates) => {
    const root = fixture();
    const core = join(root, prefix);
    mkdirSync(join(core, "dist/feature"), { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@openlup/core", version: "0.37.0", exports: { "./feature": { types: "./dist/feature/index.d.ts", default: "./dist/feature/index.js" } } }));
    if (gates) writeFileSync(join(core, "release-gates.json"), JSON.stringify({ packageSurface: { "./feature": { role: "kernel", maturity: "stable", entrypoint: "dist/feature/index.d.ts" } } }));
    writeFileSync(join(core, "dist/feature/index.d.ts"), "/** @beta @experimental */\nexport declare const ProbeTagged: number;\n/** @deprecated */\nexport declare const ProbeRetired: number;\nexport declare const ProbePlain: number;\n");
    const find = async (task: string) => {
      const response = (await result(root, search({ task }))).result;
      const hit = response.structuredContent.hits.find((item: { reason: string }) => item.reason === "declared public export");
      expect(hit, task).toBeDefined();
      return { hit, text: response.content[0].text as string };
    };
    const tagged = await find("ProbeTagged");
    expect(tagged.hit).toMatchObject({ title: "@openlup/core/feature (ProbeTagged)", maturity: "experimental" });
    expect(tagged.text).toContain("(declared public export); maturity experimental\n");
    const retired = await find("ProbeRetired");
    expect(retired.hit.deprecated).toBe(true);
    expect(retired.text).toContain(gates ? "; maturity stable; deprecated\n" : "(declared public export); deprecated\n");
    const plain = await find("ProbePlain");
    expect(Object.keys(plain.hit).includes("maturity")).toBe(gates);
    expect(Object.keys(plain.hit)).not.toContain("deprecated");
    expect(plain.text.includes("maturity stable")).toBe(gates);
  });

  it("tells agents what maturity means and what its absence means", async () => {
    const root = fixture();
    const listed = (await result(root, request("tools/list"))).result;
    expect(listed.tools[0].description).toContain("maturity is the declared maturity");
    expect(listed.tools[0].description).toContain("read the declaration");
  });

  it("returns CLI text and JSON with reusable application-relative file paths", async () => {
    const root = fixture();
    const { result: response } = await result(root, search());
    expect(response.content).toEqual([{ type: "text", text: formatContextResult(root, searchContext(root, "retry")) }]);
    expect(response.structuredContent).toMatchObject({ version: "0.37.0", packages: ["@openlup/core"], hits: [{ file: `${prefix}docs/guide/retry.md`, start: 1, end: 3, reason: "installed docs/guide/retry.md" }] });
    const hit = response.structuredContent.hits[0];
    expect((await result(root, read(hit.file, { startLine: hit.start, endLine: hit.end }))).result.content[0].text).toContain("1: ## Retry policy\n2: Use nextRetryAttemptAt");
    await toolError(root, read("https://github.com/openlup/openlup/blob/openlup-core-v0.37.0/docs/guide/retry.md"), /source URL is not installed/);
  });

  it("accepts 1,000-character tasks and returns a tool error above the limit", async () => {
    const root = fixture();
    const accepted = await result(root, search({ task: "x".repeat(1_000) }));
    expect(accepted.result.isError).toBeUndefined();
    expect(accepted.result.structuredContent.hits).toEqual([]);
    await toolError(root, search({ task: "x".repeat(1_001) }), /Search task exceeds 1000 characters/);
  });

  it("only searches application and package code when requested and refreshes edits", async () => {
    const root = fixture();
    mkdirSync(join(root, prefix, "src"));
    writeFileSync(join(root, "checkout.ts"), "export const applicationNeedle = 1;\n");
    writeFileSync(join(root, prefix, "src/checkout.ts"), "export const packageNeedle = 1;\n");
    for (const [task, flag, file] of [["applicationNeedle", "includeApplicationCode", "checkout.ts"], ["packageNeedle", "includePackageCode", `${prefix}src/checkout.ts`]]) {
      expect((await result(root, search({ task }))).result.structuredContent.hits).toEqual([]);
      expect((await result(root, search({ task, [flag]: true }))).result.structuredContent.hits[0].file).toBe(file);
    }
    writeFileSync(join(root, "checkout.ts"), "export const renamedNeedle = 1;\n");
    expect((await result(root, search({ task: "applicationNeedle", includeApplicationCode: true }))).result.structuredContent.hits).toEqual([]);
    const empty = (await result(root, search({ task: "unmatchedNeedle" }))).result;
    expect(empty.content[0].text).toContain("does not prove a public seam is absent");
    expect(empty.isError).toBeUndefined();

    mkdirSync(join(root, prefix, "dist"), { recursive: true });
    for (let index = 0; index < 10; index++) {
      writeFileSync(join(root, prefix, "dist", `m${index}.d.ts`), "export declare const McpLimitNeedle: number;\n");
    }
    const expanded = (await result(root, search({ task: "McpLimitNeedle", limit: 10 }))).result;
    expect(expanded.structuredContent.hits).toHaveLength(10);
  });

  it("returns installed-package and task failures as tool errors", async () => {
    await toolError(temporaryRoot(), search(), /No installed/);
    const root = fixture();
    for (const task of ["", "   ", "the and"]) await toolError(root, search({ task }), /specific task/);
    install(root, "outbox", "0.36.0");
    await toolError(root, search(), /Mixed @openlup/);
    rmSync(join(root, "node_modules/@openlup/outbox"), { recursive: true });
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: { "node_modules/@openlup/core": { version: "0.36.0" } } }));
    await toolError(root, search(), /Lockfile and installed/);
    rmSync(join(root, "package-lock.json"));
  });
});

describe("MCP installed file reader", () => {
  it("reads full files and inclusive ranges with defaults and EOF clamping", async () => {
    const root = fixture();
    expect((await result(root, read())).result.content[0].text).toBe(`${prefix}README.md:1-4\n1: # Installed package\n2: First line\n3: Second line\n4: Third line`);
    expect((await result(root, read(undefined, { startLine: 2, endLine: 3 }))).result.content[0].text).toBe(`${prefix}README.md:2-3\n2: First line\n3: Second line`);
    expect((await result(root, read(undefined, { endLine: 1 }))).result.content[0].text).toContain("1: # Installed package");
    expect((await result(root, read(undefined, { startLine: 4 }))).result.content[0].text).toContain("4: Third line");
    expect((await result(root, read(undefined, { endLine: 999 }))).result.content[0].text).toContain("README.md:1-4");
    writeFileSync(join(root, prefix, "empty.md"), "");
    expect((await result(root, read(`${prefix}empty.md`))).result.content[0].text).toContain("empty file");
    writeFileSync(join(root, prefix, "no-newline.md"), "one\ntwo");
    expect((await result(root, read(`${prefix}no-newline.md`))).result.content[0].text).toContain("1: one\n2: two");
    install(root, "outbox");
    expect((await result(root, read("node_modules/@openlup/outbox/README.md"))).result.content[0].text).toContain("Installed package");
  });

  it.each(["", "/etc/passwd", "C:/secret.txt", "C:\\secret.txt", "//host/share", "checkout.ts", "node_modules/zod/package.json", "node_modules/@openlup/core", `${prefix}../other/secret`, `${prefix}./README.md`, `${prefix}src/../../secret`, `${prefix}/README.md`, `${prefix}README.md/`, `${prefix}README.md\0`, `${prefix}src\\secret`, "node_modules/@openlup/.hidden/file"])("refuses path %j as a tool error", async path => {
    await toolError(fixture(), read(path), /relative.*node_modules/);
  });

  it("refuses directories, missing files, non-directory parents and invalid ranges", async () => {
    const root = fixture();
    mkdirSync(join(root, prefix, "src"));
    await toolError(root, read(`${prefix}src`), /ordinary file/);
    await toolError(root, read(`${prefix}absent.md`), /ENOENT/);
    await toolError(root, read(`${prefix}README.md/inside`), /ENOTDIR/);
    await toolError(root, read(undefined, { startLine: 3, endLine: 2 }), /endLine must/);
    await toolError(root, read(undefined, { startLine: 5 }), /file length/);
    await toolError(temporaryRoot(), read(), /No installed/);
  });

  it("reads search hits through a symlinked package root in a pnpm layout", async () => {
    const root = fixture();
    const packagePath = join(root, "node_modules/@openlup/core");
    const installedPath = join(root, "node_modules/.pnpm/@openlup+core@0.37.0/node_modules/@openlup/core");
    mkdirSync(dirname(installedPath), { recursive: true });
    renameSync(packagePath, installedPath);
    symlinkSync(relative(dirname(packagePath), installedPath), packagePath);
    expect((await result(root, read())).result.content[0].text).toContain("1: # Installed package");
    const hit = (await result(root, search())).result.structuredContent.hits[0];
    expect(hit.file).toBe(`${prefix}docs/guide/retry.md`);
    expect((await result(root, read(hit.file, { startLine: hit.start, endLine: hit.end }))).result.content[0].text).toContain("1: ## Retry policy");
  });

  it.each(["file", "directory", "sibling-prefix"])("refuses an escaping %s symlink inside the package", async kind => {
    const root = fixture(), outside = kind === "sibling-prefix" ? join(root, "node_modules/@openlup/core-other") : temporaryRoot();
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "outside secret");
    const path = kind === "directory" ? `${prefix}linked/secret.md` : `${prefix}linked.md`;
    symlinkSync(kind === "directory" ? outside : join(outside, "secret.md"), join(root, prefix, kind === "directory" ? "linked" : "linked.md"));
    await toolError(root, read(path), /File realpath escapes the installed package root/);
  });

  it("reads a symlink whose target stays inside the package", async () => {
    const root = fixture();
    symlinkSync("README.md", join(root, prefix, "alias.md"));
    expect((await result(root, read(`${prefix}alias.md`))).result.content[0].text).toContain("1: # Installed package");
  });

  it.each(["File", "Manifest"] as const)("refuses a %s parent swapped outside between resolution and open", async kind => {
    const root = fixture(), outside = temporaryRoot();
    const directory = join(root, prefix, kind === "File" ? "src" : "metadata");
    mkdirSync(directory);
    const target = join(directory, kind === "File" ? "entry.md" : "package.json");
    if (kind === "Manifest") {
      renameSync(join(root, prefix, "package.json"), target);
      symlinkSync("metadata/package.json", join(root, prefix, "package.json"));
    } else writeFileSync(target, "inside file");
    writeFileSync(join(outside, kind === "File" ? "entry.md" : "package.json"), kind === "File" ? "outside secret" : JSON.stringify({ name: "@openlup/core", version: "0.37.0" }));
    const resolvedTarget = realpathSync(target);
    let swapped = false;
    await toolError(root, kind === "File" ? read(`${prefix}src/entry.md`) : read(), new RegExp(`${kind} realpath escapes the installed package root`), {
      beforeFileOpen(path) {
        if (path !== resolvedTarget || swapped) return;
        swapped = true;
        renameSync(directory, `${directory}-checked`);
        symlinkSync(outside, directory);
      },
    });
    expect(swapped).toBe(true);
  });

  it("refuses a read when the installation link moves to another package before open", async () => {
    const root = fixture(), replacementRoot = fixture();
    const packagePath = join(root, "node_modules/@openlup/core");
    const installedPath = `${packagePath}-installed`;
    renameSync(packagePath, installedPath);
    symlinkSync(installedPath, packagePath);
    const target = realpathSync(join(packagePath, "README.md"));
    let swapped = false;
    await toolError(root, read(), /package root changed while opening/, {
      beforeFileOpen(path) {
        if (path !== target || swapped) return;
        swapped = true;
        rmSync(packagePath);
        symlinkSync(join(replacementRoot, "node_modules/@openlup/core"), packagePath);
      },
    });
    expect(swapped).toBe(true);
  });

  it("refuses a validated package root replaced by an outside symlink before open", async () => {
    const root = fixture(), outside = fixture();
    const packagePath = join(root, "node_modules/@openlup/core");
    const installedPath = `${packagePath}-installed`;
    renameSync(packagePath, installedPath);
    symlinkSync(installedPath, packagePath);
    const target = realpathSync(join(packagePath, "README.md"));
    let swapped = false;
    await toolError(root, read(), /package root changed while opening/, {
      beforeFileOpen(path) {
        if (path !== target || swapped) return;
        swapped = true;
        renameSync(installedPath, `${installedPath}-checked`);
        symlinkSync(join(outside, "node_modules/@openlup/core"), installedPath);
      },
    });
    expect(swapped).toBe(true);
  });

  it.each(["File", "Manifest"] as const)("refuses a %s inode changed after open even when its path stays inside the package", async kind => {
    const root = fixture();
    const target = join(root, prefix, kind === "File" ? "README.md" : "package.json");
    const replacement = readFileSync(target);
    const resolvedTarget = realpathSync(target);
    let swapped = false;
    await toolError(root, read(), new RegExp(`${kind} changed while opening`), {
      afterFileOpen(path) {
        if (path !== resolvedTarget || swapped) return;
        swapped = true;
        renameSync(target, `${target}.previous`);
        writeFileSync(target, replacement);
      },
    });
    expect(swapped).toBe(true);
  });

  it("refuses a FIFO without opening a blocking stream", async () => {
    const root = fixture(), path = `${prefix}fifo`;
    execFileSync("mkfifo", [join(root, path)]);
    await toolError(root, read(path), /ordinary file/);
  });

  it("bounds manifest reads as well as the requested file", async () => {
    const root = fixture();
    writeFileSync(join(root, prefix, "package.json"), " ".repeat(200_001));
    await toolError(root, read(), /exceeds 200000 bytes/);
  });

  it("checks package identity and confines a symlinked manifest to the package root", async () => {
    const root = fixture();
    const file = join(root, prefix, "package.json");
    for (const manifest of [{ name: "another", version: "1" }, { name: "@openlup/core" }]) {
      writeFileSync(file, JSON.stringify(manifest));
      await toolError(root, read(), /Invalid installed package manifest/);
    }
    const manifest = { name: "@openlup/core", version: "0.37.0" };
    writeFileSync(join(root, prefix, "identity.json"), JSON.stringify(manifest));
    rmSync(file);
    symlinkSync("identity.json", file);
    expect((await result(root, read())).result.isError).toBeUndefined();
    rmSync(file);
    const outside = join(temporaryRoot(), "package.json");
    writeFileSync(outside, JSON.stringify(manifest));
    symlinkSync(outside, file);
    await toolError(root, read(), /Manifest realpath escapes the installed package root/);
  });

  it("enforces the 200,000-byte bound even for a small requested range", async () => {
    const root = fixture(), path = `${prefix}large.md`;
    writeFileSync(join(root, path), "x".repeat(200_000));
    expect((await result(root, read(path))).result.isError).toBeUndefined();
    writeFileSync(join(root, path), "x".repeat(200_001));
    await toolError(root, read(path, { startLine: 1, endLine: 1 }), /exceeds 200000 bytes/);
  });
});

it("binds repository MCP once and serializes async searches with the repo-only tool", async () => {
  const root = temporaryRoot();
  const name = "search_openlup_repository";
  const messages = [
    initialize(),
    request("tools/list", {}, 2),
    call("search_openlup_context", { task: "installed" }, 3),
    read(),
    call(name, { task: "other root", root: "/elsewhere" }, 4),
    call(name, { task: "first", limit: 3, includeWorkingFiles: true, hybrid: true }, 5),
    call(name, { task: "second" }, 6),
  ];
  let stdout = "";
  const output = new Writable({ write(chunk, _encoding, callback) { stdout += chunk.toString(); callback(); } });
  const calls: string[] = [];
  await runRepoMcp(root, Readable.from(messages.map(message => `${JSON.stringify(message)}\n`)), output, async (task, options) => {
    await new Promise(resolve => setImmediate(resolve));
    calls.push(task);
    return { root, options, hits: [{ path: "unfamiliar/source", startLine: 1, endLine: 2 }] };
  });
  const [init, list, installed, file, override, first, second] = stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(init.result.instructions).toContain(root);
  expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual([name]);
  expect(installed.error.code).toBe(-32602);
  expect(file.error.code).toBe(-32602);
  expect(override.error.code).toBe(-32602);
  expect(calls).toEqual(["first", "second"]);
  expect(first).toMatchObject({ id: 5, result: { structuredContent: {
    root, options: { limit: 3, includeWorkingFiles: true, hybrid: true }, hits: [{ path: "unfamiliar/source", startLine: 1, endLine: 2 }],
  } } });
  expect(second).toMatchObject({ id: 6, result: { structuredContent: { options: { limit: 8, includeWorkingFiles: false } } } });
});

it("projects only the startup checkout findings and refuses caller-selected files", async () => {
  const root = temporaryRoot();
  const file = "checkout-report.json";
  const requirement = { id: "purchase_continuation", support: "supported", configuration: "bound", proof: "unmet",
    action: "configure", flows: ["purchase_continuation"], guide: "guide.md" };
  const finding = { code: "missing", observed: "No payment proof", cause: "Unbuilt", fix: "Build", recheck: "verify" };
  writeFileSync(join(root, file), JSON.stringify({ formatVersion: 1, command: "verify", storefront: {
    checkoutGoal: { goal: { configuration: "coffee" }, ok: false, findings: [{ ...finding, internal: "omit" }],
      scope: "local_profile", limitations: ["Local only"], requirements: [{ ...requirement, internal: "omit" }] },
  }, unrelated: "omit" }));
  const requests = [{}, { file: "alternate.json" }].map((args, id) => JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call", params: { name: "read_checkout_verification", arguments: args },
  }) + "\n");
  const stream = new PassThrough();
  let output = "";
  stream.on("data", data => { output += String(data); });
  await runMcp(root, Readable.from(requests), stream, {}, file);
  const responses = output.trim().split("\n").map(line => JSON.parse(line));
  expect(responses[0].result.structuredContent).toEqual({ snapshot: true, currentReadiness: "unverified", configuration: "coffee", ok: false, findings: [finding],
    scope: "local_profile", limitations: ["Local only"], requirements: [requirement] });
  expect(output).not.toContain("omit");
  expect(responses[1].error).toBeDefined();
  writeFileSync(join(root, file), JSON.stringify({ formatVersion: 1, command: "verify", storefront: {
    checkoutGoal: { goal: { configuration: "coffee", client: "owned" }, ok: true, findings: [], requirements: [],
      recheck: "openlup verify --app ./app.mjs --checkout ./goal.json --json" },
  } }));
  const saved = new PassThrough();
  let snapshot = "";
  saved.on("data", data => { snapshot += String(data); });
  await runMcp(root, Readable.from([requests[0]!]), saved, {}, file);
  expect(JSON.parse(snapshot).result.structuredContent).toMatchObject({
    ok: true, currentReadiness: "unverified", snapshot: true, client: "owned",
    recheck: "openlup verify --app ./app.mjs --checkout ./goal.json --json",
  });
  writeFileSync(join(root, file), "{}");
  expect(() => runMcp(root, Readable.from([]), stream, {}, file)).toThrow(/openlup verify/);
});
