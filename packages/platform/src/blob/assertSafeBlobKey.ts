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
