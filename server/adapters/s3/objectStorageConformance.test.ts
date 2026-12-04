// The s3 blob capability against the reference compose's local S3-compatible service, on real
// Docker: the package's default client uploads, reads back, lists and deletes through the composed
// blob port, and the service refuses an anonymous read and a wrong secret. Hosted S3 provider
// certification is not claimed here.
//
// The storage steps run in a plain Node process with Node's default export conditions, the way an
// installed application loads the optional AWS SDK; the test runner's own resolution conditions
// would select the SDK's bundler build instead.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dockerAvailable, reservePort } from "../../../tests/helpers/postgresContainer.js";

import { STORAGE_SCRIPT as SCRIPT } from "./objectStorageConformanceScript.mjs";

import { pullWithRetry, readCiImage } from "../../../scripts/ci-image-pull.mjs";
import { disposableLabelArgs } from "../../../scripts/disposable-docker.mjs";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CONTAINER = `object-storage-conformance-${process.pid}`;
const ACCESS_KEY = "conformanceaccess";
const SECRET_KEY = "conformancesecret0000";
const BUCKET = "objects";

let endpoint = "";
let ready = false;
let infrastructureAvailable = false;
let attempted = false;

/** The object-storage image the reference compose pins, so this proof follows the compose file. */
function composeStorageImage(): string {
  const compose = readFileSync(new URL("docker-compose.yml", `file://${ROOT}`), "utf8");
  const service = compose.slice(compose.indexOf("\n  object-storage:\n"));
  const image = /\n {4}image: (\S+)\n/.exec(service)?.[1];
  if (!image) throw new Error("docker-compose.yml declares no object-storage image");
  return image;
}


async function runStep(step: string, bucket = BUCKET): Promise<Record<string, unknown>> {
  const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", SCRIPT, endpoint, bucket, ACCESS_KEY, SECRET_KEY, step], {
    // An empty environment: no ambient credentials or loader options reach the storage steps.
    cwd: ROOT, env: {}, timeout: 60_000,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

beforeAll(async () => {
  infrastructureAvailable = await dockerAvailable();
  if (!infrastructureAvailable) return;
  const image = await pullWithRetry(readCiImage("blob-s3-versity"));
  const port = await reservePort();
  endpoint = `http://127.0.0.1:${port}`;
  attempted = true;
  await exec("docker", [
    "run", ...disposableLabelArgs(), "-d", "--rm", "--name", CONTAINER, "-p", `127.0.0.1:${port}:7070`,
    "--read-only", "--tmpfs", "/data", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    image, "--access", ACCESS_KEY, "--secret", SECRET_KEY, "posix", "/data",
  ], { timeout: 30_000, killSignal: "SIGKILL" });
  ready = (await runStep("bucket")).created === true;
}, 180_000);

afterAll(async () => {
  if (!attempted) return;
  await exec("docker", ["rm", "-f", CONTAINER], { timeout: 30_000, killSignal: "SIGKILL" }).catch(() => {});
});

function requireStorage(
  ctx: { skip: (note?: string) => void },
  available: boolean,
  initialized: boolean,
  requireDocker = processEnvironment.BLOB_S3_REQUIRE_DOCKER === "1",
): void {
  if (!available) {
    if (requireDocker) {
      throw new Error("Docker is required when BLOB_S3_REQUIRE_DOCKER=1");
    }
    return ctx.skip("Docker unavailable on this machine");
  }
  if (!initialized) throw new Error("Object-storage bucket initialization exhausted its retries");
}

function requirePrivateOpsStorage(
  ctx: { skip: (note?: string) => void },
  available: boolean,
  initialized: boolean,
  requireDocker = processEnvironment.BLOB_S3_REQUIRE_DOCKER === "1",
): void {
  if (!requireDocker) {
    return ctx.skip("Private-operation S3 conformance runs only when BLOB_S3_REQUIRE_DOCKER=1");
  }
  requireStorage(ctx, available, initialized, requireDocker);
}

describe("object storage setup outcome", () => {
  it("pins the same Versity image in config/ci-images.json and docker-compose.yml", () => {
    const pin = readCiImage("blob-s3-versity");
    expect(`${pin.repository}:${pin.tag}@${pin.digest}`).toBe(composeStorageImage());
  });

  it("skips only when infrastructure is unavailable and refuses when Docker is required", () => {
    const skip = vi.fn();
    requireStorage({ skip }, false, false, false);
    expect(skip).toHaveBeenCalledExactlyOnceWith("Docker unavailable on this machine");
    expect(() => requireStorage({ skip }, false, false, true)).toThrow(/BLOB_S3_REQUIRE_DOCKER=1/);
  });

  it("skips the private-operation conformance case unless BLOB_S3_REQUIRE_DOCKER=1", () => {
    const skip = vi.fn();
    requirePrivateOpsStorage({ skip }, true, true, false);
    expect(skip).toHaveBeenCalledExactlyOnceWith(
      "Private-operation S3 conformance runs only when BLOB_S3_REQUIRE_DOCKER=1",
    );
    expect(() => requirePrivateOpsStorage({ skip }, false, false, true)).toThrow(/BLOB_S3_REQUIRE_DOCKER=1/);
    const activeSkip = vi.fn();
    requirePrivateOpsStorage({ skip: activeSkip }, true, true, true);
    expect(activeSkip).not.toHaveBeenCalled();
  });

  it("fails when bucket initialization exhausts retries", () => {
    const skip = vi.fn();
    expect(() => requireStorage({ skip }, true, false)).toThrow("Object-storage bucket initialization exhausted its retries");
    expect(skip).not.toHaveBeenCalled();
  });

  it("continues after successful initialization", () => {
    const skip = vi.fn();
    requireStorage({ skip }, true, true);
    expect(skip).not.toHaveBeenCalled();
  });
});

describe("s3 blob capability on the reference object storage", () => {
  it("is ready, then uploads, reads back, lists and deletes through the composed blob port", async (ctx) => {
    requireStorage(ctx, infrastructureAvailable, ready);
    expect(await runStep("roundtrip")).toEqual({
      readiness: { ok: true },
      upload: { url: `${endpoint}/${BUCKET}/docs/report.txt`, pathname: "docs/report.txt" },
      read: "conformance object bytes",
      contentType: "text/plain",
      existsAfterUpload: true,
      listAfterUpload: ["docs/report.txt"],
      existsAfterDelete: false,
      listAfterDelete: [],
    });
  }, 120_000);

  it("lists all keys beyond the first 1,000 objects", async (ctx) => {
    requireStorage(ctx, infrastructureAvailable, ready);
    expect(await runStep("bucket", "pagination")).toEqual({ created: true });
    expect(await runStep("pagination", "pagination")).toEqual({
      keys: Array.from({ length: 1001 }, (_, index) => `pages/${String(index).padStart(4, "0")}`),
    });
  }, 120_000);

  it("refuses an anonymous read and a wrong secret", async (ctx) => {
    requireStorage(ctx, infrastructureAvailable, ready);
    expect(await runStep("refusal")).toEqual({
      anonymousOk: false, anonymousLeaks: false, wrongSecretStatus: 403, intruderExists: false,
      deniedExists: { message: "blob_exists_unavailable", status: 403 },
    });
  }, 120_000);

  it("reconciles a source-owned record and resumes S3 to an inactive private filesystem generation", async (ctx) => {
    requireStorage(ctx, infrastructureAvailable, ready);
    const result = await runStep("transfer");
    expect(result).toMatchObject({
      resume: { copied: 0, replayed: 1, verifiedKeys: ["transfer/retained.txt"] },
      readback: "retained source bytes", referenceSnapshotId: "source-owned-record", anonymousLeaks: false,
      contentVersionRefusal: "version_conflict", byteLimitRefusal: "invalid_input",
    });
    expect([400, 401, 403, 404]).toContain(result.anonymousStatus);
  }, 120_000);

  it("executes private read and presigned GET/PUT against Versity and refuses expired, tampered and other-content-type requests", async (ctx) => {
    requirePrivateOpsStorage(ctx, infrastructureAvailable, ready);
    const result = await runStep("private-ops");
    expect(result).toMatchObject({
      readiness: { ok: true },
      urlFor: `${endpoint}/${BUCKET}/private/signed.pdf`,
      absentRead: null,
      authorizedPutStatus: 200,
      readMatches: true,
      authorizedGetStatus: 200,
      authorizedGetMatches: true,
    });
    for (const status of [
      result.anonymousDirectStatus,
      result.wrongContentTypePutStatus,
      result.tamperedPutStatus,
      result.tamperedGetStatus,
      result.expiredPutStatus,
      result.expiredGetStatus,
    ]) {
      expect([400, 401, 403]).toContain(status);
    }
  }, 120_000);

  it("enforces signed upload constraints at commit and preserves legacy overwrites", async (ctx) => {
    requirePrivateOpsStorage(ctx, infrastructureAvailable, ready);
    expect(await runStep("signed-upload-constraints")).toEqual({ passed: true });
  }, 120_000);
});
