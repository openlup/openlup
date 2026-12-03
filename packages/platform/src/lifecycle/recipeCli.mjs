// Tool-only CLI module for `openlup recipe list|show|add|scaffold|verify`.
// Zero third-party dependencies, zero ambient environment reads, strict path/symlink hardening.
import { promises as fs } from "node:fs";
import { parseArgs } from "node:util";
import { runAddSubcommand } from "./recipe-cli/cmdAdd.mjs";
import { runListSubcommand, runShowSubcommand } from "./recipe-cli/cmdListShow.mjs";
import { runScaffoldSubcommand, runVerifySubcommand } from "./recipe-cli/cmdScaffoldVerify.mjs";
import { RECIPE_CLI_HELP } from "./recipe-cli/constants.mjs";

export { RECIPE_CLI_HELP };

export async function runRecipeCommand(args, { emit, refuse, renderFinding, setJson }) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        help: { type: "boolean" },
        json: { type: "boolean" },
        catalog: { type: "string" },
        domain: { type: "string" },
        provider: { type: "string" },
        status: { type: "string" },
        region: { type: "string" },
        dest: { type: "string" },
        force: { type: "boolean" },
        verify: { type: "boolean" },
        "skip-tests": { type: "boolean" },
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
      "Missing recipe subcommand (expected list, show, add, scaffold, or verify).",
      "Use `openlup recipe list`, `openlup recipe show <id>`, `openlup recipe add <id>`, `openlup recipe scaffold --domain <d> --provider <p>`, or `openlup recipe verify <path>`.",
    );
    return;
  }

  const subcommand = positionals[0];
  const cwd = await fs.realpath(process.cwd());
  const ctx = { values, positionals, isJson, cwd, emit, refuse, renderFinding };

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

  refuse(
    64,
    "OPENLUP_E_CLI_INPUT",
    `Unknown recipe subcommand: ${subcommand}`,
    "Use `openlup recipe list`, `openlup recipe show <id>`, `openlup recipe add <id>`, `openlup recipe scaffold --domain <d> --provider <p>`, or `openlup recipe verify <path>`.",
  );
}
