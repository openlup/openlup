/** Installed starter settings discovery and offline MCP proofs. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { starterSettingsHost } from "./starter-reconcile.ts";

/** Smoke the installed starter script; command semantics belong to package unit tests. */
export function proveSettingsDiscovery(app: string, execute = (command: string, args: string[], cwd: string) =>
  execFileSync(command, args, { cwd, env: isolatedConsumerEnv(), encoding: "utf8" })): void {
  const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  assert.equal(manifest.scripts?.settings, "openlup settings --app ./owned/settings-host.ts", "extracted starter settings script missing");
  const settingsHostPath = join(app, starterSettingsHost);
  assert(existsSync(settingsHostPath), "extracted starter settings host missing");
  const settingsHostSource = readFileSync(settingsHostPath, "utf8");
  // A customized host may keep the previous help text. Never require a mode change on upgrade.
  if (settingsHostSource.includes("./lifecycle delivery --configuration")) {
    assert(existsSync(join(app, "installation/delivery-settings.ts")), "delivery settings installer missing");
    assert.match(readFileSync(join(app, "lifecycle.mjs"), "utf8"), /installation\/delivery-settings\.ts/u);
  }
  // Run the script's own command line through the installed binary's absolute path.
  const [binary, ...scriptArgs] = String(manifest.scripts.settings).split(" ");
  const executable = join(app, "node_modules/.bin", binary!);
  const checked = JSON.parse(execute(executable, [...scriptArgs, "check", "--json"], app));
  assert.equal(checked.schemaVersion, 1);
  assert.equal(checked.state, "checked");
  assert.equal(checked.appValidation.state, "passed");
  const stock = checked.rows.find((row: { key: string }) => row.key === "inventory_renewal_protection");
  assert.equal(stock?.file.state, "present");
  assert.deepEqual(stock?.file.location, { file: "owned/store.config.ts", symbol: "inventory.renewalProtection" });
  assert.deepEqual(stock?.validation, { state: "valid" });
  assert.deepEqual(stock?.store, { state: "not-checked" });
  assert.match(execute(executable, [...scriptArgs, "list", "--goal", "free shipping"], app), /^offer\.freeShippingFromMinor \(/mu);
  for (const key of [
    ...(existsSync(join(app, "installation/account-cart.ts")) && /['"]offer\.savedCartDays['"]\s*:/u.test(settingsHostSource)
      ? ["offer.savedCartDays"] : []),
    ...(/['"]purchase\.deliveryAlignment['"]\s*:/u.test(settingsHostSource) ? ["purchase.deliveryAlignment"] : []),
    "offer.freeShippingFromMinor", "offer.subscriptionDiscountBps", "purchase.reservationMinutes",
    "subscriptionCreation.editWindowHours", "subscriptionOffers.deliveryCycles", "subscriptions.lifecycleNoticeRetryBudget",
  ]) {
    assert.equal(checked.rows.find((row: { key: string }) => row.key === key)?.validation.state, "valid", key);
  }
}

/** One offline MCP session against the installed binary. */
export function proveSettingsMcp(app: string, environment = isolatedConsumerEnv(), options?: { timeoutMs: number }) {
  const deadline = options && performance.now() + options.timeoutMs;
  const directory = mkdtempSync(join(app, ".settings-mcp-"));
  try {
    const appPath = join(directory, "logging-app.mjs");
    writeFileSync(appPath, `import { createSettingsBindings as bind } from "../${starterSettingsHost}";
export function createSettingsBindings(input) {
  console.log("app console log");
  process.stdout.write("app stdout log\\n");
  return bind(input);
}
`);
    const request = (id: number, method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const toolCall = (id: number, name: string, args = {}) => request(id, "tools/call", { name: `settings_${name}`, arguments: args });
    const key = "offer.freeShippingFromMinor";
    const nestedValue = "[".repeat(16000) + "null" + "]".repeat(16000);
    const malformedUtf8 = Buffer.concat([Buffer.from('{"jsonrpc":"2.0","method":"ping","id":"'),
      Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
    const init = request(2, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "packed-test", version: "1" } });
    const frames = [
      request(1, "initialize", { protocolVersion: "2025-06-18" }), init,
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      request(3, "tools/list"),
      toolCall(4, "list", { goal: "free shipping" }), toolCall(5, "show", { key }), toolCall(6, "explain", { keyOrCode: key }),
      toolCall(7, "check"), toolCall(8, "preview", { key: "inventory_renewal_protection", value: null }),
      "{", request(9, "unknown", []), toolCall(10, "show", { key, app: "ignored" }), toolCall(11, "show", { key: 1 }),
      toolCall(12, "unknown"), "x".repeat(1024 * 1024 + 1), request(13, "ping"),
      `{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"settings_preview","arguments":{"key":"inventory_renewal_protection","value":${nestedValue}}}}`,
      request(15, "ping"), malformedUtf8, request(16, "ping"),
    ];
    const executable = join(app, "node_modules/.bin/openlup");
    const timeoutError = (step: string) => new Error(
      `Settings MCP step "${step}" exceeded the shared ${options?.timeoutMs} ms subprocess deadline. Check the packed CLI's settings mcp handler for a stall.`,
    );
    const buildRunnerCode = (timeoutMs: number, cmd: string, cmdArgs: readonly string[]) => [
      'const { spawn } = require("node:child_process");',
      `const { timeoutMs, cmd, cmdArgs } = ${JSON.stringify({ timeoutMs, cmd, cmdArgs })};`,
      'const child = spawn(cmd, cmdArgs, { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });',
      'let timedOut = false;',
      'let escalateTimer;',
      'const killGroup = (signal) => {',
      '  if (!child.pid) return;',
      '  try { process.kill(process.platform === "win32" ? child.pid : -child.pid, signal); } catch {}',
      '};',
      'const timer = setTimeout(() => {',
      '  timedOut = true;',
      '  killGroup("SIGTERM");',
      '  escalateTimer = setTimeout(() => killGroup("SIGKILL"), 250);',
      '  escalateTimer.unref();',
      '}, Number(timeoutMs));',
      'child.stdout.pipe(process.stdout);',
      'child.stderr.pipe(process.stderr);',
      'process.stdin.pipe(child.stdin);',
      'child.stdin.on("error", () => {});',
      'child.on("error", () => { clearTimeout(timer); if (escalateTimer) clearTimeout(escalateTimer); process.exitCode = 74; process.stdin.destroy(); });',
      'child.on("close", (code, signal) => {',
      '  clearTimeout(timer);',
      '  if (escalateTimer) clearTimeout(escalateTimer);',
      '  process.stdin.destroy();',
      '  if (timedOut) { process.exitCode = 124; return; }',
      '  if (signal) { process.exitCode = 128; return; }',
      '  process.exitCode = code ?? 1;',
      '});',
    ].join("\n");
    const run = (step: string, args: readonly string[], input: string | Buffer) => {
      const remaining = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
      if (remaining !== undefined && remaining <= 0) throw timeoutError(step);
      if (remaining === undefined) {
        const result = spawnSync(executable, args, { cwd: app, env: environment, encoding: "utf8", input });
        assert.ifError(result.error);
        return result;
      }
      const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", buildRunnerCode(remaining, executable, args)], {
        cwd: app,
        env: environment,
        encoding: "utf8",
        input,
        timeout: remaining + 1_000,
        killSignal: "SIGKILL",
      });
      const error = result.error as NodeJS.ErrnoException | undefined;
      if (error?.code === "ETIMEDOUT" || result.status === 124) throw timeoutError(step);
      assert.ifError(error);
      return result;
    };
    const args = ["settings", "mcp", "--app", appPath];
    const input = Buffer.concat(frames.flatMap(frame => [typeof frame === "string" ? Buffer.from(frame) : frame, Buffer.from("\n")]));
    const session = run("five-tool exchange and frame recovery", args, input);
    assert.equal(session.status, 0);
    assert.match(session.stderr, /app console log\napp stdout log/u);
    const replies = session.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(replies.map(row => row.id), [1, 2, 3, 4, 5, 6, 7, 8, null, 9, 10, 11, 12, null, 13, 14, 15, null, 16]);
    const byId = new Map(replies.filter(row => row.id !== null).map(row => [row.id, row]));
    const discovery = init + "\n" + request(3, "tools/list") + "\n";
    for (const [step, prefixed] of [
      ["discovery with prefixed --app", ["settings", "--app", appPath, "mcp"]],
      ["discovery with prefixed --app=", ["settings", `--app=${appPath}`, "mcp"]],
      ["discovery with prefixed configuration and database URL",
        ["settings", "--configuration=supplements", "--database-url", "postgresql://probe@db.invalid/shop", "--app", appPath, "mcp"]],
    ] as const) {
      const alternate = run(step, prefixed, discovery);
      assert.equal(alternate.status, 0);
      assert.deepEqual(alternate.stdout.trimEnd().split("\n").map(line => JSON.parse(line)), [byId.get(2), byId.get(3)]);
    }
    const missing = run("missing app refusal", ["settings", "--app", join(directory, "missing.mjs"), "mcp"], discovery);
    assert.equal(missing.status, 74);
    assert.equal(missing.stdout, "");
    assert.equal(missing.stderr, "Settings app: Check the --app path and the createSettingsBindings export.\n");
    const malformed = run("missing --app value refusal", ["settings", "--app", "--configuration", "mcp"], discovery);
    assert.equal(malformed.status, 64);
    assert.match(malformed.stdout, /Supply a value for --app/u);
    assert.equal(malformed.stderr, "");
    assert.equal(byId.get(2).result.protocolVersion, "2025-06-18");
    const listing = byId.get(3).result;
    const tools: { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { additionalProperties?: boolean }; outputSchema?: object }[] = listing.tools;
    assert.deepEqual(tools.map(tool => tool.name), ["settings_list", "settings_show", "settings_explain", "settings_check", "settings_preview"]);
    assert(tools.every(tool => tool.inputSchema.additionalProperties === false && tool.outputSchema && tool.annotations?.readOnlyHint));
    const results = [4, 5, 6, 7, 8].map(id => byId.get(id).result);
    const [list, show, explained, checked, preview] = results;
    assert((list?.structuredContent?.entries as { key: string }[]).some(entry => entry.key === key));
    assert.deepEqual(show?.structuredContent?.observation, { state: "file", configuration: "supplements", value: 1000 });
    assert.equal((explained?.structuredContent?.setting as { key: string }).key, key);
    assert.equal(checked?.structuredContent?.state, "checked");
    assert.equal(preview?.isError, true);
    assert.equal((preview.structuredContent?.refusal as { code: string }).code, "commerce_setting_preview_connection_required");
    assert.deepEqual([1, 9, 10, 11, 12].map(id => byId.get(id).error.code), [-32602, -32601, -32602, -32602, -32602]);
    assert.deepEqual(byId.get(14).error, { code: -32602, message: "Invalid tool or arguments. See tools/list." });
    assert.deepEqual(replies.filter(row => row.id === null).map(row => row.error), [
      { code: -32700, message: "Parse error" }, { code: -32600, message: "Message exceeds 1 MiB" }, { code: -32700, message: "Parse error" },
    ]);
    for (const id of [13, 15, 16]) assert.deepEqual(byId.get(id).result, {});
    const badUrl = "--database-url=postgresql://probe@db.invalid/";
    const refused = run("invalid database URL refusal", [...args, badUrl], init);
    assert.equal(refused.status, 64);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /database path segment/u);
    const prefixedRefusal = run("prefixed invalid database URL refusal", ["settings", "--app", appPath, badUrl, "mcp"], init);
    assert.deepEqual([prefixedRefusal.status, prefixedRefusal.stdout, prefixedRefusal.stderr],
      [refused.status, refused.stdout, refused.stderr]);
    return { listing, results };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
