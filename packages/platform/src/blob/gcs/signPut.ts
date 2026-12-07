import { createHash, createHmac } from "node:crypto";

export function signPut(
  canonicalRequest: string,
  algorithm: string,
  timestamp: string,
  scope: readonly string[],
  keyPrefix: string,
  secretAccessKey: string,
): string {
  const requestHash = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = [algorithm, timestamp, scope.join("/"), requestHash].join("\n");

  let signingKey = Buffer.from(keyPrefix + secretAccessKey, "utf8");
  for (const component of scope) {
    signingKey = createHmac("sha256", signingKey).update(component).digest();
  }
  return createHmac("sha256", signingKey).update(stringToSign).digest("hex");
}
