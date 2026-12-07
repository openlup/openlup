// Tool-only CLI module for `openlup recipe list|show|add|scaffold|verify|plan|doctor|mcp`.
// Zero third-party dependencies, zero ambient environment reads, strict path/symlink hardening.
import { promises as fs } from "node:fs";
import { parseArgs } from "node:util";
import { runAddSubcommand } from "./recipe-cli/cmdAdd.mjs";
import { runDoctorSubcommand } from "./recipe-cli/cmdDoctor.mjs";
import { runListSubcommand, runShowSubcommand } from "./recipe-cli/cmdListShow.mjs";
import { runMcpSubcommand } from "./recipe-cli/cmdMcp.mjs";
import { runPlanSubcommand } from "./recipe-cli/cmdPlan.mjs";
import { runScaffoldSubcommand, runVerifySubcommand } from "./recipe-cli/cmdScaffoldVerify.mjs";
import { RECIPE_CLI_HELP } from "./recipe-cli/constants.mjs";

export { RECIPE_CLI_HELP };

export async function runRecipeCommand(
  args,
  { emit, refuse, renderFinding, setJson, fetchImpl, cwd: explicitCwd, stdin, stdout },
) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        help: { type: "boolean" },
        json: { type: "boolean" },
        catalog: { type: "string" },
        registry: { type: "string" },
        ref: { type: "string" },
        "allow-unverified": { type: "boolean" },
        "include-platform": { type: "boolean" },
        capability: { type: "string" },
        domain: { type: "string" },
        provider: { type: "string" },
        status: { type: "string" },
        region: { type: "string" },
        dest: { type: "string" },
        force: { type: "boolean" },
        verify: { type: "boolean" },
        "skip-tests": { type: "boolean" },
        "skip-typecheck": { type: "boolean" },
        "allow-scaffold": { type: "boolean" },
        env: { type: "string" },
        "adapters-dir": { type: "string" },
        "seam-root": { type: "string" },
        "strict-stage4": { type: "boolean" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid recipe CLI arguments or unknown option.",
      "Run `openlup recipe --help` for the supported subcommands and flags.",
    );
    return;
  }

  const { values, positionals } = parsed;
  const isJson = values.json === true;
  setJson(isJson);

  if (values.help || positionals.length === 0) {
    if (values.help) {
      emit({ command: "recipe help", state: "complete", exitCode: 0, help: RECIPE_CLI_HELP }, RECIPE_CLI_HELP);
      return;
    }
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Missing recipe subcommand (expected list, show, add, scaffold, verify, plan, doctor, or mcp).",
      "Use `openlup recipe list`, `openlup recipe show <id>`, `openlup recipe add <id>`, `openlup recipe scaffold --domain <d> --provider <p>`, `openlup recipe verify <path>`, `openlup recipe plan <id1> ...`, `openlup recipe doctor`, or `openlup recipe mcp`.",
    );
    return;
  }

  const subcommand = positionals[0];
  const cwd = await fs.realpath(explicitCwd ?? process.cwd());
  const ctx = { values, positionals, isJson, cwd, fetchImpl, stdin, stdout, emit, refuse, renderFinding };

  if (subcommand === "list") {
    await runListSubcommand(ctx);
    return;
  }
  if (subcommand === "show") {
    await runShowSubcommand(ctx);
    return;
  }
  if (subcommand === "add") {
    await runAddSubcommand(ctx);
    return;
  }
  if (subcommand === "scaffold") {
    await runScaffoldSubcommand(ctx);
    return;
  }
  if (subcommand === "verify") {
    await runVerifySubcommand(ctx);
    return;
  }
  if (subcommand === "plan") {
    await runPlanSubcommand(ctx);
    return;
  }
  if (subcommand === "doctor") {
    await runDoctorSubcommand(ctx);
    return;
  }
  if (subcommand === "mcp") {
    await runMcpSubcommand(ctx);
    return;
  }

  refuse(
    64,
    "OPENLUP_E_CLI_INPUT",
    `Unknown recipe subcommand: ${subcommand}`,
    "Use `openlup recipe list`, `openlup recipe show <id>`, `openlup recipe add <id>`, `openlup recipe scaffold --domain <d> --provider <p>`, `openlup recipe verify <path>`, `openlup recipe plan <id1> ...`, `openlup recipe doctor`, or `openlup recipe mcp`.",
  );
}
