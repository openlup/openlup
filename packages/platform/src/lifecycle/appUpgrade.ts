import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Exact UTF-8 scaffold files; every unlisted path remains application-owned. */
export interface AppVersionSnapshot {
  version: string;
  schema: { min: number; max: number };
  files: Readonly<Record<string, string>>;
  /** Exact marked blocks of UTF-8 bytes in otherwise application-owned files. */
  regions?: Readonly<Record<string, string>>;
}

export interface AppUpgradeInput {
  /** Absolute canonical path (as returned by realpath) of an existing app directory. */
  root: string;
  from: AppVersionSnapshot;
  to: AppVersionSnapshot;
  /** Observed by the caller; planning and applying execute no database work. */
  schemaVersion: number;
  /** Starter repair: restore a predecessor path or all line-ending-only conflicts. */
  restore?: { path: string } | { lineEndings: true };
}

export type AppUpgradeAction = "create" | "replace" | "remove" | "unchanged" | "preserved" | "already-applied";
export interface AppUpgradeConflict {
  path: string;
  reason: string;
  code?: string;
  observed?: string;
  cause?: string;
  fix?: string;
  recheck?: string;
  paths?: string[];
}
export interface AppUpgradePlan {
  fromVersion: string;
  toVersion: string;
  schemaVersion: number;
  files: { path: string; action: AppUpgradeAction }[];
  conflicts: AppUpgradeConflict[];
}

const ownedClientPath = "owned/client";
const ownedClientConflict = "managed path overlaps the store-owned client directory";
const agentRulesStart = "<!-- BEGIN:openlup-agent-rules -->";
const agentRulesEnd = "<!-- END:openlup-agent-rules -->";
const normalizedLines = (bytes: Buffer) => Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
const pathAlias = (path: string) => path.normalize("NFC").toLowerCase().toUpperCase();

function markedBlock(bytes: Buffer) {
  // Latin-1 keeps string offsets equal to byte offsets even outside valid UTF-8.
  const text = bytes.toString("latin1");
  const starts = [...text.matchAll(/^<!-- BEGIN:openlup-agent-rules -->\r?$/gmu)];
  const ends = [...text.matchAll(/^<!-- END:openlup-agent-rules -->\r?$/gmu)];
  if (starts.length !== 1 || ends.length !== 1 || starts[0]!.index >= ends[0]!.index) return;
  const start = starts[0]!.index, end = ends[0]!.index + agentRulesEnd.length;
  return { start, end, bytes: bytes.subarray(start, end) };
}

function agentRules(snapshot: AppVersionSnapshot): Buffer | undefined {
  if (snapshot.regions === undefined) return;
  const entries = Object.entries(snapshot.regions);
  if (!entries.length) return;
  const entry = entries[0]!;
  if (entries.length !== 1 || entry[0] !== "AGENTS.md" || typeof entry[1] !== "string"
    || Object.hasOwn(snapshot.files, entry[0])) throw new Error("Invalid application upgrade region");
  const bytes = Buffer.from(entry[1], "utf8");
  if (bytes.toString("utf8") !== entry[1] || !markedBlock(bytes)?.bytes.equals(bytes))
    throw new Error("Invalid application upgrade region markers");
  return bytes;
}

function ownership(inventory: string | Buffer | null | undefined) {
  if (!inventory) return undefined;
  try { return JSON.parse(inventory.toString()); }
  catch { return undefined; } // Hosts may have an unrelated ownership.json.
}

function isStarterInventory(inventory: ReturnType<typeof ownership>): boolean {
  return inventory?.schemaVersion === 1 && Array.isArray(inventory.owned)
    && Array.isArray(inventory.generated) && Array.isArray(inventory.managed)
    && inventory.managed.includes("ownership.json") && inventory.managed.includes("lifecycle.mjs");
}

function ownedPrefixes(inventory: ReturnType<typeof ownership>): string[] {
  const prefixes = Array.isArray(inventory?.ownedPrefixes) ? inventory.ownedPrefixes.filter(
    (path: unknown): path is string => typeof path === "string" && path.endsWith("/") && path.length > 1,
  ) : [];
  if (declaresOwnedClient(inventory)) prefixes.push(`${ownedClientPath}/`);
  return prefixes;
}

function declaresOwnedClient(inventory: ReturnType<typeof ownership>): boolean {
  const client = inventory?.ownedClient;
  return client?.directory === `${ownedClientPath}/` && client.upgrade === "preserve";
}

function fileConflict(path: string, reason: string, code: string, cause: string, fix: string): AppUpgradeConflict {
  return { path, reason, code, observed: `${path}: ${reason}`, cause, fix, recheck: "Rerun the upgrade plan." };
}

function starterOwnershipConflicts(
  paths: string[], inventories: ReturnType<typeof ownership>[], hasAgentRules: boolean, handedOffToOwned: ReadonlySet<string>,
): AppUpgradeConflict[] {
  const conflicts: AppUpgradeConflict[] = [];
  const prefixes = [...new Set(inventories.flatMap(ownedPrefixes))].sort((a, b) => b.length - a.length);
  const ownedFiles = [...new Set(inventories.flatMap(inventory => Array.isArray(inventory?.owned)
    ? inventory.owned.filter((path: unknown): path is string => typeof path === "string" && path.length > 0) : []))].sort();
  for (const path of paths) {
    if (handedOffToOwned.has(path)) continue;
    const entry = pathAlias(path);
    const prefix = prefixes.find(value => {
      const owned = pathAlias(value);
      return `${entry}/`.startsWith(owned) || owned.startsWith(`${entry}/`);
    });
    if (prefix) {
      conflicts.push(fileConflict(path,
        prefix === `${ownedClientPath}/` ? ownedClientConflict : "managed path overlaps a store-owned directory",
        "upgrade_owned_directory", `The snapshot claims a path reserved for the store under ${prefix}.`,
        `Use a carrier that excludes managed entries overlapping ${prefix}; keep the store's changes there.`));
      continue;
    }
    const ownedFile = ownedFiles.find(value => {
      const owned = pathAlias(value);
      if (path === "AGENTS.md" && hasAgentRules && owned === entry) return false;
      return owned === entry || entry.startsWith(`${owned}/`) || owned.startsWith(`${entry}/`);
    });
    if (ownedFile) conflicts.push(fileConflict(path, "managed path overlaps a store-owned file",
      "upgrade_owned_file", `The ownership inventory reserves ${ownedFile} for the store.`,
      `Use a carrier that excludes managed entries overlapping ${ownedFile}; keep the store's file.`));
  }
  return conflicts;
}

export class AppUpgradeConflictError extends Error {
  readonly conflicts: readonly AppUpgradeConflict[];

  constructor(conflicts: readonly AppUpgradeConflict[]) {
    super(`Application upgrade refused: ${conflicts.map(({ path, reason }) => `${path || "schema"}: ${reason}`).join("; ")}`);
    this.conflicts = conflicts;
    this.name = "AppUpgradeConflictError";
  }
}

/** Read-only comparison of explicit predecessor and candidate snapshots. */
export async function planAppUpgrade(input: AppUpgradeInput): Promise<AppUpgradePlan> {
  return (await inspectUpgrade(input)).plan;
}

/**
 * The caller must hold an exclusive maintenance window over the application tree.
 * This is not a lock against concurrent editors or hostile filesystem mutation.
 * All conflicts are checked before any writes. A later I/O failure can leave a
 * partial upgrade: rerun the same snapshots to recognize exact completed bytes.
 * Each replacement is atomic on a local filesystem; the complete upgrade is not.
 * An abrupt process termination can leave a uniquely named temporary file; it is
 * never treated as a managed app file or resumed operation.
 * No SQL, dependency install, version marker, deployment or user hook is executed.
 */
export async function applyAppUpgrade(input: AppUpgradeInput): Promise<{ plan: AppUpgradePlan; applied: string[] }> {
  const { root, plan, target } = await inspectUpgrade(input);
  if (plan.conflicts.length) throw new AppUpgradeConflictError(plan.conflicts);
  const applied: string[] = [];
  for (const file of plan.files) {
    const destination = join(root, file.path);
    if (file.action === "remove") {
      await fs.unlink(destination);
    } else if (file.action === "create" || file.action === "replace") {
      await fs.mkdir(dirname(destination), { recursive: true });
      const temporary = join(dirname(destination), `.openlup-${randomUUID()}.tmp`);
      // Rename replaces this directory entry rather than modifying a possible hardlink.
      const mode = file.action === "replace" ? (await fs.stat(destination)).mode & 0o777 : 0o644;
      let handle;
      try {
        handle = await fs.open(temporary, "wx", mode);
        if (file.action === "replace") await handle.chmod(mode);
        await handle.writeFile(target.get(file.path)!);
        await handle.close();
        await fs.rename(temporary, destination);
      } finally {
        if (handle) {
          await handle.close();
          await fs.rm(temporary, { force: true });
        }
      }
    } else continue;
    applied.push(file.path);
  }
  return { plan, applied };
}

async function inspectUpgrade(input: AppUpgradeInput): Promise<{
  root: string; plan: AppUpgradePlan; target: Map<string, string | Buffer>;
}> {
  const before = snapshotFiles(input.from), after = snapshotFiles(input.to);
  const target = new Map<string, string | Buffer>(after);
  const oldRules = agentRules(input.from), newRules = agentRules(input.to);
  if ((oldRules || newRules) && (before.has("AGENTS.md") || after.has("AGENTS.md")))
    throw new Error("AGENTS.md cannot be both a managed file and a managed region");
  const paths = [...new Set([...before.keys(), ...after.keys(), ...(newRules ? ["AGENTS.md"] : [])])].sort();
  const aliases = new Set<string>();
  for (const path of paths) {
    const alias = pathAlias(path);
    if (aliases.has(alias)) throw new Error(`Application upgrade path alias: ${path}`);
    aliases.add(alias);
  }
  const directorySpellings = new Map<string, string>();
  for (const path of paths) {
    const components = path.split("/");
    while (components.length > 1) {
      components.pop();
      const directory = components.join("/"), alias = pathAlias(directory);
      if (aliases.has(alias)) throw new Error(`Application upgrade file-parent collision: ${path}`);
      // Parents may not exist yet; both snapshots must still agree on their spelling.
      const spelling = directorySpellings.get(alias);
      if (spelling !== undefined && spelling !== directory) throw new Error(`Application upgrade path alias: ${path}`);
      directorySpellings.set(alias, directory);
    }
  }
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 0) throw new Error("Application schema version must be a nonnegative safe integer");
  const plan: AppUpgradePlan = {
    fromVersion: input.from.version, toVersion: input.to.version,
    schemaVersion: input.schemaVersion, files: [], conflicts: [],
  };
  for (const snapshot of [input.from, input.to]) {
    if (input.schemaVersion < snapshot.schema.min || input.schemaVersion > snapshot.schema.max) {
      plan.conflicts.push({ path: "", reason: `schema ${input.schemaVersion} is outside ${snapshot.version} range ${snapshot.schema.min}..${snapshot.schema.max}` });
    }
  }
  const requestedRoot = resolve(input.root), rootStat = await fs.lstat(requestedRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("Application upgrade root must be an ordinary directory");
  const root = await fs.realpath(requestedRoot);
  if (input.root !== root) throw new Error("Application upgrade root must be an absolute canonical path");
  const previousOwnership = ownership(before.get("ownership.json"));
  const candidateOwnership = ownership(after.get("ownership.json"));
  // The versioned command supplies agent rules. An explicit starter upgrade
  // can also identify the starter through its snapshot or installed inventory.
  const snapshotStarter = newRules !== undefined || isStarterInventory(previousOwnership) || isStarterInventory(candidateOwnership);
  const hasStarterLauncher = snapshotStarter || await fs.lstat(join(root, "lifecycle.mjs")).then(stat => stat.isFile(), () => false);
  const liveInventory = hasStarterLauncher ? readFile(root, "ownership.json") : undefined;
  const liveOwnership = ownership(await liveInventory?.catch(error => {
    if (snapshotStarter) throw error;
    return null;
  }));
  const starter = snapshotStarter || isStarterInventory(liveOwnership);
  const candidateOwnedAliases = new Set(Array.isArray(candidateOwnership?.owned)
    ? candidateOwnership.owned.filter((path: unknown): path is string => typeof path === "string" && path.length > 0).map(pathAlias)
    : []);
  const handedOffToOwned = starter
    ? new Set(paths.filter(path => before.has(path) && !after.has(path) && candidateOwnedAliases.has(pathAlias(path))))
    : new Set<string>();
  if (starter) {
    const conflicts = starterOwnershipConflicts(paths, [previousOwnership, candidateOwnership, liveOwnership], newRules !== undefined, handedOffToOwned);
    if (conflicts.length) {
      plan.conflicts = plan.conflicts.concat(conflicts);
      return { root, plan, target };
    }
  } else {
    // Explicit snapshots have a separate, narrower owned-client safeguard.
    const overlapsClient = paths.filter(path => {
      const entry = path.toLowerCase();
      return entry === ownedClientPath || entry.startsWith(`${ownedClientPath}/`) || ownedClientPath.startsWith(`${entry}/`);
    });
    if (overlapsClient.length && (declaresOwnedClient(previousOwnership) || declaresOwnedClient(candidateOwnership)
      || declaresOwnedClient(ownership(await (liveInventory ?? readFile(root, "ownership.json")))))) {
      for (const path of overlapsClient) plan.conflicts.push({ path, reason: ownedClientConflict });
      return { root, plan, target };
    }
  }
  const lineEndings: string[] = [];
  const repair = input.restore;
  if (repair && !starter) throw new Error("Application upgrade restore requires a starter application");
  const repairPath = repair && "path" in repair ? repair.path : undefined;
  if (repairPath !== undefined && !paths.includes(repairPath)) throw new Error("Restore path is outside the upgrade plan");
  for (const path of paths) {
    if (repairPath !== undefined && path !== repairPath) continue;
    const observed = await readFile(root, path);
    if (typeof observed === "string") {
      if (!repair || repairPath) plan.conflicts.push({ path, reason: observed });
      continue;
    }
    if (path === "AGENTS.md" && newRules) {
      const block = observed && markedBlock(observed);
      const converted = block && oldRules && !oldRules.equals(block.bytes) && !newRules.equals(block.bytes)
        && normalizedLines(oldRules).equals(normalizedLines(block.bytes));
      const unchanged = oldRules?.equals(newRules);
      if (!repair && converted && unchanged) plan.files.push({ path, action: "preserved" });
      else if (!repair && converted) lineEndings.push(path);
      else if (!repair || repairPath || (converted && !unchanged))
        planRegion(path, observed, oldRules, newRules, Boolean(repair), plan, target);
      continue;
    }
    const oldBytes = before.has(path) ? Buffer.from(before.get(path)!, "utf8") : null;
    const newBytes = after.has(path) ? Buffer.from(after.get(path)!, "utf8") : null;
    const equal = (bytes: Buffer | null) => observed === null ? bytes === null : bytes !== null && observed.equals(bytes);
    const upstreamUnchanged = oldBytes !== null && newBytes !== null && oldBytes.equals(newBytes);
    const converted = Boolean(starter && !upstreamUnchanged && !handedOffToOwned.has(path) && oldBytes && observed
      && !equal(oldBytes) && !equal(newBytes) && normalizedLines(observed).equals(normalizedLines(oldBytes)));
    if (repair) {
      if (!repairPath && (!converted || handedOffToOwned.has(path))) continue;
      if (!oldBytes && observed) plan.conflicts.push(fileConflict(path, "the predecessor has no file at this path",
        "upgrade_managed_file_edited", "The target introduces this managed path.",
        "Move the existing file into owned/ and leave the managed path absent."));
      if (oldBytes && !equal(oldBytes)) {
        target.set(path, oldBytes);
        plan.files.push({ path, action: observed === null ? "create" : "replace" });
      }
      continue;
    }
    if (!repair && handedOffToOwned.has(path)) {
      plan.files.push({ path, action: "preserved" });
      continue;
    }
    if (converted) {
      lineEndings.push(path);
      continue;
    }
    let action: AppUpgradeAction;
    if (upstreamUnchanged) {
      // An upstream-unchanged file carries no write authority over local customization.
      action = equal(oldBytes) ? "unchanged" : "preserved";
    } else if (equal(newBytes)) action = "already-applied";
    else if (equal(oldBytes)) action = newBytes === null ? "remove" : oldBytes === null ? "create" : "replace";
    else {
      const reason = "current bytes match neither predecessor nor candidate";
      if (starter) {
        const routes = candidateOwnership?.managedEditRoutes?.[path];
        const seam = Array.isArray(routes) && routes.every(route => typeof route === "string") ? routes.join(", ") : "owned/";
        plan.conflicts.push(fileConflict(path, reason,
          "upgrade_managed_file_edited", "A changed managed file differs from both snapshots.",
          oldBytes ? `Save the edit in ${seam} and restore the exact predecessor bytes.` : `Move the local file to ${seam} so the managed path is absent.`));
      } else plan.conflicts.push({ path, reason });
      continue;
    }
    plan.files.push({ path, action });
  }
  if (lineEndings.length) plan.conflicts.push({
    ...fileConflict(lineEndings[0]!, "line endings differ from the predecessor", "upgrade_line_endings",
      "The listed managed files differ from predecessor bytes only in line endings.",
      "Restore the predecessor line endings on the listed paths."), paths: lineEndings,
  });
  return { root, plan, target };
}

function planRegion(
  path: string, observed: Buffer | null, oldRules: Buffer | undefined, newRules: Buffer, restore: boolean,
  plan: AppUpgradePlan, target: Map<string, string | Buffer>,
) {
  if (!observed) {
    plan.conflicts.push(fileConflict(path, "the store-owned file is missing", "upgrade_owned_file_missing",
      "The upgrade can only replace the marked region of an existing AGENTS.md.",
      "Recover the store's AGENTS.md from version control or backup, then rerun the plan."));
    return;
  }
  const block = markedBlock(observed);
  const desired = restore ? oldRules : newRules;
  if (block && desired?.equals(block.bytes)) {
    if (!restore) plan.files.push({ path, action: oldRules?.equals(newRules) ? "unchanged" : "already-applied" });
    return;
  }
  if (desired && block && (restore || oldRules?.equals(block.bytes))) {
    target.set(path, Buffer.concat([observed.subarray(0, block.start), desired, observed.subarray(block.end)]));
    plan.files.push({ path, action: "replace" });
    return;
  }
  if (desired && restore && !observed.includes(agentRulesStart) && !observed.includes(agentRulesEnd)) {
    const gap = observed.length && observed.at(-1) !== 10 ? "\n" : "";
    target.set(path, Buffer.concat([observed, Buffer.from(gap), desired, Buffer.from("\n")]));
    plan.files.push({ path, action: "replace" });
    return;
  }
  plan.conflicts.push(fileConflict(path, block ? "managed region differs from the predecessor" : "managed region is missing or malformed",
    "upgrade_managed_region_edited", "The agent rules must match the predecessor's marked block.",
    "Save custom rules outside the markers. Restore the exact predecessor block and keep one complete pair of markers."));
}

function snapshotFiles(snapshot: AppVersionSnapshot): Map<string, string> {
  if (!snapshot || typeof snapshot.version !== "string" || !snapshot.version.trim()) throw new Error("Application snapshot needs an explicit version");
  const range = snapshot.schema;
  if (!range || !Number.isSafeInteger(range.min) || !Number.isSafeInteger(range.max) || range.min < 0 || range.max < range.min) throw new Error("Application snapshot needs an ordered nonnegative schema range");
  if (!snapshot.files || typeof snapshot.files !== "object" || Array.isArray(snapshot.files)) throw new Error("Application snapshot files must be a record");
  const result = new Map<string, string>();
  for (const [path, content] of Object.entries(snapshot.files)) {
    const segments = path.split("/");
    if (!path || Buffer.from(path, "utf8").toString("utf8") !== path || /[\\:]/u.test(path) || [...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || segments.some(segment => !segment || segment === "." || segment === ".." || /[. ]$/u.test(segment)) || segments.some(segment => [".git", "node_modules"].includes(segment.toLowerCase()))) {
      throw new Error(`Unsafe application upgrade path: ${path}`);
    }
    if (typeof content !== "string" || Buffer.from(content, "utf8").toString("utf8") !== content) throw new Error(`Application upgrade content must be valid UTF-8: ${path}`);
    result.set(path, content);
  }
  return result;
}

/** A string is a structural refusal; null means an absent path. Never follow links. */
async function readFile(root: string, path: string): Promise<Buffer | null | string> {
  const segments = path.split("/");
  let current = root;
  for (const [index, segment] of segments.entries()) {
    const parent = current;
    current = join(current, segment);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    // A filesystem alias is not ownership of the differently spelled entry.
    // Check only after lstat: ENOENT on a case-sensitive store stays absence.
    if (!(await fs.readdir(parent)).includes(segment)) return "managed path spelling differs from directory entry";
    if (stat.isSymbolicLink()) return "symlink in managed path";
    const last = index === segments.length - 1;
    if (last) return stat.isFile() ? fs.readFile(current) : "managed path is not a regular file";
    if (!stat.isDirectory()) return "managed parent is not a directory";
  }
  return null;
}
