#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const PUBLIC_REFERENCE_TARGETS = [
  { label: "client", target: "public-reference" },
  { label: "ssr", target: "public-reference-ssr" },
];

function isOverlappingDir(a, b) {
  if (a === b) return true;
  const relAB = relative(a, b);
  if (relAB === "" || (!relAB.startsWith(`..${sep}`) && relAB !== "..")) return true;
  const relBA = relative(b, a);
  return relBA === "" || (!relBA.startsWith(`..${sep}`) && relBA !== "..");
}

export function assertDisjointOutDirs(rootDir, env) {
  const clientDir = resolve(rootDir, env.OPENLUP_BUILD_OUT_DIR || "dist");
  const ssrDir = resolve(rootDir, env.OPENLUP_SSR_OUT_DIR || "dist-public-reference-ssr");
  if (isOverlappingDir(clientDir, ssrDir)) {
    throw new Error(
      `Public reference client (${clientDir}) and SSR (${ssrDir}) output directories must be disjoint for parallel builds.`,
    );
  }
  return { clientDir, ssrDir };
}

export function resolveViteBin(rootDir) {
  const viteBin = resolve(rootDir, "node_modules", "vite", "bin", "vite.js");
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

  const terminateOthers = (exceptChild, signal = "SIGTERM") => {
    for (const child of running) {
      if (child !== exceptChild && !child.killed) {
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
    terminateOthers(null, signal);
  };

  const signals = ["SIGINT", "SIGTERM"];
  for (const sig of signals) {
    signalTarget.on(sig, onParentSignal);
  }

  try {
    const runs = PUBLIC_REFERENCE_TARGETS.map(({ label, target }) => {
      return new Promise((resolveRun) => {
        const childEnv = { ...env, OPENLUP_BUILD_TARGET: target };
        const child = spawnImpl(nodePath, [viteBin, "build", "--configLoader", "native"], {
          cwd: rootDir,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        running.add(child);

        let out = "";
        let err = "";
        child.stdout?.on("data", (chunk) => {
          out += chunk.toString();
        });
        child.stderr?.on("data", (chunk) => {
          err += chunk.toString();
        });

        let settled = false;
        const finish = (code, signal, error) => {
          if (settled) return;
          settled = true;
          running.delete(child);
          const exitCode = error ? 1 : (code ?? (signal ? 1 : 0));
          if (exitCode !== 0 && !aborted) {
            aborted = true;
            firstFailureCode = exitCode;
            terminateOthers(child, "SIGTERM");
          }
          resolveRun({
            label,
            target,
            exitCode,
            signal: signal ?? null,
            stdout: out,
            stderr: error ? `${err}${err && !err.endsWith("\n") ? "\n" : ""}${error.message}\n` : err,
          });
        };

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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
