#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function runCheckoutCommand() {
  const launcher = realpathSync(fileURLToPath(import.meta.url));
  const source = resolve(dirname(launcher), "../../..");
  const helper = join(source, "scripts/agent-context/repo-cli.mjs");
  const checkoutRequired = "Repository lookup requires the OpenLup source checkout's packages/core/src/openlup-context.js executable";
  if (launcher !== join(source, "packages/core/src/openlup-context.js") || !existsSync(join(source, ".git")) ||
      !existsSync(helper) || realpathSync(helper) !== helper) {
    throw new Error(checkoutRequired);
  }
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (manifest.name !== "openlup" || !manifest.workspaces?.includes("packages/core")) throw new Error(checkoutRequired);
  const { runRepo } = await import(pathToFileURL(helper).href);
  await runRepo(source, process.argv.slice(3));
}

try {
  if (process.argv[2] === "repo") await runCheckoutCommand();
  else {
    const entry = new URL("../dist/agent-context-cli.js", import.meta.url);
    if (!existsSync(entry)) throw new Error("Build Core from the OpenLup checkout with npm run build -w @openlup/core");
    const { runCli } = await import(entry.href);
    await runCli();
  }
} catch (error) {
  process.stderr.write(`openlup-context: ${error.message}\n`);
  process.exitCode = 1;
}
