import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function extractRootOption(args) {
  let rootArg;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--root" && i + 1 < args.length) {
      rootArg = args[++i];
    } else if (arg.startsWith("--root=")) {
      rootArg = arg.slice("--root=".length);
    }
  }
  return rootArg ? resolve(rootArg) : undefined;
}

export async function runCoreContextSubcommand(subcommand, forwardedArgs, { cliEntrypointUrl, refuse }) {
  const targetRoot = extractRootOption(forwardedArgs);
  let manifestPath;
  if (targetRoot) {
    try {
      manifestPath = findPackageJSON("@openlup/core", join(targetRoot, "package.json"));
    } catch { /* fallback to installed sibling below */ }
  }
  if (!manifestPath) {
    try {
      manifestPath = createRequire(cliEntrypointUrl).resolve("@openlup/core/package.json");
    } catch { /* fallback to process.cwd() below */ }
  }
  if (!manifestPath) {
    try {
      manifestPath = findPackageJSON("@openlup/core", join(process.cwd(), "package.json"));
    } catch { /* handled below */ }
  }
  if (!manifestPath) {
    refuse(74, "OPENLUP_E_CLI_FAILURE", "Installed @openlup/core package could not be resolved.", "Install matching @openlup/core alongside @openlup/platform and rerun the command.");
    return undefined;
  }
  let binPath;
  try {
    const coreRoot = dirname(manifestPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const relBin = manifest?.bin?.["openlup-context"];
    if (typeof relBin !== "string" || !relBin) throw new Error("missing_bin");
    const candidate = resolve(coreRoot, relBin);
    const [realCoreRoot, realCandidate] = await Promise.all([fs.realpath(coreRoot), fs.realpath(candidate)]);
    const rel = relative(realCoreRoot, realCandidate);
    if (!rel || rel === "." || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("bin_escape");
    if (!(await fs.stat(realCandidate)).isFile()) throw new Error("bin_not_file");
    binPath = realCandidate;
  } catch {
    refuse(74, "OPENLUP_E_CLI_FAILURE", "Installed @openlup/core does not expose a valid openlup-context bin.", "Install a compatible @openlup/core version and rerun the command.");
    return undefined;
  }
  return new Promise(resolveExit => {
    const child = spawn(process.execPath, [binPath, subcommand, ...forwardedArgs], { stdio: "inherit" });
    child.on("error", () => resolveExit(74));
    child.on("close", code => resolveExit(code ?? 74));
  });
}
