#!/usr/bin/env node
// The fixture copies this launcher under each PG17 client name. Forward only
// the connection variables already selected by the restore transport.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";

const container = readFileSync(join(dirname(process.argv[1]), "container"), "utf8").trim();
const target = basename(process.argv[1]);
const names = Object.keys(env).filter((key) => key.startsWith("PG"));
const child = spawn("docker", ["exec", "-i", ...names.flatMap((name) => ["-e", name]), container, target, ...process.argv.slice(2)], { stdio: "inherit" });
child.once("error", () => { process.exitCode = 1; });
child.once("exit", (code) => { process.exitCode = code ?? 1; });
