// Checkout-only command. The package executable discovers this file relative to itself.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runRepositoryGit } from "./repo-corpus.mjs";

const repoHelp = `Usage: openlup-context repo search <task> [--hybrid] [--working-files] [--limit <1..50>] [--root <dir>] [--json]
       openlup-context repo status [--directory <dir>] [--reason <reason>] [--root <dir>] [--json]
       openlup-context repo mcp [--root <dir>]
       openlup-context repo prepare [--assets-dir <dir>] [--root <dir>] [--json]
Run the executable from an OpenLup source checkout. The target defaults to the current directory and must share the source checkout's Git common directory.
Search covers tracked working copies by default. Use --working-files to include nonignored untracked source.
Prepare verifies or downloads pinned Potion weights and tokenizer (31 MB), then builds a disposable vector cache for this worktree. Pass --assets-dir to use verified local assets offline. Use --hybrid to try prepared vectors on descriptive searches.
`;

const buildInstruction = "Build Core from the OpenLup checkout with npm run build -w @openlup/core";

function worktree(directory) {
  try {
    const [root, common] = runRepositoryGit(directory, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).replace(/\r?\n$/u, "").split(/\r?\n/u);
    return { root: realpathSync(root), common: realpathSync(common) };
  } catch (error) {
    if (error.code === "OPENLUP_REPOSITORY_GIT_NOT_FOUND") throw error;
    throw new Error("Repository lookup requires Git and a non-bare worktree");
  }
}

export async function runRepo(source, args) {
  const trusted = worktree(source);
  if (trusted.root !== source) throw new Error("Source executable must be inside the OpenLup checkout at its workspace path");
  const [command, ...options] = args;
  if (command === undefined || command === "-h" || command === "--help") { process.stdout.write(repoHelp); return; }
  if (!["search", "status", "mcp", "prepare"].includes(command)) throw new Error(repoHelp.trimEnd());
  const { values, positionals } = parseArgs({ args: options, allowPositionals: command === "search", options: {
    root: { type: "string" }, help: { type: "boolean", short: "h" },
    ...(command === "search" ? { json: { type: "boolean" }, hybrid: { type: "boolean" }, limit: { type: "string" }, "working-files": { type: "boolean" } } : {}),
    ...(command === "status" ? { json: { type: "boolean" }, directory: { type: "string" }, reason: { type: "string" } } : {}),
    ...(command === "prepare" ? { json: { type: "boolean" }, "assets-dir": { type: "string" } } : {}),
  } });
  if (values.help) { process.stdout.write(repoHelp); return; }
  const target = worktree(values.root ?? process.cwd());
  if (target.common !== trusted.common) throw new Error("Target worktree must share the source checkout's Git common directory");
  if (command === "prepare") {
    const { prepareRepository } = await import("./repo-semantic.mjs");
    const result = await prepareRepository(target.root, { assetsDir: values["assets-dir"] });
    process.stdout.write(`${JSON.stringify(result, null, values.json ? undefined : 2)}\n`);
    return;
  }
  const engine = join(source, "scripts/agent-context/repo-search.mjs");
  if (realpathSync(engine) !== engine) throw new Error("Repository search engine must be inside the source checkout");
  if (command === "mcp") {
    const mcp = pathToFileURL(join(source, "packages/core/dist/agent-context-mcp.js"));
    if (!existsSync(mcp)) throw new Error(buildInstruction);
    const { runRepoMcp } = await import(mcp.href);
    const { createRepositorySearch } = await import("./repo-search.mjs");
    await runRepoMcp(target.root, process.stdin, process.stdout, createRepositorySearch(target.root).search);
    return;
  }
  const { searchRepository, repositoryStatus } = await import("./repo-search.mjs");
  const task = positionals.join(" ").trim();
  const limit = values.limit === undefined ? 8 : Number(values.limit);
  if (command === "search" && (!task || task.length > 1000 || !Number.isInteger(limit) || limit < 1 || limit > 50)) {
    throw new Error("Search needs a task of 1–1,000 characters and a limit within 1–50");
  }
  const result = command === "search"
    ? await searchRepository(target.root, task, { limit, includeWorkingFiles: values["working-files"] === true, ...(values.hybrid ? { hybrid: true } : {}) })
    : await repositoryStatus(target.root, { directory: values.directory, reason: values.reason });
  process.stdout.write(`${JSON.stringify(result, null, values.json ? undefined : 2)}\n`);
}
