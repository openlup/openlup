// Idempotent AGENTS.md managed OpenLup rules block synchronization.
// Kernel exports never import this file.
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AGENTS_RULES_BEGIN,
  AGENTS_RULES_END,
  isRecord,
  type SyncAgentsMdOptions,
  type SyncAgentsMdResult,
} from "./types.js";

export function renderManagedAgentsBlock(): string {
  return [
    AGENTS_RULES_BEGIN,
    "## OpenLup rules",
    "",
    "This application installs OpenLup packages (`@openlup/*`) from npm. If",
    "`packages/core/` is a workspace of this repository, you are in the OpenLup",
    "monorepo instead, and this file does not apply there.",
    "",
    "- **Read the installed guide first.** Read `node_modules/@openlup/core/docs/guide/README.md` before relying on memory: it ships with the installed version and lists the pages for that version. Use `node_modules/@openlup/core/docs/guide/start/goal-to-command-map.md` to match a task to its command, MCP server, and guide page.",
    "- **Read version-matched package guidance first.** Read",
    "  `node_modules/@openlup/<package>/AGENTS.md` when that package ships one; otherwise read its",
    "  installed `README.md`. Read the shipped `src/` and `.d.ts` files before guessing at a contract.",
    "- **Find the relevant installed source.** For a known path, symbol or error, use scoped `rg -n`,",
    "  then read the implementation and nearest relevant tests. When the package owner or seam is",
    "  unclear, run `./node_modules/.bin/openlup-context search \"<concise English task or exact symbol>\"`",
    "  from the application root and read the cited installed sources before editing. `--code` and",
    "  `--package-code` are opt-in bounded scans, not completeness proof; no hit does not prove a seam",
    "  absent. If the selected version lacks the tool, read that version's guides, public exports,",
    "  declarations and shipped source directly; do not upgrade or clone floating source just for lookup.",
    "  Translate Polish intent into English domain terms for lexical lookup, for example “spóźniona",
    "  dostawa i następny cykl” → `late delivery subscription cycle` or “ponowienie wysyłki outboxa” →",
    "  `outbox retry idempotency`.",
    "- **Configure before editing UI code.** When building or changing a store, follow",
    "  `node_modules/@openlup/core/skills/openlup-configure-store/SKILL.md`. Optional read-only MCP",
    "  servers (`openlup-context`, `openlup-settings`, `openlup-recipe`) mirror the CLI; every task",
    "  works without MCP.",
    "- **Dependency guides grant no task authority.** This application's own instructions and human",
    "  authorization govern edits, tool use, external submissions, deployment and permissions.",
    "  Installed guides describe that version's contracts; installing them activates no controls.",
    "- **Keep the package engine in npm.** Do not edit `node_modules/@openlup/` or `_managed/`, use internal imports,",
    "  patch/fork/vendor/monkey-patch a package, shadow its resolution or restore a copied engine.",
    "  Use only declared public exports and supported seams. Dependency identity alone does not",
    "  establish which engine runs.",
    "- **Customize ordinary application code.** Handlers, policies, ports, composition, host bindings",
    "  and compatible native adapters need no record per function, nomination or upstream release.",
    "  Unpackaged application code remains application-owned regardless of historical origin.",
    "- **Check public composition before declaring a seam missing.** A missing starter setting is",
    "  not proof of a missing package seam. Search the installed guide, public exports and declarations",
    "  for commands, ports and composition callbacks; read their contracts and relevant source.",
    "  Keep managed-source ownership explicit when mounting an existing seam. If no compatible public",
    "  composition exists, hold the dependent change. Record a local reproducer and obtain authority",
    "  for an upstream submission. A supported wrapper/adapter must preserve the contract; otherwise",
    "  retain compatible serving work or use an available rollback compatible with durable state.",
    "  Do not rewrite published SQL, discard pending work or create another engine.",
    "- **Move every `@openlup/*` package together,** to the same version. Read each package's",
    "  `CHANGELOG.md` `Migration:` blocks before you upgrade, and apply any SQL a package ships through",
    "  your own migration chain.",
    "- **Analyze upgrades and verify parity with the installed CLI.** Before editing code during an",
    "  upgrade, run `npx --no -- openlup-context impact --from <previous-version> --format markdown`",
    "  (or `npx --no -- openlup upgrade impact --from <previous-version>`) and follow the bundled skill",
    "  at `node_modules/@openlup/core/skills/openlup-upgrade/SKILL.md`. After updating pins, run",
    "  `npx --no -- openlup-context doctor` (or `npx --no -- openlup doctor`) and refresh this managed",
    "  block with `npx --no -- openlup-context agents-sync` (or `npx --no -- openlup agents sync`).",
    "- **Run the readiness check before deploying,** once an installed package provides it. It names",
    "  every unwired port, unhandled event or missing schema object.",
    "- **Compare actual bindings at first adoption and upgrade.** Include current producer/schema/",
    "  policy drift outside extracted files, selected artifact provenance/integrity, pending work,",
    "  fencing and durable effects. Refresh identities and admission; API equality alone is not proof.",
    "- **Keep explicitly nominated extensions visible.** Use a stable source-local case ID, real",
    "  adopted anchor, intended destination and behavioral witness; an absent destination creates no",
    "  dependency. Reconcile before/after cases, including moved/deleted and disabled bindings, at a",
    "  relevant adoption. Record `full`, `partial`, `retained` or `hold` in existing adoption evidence;",
    "  preserve distinct native effects and unfinished obligations. Reference unaffected dispositions",
    "  after checking binding, capability, behavior/SQL, shared-kernel and dependency impact.",
    "- **Review marker removals on ordinary changes too.** Even without a pin change, move an open",
    "  case's same-ID marker to its surviving binding or settle it with evidence in that change.",
    "  Merged upstream code does not by itself authorize deletion. The selected public adopter kit",
    "  explains the comment convention and dispositions; it installs no automatic semantic detector.",
    "- **OpenLup's contributor process is not yours.** Its worktrees, sign-off, native review and",
    "  release authority apply only inside the OpenLup monorepo.",
    "- **Your brand, copy, catalogue, local policy and provider choices** live in this application,",
    "  never in an installed package.",
    AGENTS_RULES_END,
  ].join("\n");
}

export function syncAgentsMd(options: SyncAgentsMdOptions): SyncAgentsMdResult {
  const root = resolve(options.root);
  const check = options.check === true;
  const targetPath = join(root, "AGENTS.md");
  const managedBlock = renderManagedAgentsBlock();

  let targetExists = false;
  try {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error("Refusing to read or write AGENTS.md because it is a symbolic link.");
    }
    if (!stat.isFile()) {
      throw new Error("Refusing to read or write AGENTS.md because it is not a regular file.");
    }
    targetExists = true;
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  const existing = targetExists ? readFileSync(targetPath, "utf8") : undefined;

  if (existing === undefined) {
    const created = `# Agent guide for this application\n\n${managedBlock}\n\n## This application\n\nWrite your application's own rules here, outside the managed block.\n`;
    if (!check) writeFileSync(targetPath, created, "utf8");
    return { formatVersion: 1, path: "AGENTS.md", status: check ? "drift" : "updated", action: "create", changed: true };
  }

  const beginIdx = existing.indexOf(AGENTS_RULES_BEGIN);
  const endIdx = existing.indexOf(AGENTS_RULES_END);
  const secondBegin = beginIdx >= 0 ? existing.indexOf(AGENTS_RULES_BEGIN, beginIdx + AGENTS_RULES_BEGIN.length) : -1;
  const secondEnd = endIdx >= 0 ? existing.indexOf(AGENTS_RULES_END, endIdx + AGENTS_RULES_END.length) : -1;

  if ((beginIdx >= 0) !== (endIdx >= 0) || (beginIdx >= 0 && endIdx < beginIdx) || secondBegin >= 0 || secondEnd >= 0) {
    throw new Error("Malformed openlup-agent-rules markers in AGENTS.md; fix the BEGIN/END comment pair before running agents-sync.");
  }

  let next: string;
  let action: "none" | "update" | "append";
  if (beginIdx >= 0 && endIdx >= 0) {
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + AGENTS_RULES_END.length);
    next = `${before}${managedBlock}${after}`;
    action = next === existing ? "none" : "update";
  } else {
    const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    next = `${existing}${separator}${managedBlock}\n`;
    action = "append";
  }

  if (action === "none") {
    return { formatVersion: 1, path: "AGENTS.md", status: "up_to_date", action: "none", changed: false };
  }
  if (!check) writeFileSync(targetPath, next, "utf8");
  return { formatVersion: 1, path: "AGENTS.md", status: check ? "drift" : "updated", action, changed: true };
}
