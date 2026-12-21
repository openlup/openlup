import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDisjointOutDirs,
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
  it("refuses identical or nested client and SSR output directories", () => {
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

  it("runs client and SSR Vite builds concurrently and flushes output in deterministic order", async () => {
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

    // Finish SSR before client to verify output stays deterministic (client then ssr).
    spawned[1]!.child.stdout.emit("data", Buffer.from("ssr-ok\n"));
    spawned[1]!.child.emit("close", 0, null);
    spawned[0]!.child.stdout.emit("data", Buffer.from("client-ok\n"));
    spawned[0]!.child.emit("close", 0, null);

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(0);
    expect(stdout.read()).toBe("client-ok\nssr-ok\n");
    expect(stderr.read()).toBe("");
    expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
  });

  it("terminates the sibling build and returns non-zero when either build fails", async () => {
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
    children[0]!.emit("close", null, "SIGTERM");

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(2);
    expect(stderr.read()).toContain("ssr-boom\n");
  });

  it("forwards parent SIGINT to both running builds", async () => {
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

    signalTarget.emit("SIGINT", "SIGINT");
    expect(children[0]!.killSignals).toEqual(["SIGINT"]);
    expect(children[1]!.killSignals).toEqual(["SIGINT"]);

    children[0]!.emit("close", null, "SIGINT");
    children[1]!.emit("close", null, "SIGINT");

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(1);
  });
});
