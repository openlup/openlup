import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { env } from "node:process";

export function npmCliPath(node = process.execPath) {
  const cli = env.npm_execpath;
  if (cli && isAbsolute(cli)) return cli;
  return join(dirname(node), process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "npm");
}

export function resolveNpmCli() {
  return realpathSync(npmCliPath());
}

export function readToolchainPins(root) {
  return {
    node: readFileSync(join(root, ".nvmrc"), "utf8").trim(),
    npm: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).packageManager,
  };
}

const major = version => /^(?:v|npm@)?(\d+)\.\d+\.\d+$/u.exec(version)?.[1];

export function toolchainVersionError(tool, required, observed) {
  const expectedMajor = major(required);
  if (expectedMajor && major(observed) === expectedMajor) return undefined;
  const remedy = tool === "Node" ? "Run nvm install && nvm use." : `Run npm install --global ${required} under the selected Node version.`;
  return `${tool} requires major ${expectedMajor ?? "from the repository pin"} (${required}); found ${observed}. ${remedy}`;
}
