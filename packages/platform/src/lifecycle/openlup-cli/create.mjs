import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPOSITORY = "openlup/openlup";
const INPUTS = `https://raw.githubusercontent.com/${REPOSITORY}/main/examples/neutral-store/release-inputs`;
const REGISTRY = "https://registry.npmjs.org/@openlup/core";
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
// `create` first shipped after 1.17.1, so an older release is created by a newer command through --release.
const OLDER_RELEASES_TO_TRY = 5;

async function download(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

/** Both files are committed after a release is qualified, so npm can be ahead of them. */
async function releaseInputs(release, fetchImpl) {
  const base = `${INPUTS}/openlup-core-v${release}`;
  const [manifest, lockfile] = await Promise.all([
    download(`${base}/manifest.json`, fetchImpl), download(`${base}/package-lock.json`, fetchImpl),
  ]);
  return manifest && lockfile ? { manifest, lockfile } : undefined;
}

function compareReleases(left, right) {
  const [a, b] = [left, right].map(value => value.split(".").map(Number));
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function newestCreatable(release, fetchImpl) {
  const { versions = {} } = JSON.parse(String(await download(REGISTRY, fetchImpl) ?? "{}"));
  const older = Object.keys(versions).filter(value => RELEASE.test(value) && compareReleases(value, release) < 0)
    .sort(compareReleases).reverse().slice(0, OLDER_RELEASES_TO_TRY);
  for (const candidate of older) if (await releaseInputs(candidate, fetchImpl)) return candidate;
  return undefined;
}

/** Child output goes to stderr: stdout holds only the result. */
function run(command, args, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", 2, 2] });
    child.on("error", () => fail(new Error(`${command} could not be started.`)));
    child.on("close", code => code === 0 ? done() : fail(new Error(`${command} ${basename(args[0])} ended with ${code}.`)));
  });
}

async function isFree(target) {
  try { return (await fs.readdir(target)).length === 0; }
  catch (error) { return error.code === "ENOENT"; }
}

/** Quotes one POSIX shell word, only when it holds a character the shell could interpret. */
function shellWord(value) {
  return /^[\w./@%+,:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Downloads one release of the starter store and hands it to that release's own extractor. */
export async function runCreate(args, { emit, refuse, renderFinding, cliFinding, setJson, fetchImpl = fetch }) {
  const usage = "openlup create <directory> [--release X.Y.Z] [--json]";
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      release: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    return refuse(64, "OPENLUP_E_CLI_INPUT", "create received an unknown option or an option with a wrong value.", `Run ${usage}`);
  }
  const { values, positionals } = parsed;
  setJson(values.json === true);
  if (values.help) return emit({ command: "create", state: "complete", exitCode: 0, help: usage }, usage);
  const installed = JSON.parse(await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8")).version;
  const release = values.release ?? installed;
  if (positionals.length !== 1 || !RELEASE.test(release)) {
    return refuse(64, "OPENLUP_E_CLI_INPUT", "create takes one directory and, if needed, one exact stable release.", `Run ${usage}`);
  }
  const directory = positionals[0];
  const target = resolve(directory);
  const command = version => `npx @openlup/platform create ${shellWord(directory)}${version ? ` --release ${version}` : ""}`;
  const fail = (observed, cause, fix, recheck = command(values.release)) => {
    const finding = cliFinding("OPENLUP_E_CLI_FAILURE", observed, cause, fix, recheck);
    emit({ command: "create", state: "failed", exitCode: 74, findings: [finding] }, renderFinding(finding));
  };
  if (!await isFree(target)) {
    return fail(`${target} is not an empty directory.`, "create never writes over existing files.", "Name a new or empty directory.");
  }

  // The random part keeps a store apart from another directory of this name and from the data of a removed store.
  const composeProject = [...(basename(target).toLowerCase().slice(0, 30).match(/[a-z0-9]+/gu) ?? ["store"]), randomBytes(4).toString("hex")].join("-");
  const progress = text => process.stderr.write(`${text}\n`);
  const work = await fs.mkdtemp(join(tmpdir(), "openlup-create-"));
  try {
    progress(`Downloading the starter store of OpenLup ${release}.`);
    const inputs = await releaseInputs(release, fetchImpl);
    if (!inputs) {
      const older = await newestCreatable(release, fetchImpl);
      return fail(`The starter store of ${release} is not available yet.`,
        "Its manifest and lockfile are published after the npm packages, once the release is qualified.",
        older ? `Create the newest available store, ${older}: ${command(older)}` : "Name an earlier stable release with --release.",
        older ? command(older) : undefined);
    }
    const { commit } = JSON.parse(String(inputs.manifest));
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("The release manifest names no source commit.");
    const archive = await download(`https://github.com/${REPOSITORY}/archive/${commit}.tar.gz`, fetchImpl);
    if (!archive) throw new Error(`The source archive of ${commit} was not found.`);
    const [manifest, lockfile, source] = ["manifest.json", "package-lock.json", "source.tar.gz"].map(name => join(work, name));
    await Promise.all([fs.writeFile(manifest, inputs.manifest), fs.writeFile(lockfile, inputs.lockfile), fs.writeFile(source, archive)]);
    await run("tar", ["-xzf", source, "-C", work], work);
    await run(process.execPath, [join(work, `openlup-${commit}`, "examples/neutral-store/extract.mjs"), target,
      "--mode", "released", "--set-version", release, "--source-revision", commit,
      "--manifest", manifest, "--lockfile", lockfile], work);
    // Compose and every lifecycle command read this file, so the store keeps its own containers and data after each stop.
    await fs.writeFile(join(target, ".env"), `COMPOSE_PROJECT_NAME=${composeProject}\n`);
    progress("Installing the packages from the release lockfile.");
    await run("npm", ["ci"], target);
  } catch (error) {
    return fail(`The store was not created: ${error.message}`,
      "A download, the extraction or the package installation stopped. Its own message is above.",
      `Check network access, Node 24, npm, Git and tar. Remove ${target} if it now holds files, then repeat the command.`);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }

  // The command names the project too, because a name that the shell exports for another store wins over the file.
  const start = `cd ${shellWord(directory)} && COMPOSE_PROJECT_NAME=${composeProject} ./lifecycle up`;
  const origin = "http://127.0.0.1:4319";
  // An older release creates its administrator through the guide, not through a lifecycle command.
  const operatorCommands = await fs.access(join(target, "installation/operator-roster.ts")).then(() => true, () => false);
  const operator = operatorCommands
    ? { create: "./lifecycle operator <e-mail>", signInCode: "./lifecycle sign-in-code <e-mail>" } : undefined;
  // An older release has no start from a brief. `start` keeps its meaning for existing callers, so `recommendedStart` has the command to run.
  const fromBrief = await fs.access(join(target, "installation/brief.ts")).then(() => true, () => false);
  const brief = fromBrief ? { start: `${start} --brief brief.json`,
    guide: "node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md" } : undefined;
  const addresses = { shop: `${origin}/`, customer: `${origin}/account`, operator: `${origin}/admin` };
  emit({ command: "create", state: "complete", exitCode: 0, release, directory: target, recommendedStart: brief?.start ?? start, ...(brief && { brief }), start, composeProject, addresses, ...(operator && { operator }) }, [
    `Created an OpenLup ${release} store in ${target}.`,
    ...brief ? [
      "Start it with one of these commands (needs Docker):",
      "  Your own store: describe your brand, products and prices in brief.json in its directory, then run",
      `    ${brief.start}`,
      `    Example file: ${brief.guide} in its directory.`,
      "  The example store, only to look at it. Your own store then needs another directory:",
      `    ${start}`,
    ] : [`Start it (needs Docker): ${start}`],
    `Shop: ${addresses.shop}`,
    `Customer panel: ${addresses.customer}`,
    `Operator panel: ${addresses.operator}`,
    `Its containers and data belong to the Docker Compose project ${composeProject}. The file .env in its directory keeps that name.`,
    "If port 4319 is taken, for example by another store, set OPENLUP_STARTER_PORT to a free port before each start.",
    ...operator ? [
      "While the store runs, in its directory:",
      `  ${operator.create} creates the first operator.`,
      `  ${operator.signInCode} shows the sign-in code that the operator or a customer requested.`,
    ] : [
      "Sign-in email is captured locally. The operator panel first needs an administrator:",
      "  see bootstrapFirstAdministrator in node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md.",
    ],
    brief ? "AGENTS.md in the store has the rules for later changes."
      : "Then read AGENTS.md in the store. Your brand, products and prices go in owned/.",
  ].join("\n"));
}
