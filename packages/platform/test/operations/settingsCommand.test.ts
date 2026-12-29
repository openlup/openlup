import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z, type ZodType } from "zod";
import { bindInstalledSettings, defineAppSetting, runSettingsCommand, type SettingsAppBindings } from "../../src/operations/server/index.js";
import * as settingsCommandSupport from "../../src/operations/server/settingsCommandSupport.js";
import { explainSetting, invalidSettingsCommand, listSettings, previewSetting, refuseSettingsPreview, showSetting } from "../../src/operations/server/settingsRead.js";

import { callSettingsTool, settingsMcpContext, settingsMcpTools } from "../../src/operations/server/settingsMcp.js";
import { renewalStockProtectionPreviewResult } from "../../src/inventory/renewalStockProtection.js";
import { applyTaxCoverageRevision, bindTaxCoverageReader } from "../../src/tax/index.js";

const key = "inventory_renewal_protection";
const url = "postgresql://sample@read.invalid/shop";
const fourDnsLabels = Array.from({ length: 4 }, () => "a".repeat(63)).join(".");
const databaseOptions = {
  host: "read.invalid", port: 5432, user: "sample", password: expect.any(Function), database: "shop", ssl: false,
};
const asOf = new Date(0).toISOString();
const refusalPrefix = "commerce_setting_preview_";

async function run(
  argv: string[],
  options: { stdin?: string; host?: Parameters<typeof runSettingsCommand>[2] } = {},
  command = runSettingsCommand,
) {
  const write = vi.fn<(line: string) => void>();
  const readStdin = vi.fn(async () => options.stdin ?? "");
  const warn = vi.fn<(line: string) => void>();
  const exit = await command(argv, { write, warn, readStdin }, options.host);
  expect(write).toHaveBeenCalledTimes(1);
  const output = write.mock.calls[0]![0];
  return { exit, output, readStdin, warnings: warn.mock.calls.flat() };
}

it("admits a private password descriptor and withholds its bytes from every result", async () => {
  const privateValue = randomBytes(32).toString("hex");
  const entry = new URL("../../src/operations/server/settingsCommand.ts", import.meta.url).href;
  const program = `import { argv } from "node:process";
    import { runSettingsCommand } from ${JSON.stringify(entry)};
    const status = await runSettingsCommand(JSON.parse(argv[1]), {
      write: line => process.stdout.write(line), warn: line => process.stderr.write(line),
      readStdin: async () => { let input = ''; for await (const chunk of process.stdin) input += chunk; return input; },
    }, { bind: async ({database}) => {
      if (typeof database?.password !== 'function' || !/^[a-f0-9]{64}$/.test(database.password())) throw Error('binding shape');
      return { previewers: { inventory_renewal_protection: async () => ({ effects: [], uncertainty: [] }) } };
    }});
    process.exitCode = status;`;
  const connected = ["preview", key, "--value", "-", "--database-url", url, "--database-password-fd", "3", "--json"];
  const invoke = async (argv: string[], line: Buffer | string | number | null, keepOpen = false) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, JSON.stringify(argv)],
      { stdio: ["pipe", "pipe", "pipe", typeof line === "number" ? line : line === null ? "ignore" : "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", bytes => chunks.push(bytes));
    child.stderr.on("data", bytes => chunks.push(bytes));
    child.stdin.on("error", () => {});
    child.stdin.end('{"revision":"descriptor-fixture","renewalProtectionDays":21}');
    const descriptor = child.stdio[3];
    if (line !== null && typeof line !== "number" && descriptor && "write" in descriptor) {
      descriptor.on("error", () => {});
      if (keepOpen) descriptor.write(line);
      else descriptor.end(line);
    }
    const [exit] = await once(child, "close");
    const output = Buffer.concat(chunks).toString();
    expect(!output.includes(privateValue)).toBe(true);
    return { exit, output };
  };
  const line = privateValue + "\n";
  const accepted = await invoke(connected, line);
  expect(accepted.exit).not.toBe(64);
  expect(accepted.output).not.toContain('"path":["database-password-fd"]');
  const directory = mkdtempSync(join(tmpdir(), "openlup-settings-descriptor-"));
  try {
    const path = join(directory, "fixture");
    writeFileSync(path, line, { mode: 0o600 });
    const file = openSync(path, "r");
    try { expect((await invoke(connected, file)).exit).toBe(64); }
    finally { closeSync(file); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  for (const [argv, data, keepOpen] of [
    [connected, null], [connected, ""], [connected, privateValue], [connected, line + line],
    [connected, privateValue.repeat(65) + "\n"], [connected, Buffer.from([255, 10])], [connected, privateValue, true],
    [[...connected, "--database-url", url], line],
    [connected.map(arg => arg === url ? "postgresql://sample:fixture@read.invalid/shop" : arg), line],
    [connected.map(arg => arg === "3" ? "4" : arg), line],
    [[...connected, "--database-password-fd", "3"], line],
    [["list", "--database-password-fd", "3", "--json"], line],
    [["show", key, "--database-password-fd", "3", "--json"], line],
    [["mcp", "--database-password-fd", "3"], line],
  ] as const) expect((await invoke([...argv], data, keepOpen)).exit).toBe(64);
}, 30_000);

const document = (result: object) =>
  JSON.stringify("schemaVersion" in result ? result : { schemaVersion: 1, ...result }) + "\n";

// The package command classifies malformed command lines as usage (64), where
// the starter used exit 1 for all refusals.
it.each([
  ["misplaced flag", ["show", key, "--sku", "A"]],
  ["configuration outside preview", ["list", "--configuration", "coffee"]],
  ["as-of outside preview", ["explain", key, "--as-of", asOf]],
  ["database URL outside a connected command", ["list", "--database-url", url]],
  ["unexpected positional", ["list", "foo"]],
  ["surplus show positional", ["show", key, "extra"]],
  ["surplus explain positional", ["explain", key, "extra"]],
  ["show without key", ["show"]],
  ["explain without key", ["explain"]],
  ["unknown command", ["other", key]],
  ["absent command", []],
] as const)("rejects %s as usage", async (_, argv) => {
  const { exit, output } = await run([...argv, "--json"]);
  expect(exit).toBe(64);
  expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, refusal: { code: "commerce_setting_read_input_invalid", path: [] } });
});

it.each([
  [[], ["--sku"], "sku", "Supply a value for --sku as shown in preview help."],
  [["--app", "./app.ts"], ["--sku", "--json"], "sku", "Supply a value for --sku as shown in preview help."],
  [[], ["--sku-extra=sample"], "sku-extra", "Unknown option --sku-extra. See preview help."],
  [[], ["--bad+name"], "bad+name", "Unknown option --bad+name. See preview help."],
  [[], ["-x"], "x", "Unknown option -x. See preview help."],
  [[], ["--json=1"], "json", "Supply a value for --json as shown in preview help."],
  [[], ["--value", "-1"], "value", "Supply a value for --value as shown in preview help."],
] as const)("names the offending preview option in %j %j", async (prefix, flags, option, hint) => {
  const { exit, output } = await run([...prefix, "preview", key, "--value", "{}", "--json", ...flags]);
  expect(exit).toBe(64);
  expect(output).toBe(document(refuseSettingsPreview(refusalPrefix + "input_invalid", { path: [option], hint })));
});

it.each([
  // Tool-wide usage refusals now identify the offending option as well.
  [["list", "--foo"], "foo", "Unknown option --foo. See settings help."],
  [["list", "--goal"], "goal", "Supply a value for --goal as shown in settings help."],
  [["list", "--help", "--foo"], "foo", "Unknown option --foo. See settings help."],
] as const)("names the offending settings option in %j", async (argv, option, hint) => {
  const { exit, output } = await run(["--json", ...argv]);
  expect(exit).toBe(64);
  const { refusal } = invalidSettingsCommand();
  expect(output).toBe(document({ refusal: { ...refusal, path: [option], hint } }));
});

it("names --goal when used with show", async () => {
  const { exit, output } = await run(["show", key, "--goal", "stock", "--json"]);
  expect(exit).toBe(64);
  expect(JSON.parse(output).refusal).toMatchObject({
    code: "commerce_setting_read_input_invalid", path: ["goal"], hint: "Use --goal with list.",
  });
});

it.each([
  ["omitted URL", undefined, null],
  ["empty URL", "", "Supply a canonical postgres:// or postgresql:// URL"],
  ["database dot segment", `${url}/../west`, "Remove whitespace and dot segments"],
  ["dot segment spelled with escapes", `${url}/%2e%2e/west`, "Remove whitespace and dot segments"],
  ["surrounding whitespace", ` ${url} `, "Remove whitespace and dot segments"],
  ["raw control character", url.replace("sample", "sam\tple"), "Supply a canonical"],
  ["uppercase scheme", url.replace("postgresql:", "POSTGRESQL:"), "Supply a canonical"],
  ["empty serialized password", url.replace("@", ":@"), "write an empty password without the colon"],
  ["IPv6 field with leading zeros", url.replace("read.invalid", "[2001:0db8::1]"), "lowercase hexadecimal without leading zeros for IPv6"],
  ["compressed single IPv6 zero field", url.replace("read.invalid", "[2001:db8::1:2:3:4:5]"), "write a single zero field as 0"],
  ["unclosed IPv6 bracket", url.replace("read.invalid", "[2001:db8::1"), "Use brackets and lowercase hexadecimal"],
  ...["", "not-a-port", "65536"].map(port => [`noncanonical or unparseable port ${port}`, url.replace("/shop", `:${port}/shop`), "port from 1 to 65535"] as const),
  ["zero-padded port", url.replace("/shop", ":05433/shop"), "1 to 65535 without leading zeros"],
  ["postgres scheme", url.replace("postgresql:", "postgres:"), {}],
  ["postgresql scheme", url, {}],
  ["wrong scheme", url.replace("postgresql:", "https:"), "Use the postgres:// or postgresql:// scheme"],
  ["IPv4", url.replace("read.invalid", "192.0.2.1"), { host: "192.0.2.1" }],
  ...["192.0.2.010", "192.0.010.1", "192.0.2", "192.0.2.256", "read.123", "0xc0000201", "0xc0.0.2.0x1", "0x7f.0x", "read.0xface"].map(host =>
    [`ambiguous IPv4 spelling ${host}`, url.replace("read.invalid", host), "Write IPv4 as four decimal octets from 0 to 255 separated by dots, without leading zeros"] as const),
  ["DNS label starting with 0x", url.replace("read.invalid", "read.0xcloud"), { host: "read.0xcloud" }],
  ["63-character DNS label", url.replace("read", "a".repeat(63)), { host: `${"a".repeat(63)}.invalid` }],
  ["64-character DNS label", url.replace("read", "a".repeat(64)), "Keep each DNS label to 63 characters"],
  ["253-character DNS name", url.replace("read.invalid", fourDnsLabels.slice(2)), { host: fourDnsLabels.slice(2) }],
  ["255-character DNS name with four 63-character labels", url.replace("read.invalid", fourDnsLabels), "the name to 253 characters"],
  ["IPv6", url.replace("read.invalid", "[2001:db8::1]"), { host: "2001:db8::1" }],
  ["missing host", url.replace("sample@read.invalid", ""), "postgresql://user@host/database"],
  ["socket hostname", url.replace("read.invalid", "%2Ffake%2Fsocket"), "Replace an escaped, socket or comma-separated host"],
  ["escaped hostname", url.replace("read", "%72ead"), "Replace an escaped, socket or comma-separated host"],
  ["comma-separated hosts", url.replace("read.invalid", "read.invalid,backup.invalid"), "Replace an escaped, socket or comma-separated host"],
  ["non-DNS host", url.replace("read.invalid", "bad..invalid"), "Use one lowercase DNS name"],
  ["DNS label ending in a hyphen", "postgresql://sample@read-.invalid/shop", "Each label must begin and end with a letter or digit"],
  ["uppercase host", "postgresql://sample@Read.invalid/shop", "Use one lowercase DNS name"],
  ...[1, 5432, 65535].map(port => [`explicit port ${port}`, url.replace("/shop", `:${port}/shop`), { port }] as const),
  ["port zero", url.replace("/shop", ":0/shop"), "port from 1 to 65535"],
  ["missing user", url.replace("sample@", ""), "Name the PostgreSQL username"],
  ["empty user", url.replace("sample@", ":fake@"), "Name the PostgreSQL username"],
  ["missing database path", url.replace("/shop", ""), "one non-empty database path segment"],
  ["empty database path", url.replace("shop", ""), "one non-empty database path segment"],
  ["multiple database path segments", `${url}/west`, "one non-empty database path segment"],
  ["escaped credentials and database", "postgresql://some%40user:fake%25%252F@read.invalid/shop%2Fwest",
    { user: "some@user", password: "fake%%2F", database: "shop/west" }],
  ["bad username escape", url.replace("sample", "sample%"), "valid UTF-8 URL components"],
  ["bad password escape", url.replace("@", ":sample%Q1@"), "valid UTF-8 URL components"],
  ["bad database UTF-8", `${url}%FF`, "valid UTF-8 URL components"],
  ["escaped control character", url.replace("@", ":fake%00@"), "without control characters"],
  ["63-byte username and database", url.replace("sample", encodeURIComponent("é".repeat(31) + "x")).replace("shop", "x".repeat(63)),
    { user: "é".repeat(31) + "x", database: "x".repeat(63) }],
  ["64-byte database", url.replace("shop", "x".repeat(64)), "at most 63 bytes each in UTF-8"],
  ["64-byte multibyte username", url.replace("sample", encodeURIComponent("é".repeat(32))), "at most 63 bytes each in UTF-8"],
  ["64-byte multibyte database", url.replace("shop", encodeURIComponent("é".repeat(32))), "at most 63 bytes each in UTF-8"],
  ["fragment", `${url}#section`, "Remove the fragment"],
  ["empty fragment", `${url}#`, "Remove the fragment"],
  ["disabled TLS", `${url}?sslmode=disable`, {}],
  ...["require", "verify-full"].map(mode => [`TLS ${mode}`, `${url}?sslmode=${mode}`,
    { ssl: { rejectUnauthorized: true, host: "read.invalid" } }] as const),
  ["IPv6 TLS peer", `${url.replace("read.invalid", "[2001:db8::1]")}?sslmode=verify-full`,
    { host: "2001:db8::1", ssl: { rejectUnauthorized: true, host: "2001:db8::1" } }],
  ["unlisted TLS mode", `${url}?sslmode=prefer`, "a single sslmode"],
  ["empty TLS mode", `${url}?sslmode=`, "a single sslmode"],
  ["bad query escape", `${url}?sslmode=disable%`, "a single sslmode"],
  ["invalid query UTF-8", `${url}?sslmode=%FF`, "works with verified TLS under Node's trust store"],
  ["escaped query name", `${url}?%73slmode=disable`, "a single sslmode"],
  ["repeated TLS mode", `${url}?sslmode=disable&sslmode=require`, "a single sslmode"],
  ["repeated TLS mode by encoded name", `${url}?sslmode=disable&%73slmode=require`, "a single sslmode"],
  ...["host", "hostaddr", "port", "dbname", "user", "password", "options", "service", "socket", "sslrootcert", "other"]
    .map(name => [`disallowed ${name} option`, `${url}?${name}=fake`, "works with verified TLS under Node's trust store"] as const),
  ["bare query", `${url}?`, "a single sslmode"],
  ["empty query field", `${url}?sslmode=disable&`, "?sslmode=disable, ?sslmode=require or ?sslmode=verify-full"],
] as const)("admits settings database URLs: %s", async (_, databaseUrl, expected) => {
  for (const command of [["show", key], ["preview", key, "--value", "{}"]]) {
    const isPreview = command[0] === "preview";
    const bind = vi.fn(async (_input: Parameters<NonNullable<Parameters<typeof runSettingsCommand>[2]>["bind"]>[0]) => ({
      readers: { [key]: async () => ({ present: false as const }) },
      previewers: { [key]: async () => ({ schemaVersion: 1 as const }) },
    }));
    const flags = databaseUrl === undefined ? [] : [`--database-url=${databaseUrl}`];
    const { exit, output, warnings } = await run([...command, ...flags, "--json"], { host: { bind } });
    if (typeof expected === "string") {
      expect(exit).toBe(64);
      expect(JSON.parse(output).refusal).toMatchObject({ path: ["database-url"], hint: expect.stringContaining(expected),
        code: isPreview ? refusalPrefix + "input_invalid" : "commerce_setting_read_input_invalid" });
      const text = await run([...command, ...flags], { host: { bind } });
      expect(text.exit).toBe(64);
      expect(text.output).toContain(expected);
      expect(output + text.output + text.warnings.join("\n")).not.toMatch(/read\.invalid|backup\.invalid|sample|fake/iu);
      expect([...warnings, ...text.warnings]).toEqual([]);
      expect(bind).not.toHaveBeenCalled();
    } else if (expected === null) {
      expect(exit).toBe(isPreview ? 1 : 0);
      if (isPreview) expect(JSON.parse(output).refusal.code).toBe(refusalPrefix + "connection_required");
      expect(bind).not.toHaveBeenCalled();
    } else {
      expect(exit).toBe(0);
      expect(bind).toHaveBeenCalledExactlyOnceWith({ database: { ...databaseOptions, ...expected }, app: undefined, configuration: undefined });
      const password = bind.mock.calls[0]![0].database?.password;
      if (typeof password === "function") expect(password()).toBe("");
    }
  }
});

it.each([
  [["-"], "{}", {}, 1],
  [["=-1"], undefined, -1, 0],
  [["", "null"], undefined, null, 0],
] as const)("decodes --value %j exactly once", async ([arg, following], stdin, expected, reads) => {
  const skus = ["SKU-1", "SKU-2", "SKU-1"];
  const proposed = { schemaVersion: 1 as const, validation: { state: "invalid" } };
  const preview = vi.fn(async () => proposed);
  const close = vi.fn(async () => {});
  const bindings = { previewers: { [key]: preview }, close };
  const bind = vi.fn(async () => bindings);
  const args = arg.startsWith("=") ? ["--value" + arg] : ["--value", arg || following!];
  const { exit, output, readStdin } = await run(["preview", key, ...args, "--database-url", url, "--app", "./app.mjs",
    "--configuration", "sample", "--as-of", asOf, ...skus.flatMap(sku => ["--sku", sku]), "--json"], { host: { bind }, stdin });
  expect(exit).toBe(0);
  expect(output).toBe(document(await previewSetting({ key, proposed: expected, skus, asOf }, bindings.previewers)));
  expect(bind).toHaveBeenCalledExactlyOnceWith({ database: databaseOptions, app: "./app.mjs", configuration: "sample" });
  expect(preview).toHaveBeenNthCalledWith(1, expected, { skus: skus.slice(0, 2), asOf, refuse: refuseSettingsPreview });
  expect(close).toHaveBeenCalledTimes(1);
  expect(readStdin).toHaveBeenCalledTimes(reads);
});

it.each([
  // --value now names the proposal; invalid syntax/input exits 64.
  ["missing proposal", key, [], "input_invalid", ["proposed"], 64],
  ["positional proposal", key, ["{}"], "input_invalid", ["proposed"], 64],
  ["surplus positional proposal", key, ["--value", "{}", "{}"], "input_invalid", ["proposed"], 64],
  ["repeated proposal with malformed first value", key, ["--value", "{", "--value={}", "--database-url", url], "input_invalid", ["value"], 64],
  ["repeated proposal with valid values", key, ["--value", "{}", "--value", "{}", "--database-url", url], "input_invalid", ["value"], 64],
  ["repeated proposal with stdin first", key, ["--value", "-", "--value", "{}", "--database-url", url], "input_invalid", ["value"], 64],
  ["malformed proposal", key, ["--value", "{"], "json_invalid", ["proposed"], 64],
  ["empty proposal", key, ["--value="], "json_invalid", ["proposed"], 64],
  ["malformed proposal before URL", key, ["--value", "{", "--database-url", "postgresql://"], "json_invalid", ["proposed"], 64],
  ["bad instant", key, ["--value", "{}", "--as-of", "yesterday"], "input_invalid", ["asOf"], 64],
  ["empty SKU", key, ["--value", "{}", "--sku", ""], "input_invalid", ["skus"], 64],
  ["nonfinite proposal", key, ["--value", "1e999"], "input_invalid", ["proposed"], 64],
  ["nonfinite proposal under an own key", key, ["--value", '{"outer":{"__proto__":1e400}}'], "input_invalid", ["proposed"], 64],
  ["unknown key", "unknown", ["--value", "{}"], "unknown", ["key"], 1],
  ["unsupported key", "checkout_recovery_reminders", ["--value", "{}"], "preview_unsupported", ["key"], 1],
  ["missing database URL", key, ["--value", "{}"], "connection_required", [], 1],
] as const)("reports preview refusal for %s", async (_, setting, argv, code, path, status) => {
  const bind = vi.fn();
  const { exit, output, readStdin } = await run(["preview", setting, ...argv, "--json"], { host: { bind } });
  expect(exit).toBe(status);
  expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, refusal: { code:
    code === "unknown" || code === "preview_unsupported" ? "commerce_setting_" + code : refusalPrefix + code, path } });
  expect(bind).not.toHaveBeenCalled();
  expect(readStdin).not.toHaveBeenCalled();
});

it("uses the same dispatcher bytes for offline results and refusals", async () => {
  const reminder = "checkout_recovery_reminders";
  const cases = [
    [["list", "--goal", "renewal stock"], listSettings({ goal: "renewal stock" }), 0],
    [["list", "--goal", " "], listSettings({ goal: " " }), 64],
    [["show", reminder], await showSetting({ key: reminder }), 0],
    [["show", "unknown"], await showSetting({ key: "unknown" }), 1],
    [["explain", "commerce_setting_unknown"], explainSetting("commerce_setting_unknown"), 0],
    [["explain", reminder], explainSetting(reminder), 0],
    [["explain", "unknown"], explainSetting("unknown"), 1],
    [["preview", reminder, "--value", "{}"], await previewSetting({ key: reminder, proposed: {} }), 1],
    [["preview", key, "--value", "{}"], await previewSetting({ key, proposed: {} }), 1],
  ] as const;
  const bind = vi.fn();
  for (const [argv, represented, expectedExit] of cases) {
    const { exit, output } = await run([...argv, "--json"], { host: { bind } });
    expect(exit).toBe(expectedExit);
    expect(output).toBe(document(represented));
  }
  expect(bind).not.toHaveBeenCalled();
});

it.each([
  ["text", [], "No settings matched the goal.\nTry fewer or different words, or run list without --goal.\n"],
  ["json", ["--json"], '{"schemaVersion":1,"entries":[]}\n'],
] as const)("renders an empty list in %s", async (_, flags, expected) => {
  const { exit, output } = await run(["list", "--goal", "qzxunique", ...flags]);
  expect(exit).toBe(0);
  expect(output).toBe(expected);
});

it("signals partialMatch only on partial goal matches in list text and JSON", async () => {
  const partialJson = await run(["list", "--goal", "renewal qzxunique", "--json"]);
  expect(partialJson.exit).toBe(0);
  expect(JSON.parse(partialJson.output)).toMatchObject({ schemaVersion: 1, partialMatch: true });
  const partialText = await run(["list", "--goal", "renewal qzxunique"]);
  expect(partialText.exit).toBe(0);
  expect(partialText.output.startsWith("Partial matches (not all goal words matched):\n")).toBe(true);

  const exactJson = await run(["list", "--goal", "renewal", "--json"]);
  expect(exactJson.exit).toBe(0);
  expect(JSON.parse(exactJson.output)).not.toHaveProperty("partialMatch");
  const exactText = await run(["list", "--goal", "renewal"]);
  expect(exactText.exit).toBe(0);
  expect(exactText.output).not.toContain("Partial matches");
});

it.each([
  ["list result", ["list", "--goal", "inventory buffer"], "inventory_renewal_protection (installed, preview)"],
  ["compact list reason", ["list", "--goal", "shipping.addressRegions"],
    "\n  Checkout destinations v2 support configurable region rules through shipping.addressPolicy, whereas the v1 customer saved-address book and postal-code requirement remain fixed.\n  Change: docs/guide/"],
  ["text refusal", ["show", "unknown"], "commerce_setting_unknown"],
  ["text explanation", ["explain", "commerce_setting_unknown"], "commerce_setting_unknown"],
  ["text provenance", ["show", key], "Basis: reference-code (matches the reference deployment’s code)"],
  ["text neutral basis", ["show", "savedAddressValidation"], "Basis: neutral\n"],
  ["text absent behavior", ["explain", "checkout_recovery_reminders"], "Unpinned checkout recovery episodes"],
] as const)("renders %s through the package command", async (name, argv, expected) => {
  const { exit, output } = await run([...argv]);
  expect(exit).toBe(name === "text refusal" ? 1 : 0);
  expect(output).toContain(expected);
});

it.each([
  [key, undefined, true, 0, undefined],
  ["unknown", "./app.ts", false, 1, undefined],
  ["subscriber_winback_policy", undefined, false, 1, "Pass --app <module> that supplies a reader for this setting."],
  ["subscriber_winback_policy", "./app.ts", false, 1, "No connected reader exists for this key. Omit --database-url for offline discovery."],
  ["savedAddressValidation", undefined, false, 0, undefined],
] as const)("shows %s with database URL and app %s", async (setting, app, hasReader, expectedExit, hint) => {
  const readers = hasReader ? { [setting]: async () => ({ present: false as const }) } : {};
  const bind = vi.fn(async () => ({ readers }));
  const { exit, output } = await run(["show", setting, "--database-url", url, "--json", ...(app ? ["--app", app] : [])], { host: { bind } });
  expect(exit).toBe(expectedExit);
  if (hint) {
    const parsed = JSON.parse(output);
    expect(parsed).toMatchObject({
      refusal: { code: "commerce_setting_read_unavailable", path: ["key"], hint },
    });
    expect(parsed.refusal.rule).not.toContain("SELECT");
    expect(parsed.refusal.remediation.action).not.toContain("SELECT");
    expect(parsed.refusal.remediation.retry).toBe(app === undefined);
    expect(parsed.refusal.remediation.command).toBe("npm --silent run settings -- show <key> --json");
  }
  else expect(output).toBe(document(await showSetting({ key: setting }, readers)));
  // A connected request only needs a binding for a known installed key.
  expect(bind).toHaveBeenCalledTimes(setting === "savedAddressValidation" || setting === "unknown" ? 0 : 1);
});

it.each([
  ["factory permission denied", "bind", "42501"],
  ["missing app module", "import", undefined],
  ["reader permission denied", "read", "42501"],
  ["CONNECT denied during startup", "read", "42501"],
  ["reader function missing", "read", "42883"],
  ["reader relation missing", "read", "42P01"],
  ["connection reset", "read", "ECONNRESET"],
  ["TLS certificate expired", "read", "CERT_HAS_EXPIRED"],
  ["driver initialization", "bind", undefined],
  ["cleanup hook threw", "close", undefined],
  ["generic reader error", "read", undefined],
  ["no reader registered", "missing", undefined],
  ["factory throws an unbound code", "bind", "tax_coverage_reader_unbound"],
  ["reader throws an unbound code", "read", "tax_coverage_reader_unbound"],
  ["cleanup throws an unbound code", "close", "tax_coverage_reader_unbound"],
  ["factory throws a throwing code getter", "bind", "throwing getter"],
  ["reader throws a throwing code getter", "read", "throwing getter"],
  ["cleanup throws a throwing code getter", "close", "throwing getter"],
  ["managed or unbound reader", "unbound", undefined],
] as const)("shows only the coverage remedy in text, JSON and MCP for %s", async (failure, stage, code) => {
  const error = new Error(failure === "driver initialization" ? "NODE_PG_FORCE_NATIVE" : `Private fixture detail: ${failure}`);
  const codeGetter = code === "throwing getter"
    ? vi.fn(() => { throw new Error("Fixture code was inspected"); }) : undefined;
  if (codeGetter) Object.defineProperty(error, "code", { get: codeGetter });
  else if (code) Object.assign(error, { code });
  const query = vi.fn(async () => {
    if (stage === "read") throw error;
    return { rows: [] };
  });
  const readCoverage = bindTaxCoverageReader({ query }, { installationRef: "store-a", accountRef: "account-a" });
  const read = vi.fn(async () => stage === "unbound" ? { refusal: "tax_coverage_reader_unbound" } : readCoverage());
  const close = vi.fn(async () => { if (stage === "close") throw error; });
  const app = failure === "driver initialization" ? undefined
    : stage === "import" ? "./missing-settings-app.mjs" : "./settings.mjs";
  const bind = vi.fn(async ({ app }: { app?: string }) => {
    if (stage === "bind") throw error;
    if (stage === "import") return import(new URL(app!, import.meta.url).href);
    return { readers: stage === "missing" ? {} : { "tax.coverage": read }, close };
  });
  const host = { bind };
  const argv = ["show", "tax.coverage", "--database-url", url, ...(app ? ["--app", app, "--configuration", "sample"] : [])];
  const unbound = stage === "unbound";
  const action = unbound
    ? "Use a qualified native PostgreSQL installation; managed installations do not supply tax coverage history (documented limitation)."
    : "The connected coverage read failed. Check the app binding, the database connection and its TLS settings, the role's connect and EXECUTE privileges, and that this release's migrations are installed on a native database; then run the same command again.";
  const command = unbound ? { command: "openlup settings show tax.coverage --app <module> --database-url <read-capable-url> --json" } : {};
  const refusal = {
    code: "commerce_setting_read_unavailable", path: ["key"],
    rule: "A connected read requires an accessible, valid settings row or confirmed absence.",
    hint: unbound ? "Bind the native reader to the intended installation and account." : "Read with an authorized settings reader for the intended store.",
    remediation: { retry: true, action, ...command },
  };
  const result = { schemaVersion: 1, refusal };
  const buildRefusal = codeGetter ? vi.spyOn(settingsCommandSupport, "refuseCoverageRead") : undefined;
  const json = await run([...argv, "--json"], { host }).then(output => {
    if (buildRefusal) {
      expect(buildRefusal).toHaveBeenCalledOnce();
      const built = buildRefusal.mock.results[0];
      if (built?.type !== "return") throw new Error("Expected an internal coverage refusal.");
      const cause = Object.getOwnPropertyDescriptor(built.value.refusal, "cause");
      expect(cause?.value).toBe(error);
      expect(cause?.enumerable).toBe(false);
    }
    return output;
  }).finally(() => buildRefusal?.mockRestore());
  expect(json.exit).toBe(74);
  expect(JSON.parse(json.output)).toEqual(result);

  const text = await run(argv, { host });
  expect(text.exit).toBe(74);
  expect(text.output).toBe([refusal.code, refusal.rule, refusal.hint, action, ...Object.values(command), ""].join("\n"));

  const tool = settingsMcpTools(renewalStockProtectionPreviewResult).find(row => row.command === "show")!;
  const response = await callSettingsTool(tool, { key: "tax.coverage" }, {
    "database-url": url, ...(app ? { app, configuration: "sample" } : {}),
  }, host);
  expect(response).toEqual({ isError: true, structuredContent: result, content: [{ type: "text", text: json.output.trimEnd() }] });
  expect(bind).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledTimes(stage === "read" || stage === "close" || unbound ? 3 : 0);
  expect(query).toHaveBeenCalledTimes(stage === "read" || stage === "close" ? 3 : 0);
  if (stage === "close") expect(close).toHaveBeenCalledTimes(3);
  if (codeGetter) expect(codeGetter).not.toHaveBeenCalled();
});

it("shows a recorded policy override and closes the connected reader", async () => {
  const value = { revision: "installed", renewalProtectionDays: 14 };
  const read = vi.fn(async () => ({ present: true as const, value, revision: value.revision }));
  const close = vi.fn(async () => {});
  const { exit, output } = await run(["show", key, "--database-url", url, "--json"], {
    host: { bind: async () => ({ readers: { [key]: read }, close }) },
  });
  expect(exit).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ observation: { state: "override", value, revision: value.revision } });
  expect(read).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("names --app when connected preview lacks a stock binding", async () => {
  const host = { bind: vi.fn(async () => ({})) };
  const { exit, output } = await run(["preview", key, "--value", "{}", "--database-url", url, "--json"], { host });
  expect(exit).toBe(1);
  expect(JSON.parse(output).refusal).toMatchObject({
    code: refusalPrefix + "connection_required", path: ["app"], hint: expect.stringContaining("--app"),
  });
});

const canonicalUrlHint = "Supply a canonical postgres:// or postgresql:// URL with a host, username and database. Use brackets and lowercase hexadecimal without leading zeros for IPv6, compress the first longest run of two or more zero fields to ::, and write a single zero field as 0. Omit the port or use a port from 1 to 65535 without leading zeros, and write an empty password without the colon. Remove whitespace and dot segments.";
it.each([
  [["preview", "--value", "{}"], ["key"], "Pass the setting key and one proposed JSON value with --value."],
  [["preview", key, "--value", "{}", "--goal", "stock"], ["goal"], "Use --goal with list."],
  [["preview", key, "--value", "{}", "--database-url="], ["database-url"], canonicalUrlHint],
  [["preview", "--database-url="], ["database-url"], canonicalUrlHint],
  [["preview", key, "--value", "{}", "--database-url", "postgresql:///shop"], ["database-url"], "Name the TCP host using the postgresql://user@host/database form."],
] as const)("names the invalid preview argument in %j", async (argv, path, hint) => {
  const { exit, output } = await run([...argv, "--json"]);
  expect(exit).toBe(64);
  expect(output).toBe(document(refuseSettingsPreview(refusalPrefix + "input_invalid", { path, hint })));
});

it("uses an app-owned checkout reader without falling back to catalogue timing", async () => {
  const reminder = "checkout_recovery_reminders";
  const app = "./app.ts";
  const readers = { [reminder]: async () => ({ present: false as const, effective: { checkoutRecovery: [] } }) };
  const host = { bind: vi.fn(async () => ({ readers })) };
  const { exit, output } = await run(["show", reminder, "--database-url", url, "--app", app, "--json"], { host });
  expect(exit).toBe(0);
  expect(output).toBe(document(await showSetting({ key: reminder }, readers)));
  expect(host.bind).toHaveBeenCalledExactlyOnceWith({ database: databaseOptions, app, configuration: undefined });
});

it("prints the reason and reference for a fact without value fields", async () => {
  const key = "shipping.addressRegions";
  const { exit, output } = await run(["show", key]);
  expect(exit).toBe(0);
  const reason = "Checkout destinations v2 support configurable region rules through shipping.addressPolicy, whereas the v1 customer saved-address book and postal-code requirement remain fixed.";
  expect(output.split(reason)).toHaveLength(2);
  expect(output).toContain("Change: docs/guide/");
  expect(output).not.toContain("Default:");
});

it.each([
  ["unknown configuration without URL", "unknown-store", []],
  ["empty configuration without URL", "", []],
  ["configuration URL redacted", "postgresql://untrusted.invalid/shop", []],
  ["unknown configuration before malformed URL", "unknown-store", ["--database-url", "postgresql://"]],
  ["unknown configuration before bad instant", "unknown-store", ["--as-of", "yesterday"]],
  ["unknown configuration with a connected URL", "unknown-store", ["--database-url", url]],
] as const)("returns configuration choices for %s", async (_, configuration, flags) => {
  const close = vi.fn(async () => {});
  const host = { bind: vi.fn(async () => ({ configurationIds: ["coffee", "supplements"], close })) };
  const { exit, output } = await run(["preview", key, "--value", "{}", "--app", "./app.ts", `--configuration=${configuration}`, ...flags, "--json"], { host });
  // The package exit vocabulary classifies an unknown configuration as input (64).
  expect(exit).toBe(64);
  expect(JSON.parse(output).refusal).toMatchObject({
    code: refusalPrefix + "configuration_unknown", path: ["configuration"],
    hint: `Unknown configuration ${configuration.includes("://") ? "ID" : JSON.stringify(configuration)}. Use one of these IDs: coffee, supplements.`,
  });
  expect(host.bind).toHaveBeenCalledExactlyOnceWith({ database: flags.some(flag => flag === url) ? databaseOptions : undefined, app: "./app.ts", configuration });
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["known configuration without URL", "{}", [], "connection_required", [], 1, true],
  ["known configuration before bad instant", "{}", ["--as-of", "yesterday"], "input_invalid", ["asOf"], 64, true],
  ["known configuration before malformed URL", "{}", ["--database-url", "postgresql://"], "input_invalid", ["database-url"], 64, true],
  ["malformed proposal before configuration", "{", [], "json_invalid", ["proposed"], 64, false],
] as const)("preserves preview admission order for %s", async (_, proposal, flags, code, path, status, bindCalled) => {
  const preview = vi.fn(async () => ({ schemaVersion: 1 as const }));
  const close = vi.fn(async () => {});
  const host = { bind: vi.fn(async () => ({ previewers: { [key]: preview }, close })) };
  const { exit, output } = await run(["preview", key, "--value", proposal, "--app", "./app.ts", "--configuration", "coffee", ...flags, "--json"], { host });
  expect(exit).toBe(status);
  expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, refusal: { code: refusalPrefix + code, path } });
  if (bindCalled) expect(host.bind).toHaveBeenCalledExactlyOnceWith({ database: undefined, app: "./app.ts", configuration: "coffee" });
  else expect(host.bind).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(bindCalled ? 1 : 0);
  expect(preview).not.toHaveBeenCalled();
});

it.each([
  ["app without configuration or URL", ["--app", "./app.ts"], []],
  // The starter knew its own configurations; a package command needs a binding.
  ["configuration without app", ["--configuration", "coffee"], ["configuration"]],
] as const)("refuses preview for %s without loading an app", async (_, args, path) => {
  const host = { bind: vi.fn() };
  const { exit, output } = await run(["preview", key, "--value", "{}", ...args, "--json"], { host });
  expect(exit).toBe(1);
  expect(JSON.parse(output).refusal).toMatchObject({ code: refusalPrefix + "connection_required", path });
  expect(host.bind).not.toHaveBeenCalled();
});

it.each([
  ["policy_read_denied", ["current"], 1],
  ["stock_read_denied", ["skus"], 1],
  ["validation_denied", ["proposed"], 1],
  ["validation_missing", ["proposed"], 1],
  // Unexpected operational errors now use the package's unavailable exit code.
  ["unexpected", [], 74],
] as const)("forwards the connected preview refusal %s and closes its binding", async (reason, path, status) => {
  const code = refusalPrefix + reason;
  const preview = vi.fn(async () => refuseSettingsPreview(code));
  const close = vi.fn(async () => {});
  const { exit, output } = await run(["preview", key, "--value", "{}", "--database-url", url, "--app", "./app.ts", "--json"], {
    host: { bind: async () => ({ previewers: { [key]: preview }, close }) },
  });
  expect(exit).toBe(status);
  expect(JSON.parse(output).refusal).toMatchObject({ code, path });
  expect(preview).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("renders completed preview text through the bound formatter", async () => {
  const preview = vi.fn(async () => ({ schemaVersion: 1 as const }));
  const formatPreview = vi.fn(() => "Current and estimated availability");
  const { exit, output } = await run(["preview", key, "--value", "{}", "--database-url", url, "--app", "./app.ts"], {
    host: { bind: async () => ({ previewers: { [key]: preview } }), formatPreview },
  });
  expect(exit).toBe(0);
  expect(formatPreview).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1 });
  expect(output).toBe("Current and estimated availability\n");
});

it.each(["open", "read", "close"])("reports an unavailable operation once when %s fails", async failed => {
  const fail = () => { throw new Error("sensitive connection details"); };
  const host = { bind: async () => {
    if (failed === "open") return fail();
    return {
      readers: { [key]: async () => failed === "read" ? fail() : { present: false as const } },
      close: async () => { if (failed === "close") fail(); },
    };
  } };
  const { exit, output } = await run(["show", key, "--database-url", url, "--json"], { host });
  expect(exit).toBe(74);
  expect(output).not.toContain("sensitive");
  expect(JSON.parse(output).refusal).toMatchObject({ code: "commerce_setting_read_unavailable", path: ["key"] });
});

it.each([[["--help"]], [["preview", "--help"]]] as const)("labels settings %j experimental and advertises --value and the exit codes", async argv => {
  const { exit, output } = await run([...argv]);
  expect(exit).toBe(0);
  expect(output.split("\n")[0]).toContain("openlup settings (experimental)");
  expect(output).toContain("--value -");
  expect(output).toMatch(/0 completed.*1 refused.*64 invalid syntax or input.*74 operation unavailable/u);
});

it("advertises check in top-level help and returns dedicated help for every subcommand", async () => {
  const top = await run(["--help"]);
  expect(top.exit).toBe(0);
  expect(top.output).toContain("check --app <module>");

  for (const [argv, expectedFirstLine] of [
    [["list", "--help"], "openlup settings (experimental) list "],
    [["show", "--help"], "openlup settings (experimental) show "],
    [["preview", "--help"], "openlup settings (experimental) preview "],
    [["explain", "--help"], "openlup settings (experimental) explain "],
    [["check", "--help"], "openlup settings check --app <module>"],
    [["mcp", "--help"], "openlup settings (experimental) mcp "],
    [["--help", "mcp"], "openlup settings (experimental) mcp "],
  ] as const) {
    const textHelp = await run([...argv]);
    expect(textHelp.exit, argv.join(" ")).toBe(0);
    expect(textHelp.output.split("\n")[0], argv.join(" ")).toContain(expectedFirstLine);

    const jsonHelp = await run([...argv, "--json"]);
    expect(jsonHelp.exit, argv.join(" ")).toBe(0);
    expect(JSON.parse(jsonHelp.output)).toEqual({ schemaVersion: 1, help: textHelp.output.trimEnd() });
  }
});

it("shows versioned JSON help before checking required arguments", async () => {
  const bind = vi.fn();
  const { exit, output } = await run(["--json", "--help", "preview"], { host: { bind } });
  expect(exit).toBe(0);
  expect(JSON.parse(output)).toEqual({ schemaVersion: 1, help: expect.stringContaining("openlup settings (experimental)") });
  expect(bind).not.toHaveBeenCalled();
});

it.each(["show", "preview", "mcp"])("prints %s help before checking a reserved descriptor or binding", async command => {
  const bind = vi.fn(), loadCheck = vi.fn();
  const { exit, output } = await run([command, "--help", "--json", "--database-password-fd", "3"],
    { host: { bind, loadCheck } });
  expect(exit).toBe(0);
  expect(JSON.parse(output).help).toContain("openlup settings");
  expect(bind).not.toHaveBeenCalled();
  expect(loadCheck).not.toHaveBeenCalled();
});

const checkArgs = ["check", "--app", "./app.ts", "--configuration", "sample", "--json"];
const minimumFile = { configuration: "sample", entries: {} };
const checks = (loadCheck: NonNullable<NonNullable<Parameters<typeof runSettingsCommand>[2]>["loadCheck"]>) =>
  ({ bind: vi.fn(), loadCheck });

it.each([
  ["sync pass", () => {}, 0, { state: "passed" }],
  ["async resolve", () => Promise.resolve(), 0, { state: "passed" }],
  ["sync throw", () => { throw new Error("  invalid\n config " + "x".repeat(200)); }, 1,
    { state: "failed", message: "invalid config " + "x".repeat(165) }],
  ["async reject", () => Promise.reject(new Error("async refusal")), 1, { state: "failed", message: "async refusal" }],
  ["thrown string", () => { throw "invalid string"; }, 1, { state: "failed", message: "invalid string" }],
  ["message object", () => { throw { message: "invalid object" }; }, 1, { state: "failed", message: "invalid object" }],
  ["unreadable message", () => { throw { get message() { throw new Error("getter failed"); } }; }, 1,
    { state: "failed", message: "Application validation failed." }],
  ["generic thrown value", () => { throw 42; }, 1, { state: "failed", message: "Application validation failed." }],
  ["no validator", undefined, 0, { state: "not-provided" }],
] as const)("checks %s", async (_, validate, status, appValidation) => {
  const load = vi.fn(async () => ({ file: { ...minimumFile, validate } }));
  const host = checks(load);
  const result = await run(checkArgs, { host });
  expect(result.exit).toBe(status);
  expect(JSON.parse(result.output)).toMatchObject({
    schemaVersion: 1, configuration: "sample", state: status === 0 ? "checked" : "invalid", appValidation,
  });
  expect(load).toHaveBeenCalledExactlyOnceWith({ app: "./app.ts", configuration: "sample" });
  expect(host.bind).not.toHaveBeenCalled();
});

it.each([
  ["missing binding", async () => ({}), 2, { state: "unknown", configuration: null }],
  ["unknown configuration", async () => ({ configurationIds: ["coffee"] }), 64,
    { refusal: { path: ["configuration"], hint: expect.stringContaining("coffee") } }],
  ["factory unavailable", async () => undefined, 74, { refusal: { path: ["app"], hint: expect.stringContaining("createSettingsBindings") } }],
  ["factory throws", async () => { throw new Error("  rejected\n edit "); }, 1,
    { state: "invalid", appValidation: { state: "failed", phase: "load", message: "rejected edit" } }],
] as const)("reports %s in the versioned check", async (_, load, status, expected) => {
  const { exit, output } = await run(checkArgs, { host: checks(load) });
  expect(exit).toBe(status);
  expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, ...expected });
});

it.each([
  ["short string", new Error("x_invalid", { cause: "a.b: must be positive" }), "x_invalid (a.b: must be positive)"],
  ["no cause", new Error("x_invalid"), "x_invalid"],
  ["empty string", new Error("x_invalid", { cause: "" }), "x_invalid"],
  ["non-string cause", new Error("x_invalid", { cause: 42 }), "x_invalid"],
  ["301-character string", new Error("x_invalid", { cause: "a".repeat(301) }), "x_invalid"],
  ["string with a line feed", new Error("x_invalid", { cause: "a.b: must be positive\nsecond line" }), "x_invalid"],
] as const)("reports a %s cause on check load and validation failures", async (_, error, message) => {
  const fail = () => { throw error; };
  const loaded = await run(checkArgs, { host: checks(async () => fail()) });
  const validated = await run(checkArgs, { host: checks(async () => ({ file: { ...minimumFile, validate: fail } })) });
  expect(loaded.exit).toBe(1);
  expect(validated.exit).toBe(1);
  expect(JSON.parse(loaded.output)).toMatchObject({
    state: "invalid", appValidation: { state: "failed", phase: "load", message },
  });
  expect(JSON.parse(validated.output)).toMatchObject({
    state: "invalid", appValidation: { state: "failed", message },
  });
});

it.each([
  [["check"], "app"], [["check", "--database-url", url], "database-url"],
  [[...checkArgs, "--database-url", url], "database-url"],
  [[...checkArgs, "--database-url="], "database-url"], [[...checkArgs, "--value", "{}"], "value"],
  [[...checkArgs, "--sku", "A"], "sku"], [[...checkArgs, "--as-of", asOf], "as-of"],
  [[...checkArgs, "--goal", "stock"], "goal"], [[...checkArgs, key], "key"],
  [[...checkArgs, "--unknown"], "unknown"], [[...checkArgs, "--app"], "app"],
] as const)("refuses invalid check arguments %j without a load", async (args, field) => {
  const load = vi.fn();
  const { exit, output } = await run([...args, "--json"], { host: checks(load) });
  expect(exit).toBe(64);
  const { refusal } = JSON.parse(output);
  expect(refusal.path).toEqual([field]);
  if (field === "database-url") expect(refusal.hint).toContain("Use settings preview");
  expect(load).not.toHaveBeenCalled();
});

const cyclic: { self?: unknown } = {};
cyclic.self = cyclic;
it.each([
  [key, cyclic], [key, undefined], [key, () => {}], [key, NaN],
  [key, { nested: undefined }], [key, Array(1)], ["checkout_recovery_reminders", 1n],
] as const)("locates an unreportable value for %s without a schema failure", async (setting, value) => {
  const host = checks(async () => ({ file: { ...minimumFile, entries: { [setting]: { value } } } }));
  const { exit, output } = await run(checkArgs, { host });
  expect(exit).toBe(1);
  const row = JSON.parse(output).rows.find((item: { key: string }) => item.key === setting);
  expect(row).toMatchObject({ file: { state: "unreportable", message: "Value cannot be reported as JSON." }, validation: { state: "not-validated" } });
  expect(row.file).not.toHaveProperty("value");
  const text = await run(checkArgs.filter(arg => arg !== "--json"), { host });
  expect(text.output).toContain(`${setting}: file unreportable, schema not-validated`);
});

it.each([
  ['{"revision":"local","renewalProtectionDays":14,"__proto__":{"custom":true}}', []],
  ['{"revision":"local","renewalProtectionDays":{"__proto__":{"custom":true}}}', ["renewalProtectionDays"]],
] as const)("validates and emits the original value %s", async (raw, path) => {
  const host = checks(async () => ({
    file: { ...minimumFile, entries: { [key]: { value: JSON.parse(raw) } } },
  }));
  const { exit, output } = await run(checkArgs, { host });
  expect(exit).toBe(1);
  expect(output).toContain(`"file":{"state":"present","value":${raw}}`);
  const row = JSON.parse(output).rows.find((item: { key: string }) => item.key === key);
  expect(row.validation).toEqual({ state: "invalid", paths: [path], messages: [expect.any(String)] });
  expect(row.validation.messages[0].length).toBeGreaterThan(0);
  const textCheck = await run(checkArgs.filter(arg => arg !== "--json"), { host });
  expect(textCheck.exit).toBe(1);
  expect(textCheck.output).toContain(
    `${key}: file present, schema invalid at ${path.join(".") || "<value>"}: ${row.validation.messages[0]}`,
  );
});

it.each(["list", "check"])("warns once about unmatched value-only keys in %s without reading them", async command => {
  const read = vi.fn(() => { throw new Error("unexpected value read"); });
  const installed = { value: parityValue, location: { file: "policy.ts", symbol: "inventory" } };
  const entries = { [key]: installed };
  const args = [command, ...appArgs, "--json"];
  const baseline = await run(args, { host: checks(async () => ({ file: { ...minimumFile, entries } })) });
  const result = await run(args, { host: checks(async () => ({ file: { ...minimumFile, entries: {
    ...entries, "z.legacy": { get value() { return read(); } }, "a.legacy": { get value() { return read(); } },
  } } })) });
  expect([result.exit, result.output]).toEqual([baseline.exit, baseline.output]);
  expect(baseline.warnings).toEqual([]);
  expect(result.warnings).toEqual([
    'Settings app: value reported without a descriptor for "a.legacy", "z.legacy". Add a descriptor to each named file.entries entry. See node_modules/@openlup/core/docs/guide/how-to/operate/configure-settings.md#declare-a-setting-of-your-own.\n',
  ]);
  expect(read).not.toHaveBeenCalled();
});

it("checks every packaged schema against its default and valid examples", async () => {
  const { loadSettingsCatalogue } = await import("../../src/operations/server/settingsCatalog.js");
  const entries = loadSettingsCatalogue().entries.filter(entry => "fallback" in entry).filter(entry =>
    (entry.kind === "code" || entry.kind === "installed") && entry.schema);
  expect(entries.map(entry => entry.key)).toEqual([
    "account_support_operator_slide_max_days",
    "blob.signedUploadConstraints",
    "catalog.bundleAvailabilityPolicy",
    "checkout.resumeWindowMinutes",
    "commerce.money_limits.v2",
    "commerce.returnReasons",
    "communications.terminalPayloadRetentionDays",
    "identity.operatorInvitationTtlSeconds",
    "inventory.offerLowStockThreshold",
    key,
    "market.fiscalProfile",
    "market.minimumProductPayableMinor",
    "market.settlementProfile",
    "payment_method_expiry_warning_days",
    "payments.declineNoticeTiming",
    "promotion_claim_hold_hours",
    "shipping.paymentMethodPreferences",
    "shipping_flat_minor",
    "subscriber_winback_policy",
    "subscription_edit_quote_ttl_minutes",
    "subscription_minimum_base_units",
    "subscription_sized_intro_phase",
    "subscriptions.renewalTaxDeferralCapHours",
    "subscriptions.rescheduleTimeZone",
    "subscriptions.retrySchedule",
    "tax.coverage",
  ]);
  for (const entry of entries) {
    const values = [
      ...(entry.fallback !== null ? [entry.fallback] : []),
      ...entry.examples.filter(example => !example.code).map(example => example.value),
    ];
    expect(values.length, entry.key).toBeGreaterThan(0);
    for (const value of values) {
      const host = checks(async () => ({ file: { ...minimumFile, entries: { [entry.key]: { value } } } }));
      const { exit, output } = await run(checkArgs, { host });
      expect(exit, entry.key).toBe(0);
      expect(JSON.parse(output).rows.find((row: { key: string }) => row.key === entry.key).validation).toEqual({ state: "valid" });
    }
  }
});

it("checks coverage overlap offline at the installer refusal pointer", async () => {
  const setting = "tax.coverage";
  const declaration = { jurisdiction: "district-a", taxKind: "sale", status: "registered", actorRef: "operator-a",
    effective: { from: asOf }, recordedAt: asOf } as const;
  const value = { schemaVersion: 1, accountRef: "account-a", revision: "overlap", declarations: [declaration, declaration] } as const;
  const query = vi.fn();
  const refused = await applyTaxCoverageRevision({ query }, {
    expectedHead: null, document: { installationRef: "store-a", accountRef: value.accountRef, actorRef: declaration.actorRef, coverage: value },
  });
  const field = "/coverage/declarations/1/effective";
  expect(refused).toMatchObject({ kind: "refused", code: "tax_invalid_input", field });
  expect(query).not.toHaveBeenCalled();

  const host = checks(async () => ({ file: { ...minimumFile, entries: { [setting]: { value } } } }));
  const { exit, output } = await run(checkArgs, { host });
  expect(exit).toBe(1);
  expect(JSON.parse(output)).toMatchObject({ state: "invalid" });
  expect(JSON.parse(output).rows.find((row: { key: string }) => row.key === setting)?.validation).toEqual({
    state: "invalid", paths: [field.slice(1).split("/")],
    messages: ["Use nonoverlapping declarations for this jurisdiction and tax kind."],
  });
  const text = await run(checkArgs.filter(arg => arg !== "--json"), { host });
  expect(text.output).toContain(`${setting}: file present, schema invalid at ${field}`);
});

it("keeps the guide's app declaration identical to the typechecked binding", () => {
  const guide = readFileSync(new URL("../../../core/docs/guide/how-to/operate/configure-settings.md", import.meta.url), "utf8");
  const section = guide.split("## Declare a setting of your own\n")[1]!.split("\n## ")[0]!;
  const snippets = [...section.matchAll(/^```ts[^\n]*\n([\s\S]+?)^```/gmu)].map(([, code]) => code);
  const fixture = new URL("./fixtures/settings-guide/owned/", import.meta.url);
  const gift = readFileSync(new URL("gift.config.ts", fixture), "utf8");
  const binding = readFileSync(new URL("settings-host.ts", fixture), "utf8");
  expect(snippets).toEqual([gift, binding.split("\nexport function createSettingsBindings")[0]]);
});

const feeKey = "gift.wrapFeeMinor";
const giftKey = "gift.enabled";
const giftPath = "owned/gift.config.ts";
const feeEffect = "New gift quotes use this fee after deployment.";
const missingApp = "Check the --app path and the createSettingsBindings export.";
const appArgs = ["--app", "./app.ts"];
const appPreviewRefusal = refuseSettingsPreview("commerce_setting_preview_unsupported", {
  path: ["key"],
  hint: `${feeKey} is an application setting without a preview. Read it with settings show ${feeKey} and validate an edit with settings check.`,
});

function appFixture(readFee: () => unknown = () => "150", schema: ZodType = z.coerce.number().int().refine(n => n !== 151)) {
  return {
    file: {
      configuration: "sample",
      validate() {},
      entries: {
        [feeKey]: {
          get value() { return readFee(); },
          location: { file: giftPath, symbol: feeKey },
          descriptor: {
            domain: "gift", goal: "Set the gift wrapping fee in minor units.",
            effect: { appliesTo: feeEffect, impact: "money", frozenOn: [] }, schema,
          },
        },
        [giftKey]: {
          value: true,
          location: { file: giftPath, symbol: giftKey },
          descriptor: {
            domain: "gift", goal: "Offer gift wrapping.",
            effect: { appliesTo: "New gift quotes offer wrapping after deployment.", impact: "operations", frozenOn: [] },
          },
        },
        [key]: {
          value: { revision: "local", renewalProtectionDays: 14 },
          location: { file: "owned/store.config.ts", symbol: "inventory.renewalProtection" },
        },
      },
    },
  } satisfies SettingsAppBindings;
}

it.each(["text", "json"])("refuses preview of a declared application setting in %s", async format => {
  const loadCheck = vi.fn(async () => appFixture());
  const host = checks(loadCheck);
  const argv = ["preview", feeKey, "--value", "150", ...appArgs];
  const { exit, output } = await run(format === "json" ? [...argv, "--json"] : argv, { host });
  const { code, rule, hint, remediation } = appPreviewRefusal.refusal;
  expect(exit).toBe(1);
  expect(output).toBe(format === "json" ? document(appPreviewRefusal)
    : [code, rule, hint, remediation.action, remediation.command, ""].join("\n"));
  expect(loadCheck).toHaveBeenCalledExactlyOnceWith({ app: "./app.ts", configuration: undefined });
  expect(host.bind).not.toHaveBeenCalled();
});

it("keeps the unknown refusal for an application key without --app", async () => {
  const loadCheck = vi.fn(async () => appFixture());
  const { exit, output } = await run(["preview", feeKey, "--value", "150", "--json"], { host: checks(loadCheck) });
  expect(exit).toBe(1);
  expect(output).toBe(document(refuseSettingsPreview("commerce_setting_unknown")));
  expect(loadCheck).not.toHaveBeenCalled();
});

it.each([
  ["nonfinite proposal", ["--value", "1e999"], ["proposed"]],
  ["invalid as-of instant", ["--value", "{}", "--as-of", "not-a-date"], ["asOf"]],
  ["invalid database-url", ["--value", "{}", "--database-url", "http://bad"], ["database-url"]],
] as const)("validates preview %s before refusing an application key as unsupported", async (_, flags, path) => {
  const loadCheck = vi.fn(async () => appFixture());
  const host = checks(loadCheck);
  const { exit, output } = await run(["preview", feeKey, ...flags, ...appArgs, "--json"], { host });
  expect(exit).toBe(64);
  expect(JSON.parse(output)).toMatchObject({
    schemaVersion: 1,
    refusal: { code: "commerce_setting_preview_input_invalid", path },
  });
  expect(loadCheck).not.toHaveBeenCalled();
  expect(host.bind).not.toHaveBeenCalled();
});

it("keeps P10 unknown configuration precedence over invalid asOf on an application key", async () => {
  const loadCheck = vi.fn(async () => appFixture());
  const close = vi.fn(async () => {});
  const host = {
    loadCheck,
    bind: vi.fn(async () => ({ configurationIds: ["west"], close })),
  };
  const { exit, output } = await run(
    ["preview", feeKey, "--value", "{}", "--as-of", "not-a-date", ...appArgs, "--configuration", "missing", "--json"],
    { host },
  );
  expect(exit).toBe(64);
  expect(JSON.parse(output)).toMatchObject({
    schemaVersion: 1,
    refusal: { code: "commerce_setting_preview_configuration_unknown", path: ["configuration"] },
  });
  expect(loadCheck).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["checkout_recovery_reminders", "commerce_setting_preview_unsupported"],
  [key, "commerce_setting_preview_connection_required"],
] as const)("keeps the packaged %s preview refusal without loading the app", async (packagedKey, code) => {
  const loadCheck = vi.fn(async () => appFixture());
  const host = checks(loadCheck);
  const { exit, output } = await run(["preview", packagedKey, "--value", "{}", "--json", ...appArgs], { host });
  expect(exit).toBe(1);
  expect(output).toBe(document(refuseSettingsPreview(code)));
  expect(loadCheck).not.toHaveBeenCalled();
  expect(host.bind).not.toHaveBeenCalled();
});

const parityModes = ["no app", "healthy app", "throwing app"] as const;
const parityValue = { revision: "local", renewalProtectionDays: 14 };
const parityArgs = ["--database-url", url];
const parityPreviewArgs = ["--value", JSON.stringify(parityValue), "--as-of", asOf, ...parityArgs];

function boundParityHost(mode: typeof parityModes[number]): NonNullable<Parameters<typeof runSettingsCommand>[2]> {
  const load = async () => {
    if (mode === "throwing app") throw new Error("rejected edit");
    return { file: { configuration: "sample", entries: { [key]: { value: parityValue } }, validate() {} } };
  };
  return {
    loadCheck: load,
    async bind({ app }) {
      if (app) await load();
      return {
        readers: {
          [key]: async () => ({ present: true, value: parityValue, revision: "local" }),
          ...(app ? { checkout_recovery_reminders: async () => ({ present: false as const, effective: { checkoutRecovery: [] } }) } : {}),
        },
        previewers: app ? { [key]: async () => ({ schemaVersion: 1, key, proposed: parityValue }) } : {},
      };
    },
  };
}

type ParityCapture = {
  outputs: [number, string][];
  rows: Record<string, Record<"text" | "json", Record<typeof parityModes[number], number>>>;
  packageData: Record<string, object>;
};
const parityCapture: ParityCapture = JSON.parse(readFileSync(new URL("./settingsBoundParity.main.json", import.meta.url), "utf8"));

const parityCases = (entries: readonly { key: string }[]) => [
  ["list"], ["list", "--goal", " "], ["list", "--goal", "qzxunique"], ["explain", "commerce_setting_unknown"],
  ...entries.flatMap(({ key }) => [["list", "--goal", key], ["show", key], ["explain", key]]),
];

async function settingsParity() {
  // Reopen the real settings implementation with the frozen package data at its file-read boundary.
  vi.resetModules();
  vi.doMock("node:fs", async (original) => {
    const fs = await original<typeof import("node:fs")>();
    return { ...fs, readFileSync: (path: Parameters<typeof readFileSync>[0], options: "utf8") => {
      const name = path instanceof URL ? path.pathname.split("/").at(-1) : undefined;
      return name !== undefined && Object.hasOwn(parityCapture.packageData, name)
        ? JSON.stringify(parityCapture.packageData[name]) : fs.readFileSync(path, options);
    } };
  });
  let read: typeof listSettings;
  let command: typeof runSettingsCommand;
  try {
    ({ listSettings: read } = await import("../../src/operations/server/settingsRead.js"));
    ({ runSettingsCommand: command } = await import("../../src/operations/server/settingsCommand.js"));
  } finally {
    vi.doUnmock("node:fs");
  }
  const catalogue = read({});
  if (!("entries" in catalogue)) throw new Error("Unable to read the package catalogue");
  const cases = parityCases(catalogue.entries);
  const bytes = [];
  const loadHealthy = vi.fn(async () => appFixture(() => { throw new Error("unexpected value read"); }));
  const loadBroken = vi.fn(async () => { throw new Error("rejected\nedit"); });
  for (const json of [false, true]) for (const args of cases) {
    const argv = json ? [...args, "--json"] : args;
    const { exit, output } = await run(argv, {}, command);
    bytes.push([exit, output]);
    for (const load of [loadHealthy, loadBroken]) {
      load.mockClear();
      const app = await run([...argv, ...appArgs], { host: checks(load) }, command);
      const list = args[0] === "list" && exit === 0;
      expect(load).toHaveBeenCalledTimes(list ? 1 : 0);
      expect(app.exit, argv.join(" ")).toBe(exit);
      let projected = app.output;
      if (list && load === loadHealthy) {
        if (json) {
          const result = JSON.parse(projected);
          result.entries = result.entries.filter((entry: { key: string }) => entry.key !== feeKey && entry.key !== giftKey);
          projected = document(result);
        } else {
          projected = projected.split(/(?=^[^\s])/mu)
            .filter(line => !line.startsWith(feeKey + " ") && !line.startsWith(giftKey + " ")).join("");
        }
      } else if (list && load === loadBroken) {
        if (json) {
          const { appBindingWarning, ...rest } = JSON.parse(projected);
          expect(appBindingWarning).toBe("rejected edit");
          projected = document(rest);
        } else {
          const prefix = "Warning: application settings unavailable — rejected edit\n";
          expect(projected.startsWith(prefix)).toBe(true);
          projected = projected.slice(prefix.length);
        }
      }
      expect(projected, argv.join(" ")).toBe(output);
      expect(app.warnings).toEqual(list && load === loadBroken ? ["Settings app: rejected edit\n"] : []);
    }
  }
  // N3a bytes with the six starter keys removed, the callback guide reference,
  // the unknown-key guidance, the text hint for an empty list, the clarified
  // six-reason vocabulary description for commerce.manualHoldReasons,
  // domain-guide change.reference links for all 47 cap and invariant entries,
  // "Default: none (see behavior below)" for null fallbacks (K6),
  // Stage 4 Wave 4B packaged callback and single-row installed entries,
  // Stage 4 Wave 4C packaged code (D1-D3, A16, E12) and multi-row installed entries (B3, B5),
  // the market fiscal profile, tax adapter choices and tax class map, and the checkout address policy.
  expect(createHash("sha256").update(JSON.stringify(bytes)).digest("hex"))
    .toBe("3ac9935d1eda74c1bcff0ae5219b6a3cd22d18e2c0db5a170f4a3525e3718a02");

  // The N3a fixture holds raw stdout and exit for each distinct connected or check outcome.
  const expected = parityCapture;
  const liveData = JSON.parse(readFileSync(new URL("../../settings-catalog.json", import.meta.url), "utf8")) as {
    entries: { key: string; kind: string }[];
  };
  const frozenKeys = new Set(catalogue.entries.map(({ key }) => key));
  const addedKeys = new Set(liveData.entries.filter(({ key }) => !frozenKeys.has(key)).map(({ key }) => key));
  const bound = [
    ...catalogue.entries.map(entry => ({
      args: ["show", entry.key, ...parityArgs],
      fixture: entry.kind === "installed" ? `show ${entry.key}` : undefined,
    })),
    ...catalogue.entries.map(entry => ({
      args: ["preview", entry.key, ...parityPreviewArgs],
      fixture: entry.key === key ? "preview inventory" : "preview unsupported",
    })),
    { args: ["check"], fixture: "check" },
  ];
  for (const format of ["text", "json"] as const) for (const { args, fixture } of bound) {
    const outputArgs = format === "json" ? ["--json"] : [];
    // Non-installed show returns the offline document already pinned above.
    const offline = fixture ? undefined : bytes[(format === "json" ? cases.length : 0)
      + cases.findIndex(row => row[0] === "show" && row[1] === args[1])]!;
    for (const mode of parityModes) {
      const argv = [...args, ...(mode === "no app" ? [] : appArgs), ...outputArgs];
      const { exit, output, warnings } = await run(argv, { host: boundParityHost(mode) }, command);
      let baselineOutput = output;
      let captured = fixture ? expected.outputs[expected.rows[fixture]![format][mode]]! : offline;
      if (fixture === "check" && mode !== "no app") {
        const addressPolicy = "shipping.addressPolicy";
        const [capturedExit, capturedOutput] = captured!;
        if (format === "json") {
          const result = JSON.parse(output);
          const rows = result.rows as { key: string }[];
          expect(rows.filter(row => row.key === addressPolicy)).toEqual([expect.objectContaining({
            key: addressPolicy, kind: "code", file: { state: "not-reported" }, validation: { state: "not-validated" },
          })]);
          baselineOutput = document({ ...result, rows: rows.filter(row => row.key !== addressPolicy) });
          const snapshot = JSON.parse(capturedOutput);
          captured = [capturedExit, document({ ...snapshot, rows: snapshot.rows.filter(({ key }: { key: string }) => !addedKeys.has(key)) })];
        } else {
          baselineOutput = output.replace(/^shipping\.addressPolicy: file not-reported, schema not-validated\n {2}Effect: [^\n]+\n/mu, "");
          expect(baselineOutput).not.toBe(output);
          const blocks = capturedOutput.split(/(?=^\S)/mu);
          captured = [capturedExit, blocks.filter(block => !addedKeys.has(/^(\S+): file /u.exec(block)?.[1] ?? "")).join("")];
        }
      }
      expect([exit, baselineOutput], `${mode}: ${argv.join(" ")}`).toEqual(captured);
      expect(warnings).toEqual([]);
    }
  }

  const discovery = listSettings({});
  expect("entries" in discovery && discovery.entries.map(({ key }) => key)).toEqual(liveData.entries.map(({ key }) => key));
  const liveBytes = [];
  const liveCases = parityCases(liveData.entries);
  for (const json of [false, true]) for (const args of liveCases) {
    const { exit, output } = await run(json ? [...args, "--json"] : args);
    liveBytes.push([exit, output]);
  }
  // Current package output includes the winback policy's optional exclusion list, refusal details, pricing.mixedTaxRates, updated cap reasons, catalog.optionalGtin search terms, market.minimumProductPayableMinor, subscriptions.renewalTaxDeferralCapHours, identity.operatorInvitationTtlSeconds, the operator refund reason, and the place of the introductory phase in the starter.
  expect(createHash("sha256").update(JSON.stringify(liveBytes)).digest("hex"))
    .toBe("71067ae65a25eb682dab753355608dbf1cccfd067981fadc83a28ca33a2321df");
  const checkKeys = liveData.entries.filter(({ kind }) => kind === "code" || kind === "installed").map(({ key }) => key);
  const representatives = bound.filter(({ args, fixture }) => fixture !== undefined &&
    (args[0] === "check" || args[1] === key || args[1] === "checkout_recovery_reminders" && args[0] === "show" ||
      args[1] === "catalog.bundleAvailabilityPolicy" && args[0] === "preview"));
  for (const { key, kind } of liveData.entries) {
    const fixture = `show ${key}`;
    if (kind === "installed" && !bound.some(item => item.fixture === fixture) && Object.hasOwn(expected.rows, fixture)) {
      representatives.push({ args: ["show", key, ...parityArgs], fixture });
    }
  }
  for (const format of ["text", "json"] as const) for (const mode of parityModes) {
    const flags = [...(mode === "no app" ? [] : appArgs), ...(format === "json" ? ["--json"] : [])];
    const host = boundParityHost(mode);
    const offline = await run(["show", key, ...flags], { host });
    expect([offline.exit, offline.output]).toEqual(bytes[(format === "json" ? cases.length : 0)
      + cases.findIndex(args => args[0] === "show" && args[1] === key)]);
    for (const { args, fixture } of representatives) {
      const [expectedExit, expectedOutput] = expected.outputs[expected.rows[fixture!]![format][mode]]!;
      const { exit, output, warnings } = await run([...args, ...flags], { host });
      let representative = output;
      if (fixture === "check" && mode !== "no app") {
        const pinned = JSON.parse(expected.outputs[expected.rows.check!.json[mode]]![1]) as { rows: { key: string }[] };
        const pinnedKeys = new Set(pinned.rows.map(({ key }) => key));
        if (format === "json") {
          const result = JSON.parse(output) as { rows: { key: string }[] };
          expect(result.rows.map(({ key }) => key)).toEqual(checkKeys);
          representative = document({ ...result, rows: result.rows.filter(({ key }) => pinnedKeys.has(key)) });
        } else {
          const blocks = output.split(/(?=^\S)/mu);
          const keyOf = (block: string) => /^(\S+): file /u.exec(block)?.[1];
          expect(blocks.map(keyOf).filter(Boolean)).toEqual(checkKeys);
          representative = blocks.filter(block => !keyOf(block) || pinnedKeys.has(keyOf(block)!)).join("");
        }
        // The capture has the earlier sentence about the starter. The digest above pins the current one.
        const place = "keep subscriptionEditing.sized of the store configuration aligned with the database row that the install seed writes";
        expect(representative.split(place)).toHaveLength(2);
        representative = representative.replace(place, "keep owned/subscription-editing.ts aligned with the database row seeded by owned/demo-seed.ts");
      }
      expect([exit, representative], `${mode}: ${args.join(" ")}`).toEqual([expectedExit, expectedOutput]);
      expect(warnings).toEqual([]);
    }
  }
}

it.each([
  [["list"], [giftKey, feeKey], undefined, 0],
  [["list", "--goal", "gift wrapping fee"], [feeKey], undefined, 0],
  [["list", "--goal", "qzxunique"], [], undefined, 0],
  [["show", feeKey], undefined, { state: "file", configuration: "sample", value: "150" }, 1],
  [["explain", feeKey], undefined, { state: "offline" }, 0],
] as const)("discovers declarations with %j and reads only a requested value", async (args, keys, observation, calls) => {
  const readFee = vi.fn(() => "150");
  const { exit, output } = await run([...args, ...appArgs, "--json"], { host: checks(async () => appFixture(readFee)) });
  expect(exit).toBe(0);
  const result = JSON.parse(output);
  expect(result.schemaVersion).toBe(1);
  if (keys) expect(result.entries.map((entry: { key: string }) => entry.key).filter((key: string) => key.startsWith("gift."))).toEqual(keys);
  else expect(result).toMatchObject({
    setting: { key: feeKey, kind: "code", schema: { type: "integer" }, change: { file: giftPath, symbol: feeKey } }, observation,
  });
  expect(readFee).toHaveBeenCalledTimes(calls);
});

it.each([["150", "valid"], ["151", "invalid"]] as const)("checks the original fee %s against the app schema and preserves packaged rows", async (value, state) => {
  const readFee = vi.fn(() => value);
  const app = appFixture(readFee);
  const valueOnly = { ...app.file, entries: { [key]: app.file.entries[key] } };
  const baseline = JSON.parse((await run(checkArgs, { host: checks(async () => ({ file: valueOnly })) })).output);
  const { exit, output } = await run(checkArgs, { host: checks(async () => app) });
  expect(exit).toBe(state === "valid" ? 0 : 1);
  const { rows, ...report } = JSON.parse(output);
  const { rows: packagedRows, ...packagedReport } = baseline;
  expect(report).toEqual({ ...packagedReport, state: state === "valid" ? "checked" : "invalid" });
  expect(rows.filter((row: { key: string }) => !row.key.startsWith("gift."))).toEqual(packagedRows);
  expect(rows.find((row: { key: string }) => row.key === feeKey)).toEqual({
    key: feeKey, file: { state: "present", location: { file: giftPath, symbol: feeKey }, value },
    validation: state === "valid" ? { state } : { state, paths: [[]], messages: ["Invalid input"] },
    effect: feeEffect, takesEffect: `${giftPath} ${feeKey}`, kind: "code",
  });
  expect(rows.find((row: { key: string }) => row.key === giftKey).validation).toEqual({ state: "not-validated" });
  expect(readFee).toHaveBeenCalledOnce();
});

it.each([
  ["list"], ["show", feeKey], ["explain", feeKey], ["check"],
])("canonicalizes shuffled declaration members for %s", async (...args) => {
  const shuffled = appFixture();
  const fee = shuffled.file.entries[feeKey];
  const effect = Object.fromEntries(Object.entries(fee.descriptor.effect).reverse());
  Object.defineProperties(fee, {
    descriptor: { value: Object.fromEntries(Object.entries({ ...fee.descriptor, effect }).reverse()) },
    location: { value: { symbol: feeKey, file: giftPath } },
  });
  for (const json of [false, true]) {
    const argv = [...args, ...appArgs, ...(json ? ["--json"] : [])];
    const expected = await run(argv, { host: checks(async () => appFixture()) });
    const actual = await run(argv, { host: checks(async () => shuffled) });
    expect(expected.exit).toBe(0);
    expect([actual.exit, actual.output]).toEqual([expected.exit, expected.output]);
    if (args[0] === "check" && json) {
      const { rows } = JSON.parse(actual.output);
      expect(rows.find((row: { key: string }) => row.key === feeKey).takesEffect).toBe(`${giftPath} ${feeKey}`);
    }
  }
});

it("uses the packaged value descriptor member order for declared show JSON", async () => {
  const app = await run(["show", feeKey, ...appArgs, "--json"], { host: checks(async () => appFixture()) });
  const pkg = await run(["show", key, "--json"]);
  expect([app.exit, pkg.exit]).toEqual([0, 0]);
  const { setting: declared } = JSON.parse(app.output);
  const { setting: packaged } = JSON.parse(pkg.output);
  expect(Object.keys(declared)).toEqual(Object.keys(packaged));
  for (const field of ["effect", "runtime"]) {
    expect(Object.keys(declared[field])).toEqual(Object.keys(packaged[field]));
  }
  expect(Object.keys(declared.change)).toEqual(["file", "symbol"]);
});

const ownProtoJson = '{"__proto__":{"flag":true}}';

it("reports original JSON with own special keys", async () => {
  const raw = JSON.parse(ownProtoJson);
  const host = checks(async () => appFixture(() => raw, z.unknown()));
  const { output, exit } = await run(["show", feeKey, ...appArgs, "--json"], { host });
  expect(exit).toBe(0);
  expect(output).toContain(`"value":${ownProtoJson}`);
});

it.each(["show", "explain"])("preserves own metadata and projected properties in %s", async command => {
  const raw = '{"__proto__":{"flag":true}}';
  const authored = JSON.parse(raw);
  const bindings = appFixture(() => "150", z.object({ ["__proto__"]: z.number() }));
  Object.assign(bindings.file.entries[feeKey].descriptor, { fallback: authored, examples: [{ value: authored }] });
  const { exit, output } = await run([command, feeKey, ...appArgs, "--json"], { host: checks(async () => bindings) });
  expect(exit).toBe(0);
  const { setting } = JSON.parse(output);
  expect(JSON.stringify(setting.fallback)).toBe(raw);
  expect(JSON.stringify(setting.examples)).toBe(`[{"value":${raw}}]`);
  expect(Object.hasOwn(setting.schema.properties, "__proto__")).toBe(true);
  expect(setting.schema.properties["__proto__"]).toEqual({ type: "number" });
  expect(setting.schema.required).toEqual(["__proto__"]);
});

it.each([
  ["an unset value", () => undefined, 0, 0],
  ["a throwing getter", () => { throw new Error("private accessor detail"); }, 74, 1],
  ["a non-JSON value", () => Number.POSITIVE_INFINITY, 74, 1],
] as const)("reports %s in show and check", async (_, readFee, showExit, checkExit) => {
  const read = vi.fn(readFee);
  const host = checks(async () => appFixture(read));
  const show = await run(["show", feeKey, ...appArgs, "--json"], { host });
  expect(show.exit).toBe(showExit);
  expect(JSON.parse(show.output)).toMatchObject(showExit === 0 ? {
    schemaVersion: 1, setting: { key: feeKey }, observation: { state: "offline" },
  } : {
    schemaVersion: 1, refusal: { code: "commerce_setting_read_unavailable", path: ["file", "entries", feeKey, "value"] },
  });
  expect(show.output).not.toContain("private accessor detail");
  const check = await run(checkArgs, { host });
  expect(check.exit).toBe(checkExit);
  expect(JSON.parse(check.output)).toMatchObject({
    state: checkExit ? "invalid" : "checked", rows: expect.arrayContaining([expect.objectContaining({
      key: feeKey, file: checkExit ? { state: "unreportable", location: { file: giftPath, symbol: feeKey }, message: "Value cannot be reported as JSON." } : { state: "not-reported" },
      validation: { state: "not-validated" },
    })]),
  });
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  ["a collision", key, z.number(), "is a packaged setting"],
  ["a schema conversion failure", feeKey, z.date(), "cannot be displayed"],
  ["a reference location", feeKey, z.number(), `Supply a file and symbol for ${feeKey}`, { reference: "docs/gift.md" }],
  ["an operation location", feeKey, z.number(), `Supply a file and symbol for ${feeKey}`, { operation: "setGiftFee" }],
] as const)("refuses %s before reading any value", async (_, declarationKey, schema, hint, location?) => {
  const read = vi.fn();
  const { file } = appFixture(read, schema);
  const entry = file.entries[feeKey];
  if (location) Object.defineProperty(entry, "location", { value: location });
  const bindings = { file: { ...file, entries: { [declarationKey]: entry } } };
  for (const args of [["list"], ["show", feeKey], ["explain", feeKey], ["check"]]) {
    const { exit, output } = await run([...args, ...appArgs, "--json"], { host: checks(async () => bindings) });
    expect(exit).toBe(64);
    expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, refusal: {
      code: "commerce_setting_read_input_invalid", path: ["file", "entries", declarationKey, "descriptor"],
      hint: expect.stringContaining(hint),
    } });
  }
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ["missing factory or module", async () => undefined, 74, missingApp],
  ["throwing app", async () => { throw new Error("  rejected\nedit " + "x".repeat(200)); }, 1, "rejected edit " + "x".repeat(166)],
] as const)("reports a %s on the channels defined by P3 and P4", async (_, load, status, hint) => {
  const host = checks(load);
  for (const command of ["show", "explain"]) {
    const { exit, output, warnings } = await run([command, feeKey, ...appArgs, "--json"], { host });
    expect(exit).toBe(status);
    expect(JSON.parse(output)).toMatchObject({ schemaVersion: 1, refusal: { code: "commerce_setting_read_unavailable", path: ["app"], hint } });
    expect(warnings).toEqual([]);
  }
  const app = await run(["list", ...appArgs, "--json"], { host });
  const baseline = await run(["list", "--json"]);
  expect({ exit: app.exit, output: app.output }).toEqual({
    exit: baseline.exit,
    output: document({ ...JSON.parse(baseline.output), appBindingWarning: hint }),
  });
  expect(app.warnings).toEqual([`Settings app: ${hint}\n`]);
});

it.each([{}, appFixture()])("keeps unknown-key refusals for a healthy module without a matching declaration", async binding => {
  for (const command of ["show", "explain"]) {
    const args = [command, "gift.unknown", "--json"];
    const { exit, output } = await run([...args, ...appArgs], { host: checks(async () => binding) });
    const baseline = await run(args);
    expect({ exit, output }).toEqual({ exit: baseline.exit, output: baseline.output });
  }
});

const fixedApp = { app: "./app.ts" };
const connectedApp = { ...fixedApp, "database-url": url };
const nativeProposal = { renewalProtectionDays: 21, revision: "next" };
const validPreview = renewalStockProtectionPreviewResult.parse({
  schemaVersion: 1, key, asOf, proposed: nativeProposal, current: parityValue,
  difference: { renewalProtectionDays: 7 }, validation: { state: "valid", value: nativeProposal },
  effect: { existingReservations: "unchanged", newPurchaseAvailability: "equal-or-lower", skus: [] }, uncertainty: "fixture",
});

it.each([
  ["P01 app goal list", "list", { goal: "gift wrapping fee" }, ["--goal", "gift wrapping fee"], fixedApp, 0],
  ["P02 declared file value with selected configuration", "show", { key: feeKey }, [feeKey], { ...fixedApp, configuration: "west" }, 0],
  ["P02 declared file value with own __proto__", "show", { key: feeKey }, [feeKey], fixedApp, 0, ownProtoJson],
  ["P03 explain refusal code", "explain", { keyOrCode: "commerce_setting_unknown" }, ["commerce_setting_unknown"], fixedApp, 0],
  ["P03 explain selected declaration", "explain", { keyOrCode: feeKey }, [feeKey], { ...fixedApp, configuration: "west" }, 0],
  ["P04 show missing key", "show", {}, [], fixedApp, 64],
  ["P04 show empty key", "show", { key: "" }, [""], fixedApp, 64],
  ["P05 connected override", "show", { key }, [key], connectedApp, 0],
  ["P06 missing connected reader", "show", { key: "subscriber_winback_policy" }, ["subscriber_winback_policy"], connectedApp, 1],
  ["P06 unavailable store", "show", { key }, [key], { ...connectedApp, app: "unavailable" }, 74],
  ["P07 check ignores URL", "check", {}, [], connectedApp, 0],
  ["P07 check invalid", "check", {}, [], { app: "invalid" }, 1],
  ["P07 check unknown", "check", {}, [], { app: "unknown" }, 2],
  ["P07 check missing factory", "check", {}, [], { app: "missing" }, 74],
  ["P08 offline preview", "preview", { key, value: nativeProposal }, [key, "--value", JSON.stringify(nativeProposal)], fixedApp, 1],
  ["P08 declared application preview refusal", "preview", { key: feeKey, value: 150 }, [feeKey, "--value", "150"], fixedApp, 1],
  ["P09 preview missing key", "preview", { value: null }, ["--value", "null"], fixedApp, 64],
  ["P09 preview empty key", "preview", { key: "", value: null }, ["--value", "null", "--", ""], fixedApp, 64],
  ["P09 preview missing proposal", "preview", { key }, [key], fixedApp, 64],
  ["P10 unknown configuration precedes invalid asOf", "preview", { key, value: {}, asOf: "bad" },
    [key, "--value", "{}", "--as-of", "bad"], { ...connectedApp, configuration: "missing" }, 64],
  ["P11 valid preview", "preview", { key, value: nativeProposal, asOf },
    [key, "--value", JSON.stringify(nativeProposal), "--as-of", asOf], connectedApp, 0],
  ["P11 invalid-policy preview", "preview", { key, value: null, asOf }, [key, "--value", "null", "--as-of", asOf], connectedApp, 0],
  ["P13 selected list", "list", {}, [], { ...fixedApp, configuration: "west" }, 0],
  ["P13 selected package show", "show", { key }, [key], { ...fixedApp, configuration: "west" }, 0],
  ["P13 selected package explain", "explain", { keyOrCode: key }, [key], { ...fixedApp, configuration: "west" }, 0],
  ["P13 unknown package show configuration", "show", { key }, [key], { ...fixedApp, configuration: "missing" }, 64],
  ["P13 unknown package explain configuration", "explain", { keyOrCode: key }, [key], { ...fixedApp, configuration: "missing" }, 64],
  ["P13 selected connected show", "show", { key }, [key], { ...connectedApp, configuration: "west" }, 0],
  ["P13 selected check", "check", {}, [], { ...connectedApp, configuration: "west" }, 0],
  ["P13 unknown list configuration", "list", {}, [], { ...fixedApp, configuration: "missing" }, 64],
  ["P13 unknown show configuration", "show", { key }, [key], { ...connectedApp, configuration: "missing" }, 64],
  ["P13 unknown explain configuration", "explain", { keyOrCode: feeKey }, [feeKey], { ...fixedApp, configuration: "missing" }, 64],
] as const)("%s returns identical CLI and MCP documents", async (_, command, input, argv, context, exit, fileJson?) => {
  const loadCheck = vi.fn(async ({ app, configuration }: { app: string; configuration?: string }) => {
    if (app === "missing") return undefined;
    if (app === "unknown") return {};
    if (app === "invalid") throw new Error("rejected edit");
    if (configuration === "missing") return { configurationIds: ["west"] };
    const configured = fileJson === undefined
      ? appFixture(() => configuration === "west" ? 151 : 150, z.number())
      : appFixture(() => JSON.parse(fileJson), z.unknown());
    return { file: { ...configured.file!, configuration: configuration ?? "sample" } };
  });
  const close = vi.fn(async () => {});
  const preview = vi.fn(async (value: unknown) => value === null ? { ...validPreview, proposed: null,
    validation: { state: "invalid" as const, code: "inventory_renewal_protection_policy_invalid", rule: "policy", hint: "Use an object",
      remediation: { retry: true, action: "Repair", command: "openlup settings preview --help" } } } : validPreview);
  const bind = vi.fn(async ({ app, configuration }: Parameters<NonNullable<Parameters<typeof runSettingsCommand>[2]>["bind"]>[0]) => {
    if (configuration === "missing") return { configurationIds: ["west"], close };
    return { close, readers: { [key]: async () => {
      if (app === "unavailable") throw new Error("store unavailable");
      return { present: true as const, revision: "local", value: parityValue };
    } }, previewers: { [key]: preview } };
  });
  const launchFlags = Object.entries(context).map(([flag, value]) => `--${flag}=${value}`);
  const launch = settingsMcpContext(launchFlags);
  expect(launch.context).toEqual(context);
  const flags = launchFlags.filter(flag => !flag.startsWith("--database-url=") || command === "show" || command === "preview");
  const tool = settingsMcpTools(renewalStockProtectionPreviewResult).find(row => row.command === command)!;
  const host = { bind, loadCheck };
  const cli = await run([...flags, "--json", command, ...argv], { host });
  expect(cli.exit).toBe(exit);
  const result = await callSettingsTool(tool, input, launch.context!, host);
  expect(result).toEqual({ isError: exit !== 0, structuredContent: JSON.parse(cli.output),
    content: [{ type: "text", text: cli.output.trimEnd() }] });
  if (fileJson !== undefined) {
    expect(JSON.stringify(result.structuredContent)).toContain(`"value":${fileJson}`);
    expect(result.content[0]?.text).toContain(`"value":${fileJson}`);
  }
  if (command === "show" && "database-url" in context) {
    expect(bind).toHaveBeenCalledTimes(2);
    expect(bind).toHaveBeenLastCalledWith({ database: databaseOptions, app: context.app,
      configuration: "configuration" in context ? context.configuration : undefined });
    expect(close).toHaveBeenCalledTimes(2);
  }
  if ("configuration" in context && (command === "list" || command === "explain" || command === "check" || !("database-url" in context))) {
    expect(loadCheck).toHaveBeenLastCalledWith({ app: context.app, configuration: context.configuration });
    if (context.configuration === "missing") expect(JSON.parse(cli.output).refusal).toMatchObject({
      code: "commerce_setting_read_input_invalid", path: ["configuration"], hint: 'Unknown configuration "missing". Use one of these IDs: west.',
    });
  }
  if (command === "check" || command === "preview" && !("database-url" in context)) expect(bind).not.toHaveBeenCalled();
  if (command === "preview" && exit !== 0) expect(preview).not.toHaveBeenCalled();
});

it.each([
  ["incomplete output", { schemaVersion: 1 as const }],
  ["extra field with the platform's strict schema", { ...validPreview, extra: true }],
] as const)("P11 rejects %s", async (_, output) => {
  const tool = settingsMcpTools(renewalStockProtectionPreviewResult).find(row => row.command === "preview")!;
  const result = await callSettingsTool(tool, { key, value: nativeProposal, asOf }, connectedApp,
    { bind: async () => ({ previewers: { [key]: async () => output } }) });
  expect(result).toEqual({ isError: true, content: [{ type: "text",
    text: "The settings command returned an invalid document. Check the installed package version and app binding." }] });
});

it.each([url, url + " ", url + "?host=other.invalid", url.replace("/shop", "/%ZZ"), url.replace("/shop", "/")])("P12 uses shared named-store launch admission", async (candidate) => {
  const launch = settingsMcpContext([`--database-url=${candidate}`]);
  if (candidate === url) expect(launch.context).toEqual({ "database-url": url });
  else {
    const bind = vi.fn();
    const cli = await run(["show", key, `--database-url=${candidate}`, "--json"], { host: { bind } });
    expect(cli.exit).toBe(64);
    expect(launch.hint).toBe(JSON.parse(cli.output).refusal.hint);
    expect(bind).not.toHaveBeenCalled();
  }
});

it("refuses a non-canonical MCP launch URL before reading or writing protocol frames", async () => {
  const write = vi.fn();
  const warn = vi.fn();
  const bind = vi.fn();
  const input = { [Symbol.asyncIterator]: vi.fn(() => { throw new Error("unexpected frame input"); }) };
  expect(await runSettingsCommand(["mcp", `--database-url=${url} `], {
    write, warn, input, readStdin: async () => { throw new Error("unexpected proposal input"); },
  }, { bind, previewResultSchema: renewalStockProtectionPreviewResult })).toBe(64);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Supply a canonical [^\n]+\n$/u));
  expect(write).not.toHaveBeenCalled();
  expect(input[Symbol.asyncIterator]).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
});

it.each([
  ["throwing binding", async () => { throw new Error("rejected edit"); }, 74, "Settings app: rejected edit\n"],
  ["throw without a message", async () => { throw new Error(); }, 74,
    "Settings app: Check the --app path and the createSettingsBindings export.\n"],
  ["missing binding", async () => undefined, 74, "Settings app: Check the --app path and the createSettingsBindings export.\n"],
  ["unknown configuration", async () => ({ configurationIds: ["west"] }), 64,
    'Unknown configuration "missing". Use one of these IDs: west.\n'],
] as const)("refuses MCP launch with a %s before reading or writing protocol frames", async (_, load, exit, warning) => {
  const write = vi.fn();
  const warn = vi.fn();
  const loadCheck = vi.fn(load);
  const input = { [Symbol.asyncIterator]: vi.fn(() => { throw new Error("unexpected frame input"); }) };
  expect(await runSettingsCommand(["mcp", "--app=./app.ts", "--configuration=missing"], {
    write, warn, input, readStdin: async () => "",
  }, { bind: vi.fn(), loadCheck, previewResultSchema: renewalStockProtectionPreviewResult })).toBe(exit);
  expect(loadCheck).toHaveBeenCalledExactlyOnceWith({ app: "./app.ts", configuration: "missing" });
  expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
  expect(write).not.toHaveBeenCalled();
  expect(input[Symbol.asyncIterator]).not.toHaveBeenCalled();
});

it.each([
  ["settings_show", {}, "key"],
  ["settings_explain", {}, "keyOrCode"],
  ["settings_preview", { value: null }, "key"],
  ["settings_preview", { key }, "value"],
  ["settings_preview", {}, undefined],
  ["settings_preview", { value: null, skus: 1 }, undefined],
] as const)("refuses %s arguments %j and continues the session", async (name, args, field) => {
  using dispatch = vi.spyOn(await import("../../src/operations/server/settingsCommand.js"), "runSettingsCommand");
  const input = (async function* () {
    yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  })();
  const write = vi.fn<(line: string) => void>();
  const bind = vi.fn();
  const loadCheck = vi.fn(async () => ({}));
  expect(await runSettingsCommand(["mcp", "--app=./app.ts", `--database-url=${url}`], { write, input, readStdin: async () => "" }, {
    bind, loadCheck, previewResultSchema: renewalStockProtectionPreviewResult,
  })).toBe(0);
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { jsonrpc: "2.0", id: 1, error: { code: -32602, message: field
      ? `Invalid arguments for ${name}: ${field} is required. See tools/list.` : "Invalid tool or arguments. See tools/list." } },
    { jsonrpc: "2.0", id: 2, result: {} },
  ]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(loadCheck).toHaveBeenCalledExactlyOnceWith({ app: "./app.ts", configuration: undefined });
  expect(bind).not.toHaveBeenCalled();
});

it.each([
  ["at the top level", "1e400"],
  ["nested in an array", '{"nested":[{"amount":1e400}]}'],
  ["under an own __proto__ member", '{"__proto__":{"amount":1e400}}'],
])("refuses a non-finite preview frame %s before dispatch", async (_, value) => {
  const input = (async function* () {
    yield Buffer.from(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"settings_preview","arguments":{"key":"${key}","value":${value}}}}\n`);
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  })();
  const write = vi.fn<(line: string) => void>();
  const bind = vi.fn(async () => ({ previewers: { [key]: async () => validPreview } }));
  expect(await runSettingsCommand(["mcp", "--app=./app.ts", `--database-url=${url}`], { write, input, readStdin: async () => "" }, {
    bind, previewResultSchema: renewalStockProtectionPreviewResult,
  })).toBe(0);
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid tool or arguments. See tools/list." } },
    { jsonrpc: "2.0", id: 2, result: {} },
  ]);
  expect(bind).not.toHaveBeenCalled();
});

it("delegates MCP tool calls to host.runTool when supplied", async () => {
  const input = (async function* () {
    yield Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"settings_list","arguments":{"goal":"renewal"}}}\n');
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"settings_preview","arguments":{"key":"inventory_renewal_protection","value":{"revision":"x"}}}}\n');
  })();
  const write = vi.fn<(line: string) => void>();
  const delegatedList = document(listSettings({ goal: "renewal" }));
  const delegatedRefusal = document(refuseSettingsPreview("commerce_setting_preview_connection_required"));
  const runTool = vi.fn(async (argv: readonly string[], _stdin: string) => (
    argv[0] === "list"
      ? { exit: 0, stdout: delegatedList }
      : { exit: 1, stdout: delegatedRefusal }
  ));
  expect(await runSettingsCommand(["mcp", "--app=./app.ts"], { write, input, readStdin: async () => "" }, {
    bind: vi.fn(), previewResultSchema: renewalStockProtectionPreviewResult, runTool,
  })).toBe(0);
  expect(runTool).toHaveBeenNthCalledWith(1, ["list", "--json", "--app=./app.ts", "--goal=renewal"], "");
  expect(runTool).toHaveBeenNthCalledWith(2, ["preview", "--json", "--app=./app.ts", "--value=-", "--", "inventory_renewal_protection"], '{"revision":"x"}');
  const replies = write.mock.calls.map(([line]) => JSON.parse(line));
  expect(replies).toEqual([
    { jsonrpc: "2.0", id: 1, result: { isError: false, structuredContent: JSON.parse(delegatedList), content: [{ type: "text", text: delegatedList.trimEnd() }] } },
    { jsonrpc: "2.0", id: 2, result: { isError: true, structuredContent: JSON.parse(delegatedRefusal), content: [{ type: "text", text: delegatedRefusal.trimEnd() }] } },
  ]);
});

it("reads and validates subscriber_winback_policy through bindSettings", async () => {
  let rows: Record<string, unknown>[] = [];
  vi.resetModules();
  vi.doMock("pg", () => {
    class MockClient {}
    (MockClient.prototype as { getStartupConf?: () => void }).getStartupConf = () => {};
    class MockPool {
      on() {}
      async query() { return { rows }; }
      async end() {}
    }
    return { Pool: MockPool, Client: MockClient };
  });
  try {
    const { bindSettings } = await import("../../src/lifecycle/openlup-cli/settings.mjs");
    const bound = await bindSettings({ database: { connectionString: "postgresql://reader@db.invalid/shop" } }) as {
      readers: Record<string, () => Promise<unknown>>;
      close: () => Promise<void>;
    };
    try {
      const read = bound.readers.subscriber_winback_policy!;
      expect(await read()).toEqual({ present: false });

      rows = [{ value_text: JSON.stringify({ excludedCancelReasonCodes: ["too_expensive"] }) }];
      expect(await read()).toEqual({ present: true, value: { excludedCancelReasonCodes: ["too_expensive"] }, revision: null });

      for (const bad of [
        null,
        "{",
        JSON.stringify([]),
        JSON.stringify({ extra: true }),
        JSON.stringify({ minCancellationAgeDays: 30, maxCancellationAgeDays: 10 }),
        JSON.stringify({ excludedCancelReasonCodes: [""] }),
        JSON.stringify({ excludedCancelReasonCodes: ["dup", "dup"] }),
      ]) {
        rows = [{ value_text: bad }];
        await expect(read()).rejects.toThrow("subscriber_winback_policy_invalid");
      }
    } finally {
      await bound.close();
    }
  } finally {
    vi.doUnmock("pg");
  }
});

// This case resets the module cache to replay the fixed package-data capture.
it("keeps N3a and current package invocation bytes and exits with no app, a healthy app or a throwing app", settingsParity);

it("validates CLI syntax for diff, apply, --database-url-file, and --all-configurations", async () => {
  for (const [argv, field] of [
    [["diff"], "app"],
    [["diff", "--app", "./app.ts"], "database-url"],
    [["diff", "--app", "./app.ts", "--database-url", url, "--dry-run"], "dry-run"],
    [["apply", key, "--value", "{}"], "database-url"],
    [["apply", "--app", "./app.ts", "--export-sql"], "rail"],
    [["apply", "--app", "./app.ts", "--export-sql", "--rail", "other"], "rail"],
    [["apply", "--app", "./app.ts", "--export-sql", "--rail", "native", "--database-url", url], "export-sql"],
    [["apply", "--app", "./app.ts", "--export-sql", "--rail", "native", "--dry-run"], "dry-run"],
    [["apply", "--app", "./app.ts", "--export-sql", "--rail", "native", "--expected-revision", "r1"], "expected-revision"],
    [["apply", key, "--value", "{}", "--export-sql", "--rail", "native", "--expected-digest", "a".repeat(64)], "expected-digest"],
    [["apply", "--database-url", url], "app"],
    [["apply", "--value", "{}", "--database-url", url], "key"],
    [["apply", "--app", "./app.ts", "--database-url", url, "--expected-revision", "r1"], "expected-revision"],
    [["apply", "--app", "./app.ts", "--database-url", url, "--expected-digest", "absent"], "expected-digest"],
    [["apply", key, "--value", "{}", "--database-url", url, "--expected-digest", "not-a-digest"], "expected-digest"],
    [["apply", key, "--value", "{}", "--database-url", url, "--expected-revision", "r1", "--expected-digest", "absent"], "expected-digest"],
    [["show", key, "--database-url", url, "--database-url-file", "./url.txt"], "database-url-file"],
    [["check", "--app", "./app.ts", "--configuration", "sample", "--all-configurations"], "configuration"],
    [["check", "--app", "./app.ts", "--all-configurations", "--database-url-file", "./url.txt"], "database-url-file"],
    [["list", "--all-configurations"], "all-configurations"],
  ] as const) {
    const { exit, output } = await run([...argv, "--json"]);
    expect(exit, argv.join(" ")).toBe(64);
    expect(JSON.parse(output).refusal.path, argv.join(" ")).toEqual([field]);
  }

  for (const cmd of ["diff", "apply"] as const) {
    const help = await run([cmd, "--help"]);
    expect(help.exit).toBe(0);
    expect(help.output.split("\n")[0]).toContain(`openlup settings (experimental) ${cmd} `);
  }
});

it("resolves --database-url-file securely on connected show, preview, and mcp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-url-file-"));
  try {
    const file = join(dir, "db.url");
    writeFileSync(file, "postgresql://sample:top-secret-password@read.invalid/shop\n");
    const bind = vi.fn(async ({ database }) => ({
      readers: { [key]: async () => ({ present: false as const }) },
      close: async () => { expect(typeof database?.password === "function" ? database.password() : database?.password).toBe("top-secret-password"); },
    }));
    const readDatabaseUrlFile = vi.fn(async (path: string) => readFileSync(path, "utf8").trim());
    const ok = await run(["show", key, "--database-url-file", file, "--json"], {
      host: { bind, readDatabaseUrlFile },
    });
    expect(ok.exit).toBe(0);
    expect(JSON.parse(ok.output).observation.state).toBe("fallback");
    expect(readDatabaseUrlFile).toHaveBeenCalledExactlyOnceWith(file);

    const unreadable = await run(["show", key, "--database-url-file", join(dir, "missing"), "--json"], {
      host: {
        bind,
        readDatabaseUrlFile: async () => { throw new Error("ENOENT: top-secret-password"); },
      },
    });
    expect(unreadable.exit).toBe(64);
    expect(unreadable.output).not.toContain("top-secret-password");
    expect(JSON.parse(unreadable.output).refusal.path).toEqual(["database-url-file"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs check --all-configurations across multi-configuration and single-configuration bindings", async () => {
  const configs: Record<string, SettingsAppBindings> = {
    alpha: { file: { configuration: "alpha", validate() {}, entries: {} } },
    beta: { file: { configuration: "beta", validate() { throw new Error("bad beta config"); }, entries: {} } },
  };
  const loadCheck = vi.fn(async ({ configuration }: { configuration?: string }) => (
    configuration && Object.hasOwn(configs, configuration) ? configs[configuration]! : { configurationIds: ["alpha", "beta"] }
  ));
  const multi = await run(["check", "--app", "./app.ts", "--all-configurations", "--json"], {
    host: { bind: vi.fn(), loadCheck },
  });
  expect(multi.exit).toBe(1);
  const parsed = JSON.parse(multi.output);
  expect(parsed).toMatchObject({
    schemaVersion: 1,
    state: "invalid",
    configurations: [
      { configuration: "alpha", state: "checked" },
      { configuration: "beta", state: "invalid", appValidation: { state: "failed", message: "bad beta config" } },
    ],
  });

  const single = await run(["check", "--app", "./app.ts", "--all-configurations", "--json"], {
    host: {
      bind: vi.fn(),
      loadCheck: async () => ({ file: { configuration: "solo", entries: {} } }),
    },
  });
  expect(single.exit).toBe(0);
  expect(JSON.parse(single.output)).toMatchObject({
    schemaVersion: 1,
    state: "checked",
    configurations: [{ configuration: "solo", state: "checked" }],
  });
});

it("keeps openlup settings mcp strictly read-only without diff or apply tools", async () => {
  const tools = settingsMcpTools(renewalStockProtectionPreviewResult);
  expect(tools.map(({ definition }) => definition.name)).toEqual([
    "settings_list", "settings_show", "settings_explain", "settings_check", "settings_preview",
  ]);
  for (const { definition } of tools) {
    expect(definition.annotations).toEqual({ readOnlyHint: true });
  }
  const input = (async function* () {
    yield Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"settings_apply","arguments":{}}}\n');
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"settings_diff","arguments":{}}}\n');
  })();
  const write = vi.fn<(line: string) => void>();
  expect(await runSettingsCommand(["mcp"], { write, input, readStdin: async () => "" }, {
    bind: vi.fn(), previewResultSchema: renewalStockProtectionPreviewResult,
  })).toBe(0);
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid tool or arguments. See tools/list." } },
    { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Invalid tool or arguments. See tools/list." } },
  ]);
});

it("proves diff rail probing, savepoint permission isolation, apply CAS/revision-reuse guards, dry-run rollback, and batch atomicity via CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-cli-e2e-"));
  const appPath = join(dir, "app.mjs");
  const initialEntries: Record<string, { value: unknown }> = {
    inventory_renewal_protection: { value: { revision: "r1", renewalProtectionDays: 21 } },
    shipping_flat_minor: { value: 750 },
  };
  writeFileSync(appPath, `export async function createSettingsBindings() {
    return globalThis.__testSettingsApp;
  }\n`);

  const kvStore = new Map<string, { value_text: string | null; value_minor: number | null }>([
    ["inventory_renewal_protection", { value_text: JSON.stringify({ revision: "r1", renewalProtectionDays: 14 }), value_minor: null }],
  ]);
  let managedMode = false;
  let denyDeliveryControls = false;
  let lastTransactionAction = "";
  let committedSnapshot = new Map(kvStore);
  let connectCalls = 0;
  let workingStore = new Map(kvStore);

  vi.resetModules();
  vi.doMock("pg", () => {
    class MockClient {}
    (MockClient.prototype as { getStartupConf?: () => Record<string, string> }).getStartupConf = () => ({ user: "u", database: "d" });
    class MockPool {
      on() {}
      async end() {}
      async connect() {
        connectCalls++;
        workingStore = new Map([...committedSnapshot.entries()].map(([k, v]) => [k, { ...v }]));
        return {
          release() {},
          async query(sql: string, params: unknown[] = []) {
            if (sql.startsWith("BEGIN")) return { rows: [] };
            if (sql.startsWith("SAVEPOINT") || sql.startsWith("RELEASE SAVEPOINT") || sql.startsWith("ROLLBACK TO SAVEPOINT")) return { rows: [] };
            if (sql === "COMMIT") {
              committedSnapshot = new Map([...workingStore.entries()].map(([k, v]) => [k, { ...v }]));
              lastTransactionAction = "COMMIT";
              return { rows: [] };
            }
            if (sql === "ROLLBACK") {
              workingStore = new Map(committedSnapshot);
              lastTransactionAction = "ROLLBACK";
              return { rows: [] };
            }
            if (sql.includes("pg_catalog.to_regclass")) {
              const reqTables = (params[0] as string[]) ?? [];
              const reqRoutines = (params[1] as string[]) ?? [];
              return {
                rows: [{
                  tables: Object.fromEntries(reqTables.map(t => [t, !managedMode || t === "public.commerce_settings" || t === "public.communication_delivery_controls" || t === "public.subscription_price_policy_revisions"])),
                  routines: Object.fromEntries(reqRoutines.map(r => [r, !managedMode])),
                }],
              };
            }
            if (sql.includes("FROM public.communication_delivery_controls")) {
              if (denyDeliveryControls) throw Object.assign(new Error("permission denied"), { code: "42501" });
              return { rows: [] };
            }
            if (sql.includes("FROM public.subscription_price_policy_revisions")) return { rows: [] };
            if (/FROM public\.commerce_settings WHERE key\s*=\s*\$1/u.test(sql)) {
              const row = workingStore.get(String(params[0]));
              return { rows: row ? [{ ...row }] : [] };
            }
            const singleMatch = /FROM public\.commerce_settings WHERE key ?= ?'([^']+)'/u.exec(sql);
            if (singleMatch) {
              const row = workingStore.get(singleMatch[1]!);
              return { rows: row ? [{ ...row }] : [] };
            }
            if (sql.includes("INSERT INTO public.commerce_settings")) {
              const sqlKey = String(params[0]);
              const doNothing = sql.includes("ON CONFLICT (key) DO NOTHING");
              if (doNothing && workingStore.has(sqlKey)) {
                return { rows: [] };
              }
              if (sql.includes("VALUES ($1, $2, NULL, now())") && sql.includes("(key, value_minor")) {
                workingStore.set(sqlKey, { value_minor: Number(params[1]), value_text: null });
              } else {
                workingStore.set(sqlKey, { value_text: String(params[1]), value_minor: null });
              }
              return { rows: sql.includes("RETURNING key") ? [{ key: sqlKey }] : [] };
            }
            if (sql.includes("commerce_install_checkout_recovery_reminder_schedule")) {
              workingStore.set(String(params[0]), { value_text: String(params[1]), value_minor: null });
              return { rows: [] };
            }
            throw new Error(`Unexpected mock SQL: ${sql}`);
          },
        };
      }
    }
    return { Pool: MockPool, Client: MockClient };
  });

  const invokeCli = async (args: string[], entries = initialEntries, policyAuthority?: unknown, extraBindings: Record<string, unknown> = {}) => {
    (globalThis as Record<string, unknown>).__testSettingsApp = {
      ...extraBindings,
      ...(policyAuthority !== undefined ? { policyAuthority } : {}),
      file: { configuration: "sample", validate() {}, entries },
    };
    const { runSettingsCli } = await import("../../src/lifecycle/openlup-cli/settings.mjs");
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const exit = await runSettingsCli(["settings", ...args, "--json"], { cliEntrypointPath: "openlup.mjs" });
      return { exit, body: JSON.parse(chunks.join("")) };
    } finally {
      process.stdout.write = origWrite;
      process.stderr.write = origErr;
    }
  };

  try {
    // 1. diff on native with permission denied isolated by savepoint
    denyDeliveryControls = true;
    const diffNative = await invokeCli(["diff", "--app", appPath, "--database-url", url]);
    expect(diffNative.exit).toBe(1);
    expect(diffNative.body.state).toBe("drift");
    expect(diffNative.body.summary).toMatchObject({ drift: 2, unavailable: 3 });
    expect(diffNative.body.rows.find((r: { key: string }) => r.key === "inventory_renewal_protection")).toMatchObject({
      status: "drift", rail: "supported",
    });
    expect(diffNative.body.rows.find((r: { key: string }) => r.key === "communications.nativeDeliveryControls")).toMatchObject({
      status: "unavailable", store: { state: "unavailable", code: "permission_denied" },
    });

    // 2. diff on managed rail flags native-only settings rail-unsupported
    managedMode = true;
    denyDeliveryControls = false;
    const diffManaged = await invokeCli(["diff", "--app", appPath, "--database-url", url]);
    expect(diffManaged.exit).toBe(1);
    expect(diffManaged.body.rows.find((r: { key: string }) => r.key === "inventory_renewal_protection")).toMatchObject({
      status: "rail-unsupported", rail: "unsupported",
    });

    // 3. live apply on managed rail refuses native-only key
    const applyManagedRefused = await invokeCli([
      "apply", "inventory_renewal_protection", "--value", '{"revision":"r2","renewalProtectionDays":21}', "--database-url", url,
    ]);
    expect(applyManagedRefused.exit).toBe(1);
    expect(applyManagedRefused.body.refusal.code).toBe("commerce_setting_apply_rail_unsupported");

    // 4. operational kill-switch and append-only ledger always refuse
    managedMode = false;
    const killSwitch = await invokeCli(["apply", "communications.nativeDeliveryControls", "--value", "[]", "--database-url", url]);
    expect(killSwitch.exit).toBe(1);
    expect(killSwitch.body.refusal.code).toBe("operational_control_forbidden");

    const priceLedger = await invokeCli(["apply", "pricing.subscriptionPricePolicy", "--value", "[]", "--database-url", url]);
    expect(priceLedger.exit).toBe(1);
    expect(priceLedger.body.refusal.code).toBe("commerce_setting_apply_unsupported");

    // 5. revision-reuse guard blocks modified payload with same revision, while identical payload is unchanged
    const reusedRev = await invokeCli([
      "apply", "inventory_renewal_protection", "--value", '{"revision":"r1","renewalProtectionDays":21}', "--database-url", url,
    ]);
    expect(reusedRev.exit).toBe(1);
    expect(reusedRev.body.refusal.code).toBe("commerce_setting_revision_unchanged");

    const idempotent = await invokeCli([
      "apply", "inventory_renewal_protection", "--value", '{"revision":"r1","renewalProtectionDays":14}', "--database-url", url,
    ]);
    expect(idempotent.exit).toBe(0);
    expect(idempotent.body.results[0].action).toBe("unchanged");

    // 6. --expected-revision conflict fails without commit
    const conflict = await invokeCli([
      "apply", "inventory_renewal_protection", "--value", '{"revision":"r2","renewalProtectionDays":21}',
      "--expected-revision", "wrong", "--database-url", url,
    ]);
    expect(conflict.exit).toBe(1);
    expect(conflict.body.refusal.code).toBe("commerce_setting_revision_conflict");

    // 7. --dry-run rolls back changes cleanly
    const dryRun = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "900", "--expected-revision", "null", "--dry-run", "--database-url", url,
    ]);
    expect(dryRun.exit).toBe(0);
    expect(dryRun.body.mode).toBe("dry-run");
    expect(lastTransactionAction).toBe("ROLLBACK");
    expect(committedSnapshot.has("shipping_flat_minor")).toBe(false);

    // 8. batch --app atomicity: 1st key updates, 2nd key hits revision_unchanged -> whole transaction rolls back
    const batchFail = await invokeCli(["apply", "--app", appPath, "--database-url", url], {
      shipping_flat_minor: { value: 750 },
      inventory_renewal_protection: { value: { revision: "r1", renewalProtectionDays: 21 } },
    });
    expect(batchFail.exit).toBe(1);
    expect(batchFail.body.refusal.code).toBe("commerce_setting_revision_unchanged");
    expect(committedSnapshot.has("shipping_flat_minor")).toBe(false);

    // 9. valid batch apply commits and subsequent diff reports in-sync for those keys
    const batchOk = await invokeCli(["apply", "--app", appPath, "--database-url", url], {
      shipping_flat_minor: { value: 750 },
      inventory_renewal_protection: { value: { revision: "r2", renewalProtectionDays: 21 } },
    });
    expect(batchOk.exit).toBe(0);
    expect(batchOk.body.results).toEqual([
      { key: "shipping_flat_minor", sqlKey: "shipping_flat_minor", action: "updated" },
      { key: "inventory_renewal_protection", sqlKey: "inventory_renewal_protection", action: "updated", revision: "r2" },
    ]);
    expect(lastTransactionAction).toBe("COMMIT");

    // 10. corrupt stored row is repaired cleanly by apply without crashing
    committedSnapshot.set("subscriber_winback_policy", { value_text: "{broken-json", value_minor: null });
    const repaired = await invokeCli([
      "apply", "subscriber_winback_policy", "--value", '{"minCancellationAgeDays":10,"maxCancellationAgeDays":90}', "--database-url", url,
    ]);
    expect(repaired.exit).toBe(0);
    expect(repaired.body.results[0].action).toBe("updated");

    // 11. --expected-digest absent / <sha256> CAS + diff digest + --export-sql absent guard
    committedSnapshot.delete("shipping_flat_minor");
    const absentCreate = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "620", "--expected-digest", "absent", "--database-url", url,
    ]);
    expect(absentCreate.exit).toBe(0);
    expect(absentCreate.body.results[0].action).toBe("updated");

    const secondAbsent = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "630", "--expected-digest", "absent", "--database-url", url,
    ]);
    expect(secondAbsent.exit).toBe(1);
    expect(secondAbsent.body.refusal.code).toBe("commerce_setting_revision_conflict");

    const diffAfter = await invokeCli(["diff", "--app", appPath, "--database-url", url]);
    expect(diffAfter.body.state).toBe("drift");
    const flatRow = (diffAfter.body.rows as Array<{ key: string; store: { state: string; digest?: string } }>).find(r => r.key === "shipping_flat_minor");
    expect(flatRow?.store.state).toBe("override");
    expect(flatRow?.store.digest).toMatch(/^[0-9a-f]{64}$/u);

    const wrongDigest = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "640", "--expected-digest", "f".repeat(64), "--database-url", url,
    ]);
    expect(wrongDigest.exit).toBe(1);
    expect(wrongDigest.body.refusal.code).toBe("commerce_setting_revision_conflict");

    const matchDigest = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "640", "--expected-digest", flatRow!.store.digest!, "--database-url", url,
    ]);
    expect(matchDigest.exit).toBe(0);
    expect(matchDigest.body.results[0].action).toBe("updated");

    const exportAbsent = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "650", "--expected-digest", "absent", "--export-sql", "--rail", "native",
    ]);
    expect(exportAbsent.exit).toBe(0);
    expect(exportAbsent.body.sql).toContain("ON CONFLICT (key) DO NOTHING");
    expect(exportAbsent.body.sql).toContain("40001");

    // Existing non-revisioned row continues to accept --expected-revision null
    const nonRevUpdate = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "660", "--expected-revision", "null", "--database-url", url,
    ]);
    expect(nonRevUpdate.exit).toBe(0);
    expect(nonRevUpdate.body.results[0].action).toBe("updated");

    // $$ inside JSON string does not break DO dollar-quoting on --export-sql --expected-digest absent
    const dollarExport = await invokeCli([
      "apply", "inventory_renewal_protection", "--value", '{"revision":"rev$$1","renewalProtectionDays":21}',
      "--expected-digest", "absent", "--export-sql", "--rail", "native",
    ]);
    expect(dollarExport.exit).toBe(0);
    expect(dollarExport.body.sql).toContain("DO $openlup_cas$");

    // 12. policyAuthority: 'repo' and malformed values refuse live DB apply (batch, single-key, and --dry-run)
    // before opening any DB connection, while allowing offline --export-sql and policyAuthority: 'database'.
    const snapshotBeforeRepoRefusal = new Map(committedSnapshot);
    const connectsBeforeRefusals = connectCalls;
    const repoBatchRefused = await invokeCli(["apply", "--app", appPath, "--database-url", url], {
      shipping_flat_minor: { value: 999 },
    }, "repo");
    expect(repoBatchRefused.exit).toBe(1);
    expect(repoBatchRefused.body.refusal).toMatchObject({
      code: "commerce_setting_apply_unsupported",
      path: ["policyAuthority"],
      hint: expect.stringContaining("policyAuthority: 'repo'"),
      remediation: { retry: false },
    });
    expect(repoBatchRefused.body.refusal.hint).toContain("application configuration");

    const repoSingleRefused = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "999", "--app", appPath, "--database-url", url,
    ], { shipping_flat_minor: { value: 999 } }, "repo");
    expect(repoSingleRefused.exit).toBe(1);
    expect(repoSingleRefused.body.refusal).toMatchObject({
      code: "commerce_setting_apply_unsupported",
      path: ["policyAuthority"],
      hint: expect.stringContaining("application configuration"),
    });

    const repoDryRunRefused = await invokeCli([
      "apply", "shipping_flat_minor", "--value", "999", "--dry-run", "--app", appPath, "--database-url", url,
    ], { shipping_flat_minor: { value: 999 } }, "repo");
    expect(repoDryRunRefused.exit).toBe(1);
    expect(repoDryRunRefused.body.refusal).toMatchObject({
      code: "commerce_setting_apply_unsupported",
      path: ["policyAuthority"],
    });

    for (const badAuthority of ["REPO", "repository", "", null]) {
      const badBatch = await invokeCli(["apply", "--app", appPath, "--database-url", url], {
        shipping_flat_minor: { value: 999 },
      }, badAuthority);
      expect(badBatch.exit, String(badAuthority)).toBe(1);
      expect(badBatch.body.refusal).toMatchObject({
        code: "commerce_setting_apply_unsupported",
        path: ["policyAuthority"],
        hint: expect.stringContaining("unsupported policyAuthority"),
        remediation: { retry: false },
      });
      const badSingle = await invokeCli([
        "apply", "shipping_flat_minor", "--value", "999", "--app", appPath, "--database-url", url,
      ], { shipping_flat_minor: { value: 999 } }, badAuthority);
      expect(badSingle.exit, String(badAuthority)).toBe(1);
      expect(badSingle.body.refusal).toMatchObject({
        code: "commerce_setting_apply_unsupported",
        path: ["policyAuthority"],
      });
    }
    expect(connectCalls).toBe(connectsBeforeRefusals);
    expect(committedSnapshot).toEqual(snapshotBeforeRepoRefusal);

    const repoExportSql = await invokeCli([
      "apply", "--app", appPath, "--export-sql", "--rail", "native",
    ], { shipping_flat_minor: { value: 999 } }, "repo");
    expect(repoExportSql.exit).toBe(0);
    expect(repoExportSql.body.mode).toBe("export-sql");

    const dbAuthorityApplied = await invokeCli([
      "apply", "--app", appPath, "--database-url", url,
    ], { shipping_flat_minor: { value: 710 } }, "database");
    expect(dbAuthorityApplied.exit).toBe(0);
    expect(dbAuthorityApplied.body.results[0]).toMatchObject({ key: "shipping_flat_minor", action: "updated" });
    expect(committedSnapshot.get("shipping_flat_minor")?.value_minor).toBe(710);

    // 13. Upgraded 1.23.0 starter bindings omitting policyAuthority resolve sibling store.config.ts
    // (defaulting to 'repo' pre-connection), while independent non-starter hosts remain untouched.
    const extraDirs: string[] = [];
    const makeStarterDir = (configSource: string) => {
      const subDir = mkdtempSync(join(tmpdir(), "settings-cli-starter-123-"));
      extraDirs.push(subDir);
      const hostPath = join(subDir, "settings-host.mjs");
      writeFileSync(hostPath, `export async function createSettingsBindings() {
        return globalThis.__testSettingsApp;
      }\n`);
      writeFileSync(join(subDir, "store.config.ts"), configSource);
      return hostPath;
    };
    try {
      const starterDefaultHost = makeStarterDir(
        `export function selectConfiguration() { return { id: "northleaf" }; }\n`,
      );
      const connectsBeforeStarter = connectCalls;
      const starterDefaultRefused = await invokeCli(
        ["apply", "--app", starterDefaultHost, "--database-url", url],
        { shipping_flat_minor: { value: 999 } },
        undefined,
        { stockSourceKey: "starter-demo:northleaf" },
      );
      expect(starterDefaultRefused.exit).toBe(1);
      expect(starterDefaultRefused.body.refusal).toMatchObject({
        code: "commerce_setting_apply_unsupported",
        path: ["policyAuthority"],
        hint: expect.stringContaining("policyAuthority: 'repo'"),
        remediation: { retry: false },
      });
      expect(starterDefaultRefused.body.refusal.hint).toContain("owned/settings-host.ts");
      expect(starterDefaultRefused.body.refusal.hint).toContain("owned/store.config.ts");
      expect(connectCalls).toBe(connectsBeforeStarter);
      expect(committedSnapshot.get("shipping_flat_minor")?.value_minor).toBe(710);

      const starterMalformedHost = makeStarterDir(
        `export function selectConfiguration() { return { id: "northleaf", policyAuthority: "REPO" }; }\n`,
      );
      const starterMalformedRefused = await invokeCli(
        ["apply", "--app", starterMalformedHost, "--database-url", url],
        { shipping_flat_minor: { value: 999 } },
        undefined,
        { stockSourceKey: "starter-demo:northleaf" },
      );
      expect(starterMalformedRefused.exit).toBe(1);
      expect(starterMalformedRefused.body.refusal).toMatchObject({
        code: "commerce_setting_apply_unsupported",
        path: ["policyAuthority"],
        hint: expect.stringContaining("unsupported policyAuthority"),
      });
      expect(connectCalls).toBe(connectsBeforeStarter);

      const starterDbHost = makeStarterDir(
        `export function selectConfiguration() { return { id: "northleaf", policyAuthority: "database" }; }\n`,
      );
      const starterDbApplied = await invokeCli(
        ["apply", "--app", starterDbHost, "--database-url", url],
        { shipping_flat_minor: { value: 725 } },
        undefined,
        { stockSourceKey: "starter-demo:northleaf" },
      );
      expect(starterDbApplied.exit).toBe(0);
      expect(starterDbApplied.body.results[0]).toMatchObject({ key: "shipping_flat_minor", action: "updated" });
      expect(committedSnapshot.get("shipping_flat_minor")?.value_minor).toBe(725);

      const independentHostApplied = await invokeCli(
        ["apply", "--app", starterDefaultHost, "--database-url", url],
        { shipping_flat_minor: { value: 740 } },
        undefined,
        { stockSourceKey: "custom-app:northleaf" },
      );
      expect(independentHostApplied.exit).toBe(0);
      expect(independentHostApplied.body.results[0]).toMatchObject({ key: "shipping_flat_minor", action: "updated" });
      expect(committedSnapshot.get("shipping_flat_minor")?.value_minor).toBe(740);
    } finally {
      for (const extra of extraDirs) rmSync(extra, { recursive: true, force: true });
    }
  } finally {
    delete (globalThis as Record<string, unknown>).__testSettingsApp;
    vi.doUnmock("pg");
    rmSync(dir, { recursive: true, force: true });
  }
});

it("builds compact app settings and declarative installed bindings via defineAppSetting and bindInstalledSettings", async () => {
  const customReader = vi.fn(async () => ({ present: true as const, value: 450, revision: null }));
  const customWriter = vi.fn(async () => ({ action: "updated" as const, revision: "rev-2" }));
  expect(bindInstalledSettings({
    zero: { value: 0 },
    off: { value: false },
    empty: { value: null },
    omitted: { value: undefined },
  }).entries).toEqual({
    zero: { value: 0 },
    off: { value: false },
    empty: { value: null },
  });

  const installed = bindInstalledSettings(
    {
      shipping_flat_minor: { value: 450, reader: customReader, writer: customWriter },
      subscription_minimum_base_units: { value: undefined, reader: async () => ({ present: false as const }) },
      subscriber_winback_policy: {
        value: { minCancellationAgeDays: 7, maxCancellationAgeDays: 90 },
        file: "owned/winback.config.ts",
        symbol: "winbackPolicy",
      },
      ignored_null_entry: undefined,
    },
    { file: "owned/store.config.ts" },
  );

  expect(installed.entries).toEqual({
    shipping_flat_minor: { value: 450, location: { file: "owned/store.config.ts", symbol: "shipping_flat_minor" } },
    subscriber_winback_policy: {
      value: { minCancellationAgeDays: 7, maxCancellationAgeDays: 90 },
      location: { file: "owned/winback.config.ts", symbol: "winbackPolicy" },
    },
  });
  expect(Object.keys(installed.readers).sort()).toEqual(["shipping_flat_minor", "subscription_minimum_base_units"]);
  expect(Object.keys(installed.writers)).toEqual(["shipping_flat_minor"]);

  const appEntry = defineAppSetting({
    value: 120,
    file: "owned/gift.config.ts",
    symbol: "gift.wrapFeeMinor",
    domain: "gift",
    goal: "Set gift wrapping fee in minor units.",
    appliesTo: "Quotes apply this fee.",
    impact: "money",
    schema: z.number().int().min(0),
    examples: [{ value: 120 }],
  });

  const bindings: SettingsAppBindings = {
    readers: installed.readers,
    writers: installed.writers,
    file: {
      configuration: "default",
      entries: {
        ...installed.entries,
        "gift.wrapFeeMinor": appEntry,
      },
    },
  };

  const out: string[] = [];
  const io = {
    write: (line: string) => out.push(line),
    readStdin: async () => "",
  };
  const checkExit = await runSettingsCommand(["check", "--app", "./app.ts", "--json"], io, {
    loadCheck: async () => bindings,
  });
  expect(checkExit).toBe(0);
  expect(JSON.parse(out.join(""))).toMatchObject({ state: "checked" });

  out.length = 0;
  const showExit = await runSettingsCommand(
    ["show", "shipping_flat_minor", "--app", "./app.ts", "--database-url", url, "--json"],
    io,
    { bind: async () => bindings },
  );
  expect(showExit).toBe(0);
  expect(JSON.parse(out.join(""))).toMatchObject({ observation: { state: "override", value: 450 } });
  expect(customReader).toHaveBeenCalledTimes(1);
});
