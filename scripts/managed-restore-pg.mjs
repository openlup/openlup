import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { archiveEnvironment, IDENTITY_SQL, isRestoreIdentity, restoreConnectionEnvironment } from "./managed-restore-input.mjs";
import { isGuardedSession, sessionGuardSql } from "./public-ci-managed-services.mjs";

const REMEDIES = {
  client: "Use the pinned PostgreSQL 17 tools and check the connection configuration.",
  session: "Connect directly or through a session-mode pooler that keeps session settings.",
  identity: "Arrange existing read authority for pg_control_system and use a separate PostgreSQL 17 instance.",
  catalogue: "Check the selected inventory and read authority before retrying.",
  profile: "Use the pinned profile and resolve the unclassified inventory before retrying.",
  selection: "Check the requested schemas and dependencies before retrying.",
  dependency: "Remove the retained dependency or supply its reviewed profile entry.",
  definition: "Resolve the definition mismatch and capture a fresh baseline.",
  extension: "Provision the declared extension footprint or qualify an updated declaration and repeat capture and preflight.",
  globals: "Quiesce role changes and capture the pre-fence state again.",
  authority: "Review the role map and declare exactly the observed fence changes.",
  stability: "Reestablish quiescence and capture a replacement fence baseline.",
  stream: "Adjust the selection to use the admitted PostgreSQL 17 archive forms.",
  target: "Prepare a fresh sealed PostgreSQL 17 target with the required attributes and properties.",
  plan: "Resolve the target role or schema authority. No target write occurred; reuse the empty target.",
  envelope: "Resolve the target role or schema authority. After a target write, discard the sealed target.",
  parity: "Keep the target sealed and inspect the indicated inventory on a disposable target.",
  commit: "Discard the sealed target and restore again on a fresh instance.",
  filesystem: "Check the private capture directory and local spool space.",
};

// A refusal names its object only when the identity passes this charset, so
// no value, literal or comment text can reach a diagnostic. Brackets print
// array types and extension-member labels; the colon separates a role from a
// setting name.
const SAFE_IDENTITY = /^[A-Za-z0-9_." (),:[\]-]{1,160}$/u;
export const identified = (reference, identity) =>
  typeof identity === "string" && SAFE_IDENTITY.test(identity) ? reference + " " + identity : reference;

export class RestoreFailure extends Error {
  constructor(check, reference, status) {
    super(`restore/${check} (${reference}${status ? `, ${status}` : ""}). ${REMEDIES[check]}`);
    this.name = "RestoreFailure";
  }
}

function safeStatus({ code, signal } = {}) {
  if (Number.isSafeInteger(code)) return `exit ${code}`;
  if (typeof signal === "string" && /^SIG[A-Z0-9]+$/u.test(signal)) return signal;
  return "unavailable";
}

const clientArgs = ["-X", "-w", "-qAt", "-P", "pager=off", "-v", "ON_ERROR_STOP=1"];

export class RestorePostgres {
  constructor(environment, spawnClient = spawn) {
    this.environment = environment;
    this.spawnClient = spawnClient;
  }

  env(endpoint, readOnly = true) {
    if (!endpoint) return archiveEnvironment(this.environment);
    return restoreConnectionEnvironment(this.environment, endpoint, { readOnly });
  }

  child(command, args, endpoint, stdio, readOnly = true) {
    const env = this.env(endpoint, readOnly);
    try {
      const process = this.spawnClient(command, args, { env, stdio });
      const completion = new Promise((resolve) => {
        process.once("close", (code, signal) => resolve({ code, signal }));
        process.once("error", () => resolve({}));
      });
      return { process, completion };
    } catch {
      throw new RestoreFailure("client", command, safeStatus());
    }
  }

  async localToolchain() {
    for (const command of ["psql", "pg_dump", "pg_dumpall", "pg_restore"]) {
      let output = "";
      const { process, completion } = this.child(command, ["--version"], null, ["ignore", "pipe", "ignore"]);
      try {
        for await (const chunk of process.stdout) {
          output += chunk.toString("utf8");
          if (output.length > 1024) process.kill();
        }
      } catch {
        process.kill();
        throw new RestoreFailure("client", command, safeStatus(await completion));
      }
      const status = await completion;
      if (status.code !== 0 || !/^\w+ \(PostgreSQL\) 17(?:\.|\s|$)/u.test(output)) {
        throw new RestoreFailure("client", command, safeStatus(status));
      }
    }
  }

  async spool(command, args, endpoint, path, check = "client") {
    const { process, completion } = this.child(command, args, endpoint, ["ignore", "pipe", "ignore"]);
    try {
      await pipeline(process.stdout, createWriteStream(path, { mode: 0o600, flags: "wx" }));
    } catch {
      process.kill();
      await completion;
      throw new RestoreFailure("filesystem", command);
    }
    const status = await completion;
    if (status.code !== 0) throw new RestoreFailure(check, command, safeStatus(status));
  }

  session(endpoint, { readOnly = true } = {}) {
    const child = this.child("psql", clientArgs, endpoint, ["pipe", "pipe", "ignore"], readOnly);
    // Mirrors restoreConnectionEnvironment: a source session is always read-only.
    return new RestoreSession(child, endpoint, endpoint === "source" || readOnly);
  }
}

class RestoreSession {
  constructor({ process, completion }, endpoint, readOnly = true) {
    this.process = process;
    this.completion = completion;
    this.endpoint = endpoint;
    this.readOnly = readOnly;
    this.guard = null;
    this.lines = createInterface({ input: process.stdout, terminal: false, crlfDelay: Infinity });
    this.lines.pause();
    // A SQL error can close stdin before the parent finishes writing a frame.
    process.stdin.on("error", () => {});
  }

  async send(buffer, check, reference) {
    try {
      await new Promise((resolve, reject) => this.process.stdin.write(buffer, (error) => error ? reject(error) : resolve()));
    } catch {
      this.process.stdin.end();
      throw new RestoreFailure(check, reference, safeStatus(await this.completion));
    }
  }

  // PGOPTIONS can be dropped by a session-mode pooler; the session sets and
  // reads back its own values before its first statement.
  async guarded() {
    let observed = 0;
    await this.exchange(sessionGuardSql(this.readOnly), "session", (line) => {
      observed += 1;
      if (observed !== 1 || !isGuardedSession(line, this.readOnly)) throw new RestoreFailure("session", this.endpoint);
    });
    if (observed !== 1) throw new RestoreFailure("session", this.endpoint);
  }

  async command(input, check, consume = () => {}, reference = this.endpoint) {
    this.guard ??= this.guarded();
    await this.guard;
    await this.exchange(input, check, consume, reference);
  }

  async exchange(input, check, consume = () => {}, reference = this.endpoint) {
    const marker = `restore_${randomBytes(24).toString("hex")}`;
    const read = new Promise((resolve, reject) => {
      const stop = () => {
        this.lines.removeListener("line", line);
        this.lines.removeListener("close", close);
        if (!this.lines.closed) this.lines.pause();
      };
      const close = () => {
        stop();
        resolve(false);
      };
      const line = (value) => {
        if (value === marker) {
          stop();
          resolve(true);
          return;
        }
        try { consume(value); } catch (error) {
          stop();
          reject(error instanceof RestoreFailure ? error : new RestoreFailure(check, reference));
        }
      };
      this.lines.once("close", close);
      this.lines.on("line", line);
      if (this.lines.closed) close();
      else this.lines.resume();
    });
    // Start draining before sending input. The consumer may refuse before psql
    // exits, so always observe this promise even when the pipe write also fails.
    read.catch(() => {});
    if (typeof input === "string") await this.send(input, check, reference);
    else for await (const buffer of input) await this.send(buffer, check, reference);
    await this.send(`\n\\echo ${marker}\n`, check, reference);
    if (!await read) throw new RestoreFailure(check, reference, safeStatus(await this.completion));
  }

  async rows(sql, check = "catalogue", reference = this.endpoint) {
    const rows = [];
    await this.command(sql, check, (line) => rows.push(JSON.parse(line)), reference);
    return rows;
  }

  async value(sql, check = "catalogue", reference = this.endpoint) {
    const rows = await this.rows(sql, check, reference);
    if (rows.length !== 1) throw new RestoreFailure(check, reference);
    return rows[0];
  }

  async identity(readOnly) {
    const { pgMajor, readOnly: observedReadOnly, ...identity } = await this.value(IDENTITY_SQL, "identity");
    if (pgMajor !== 17 || observedReadOnly !== readOnly || !isRestoreIdentity(identity)) {
      throw new RestoreFailure("identity", this.endpoint);
    }
    return identity;
  }

  async close(requireAcknowledgedExit = false) {
    this.process.stdin.end();
    if (!this.lines.closed) this.lines.resume();
    const status = await this.completion;
    this.lines.close();
    if (requireAcknowledgedExit && status.code !== 0) {
      throw new RestoreFailure("commit", this.endpoint, safeStatus(status));
    }
  }
}
