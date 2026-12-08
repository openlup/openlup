#!/usr/bin/env node
// The fixture copies this launcher under each PG17 client name. Forward only
// the connection variables already selected by the restore transport.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";

export const fingerprint = (value) => [value.length, createHash("sha256").update(value).digest("hex")];

function containsSentinel(value, [length, digest]) {
  for (let start = 0; start + length <= value.length; start += 1) {
    if (fingerprint(value.slice(start, start + length))[1] === digest) return true;
  }
  return false;
}

export function credentialsScoped(sentinels, args, environment, allowed = {}) {
  const entries = Object.entries(environment);
  return Object.entries(sentinels).every(([name, sentinel]) =>
    args.every((arg) => !containsSentinel(arg, sentinel))
    && entries.every(([key, value]) => !containsSentinel(key, sentinel)
      && (key === allowed[name] || !containsSentinel(value, sentinel))));
}

function launchClient(target) {
  const dir = dirname(process.argv[1]);
  const container = readFileSync(join(dir, "container"), "utf8").trim();
  const sentinels = JSON.parse(readFileSync(join(dir, "sentinels.json"), "utf8"));
  const args = process.argv.slice(2);
  // OPENLUP_FIXTURE_DROP_STARTUP_OPTIONS stands in for a session-mode pooler that ignores source startup options.
  const dropped = env.OPENLUP_FIXTURE_DROP_STARTUP_OPTIONS === "1" && env.PGHOST?.startsWith("openlup-restore-source-");
  const names = Object.keys(env).filter((key) => key.startsWith("PG") && !(dropped && key === "PGOPTIONS"));
  const offline = target === "pg_restore" || args.includes("--version");
  const source = env.PGHOST?.startsWith("openlup-restore-source-");
  const scoped = offline ? names.length === 0 : source
    ? env.PGPASSWORD && fingerprint(env.PGPASSWORD)[1] === sentinels.source[1] && !env.PGPASSFILE
      && env.PGOPTIONS?.includes("default_transaction_read_only=on")
    : target === "psql" && env.PGHOST?.startsWith("openlup-restore-target-") && !env.PGPASSWORD
      && env.PGPASSFILE && fingerprint(env.PGPASSFILE)[1] === sentinels.passfile[1]
      && containsSentinel(readFileSync(env.PGPASSFILE, "utf8"), sentinels.target);
  const allowed = offline ? {} : source ? { source: "PGPASSWORD" } : { passfile: "PGPASSFILE" };
  const dockerArgs = ["exec", "-i", ...names.flatMap((name) => ["-e", name]), container, target, ...args];
  if (!scoped || Object.keys(env).some((key) => /^(?:SOURCE_PG|TARGET_PG|GOTRUE_)/u.test(key))
    || !credentialsScoped(sentinels, [...process.argv.slice(0, 2), ...dockerArgs], env, allowed)) process.exit(78);
  const child = spawn("docker", dockerArgs, { env, stdio: "inherit" });
  child.once("error", () => { process.exitCode = 1; });
  child.once("exit", (code) => { process.exitCode = code ?? 1; });
}

const client = basename(process.argv[1] ?? "");
if (["psql", "pg_dump", "pg_dumpall", "pg_restore"].includes(client)) launchClient(client);
