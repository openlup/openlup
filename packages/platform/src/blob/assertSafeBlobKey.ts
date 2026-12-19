// Shared key validation for BlobStoragePort adapters.
//
// Rejects empty keys, leading or trailing slashes, empty/dot/parent-directory
// path segments, backslashes, query/fragment delimiters, and ASCII control
// characters (including NUL).

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertSafeBlobKey(key: string, errorCode = "blob_key_invalid"): string {
  if (
    typeof key !== "string"
    || key.length === 0
    || key.startsWith("/")
    || key.endsWith("/")
    || key.includes("\\")
    || key.includes("?")
    || key.includes("#")
    || hasAsciiControlChar(key)
  ) {
    throw new Error(`${errorCode}:${key}`);
  }
  const segments = key.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`${errorCode}:${key}`);
  }
  return key;
}

export function assertSafeBlobPrefix(prefix: string | undefined, errorCode = "blob_prefix_invalid"): string | undefined {
  if (prefix === undefined || prefix === "") return prefix;
  if (prefix.endsWith("/") && prefix.length > 1) {
    assertSafeBlobKey(prefix.slice(0, -1), errorCode);
    return prefix;
  }
  assertSafeBlobKey(prefix, errorCode);
  return prefix;
}

export function assertSafeBlobContentType(contentType: string, errorCode = "blob_content_type_invalid"): string {
  if (typeof contentType !== "string" || contentType.trim().length === 0 || hasAsciiControlChar(contentType)) {
    throw new Error(`${errorCode}:${String(contentType)}`);
  }
  return contentType;
}
