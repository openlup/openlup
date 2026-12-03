// Shared expiry bounds for signed blob URLs (1 second to 7 days, matching SigV4 limits).

const MIN_SIGNED_URL_EXPIRY_SECONDS = 1;
const MAX_SIGNED_URL_EXPIRY_SECONDS = 604_800;

export function assertSignedUrlExpiry(expiresInSeconds: number): number {
  if (
    !Number.isInteger(expiresInSeconds)
    || expiresInSeconds < MIN_SIGNED_URL_EXPIRY_SECONDS
    || expiresInSeconds > MAX_SIGNED_URL_EXPIRY_SECONDS
  ) {
    throw new Error("blob_signed_url_expiry_invalid");
  }
  return expiresInSeconds;
}
