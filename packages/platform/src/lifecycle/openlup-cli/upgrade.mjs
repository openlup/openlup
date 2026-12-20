import { promises as fs } from "node:fs";
import { resolve } from "node:path";

const recheckUpgrade = "Rerun upgrade plan after repair. Apply only after a clear plan.";

function upgradeConflictFinding({ path, reason, code, observed, cause, fix, recheck }, cliFinding) {
  if (code === "upgrade_line_endings" || code === "upgrade_managed_region_edited")
    return cliFinding(code, observed, cause, fix, recheck);
  if (path === "") return cliFinding(
    "OPENLUP_E_UPGRADE_SCHEMA_RANGE", reason,
    "The supplied ordinal falls outside a snapshot's declared compatibility range.",
    "Read the verified applied migration count from the same database and installation profile. If status refuses, resolve catalogue or ledger admission there before using a count. Use the observed count and a compatible released snapshot pair. If the ranges do not overlap, stop this hop and use a documented intermediate hop only if one exists. If the database needs a forward migration, follow the application migration chain and observe again. Keep the original pair after apply has written files.",
    recheckUpgrade,
  );
  if (code === "upgrade_owned_directory" || code === "upgrade_owned_file") return cliFinding(
    "OPENLUP_E_UPGRADE_FILE_CONFLICT", observed, cause, fix, recheck,
  );
  if (reason === "managed path overlaps the store-owned client directory") return cliFinding(
    "OPENLUP_E_UPGRADE_FILE_CONFLICT", `${path}: ${reason}`,
    "The snapshots claim a path reserved for the store's client.",
    "Use snapshots that leave the store-owned client directory outside managed files.", recheckUpgrade,
  );
  const diverged = reason === "current bytes match neither predecessor nor candidate";
  return cliFinding(
    "OPENLUP_E_UPGRADE_FILE_CONFLICT", `${path}: ${reason}`,
    diverged ? "A changed managed file diverged from both snapshots." : "A managed path has a spelling, symlink or file type obstruction.",
    diverged ? "Save local changes and reconcile to exact predecessor or candidate bytes, including expected absence."
      : "Preserve local data and move the obstruction without following it. Restore the exact predecessor or candidate state with ordinary components and the expected spelling, including absence where required.",
    recheckUpgrade,
  );
}

export function refuseUpgradeInput(
  observed,
  fix = "Correct the invocation using an ordinary app directory, readable exact JSON snapshots and the observed schema ordinal.",
  { emitRefusal, cliFinding },
) {
  emitRefusal(64, cliFinding("OPENLUP_E_CLI_INPUT", observed, "Invalid command or input syntax.", fix, recheckUpgrade), { conflicts: [] });
}

export async function runUpgrade(verb, values, { emit, emitRefusal, cliFinding, renderFinding }) {
  const ordinal = values["schema-version"] ?? "";
  if (values.app !== undefined || values.packs !== undefined || !values.root || !values.from || !values.to
    || !/^(0|[1-9][0-9]*)$/u.test(ordinal) || !Number.isSafeInteger(Number(ordinal))) {
    refuseUpgradeInput("Upgrade options do not match the public syntax.", undefined, { emitRefusal, cliFinding });
    return;
  }
  const command = `upgrade ${verb}`;
  const boundary = "Only explicit snapshot paths are upgrade-managed. All unlisted files are application-owned. Upstream-unchanged paths preserve local edits. No SQL, installs, deployment, version marker or hooks run. Apply needs exclusive access; a complete upgrade is not atomic.";
  let readingInput = true;
  try {
    const requestedRoot = resolve(values.root);
    const stat = await fs.lstat(requestedRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TypeError("invalid_root");
    const input = {
      root: await fs.realpath(requestedRoot),
      from: JSON.parse(await fs.readFile(resolve(values.from), "utf8")),
      to: JSON.parse(await fs.readFile(resolve(values.to), "utf8")),
      schemaVersion: Number(ordinal),
    };
    readingInput = false;
    // eslint-disable-next-line openlup/import-boundaries -- tool entry, not a platform module: it loads the installed package's published entry by name, exactly as an adopter's process would; the module graph forbids this for modules, and the file lives in lifecycle only because src holds module directories only
    const { planAppUpgrade, applyAppUpgrade, AppUpgradeConflictError } = await import("@openlup/platform/lifecycle");
    let result;
    try {
      result = verb === "plan" ? { plan: await planAppUpgrade(input), applied: [] } : await applyAppUpgrade(input);
    } catch (error) {
      if (!(error instanceof AppUpgradeConflictError)) throw error;
      const findings = error.conflicts.map(conflict => upgradeConflictFinding(conflict, cliFinding));
      emit({ command, state: "refused", exitCode: 1, boundary, conflicts: error.conflicts, applied: [], findings },
        `${command}: refused before any write\n${boundary}\n${findings.map(renderFinding).join("\n")}`);
      return;
    }
    const { conflicts, ...plan } = result.plan;
    const exitCode = conflicts.length ? 1 : 0;
    const state = exitCode ? "refused" : "complete";
    const files = plan.files.map(file => ({ ...file, ownership: file.action === "preserved" || file.action === "unchanged" ? "locally-customizable" : "upgrade-managed" }));
    const findings = conflicts.map(conflict => upgradeConflictFinding(conflict, cliFinding));
    emit({ command, state, exitCode, boundary, ownership: { unlisted: "application-owned" }, plan, applied: result.applied, files, conflicts, ...(exitCode ? { findings } : {}) },
      [`${command}: ${state}`, boundary, ...files.map(file => `${file.path}: ${file.action} (${file.ownership})`), ...findings.map(renderFinding)].join("\n"));
  } catch (error) {
    if (readingInput && (error instanceof SyntaxError || error instanceof TypeError)) {
      refuseUpgradeInput("Upgrade requires an ordinary app directory and valid snapshot JSON.", undefined, { emitRefusal, cliFinding });
      return;
    }
    emitRefusal(74, cliFinding("OPENLUP_E_CLI_FAILURE",
      "The upgrade operation could not complete; raw error details are withheld.",
      "Snapshot admission, installed lifecycle loading or a filesystem operation failed.",
      "Check the original snapshots' validity and identity, the app root and filesystem access, and availability of the installed target CLI. If apply failed after writes, restore access and resume with the identical snapshots under exclusive access.",
      recheckUpgrade), { conflicts: [] });
  }
}
