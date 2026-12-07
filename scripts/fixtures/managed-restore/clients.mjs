#!/usr/bin/env node
// The fixture copies this launcher under each PG17 client name. Forward only
// the connection variables already selected by the restore transport.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";

const container = readFileSync(join(dirname(process.argv[1]), "container"), "utf8").trim();
const target = basename(process.argv[1]);
const args = process.argv.slice(2);
const names = Object.keys(env).filter((key) => key.startsWith("PG"));
const offline = target === "pg_restore" || args.includes("--version");
const source = env.PGHOST?.startsWith("openlup-restore-source-");
const scoped = offline ? names.length === 0 : source
  ? env.PGPASSWORD?.startsWith("source-") && !env.PGPASSFILE && env.PGOPTIONS?.includes("default_transaction_read_only=on")
    || env.PGDATABASE === "fixture_same_cluster" && env.PGPASSWORD?.startsWith("source-") && !env.PGPASSFILE
  : target === "psql" && env.PGHOST?.startsWith("openlup-restore-target-") && !env.PGPASSWORD
    && env.PGPASSFILE && readFileSync(env.PGPASSFILE, "utf8").includes(":target-");
if (!scoped || Object.keys(env).some((key) => /^(?:SOURCE_PG|TARGET_PG|GOTRUE_)/u.test(key))
  || args.some((arg) => env.PGPASSWORD && arg.includes(env.PGPASSWORD))) process.exit(1);
const child = spawn("docker", ["exec", "-i", ...names.flatMap((name) => ["-e", name]), container, target, ...args], { stdio: "inherit" });
child.once("error", () => { process.exitCode = 1; });
child.once("exit", (code) => { process.exitCode = code ?? 1; });
