import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDisjointOutDirs,
  resolveViteBin,
  runPublicReferenceBundles,
} from "./build-public-reference-bundles.mjs";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  killSignals: string[] = [];

  kill(signal = "SIGTERM") {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }
}

function createBufferStream() {
  let content = "";
  return {
    write(chunk: string) {
      content += chunk;
    },
    read() {
      return content;
    },
  };
}

describe("build-public-reference-bundles", () => {
  it("refuses identical, nested, or empty-string client and SSR output directories", () => {
    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "dist",
        OPENLUP_SSR_OUT_DIR: "dist",
      }),
    ).toThrow(/disjoint/u);

    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "dist",
        OPENLUP_SSR_OUT_DIR: "dist/ssr",
      }),
    ).toThrow(/disjoint/u);

    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "out/client",
        OPENLUP_SSR_OUT_DIR: "out",
      }),
    ).toThrow(/disjoint/u);

    // Empty strings resolve to rootDir in Vite (??), overlapping the default sibling outDir.
    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "",
      }),
    ).toThrow(/disjoint/u);

    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "",
        OPENLUP_SSR_OUT_DIR: "",
      }),
    ).toThrow(/disjoint/u);

    expect(() =>
      assertDisjointOutDirs("/repo", {
        OPENLUP_SSR_OUT_DIR: "",
      }),
    ).toThrow(/disjoint/u);

    expect(
      assertDisjointOutDirs("/repo", {
        OPENLUP_BUILD_OUT_DIR: "out/client",
        OPENLUP_SSR_OUT_DIR: "out/ssr",
      }),
    ).toEqual({
      clientDir: resolve("/repo", "out/client"),
      ssrDir: resolve("/repo", "out/ssr"),
    });
  });

  it("treats disjoint Windows cross-drive directories as non-overlapping", () => {
    expect(
      assertDisjointOutDirs(
        "C:\\repo",
        {
          OPENLUP_BUILD_OUT_DIR: "C:\\repo\\dist",
          OPENLUP_SSR_OUT_DIR: "D:\\ssr-out",
        },
        path.win32,
      ),
    ).toEqual({
      clientDir: "C:\\repo\\dist",
      ssrDir: "D:\\ssr-out",
    });

    expect(() =>
      assertDisjointOutDirs(
        "C:\\repo",
        {
          OPENLUP_BUILD_OUT_DIR: "C:\\repo\\dist",
          OPENLUP_SSR_OUT_DIR: "C:\\repo\\dist\\ssr",
        },
        path.win32,
      ),
    ).toThrow(/disjoint/u);
  });

  it("refuses a missing local Vite CLI binary with an actionable error", () => {
    const emptyRoot = mkdtempSync(path.join(tmpdir(), "openlup-missing-vite-"));
    try {
      expect(() => resolveViteBin(emptyRoot)).toThrow(/Missing Vite CLI.*npm ci/u);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it("runs client and SSR Vite builds concurrently, decodes split UTF-8 chunks, and flushes deterministically", async () => {
    const spawned: Array<{
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string | undefined>;
      child: FakeChild;
    }> = [];
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const signalTarget = new EventEmitter();

    const runPromise = runPublicReferenceBundles({
      rootDir: "/repo",
      env: {
        OPENLUP_REFERENCE_PROFILE: "subscription",
        OPENLUP_BUILD_OUT_DIR: "tmp/client",
        OPENLUP_SSR_OUT_DIR: "tmp/ssr",
      },
      nodePath: "/usr/bin/node",
      viteBin: "/repo/node_modules/vite/bin/vite.js",
      spawnImpl: (command: string, args: string[], options: { cwd: string; env: Record<string, string | undefined> }) => {
        const child = new FakeChild();
        spawned.push({ command, args, cwd: options.cwd, env: options.env, child });
        return child as never;
      },
      stdout: stdout as never,
      stderr: stderr as never,
      signalTarget: signalTarget as never,
    });

    // Both children must be spawned before either exits.
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.command).toBe("/usr/bin/node");
    expect(spawned[0]!.args).toEqual(["/repo/node_modules/vite/bin/vite.js", "build", "--configLoader", "native"]);
    expect(spawned[0]!.env.OPENLUP_BUILD_TARGET).toBe("public-reference");
    expect(spawned[0]!.env.OPENLUP_REFERENCE_PROFILE).toBe("subscription");
    expect(spawned[1]!.env.OPENLUP_BUILD_TARGET).toBe("public-reference-ssr");
    expect(spawned[1]!.env.OPENLUP_REFERENCE_PROFILE).toBe("subscription");

    // Split multi-byte UTF-8 checkmark (U+2713: e2 9c 93) across two Buffer chunks.
    const checkmark = Buffer.from("✓ client-ok\n", "utf8");
    spawned[1]!.child.stdout.emit("data", Buffer.from("✓ ssr-ok\n", "utf8"));
    spawned[1]!.child.emit("close", 0, null);
    spawned[0]!.child.stdout.emit("data", checkmark.subarray(0, 2));
    spawned[0]!.child.stdout.emit("data", checkmark.subarray(2));
    spawned[0]!.child.emit("close", 0, null);

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(0);
    expect(stdout.read()).toBe("✓ client-ok\n✓ ssr-ok\n");
    expect(stderr.read()).toBe("");
    expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
  });

  it("terminates the sibling build, preserves the first failing exit code, and still forwards parent SIGINT", async () => {
    const children: FakeChild[] = [];
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const signalTarget = new EventEmitter();

    const runPromise = runPublicReferenceBundles({
      rootDir: "/repo",
      env: {},
      nodePath: "/usr/bin/node",
      viteBin: "/repo/node_modules/vite/bin/vite.js",
      spawnImpl: () => {
        const child = new FakeChild();
        children.push(child);
        return child as never;
      },
      stdout: stdout as never,
      stderr: stderr as never,
      signalTarget: signalTarget as never,
    });

    children[1]!.stderr.emit("data", Buffer.from("ssr-boom\n"));
    children[1]!.emit("close", 2, null);

    expect(children[0]!.killSignals).toEqual(["SIGTERM"]);

    // Parent SIGINT arriving while the already-signaled sibling is still exiting must still be forwarded.
    signalTarget.emit("SIGINT", "SIGINT");
    expect(children[0]!.killSignals).toEqual(["SIGTERM", "SIGINT"]);
    children[0]!.emit("close", null, "SIGINT");

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(2);
    expect(stderr.read()).toContain("ssr-boom\n");
  });

  it("exits non-zero on parent SIGTERM/SIGINT even if both children race and close with code 0", async () => {
    const children: FakeChild[] = [];
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const signalTarget = new EventEmitter();

    const runPromise = runPublicReferenceBundles({
      rootDir: "/repo",
      env: {},
      nodePath: "/usr/bin/node",
      viteBin: "/repo/node_modules/vite/bin/vite.js",
      spawnImpl: () => {
        const child = new FakeChild();
        children.push(child);
        return child as never;
      },
      stdout: stdout as never,
      stderr: stderr as never,
      signalTarget: signalTarget as never,
    });

    signalTarget.emit("SIGTERM", "SIGTERM");
    expect(children[0]!.killSignals).toEqual(["SIGTERM"]);
    expect(children[1]!.killSignals).toEqual(["SIGTERM"]);

    children[0]!.emit("close", 0, null);
    children[1]!.emit("close", 0, null);

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(143);
  });

  it("terminates the first child cleanly if the second spawn throws synchronously or emits an error event", async () => {
    const firstChild = new FakeChild();
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const signalTarget = new EventEmitter();
    let calls = 0;

    const syncThrowPromise = runPublicReferenceBundles({
      rootDir: "/repo",
      env: {},
      nodePath: "/usr/bin/node",
      viteBin: "/repo/node_modules/vite/bin/vite.js",
      spawnImpl: () => {
        calls += 1;
        if (calls === 1) return firstChild as never;
        throw new Error("spawn EAGAIN");
      },
      stdout: stdout as never,
      stderr: stderr as never,
      signalTarget: signalTarget as never,
    });

    expect(firstChild.killSignals).toEqual(["SIGTERM"]);
    firstChild.emit("close", null, "SIGTERM");

    const syncOutcome = await syncThrowPromise;
    expect(syncOutcome.exitCode).toBe(1);
    expect(stderr.read()).toContain("spawn EAGAIN");

    // Also test async child 'error' event.
    const errChildren: FakeChild[] = [];
    const errStderr = createBufferStream();
    const errPromise = runPublicReferenceBundles({
      rootDir: "/repo",
      env: {},
      nodePath: "/usr/bin/node",
      viteBin: "/repo/node_modules/vite/bin/vite.js",
      spawnImpl: () => {
        const child = new FakeChild();
        errChildren.push(child);
        return child as never;
      },
      stdout: createBufferStream() as never,
      stderr: errStderr as never,
      signalTarget: new EventEmitter() as never,
    });

    errChildren[0]!.emit("error", new Error("ENOENT"));
    expect(errChildren[1]!.killSignals).toEqual(["SIGTERM"]);
    errChildren[1]!.emit("close", null, "SIGTERM");

    const errOutcome = await errPromise;
    expect(errOutcome.exitCode).toBe(1);
    expect(errStderr.read()).toContain("ENOENT");
  });
});
