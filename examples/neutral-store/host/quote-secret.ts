import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import { isRecord } from '../shared/offer.ts';

const isValidSecret = (v: unknown): v is string => typeof v === 'string' && v.length >= 32 && v.length <= 4096 && v.trim() === v && !/[\p{Cc}\p{Cf}]/u.test(v);

/** Parse and validate a serialized JSON quote acceptance keyring. */
export function parseQuoteAcceptanceKeyring(raw: string): PromotionAcceptanceKeyring {
  if (Buffer.byteLength(raw, 'utf8') > 8192) throw new Error('starter_quote_acceptance_key_invalid');
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'current' && key !== 'previous')
    || !isValidSecret(value.current)
    || (value.previous !== undefined && value.previous !== null && !isValidSecret(value.previous))) {
    throw new Error('starter_quote_acceptance_key_invalid');
  }
  return { current: value.current, ...(typeof value.previous === 'string' ? { previous: value.previous } : {}) };
}

/** Read an env-supplied quote acceptance key or JSON keyring; fail closed on malformed or ambiguous values. */
export function readQuoteAcceptanceKeyringFromEnv(sourceEnv: Readonly<Record<string, string | undefined>>): PromotionAcceptanceKeyring | undefined {
  const key = sourceEnv.OPENLUP_QUOTE_ACCEPTANCE_KEY, ring = sourceEnv.OPENLUP_QUOTE_ACCEPTANCE_KEYRING;
  const hasKey = key !== undefined && key !== '', hasRing = ring !== undefined && ring !== '';
  if (!hasKey && !hasRing) return undefined;
  if (hasKey && hasRing) throw new Error('starter_quote_acceptance_key_invalid');
  if (hasRing) {
    try { return parseQuoteAcceptanceKeyring(ring); }
    catch { throw new Error('starter_quote_acceptance_key_invalid'); }
  }
  if (!isValidSecret(key)) throw new Error('starter_quote_acceptance_key_invalid');
  return { current: key };
}

/** The host receives an existing private keyring file; this function provisions nothing. */
export async function readQuoteAcceptanceKeyring(path: string): Promise<PromotionAcceptanceKeyring> {
  const bytes = await readFile(path);
  if (bytes.length > 8192) throw new Error('starter_quote_acceptance_key_invalid');
  return parseQuoteAcceptanceKeyring(bytes.toString('utf8'));
}

/** Load a persisted keyring file in `dataDir`, creating a `0600` keyring atomically when `createIfMissing` is true. */
export async function resolvePersistedQuoteKeyring(dataDir: string, createIfMissing: boolean): Promise<PromotionAcceptanceKeyring | undefined> {
  const path = resolve(dataDir, 'quote-acceptance-keyring.json');
  const existing = await lstat(path).catch((e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? undefined : Promise.reject(e));
  if (existing) {
    if (!existing.isFile()) throw new Error('starter_quote_acceptance_key_invalid');
    return readQuoteAcceptanceKeyring(path);
  }
  if (!createIfMissing) return undefined;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(JSON.stringify({ current: randomBytes(32).toString('base64url') }) + '\n');
    await handle.sync();
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  finally { await handle?.close(); }
  return readQuoteAcceptanceKeyring(path);
}
