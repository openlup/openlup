#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { env as processEnvironment } from "node:process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export const PUBLIC_REFERENCE_TARGETS = [
  { label: "client", target: "public-reference" },
  { label: "ssr", target: "public-reference-ssr" },
];

const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGTERM: 143,
};

function isOverlappingDir(a, b, pathApi = path) {
  if (a === b) return true;
  const relAB = pathApi.relative(a, b);
  if (relAB === "" || (!pathApi.isAbsolute(relAB) && !relAB.startsWith(`..${pathApi.sep}`) && relAB !== "..")) {
    return true;
  }
  const relBA = pathApi.relative(b, a);
  return relBA === "" || (!pathApi.isAbsolute(relBA) && !relBA.startsWith(`..${pathApi.sep}`) && relBA !== "..");
}

export function assertDisjointOutDirs(rootDir, env, pathApi = path) {
  const clientDir = pathApi.resolve(rootDir, env.OPENLUP_BUILD_OUT_DIR ?? "dist");
  const ssrDir = pathApi.resolve(rootDir, env.OPENLUP_SSR_OUT_DIR ?? "dist-public-reference-ssr");
  if (isOverlappingDir(clientDir, ssrDir, pathApi)) {
    throw new Error(
      `Public reference client (${clientDir}) and SSR (${ssrDir}) output directories must be disjoint for parallel builds.`,
    );
  }
  return { clientDir, ssrDir };
}

export function resolveViteBin(rootDir) {
  const viteBin = path.resolve(rootDir, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteBin)) {
    throw new Error(`Missing Vite CLI at ${viteBin}. Run npm ci before building.`);
  }
  return viteBin;
}

function flushOutput(stream, text) {
  if (text.length > 0) {
    stream.write(text);
  }
}

export async function runPublicReferenceBundles({
  rootDir = REPOSITORY_ROOT,
  env = processEnvironment,
  nodePath = process.execPath,
  viteBin = resolveViteBin(rootDir),
  spawnImpl = spawn,
  stdout = process.stdout,
  stderr = process.stderr,
  signalTarget = process,
} = {}) {
  assertDisjointOutDirs(rootDir, env);

  const running = new Set();
  let aborted = false;
  let firstFailureCode = null;

  const terminateRunning = (exceptChild, signal = "SIGTERM", { forceForward = false } = {}) => {
    for (const child of running) {
      if (child !== exceptChild && (forceForward || !child.killed)) {
        try {
          child.kill(signal);
        } catch {
          // Ignore races where the sibling exited right before kill.
        }
      }
    }
  };

  const onParentSignal = (signal) => {
    aborted = true;
    firstFailureCode ??= SIGNAL_EXIT_CODES[signal] ?? 1;
    terminateRunning(null, signal, { forceForward: true });
  };

  const signals = ["SIGINT", "SIGTERM"];
  for (const sig of signals) {
    signalTarget.on(sig, onParentSignal);
  }

  try {
    const runs = PUBLIC_REFERENCE_TARGETS.map(({ label, target }) => {
      return new Promise((resolveRun) => {
        const childEnv = { ...env, OPENLUP_BUILD_TARGET: target };
        const outDecoder = new StringDecoder("utf8");
        const errDecoder = new StringDecoder("utf8");
        let out = "";
        let err = "";
        let child = null;
        let settled = false;

        const finish = (code, signal, error) => {
          if (settled) return;
          settled = true;
          if (child) running.delete(child);
          out += outDecoder.end();
          err += errDecoder.end();
          const exitCode = error ? 1 : (code ?? (signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : 0));
          if (exitCode !== 0 && !aborted) {
            aborted = true;
            firstFailureCode ??= exitCode;
            terminateRunning(child, "SIGTERM");
          }
          const errorMessage = error instanceof Error ? error.message : error ? String(error) : "";
          resolveRun({
            label,
            target,
            exitCode,
            signal: signal ?? null,
            stdout: out,
            stderr: errorMessage ? `${err}${err && !err.endsWith("\n") ? "\n" : ""}${errorMessage}\n` : err,
          });
        };

        try {
          child = spawnImpl(nodePath, [viteBin, "build", "--configLoader", "native"], {
            cwd: rootDir,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (error) {
          finish(1, null, error);
          return;
        }

        running.add(child);
        child.stdout?.on("data", (chunk) => {
          out += typeof chunk === "string" ? chunk : outDecoder.write(chunk);
        });
        child.stderr?.on("data", (chunk) => {
          err += typeof chunk === "string" ? chunk : errDecoder.write(chunk);
        });
        child.on("error", (error) => finish(1, null, error));
        child.on("close", (code, signal) => finish(code, signal, null));
      });
    });

    const results = await Promise.all(runs);
    for (const result of results) {
      flushOutput(stdout, result.stdout);
      flushOutput(stderr, result.stderr);
    }

    const failed = results.find((result) => result.exitCode !== 0);
    return {
      exitCode: firstFailureCode ?? (failed ? failed.exitCode : 0),
      results,
    };
  } finally {
    for (const sig of signals) {
      signalTarget.off(sig, onParentSignal);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublicReferenceBundles().then(
    ({ exitCode }) => {
      process.exitCode = exitCode;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
