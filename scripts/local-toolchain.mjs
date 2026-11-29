import { readFileSync } from "node:fs";
import { join } from "node:path";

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
