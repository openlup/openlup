// Manual provider qualification. This file is outside Vitest discovery.
import { randomUUID } from "node:crypto";
import { request } from "node:https";
import { env as processEnvironment } from "node:process";
import { parseArgs } from "node:util";
import { connect } from "node:tls";
import { createS3ClientFromEnv } from "@openlup/platform/blob";
import { createGcsBlobStorage, type GcsBlobOptions, type GcsSignedUploadOptions } from "@openlup/platform/blob/gcs";

type Grant = Awaited<ReturnType<ReturnType<typeof createGcsBlobStorage>["signedUploadUrl"]>>;
type Reply = { status: number | null; code?: string };
type Headers = Record<string, string>;

const timeoutMs = 10_000;
const maxResponseBytes = 16_384;
const endpoint = "https://storage.googleapis.com";
const generationHeader = "x-goog-if-generation-match";
const rangeHeader = "x-goog-content-length-range";

class QualificationFailure extends Error {}

function requireOutcome(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new QualificationFailure(detail);
}

function providerCode(body: string): string | undefined {
  return /<Code>([A-Za-z][A-Za-z0-9]{0,63})<\/Code>/.exec(body)?.[1];
}

function put(grant: Grant, body: string, headers: Headers = grant.headers): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(grant.url, {
      method: grant.method,
      headers: { "Content-Length": String(Buffer.byteLength(body)), ...headers },
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => {
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          response.destroy(new Error("Response exceeded the limit"));
        } else {
          chunks.push(chunk);
        }
      });
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode ?? null,
        code: providerCode(Buffer.concat(chunks).toString()),
      }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

// Emit exactly the supplied framing, including an intentionally incomplete body.
function rawPut(grant: Grant, headers: Headers, framedBody: string, interrupted = false): Promise<Reply> {
  const target = new URL(grant.url);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: target.hostname, port: 443, servername: target.hostname });
    socket.allowHalfOpen = true;
    const timer = setTimeout(() => socket.destroy(new Error("Raw PUT timed out")), timeoutMs);
    let response = "";
    let flushed = false;
    function finish(error?: NodeJS.ErrnoException) {
      clearTimeout(timer);
      socket.destroy();
      const status = /^HTTP\/1\.[01] ([1-5]\d\d) [^\r\n]*\r\n/.exec(response)?.[1];
      if (status && response.includes("\r\n\r\n")) {
        resolve({ status: Number(status), code: providerCode(response) });
      } else if (interrupted && flushed && (error === undefined || error.code === "ECONNRESET") && response === "") {
        resolve({ status: null });
      } else {
        reject(error ?? new Error("Missing HTTP response"));
      }
    }
    socket.once("secureConnect", () => {
      const headerLines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
      socket.write(
        `PUT ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n${headerLines}\r\n${framedBody}`,
        (error) => {
          if (error) return;
          flushed = true;
          if (interrupted) socket.end();
        },
      );
    });
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (response.length > maxResponseBytes) socket.destroy(new Error("Raw response exceeded the limit"));
    });
    socket.once("end", () => finish());
    socket.once("error", finish);
  });
}

function omit(headers: Headers, name: string): Headers {
  const remaining = { ...headers };
  delete remaining[name];
  return remaining;
}

function isRefusal(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500;
}

async function qualify() {
  const { values } = parseArgs({
    options: { live: { type: "boolean" }, algorithm: { type: "string" }, size: { type: "string" } },
  });
  const { live, algorithm, size } = values;
  if (!live) {
    console.log("GCS live qualification skipped. Pass --live with --algorithm and --size to opt in.");
    return;
  }
  requireOutcome(algorithm === "AWS4-HMAC-SHA256" || algorithm === "GOOG4-HMAC-SHA256", "Supply a supported --algorithm");
  requireOutcome(size === "range" || size === "exact", "Supply --size range or --size exact");
  const { BLOB_S3_BUCKET: bucket, BLOB_S3_ACCESS_KEY_ID: accessKeyId, BLOB_S3_SECRET_ACCESS_KEY: secretAccessKey } = processEnvironment;
  requireOutcome(bucket && accessKeyId && secretAccessKey, "Supply the disposable private bucket and its process-scoped HMAC pair");

  const credentials = { accessKeyId, secretAccessKey };
  const env = {
    BLOB_S3_ENDPOINT: endpoint,
    BLOB_S3_REGION: "auto",
    BLOB_S3_FORCE_PATH_STYLE: "true",
    BLOB_S3_CHECKSUMS: "when_required",
    BLOB_S3_ACCESS_KEY_ID: accessKeyId,
    BLOB_S3_SECRET_ACCESS_KEY: secretAccessKey,
  };
  const config: GcsBlobOptions = {
    bucket,
    signing: { algorithm, ...credentials },
    verifiedSignedUploadConstraints: new Set(["no_overwrite", size === "range" ? "content_length_range" : "content_length"]),
  };
  const blob = createGcsBlobStorage(createS3ClientFromEnv(env), config);
  const { S3Client, HeadObjectCommand } = await import("@aws-sdk/client-s3");
  const headClient = new S3Client({ endpoint, region: "auto", forcePathStyle: true, credentials, maxAttempts: 1 });
  const prefix = `signed-put-qualification/${randomUUID()}/`;
  const keys = new Set<string>();
  const defaults = { expiresInSeconds: 120, contentType: "application/octet-stream" };
  const constrained: Partial<GcsSignedUploadOptions> = {
    noOverwrite: true, ...(size === "range" ? { maxBytes: 4 } : { contentLengthBytes: 4 }),
  };

  function report(check: string, reply: Reply, invariant?: string) {
    console.log(JSON.stringify({ algorithm, size, check, ...reply, invariant }));
  }

  async function head(name: string) {
    const command = new HeadObjectCommand({ Bucket: bucket, Key: prefix + name });
    let generation: string | undefined;
    command.middlewareStack.add((next) => async (args) => {
      const result = await next(args);
      const response = result.response as { headers?: Headers };
      generation = response.headers?.["x-goog-generation"];
      return result;
    }, { step: "deserialize", priority: "low" });
    try {
      const result = await headClient.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
      return { status: result.$metadata.httpStatusCode, generation, length: result.ContentLength };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
        return { status: 404 };
      }
      throw error;
    }
  }

  async function read(name: string, body: string) {
    const bytes = await blob.read?.(prefix + name);
    requireOutcome(bytes && Buffer.from(bytes).equals(Buffer.from(body)), `${name} readback failed`);
  }

  function mint(name: string, constraint: Partial<GcsSignedUploadOptions> = constrained) {
    const key = prefix + name;
    keys.add(key);
    return blob.signedUploadUrl(key, { ...defaults, ...constraint });
  }

  async function success(name: string, body: string, constraint = constrained) {
    const reply = await put(await mint(name, constraint), body);
    report(name, reply);
    requireOutcome(reply.status === 200, `${name} PUT did not succeed`);
    await read(name, body);
    report(`${name}-readback`, reply, "bytes matched");
  }

  async function refused(name: string, send: (grant: Grant) => Promise<Reply>) {
    const reply = await send(await mint(name));
    report(name, reply);
    const after = await head(name);
    requireOutcome(after.status === 404, `${name} did not leave the key absent`);
    report(`${name}-absence`, { status: 404 }, "authenticated HEAD confirmed absence");
    return reply;
  }

  try {
    await success("overwrite-control", "abcd", {});
    await success("overwrite-control", "efgh", {});

    const nested = "nested/report size 4 %.bin";
    const grant = await mint(nested);
    const initial = await put(grant, "abcd");
    report("create-only", initial);
    requireOutcome(initial.status === 200, "Create-only PUT did not succeed");
    const before = await head(nested);
    requireOutcome(before.status === 200 && /^\d+$/.test(before.generation ?? "") && before.length === 4, "Missing initial generation or size");
    await read(nested, "abcd");
    const duplicate = await put(grant, "efgh");
    report("replay", duplicate);
    const after = await head(nested);
    requireOutcome(after.status === 200 && after.generation === before.generation && after.length === before.length, "Replay changed generation or size");
    await read(nested, "abcd");
    report("replay-readback", duplicate, "generation, size and bytes unchanged");
    requireOutcome(duplicate.status === 412 && duplicate.code === "PreconditionFailed", "Replay did not prove the create-only precondition");

    const race = await mint("race");
    const bodies = ["abcd", "efgh"];
    const results = await Promise.allSettled(bodies.map((body) => put(race, body)));
    const replies = results.map((result) => {
      requireOutcome(result.status === "fulfilled", "Race PUT did not return a response");
      return result.value;
    });
    for (const reply of replies) report("race", reply);
    const winner = replies.findIndex(({ status }) => status === 200);
    requireOutcome(winner >= 0 && replies[1 - winner]?.status === 412 && replies[1 - winner]?.code === "PreconditionFailed", "Race did not produce one winner and one precondition refusal");
    await read("race", bodies[winner]!);
    report("race-readback", replies[winner]!, "winner bytes matched");

    if (size === "range") {
      await success("empty-within-range", "");
      await success("smaller-than-cap", "abc");
      await success("at-cap", "abcd");
      await success("zero-range", "", { ...constrained, maxBytes: 0 });
      const oversized = await refused("cap-plus-one", (target) => put(target, "abcde"));
      requireOutcome(oversized.status === 400 && oversized.code === "EntityTooLarge", "Oversize PUT did not prove the range limit");

      for (const [name, header, replacement] of [
        ["changed-generation", generationHeader, "1"],
        ["missing-generation", generationHeader, undefined],
        ["changed-range", rangeHeader, "0,5"],
        ["missing-range", rangeHeader, undefined],
        ["changed-content-type", "Content-Type", "text/plain"],
      ] as const) {
        const reply = await refused(name, (target) => put(target, "abcd", replacement === undefined
          ? omit(target.headers, header)
          : { ...target.headers, [header]: replacement }));
        requireOutcome(isRefusal(reply.status), `${name} did not receive an endpoint refusal`);
      }
    } else {
      await success("zero-exact", "", { ...constrained, contentLengthBytes: 0 });
      const chunked = { "Transfer-Encoding": "chunked" };
      const framed = "4\r\nabcd\r\n0\r\n\r\n";
      const exactCases: Array<[string, (target: Grant) => Promise<Reply>]> = [
        ["wrong-length", (target) => put(target, "abc", { ...target.headers, "Content-Length": "3" })],
        ["omitted-length", (target) => rawPut(target, { ...omit(target.headers, "Content-Length"), ...chunked }, framed)],
        ["conflicting-framing", (target) => rawPut(target, { ...target.headers, ...chunked }, framed)],
        ["interrupted", (target) => rawPut(target, target.headers, "abc", true)],
      ];
      for (const [name, send] of exactCases) {
        const reply = await refused(name, send);
        requireOutcome(isRefusal(reply.status) || (name === "interrupted" && reply.status === null), `${name} did not receive the required endpoint outcome`);
      }
    }
  } finally {
    headClient.destroy();
    const cleanup = await Promise.allSettled([...keys].map((key) => blob.delete(key)));
    const failures = cleanup.filter(({ status }) => status === "rejected").length;
    if (failures > 0) {
      console.error(JSON.stringify({ algorithm, size, cleanupFailures: failures }));
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log(JSON.stringify({ algorithm, size, qualified: true }));
}

try {
  await qualify();
} catch (error) {
  console.error(error instanceof QualificationFailure ? error.message : "GCS qualification failed during setup, transport or readback");
  process.exitCode = 1;
}
