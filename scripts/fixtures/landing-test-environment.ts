import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
export { resolveNpmCli as fixtureNpmCli } from "../local-toolchain.mjs";

export function localFixtureEnvironment(): NodeJS.ProcessEnv {
  const env = { ...processEnvironment };
  for (const name of ["GITHUB_ACTIONS", "GITHUB_SHA", "GITHUB_EVENT_PATH", "GITHUB_EVENT_NAME", "GITHUB_REPOSITORY", "GITHUB_REF"]) {
    delete env[name];
  }
  return env;
}

export function copyNeutralityCache(source: string, fixtureRoot: string, env: NodeJS.ProcessEnv = processEnvironment): void {
  try {
    const candidates: string[] = [];
    const seedDir = env.OPENLUP_NEUTRALITY_SEED_DIR?.trim();
    if (seedDir) candidates.push(resolve(seedDir));
    const explicitDir = env.OPENLUP_NEUTRALITY_CACHE_DIR?.trim();
    if (explicitDir && explicitDir !== "off") candidates.push(resolve(explicitDir));
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: source, env, encoding: "utf8" }).trim();
    candidates.push(join(resolve(source, commonDir), "openlup-cache", "neutrality-v1"));
    const sourceCache = candidates.find((candidate) => existsSync(candidate) && readdirSync(candidate).some((name) => name.endsWith(".json")));
    if (sourceCache) {
      cpSync(sourceCache, join(fixtureRoot, ".git", "openlup-cache", "neutrality-v1"), { recursive: true });
    }
  } catch { /* Missing or unavailable neutrality cache falls back to scanning inside the fixture. */ }
}

export function runFixtureCommand(command: string, args: string[], options: Pick<ExecFileSyncOptions, "cwd" | "env" | "timeout">): void {
  execFileSync(command, args, { ...options, stdio: ["ignore", "inherit", "inherit"] });
}

export function linkFixtureInstallation(source: string, fixture: string): void {
  const installed = join(source, "node_modules");
  const destination = join(fixture, "node_modules");
  mkdirSync(destination);
  // npm's relative workspace and executable links resolve inside the fixture.
  for (const entry of [".bin", ".package-lock.json", "@openlup"]) {
    cpSync(join(installed, entry), join(destination, entry), { recursive: true, verbatimSymlinks: true });
  }
  for (const entry of readdirSync(installed)) {
    if (entry.startsWith(".") || entry === "@openlup") continue;
    symlinkSync(join(installed, entry), join(destination, entry));
  }
}
