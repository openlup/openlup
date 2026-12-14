// Per-subcommand help text for the openlup-context CLI.
// Kernel exports never import this file.

export type OpenlupContextSubcommand = "search" | "impact" | "doctor" | "agents-sync" | "mcp";

const SUBCOMMAND_HELP: Record<OpenlupContextSubcommand, string> = {
  search: [
    "Usage: openlup-context search <task> [--code] [--package-code] [--limit <1..50>] [--root <dir>] [--json] [-- <query...>]",
    "",
    "Search installed @openlup/* guides, public exports, and declarations offline.",
    "",
    "Options:",
    "  --root <dir>      Application root directory (defaults to current working directory)",
    "  --code            Include bounded scan of local application source files",
    "  --package-code    Include bounded scan of installed @openlup/* package src/ files",
    "  --limit <1..50>   Maximum number of ranked hits to return (default: 8)",
    "  --json            Emit structured JSON output",
    "  --                Treat all following tokens as literal query terms (for terms starting with '-')",
    "  -h, --help        Show this help message",
    "",
    "Declaration occurrences are unverified import leads; read installed exports and examples for public specifiers and type/value usage.",
    "",
  ].join("\n"),
  impact: [
    "Usage: openlup-context impact --from <version> [--to <version>] [--manifest <path>] [--rail <managed|native>] [--exclude-starter] [--include-dormant] [--format <json|markdown>] [--json] [--root <dir>]",
    "",
    "Analyze upgrade impact between SemVer versions against static application @openlup/* imports.",
    "",
    "Options:",
    "  --from <version>         Current installed SemVer version (required)",
    "  --to <version>           Target SemVer version (defaults to release index currentVersion)",
    "  --manifest <path>        Path to a release-index.json manifest",
    "  --rail <managed|native>  Filter rail-specific guidance and advisories",
    "  --exclude-starter        Hide starter-specific entries",
    "  --include-dormant        Include new capabilities outside currently imported domains",
    "  --format <json|markdown> Output format (default: markdown)",
    "  --json                   Shorthand for --format json",
    "  --root <dir>             Application root directory (defaults to current working directory)",
    "  -h, --help               Show this help message",
    "",
  ].join("\n"),
  doctor: [
    "Usage: openlup-context doctor [--root <dir>] [--receipt <path>] [--json]",
    "",
    "Verify @openlup/* version parity, Node.js engine support, forbidden deep imports, and deprecations in use.",
    "",
    "Options:",
    "  --root <dir>      Application root directory (defaults to current working directory)",
    "  --receipt <path>  Write JSON doctor report receipt to the given path",
    "  --json            Emit structured JSON output",
    "  -h, --help        Show this help message",
    "",
  ].join("\n"),
  "agents-sync": [
    "Usage: openlup-context agents-sync [--root <dir>] [--check] [--json]",
    "",
    "Idempotently create or update the managed OpenLup rules block in AGENTS.md.",
    "",
    "Options:",
    "  --root <dir>  Application root directory (defaults to current working directory)",
    "  --check       Exit with status 1 if AGENTS.md is missing or out of date without writing",
    "  --json        Emit structured JSON output",
    "  -h, --help    Show this help message",
    "",
  ].join("\n"),
  mcp: [
    "Usage: openlup-context mcp [--checkout-report <file>]",
    "",
    "Start the offline stdio Model Context Protocol (MCP) server for the current application root.",
    "",
    "Options:",
    "  --checkout-report <file>  Expose the findings of a saved verify --checkout JSON report under the application root",
    "  -h, --help  Show this help message",
    "",
  ].join("\n"),
};

export function formatSubcommandHelp(subcommand: OpenlupContextSubcommand): string {
  return SUBCOMMAND_HELP[subcommand];
}
