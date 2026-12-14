#!/usr/bin/env node

// Opt-in development tool. Kernel exports never import this file.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseAgentsSyncArgs,
  parseDoctorArgs,
  parseImpactArgs,
  parseSearchArgs,
  readOptionValue,
} from "./agent-context-cli/args.js";
import { formatSubcommandHelp } from "./agent-context-cli/help.js";
import { formatContextResult, searchContext } from "./agent-context-cli/search.js";

export {
  installedPackageRoots,
  isContainedRegularFile,
  owningLock,
  readSortedEntries,
  readText,
  selectedPackages,
  type InstalledPackage,
  type LockEntry,
} from "./agent-context-cli/packages.js";
export {
  collectExportedSymbols,
  declaredSymbolMaturity,
  jsdocTags,
  stripDeclarationComments,
  type SymbolMaturity,
} from "./agent-context-cli/declarations.js";
export {
  formatContextResult,
  searchContext,
  type SearchContextOptions,
} from "./agent-context-cli/search.js";
export {
  parseAgentsSyncArgs,
  parseDoctorArgs,
  parseImpactArgs,
  parseSearchArgs,
  readOptionValue,
};
export { formatSubcommandHelp, type OpenlupContextSubcommand } from "./agent-context-cli/help.js";

const usage = "Usage: openlup-context search <task> [--code] [--package-code] [--limit <1..50>] [--root <dir>] [--json] [-- <query...>]\n       openlup-context impact --from <version> [--to <version>] [--manifest <path>] [--rail <managed|native>] [--exclude-starter] [--include-dormant] [--format <json|markdown>] [--json] [--root <dir>]\n       openlup-context doctor [--root <dir>] [--receipt <path>] [--json]\n       openlup-context agents-sync [--root <dir>] [--check] [--json]\n       openlup-context mcp [--checkout-report <file>]\nRun from the application root after installing @openlup/core.\nDeclaration occurrences are unverified import leads; read installed exports and examples for public specifiers and type/value usage.\nIn a symbol's export hit, maturity is the declared maturity (stable, experimental or testing) and deprecated: true marks a deprecated symbol; maturity is absent when the declaration is not found or when no subpath maturity is known and no `@experimental` tag applies, so read the declaration.\n";

async function runImpactCli(args: readonly string[]): Promise<void> {
  const parsed = parseImpactArgs(args, process.cwd());
  if (parsed.help) { process.stdout.write(formatSubcommandHelp("impact")); return; }
  const { analyzeUpgradeImpact, formatUpgradeImpactMarkdown } = await import("./upgrade-impact.js");
  const report = analyzeUpgradeImpact({
    root: parsed.root,
    from: parsed.from,
    ...(parsed.to ? { to: parsed.to } : {}),
    ...(parsed.manifestPath ? { manifestPath: parsed.manifestPath } : {}),
    ...(parsed.rail ? { rail: parsed.rail } : {}),
    excludeStarter: parsed.excludeStarter,
    includeDormant: parsed.includeDormant,
  });
  process.stdout.write(parsed.format === "json" ? `${JSON.stringify(report)}\n` : formatUpgradeImpactMarkdown(report));
}

async function runDoctorCli(args: readonly string[]): Promise<void> {
  const parsed = parseDoctorArgs(args, process.cwd());
  if (parsed.help) { process.stdout.write(formatSubcommandHelp("doctor")); return; }
  const { runDoctor, formatDoctorText } = await import("./upgrade-impact.js");
  const report = runDoctor({ root: parsed.root, ...(parsed.receiptPath ? { receiptPath: parsed.receiptPath } : {}) });
  process.stdout.write(parsed.json ? `${JSON.stringify(report)}\n` : formatDoctorText(report));
  if (report.verdict === "blocked") process.exitCode = 1;
}

async function runAgentsSyncCli(args: readonly string[]): Promise<void> {
  const parsed = parseAgentsSyncArgs(args, process.cwd());
  if (parsed.help) { process.stdout.write(formatSubcommandHelp("agents-sync")); return; }
  const { syncAgentsMd } = await import("./upgrade-impact.js");
  const result = syncAgentsMd({ root: parsed.root, check: parsed.check });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(`AGENTS.md: ${result.status} (${result.action})\n`);
  }
  if (parsed.check && result.status === "drift") process.exitCode = 1;
}

function runSearchCli(args: readonly string[]): void {
  const parsed = parseSearchArgs(args, process.cwd());
  if (parsed.help) { process.stdout.write(formatSubcommandHelp("search")); return; }
  const root = resolve(parsed.root);
  const result = searchContext(
    root,
    parsed.task,
    parsed.code,
    parsed.packageCode,
    parsed.limit === undefined ? undefined : { limit: parsed.limit },
  );
  if (parsed.json) { process.stdout.write(`${JSON.stringify(result)}\n`); return; }
  process.stdout.write(formatContextResult(root, result));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") { process.stdout.write(usage); return; }
  if (args[0] === "mcp") {
    if (args.length === 2 && (args[1] === "--help" || args[1] === "-h")) {
      process.stdout.write(formatSubcommandHelp("mcp"));
      return;
    }
    if (args.length === 1 || (args.length === 3 && args[1] === "--checkout-report" && args[2])) {
      const { runMcp } = await import("./agent-context-mcp.js");
      await runMcp(process.cwd(), process.stdin, process.stdout, {}, args[2]);
      return;
    }
    throw new Error(usage.trim());
  }
  if (args[0] === "impact") { await runImpactCli(args); return; }
  if (args[0] === "doctor") { await runDoctorCli(args); return; }
  if (args[0] === "agents-sync") { await runAgentsSyncCli(args); return; }
  if (args[0] === "search") { runSearchCli(args); return; }
  throw new Error(usage.trim());
}

export async function runCli(): Promise<void> {
  try { await main(); }
  catch (error) { process.stderr.write(`openlup-context: ${(error as Error).message}\n`); process.exitCode = 1; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runCli();
