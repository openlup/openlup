import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import { isRecord } from '../shared/offer.ts';

const invalidKey = () => new Error('starter_quote_acceptance_key_invalid');
const isValidSecret = (v: unknown): v is string => typeof v === 'string' && v.length >= 32 && v.length <= 4096 && v.trim() === v && !/[\p{Cc}\p{Cf}]/u.test(v);

function validateKeyring(value: unknown): PromotionAcceptanceKeyring {
  if (!isRecord(value) || Object.keys(value).some(k => k !== 'current' && k !== 'previous') || !isValidSecret(value.current)
    || (value.previous !== undefined && value.previous !== null && !isValidSecret(value.previous))) throw invalidKey();
  return { current: value.current, ...(typeof value.previous === 'string' ? { previous: value.previous } : {}) };
}

/** Parse and validate a serialized JSON quote acceptance keyring; fail closed on malformed JSON. */
export function parseQuoteAcceptanceKeyring(raw: string): PromotionAcceptanceKeyring {
  if (Buffer.byteLength(raw, 'utf8') > 8192) throw invalidKey();
  try { return validateKeyring(JSON.parse(raw)); } catch { throw invalidKey(); }
}

/** Read an env-supplied quote acceptance key or JSON keyring; fail closed on malformed or ambiguous values. */
export function readQuoteAcceptanceKeyringFromEnv(sourceEnv: Readonly<Record<string, string | undefined>>): PromotionAcceptanceKeyring | undefined {
  const key = sourceEnv.OPENLUP_QUOTE_ACCEPTANCE_KEY, ring = sourceEnv.OPENLUP_QUOTE_ACCEPTANCE_KEYRING;
  if (!key && !ring) return undefined;
  if (key && ring) throw invalidKey();
  if (ring) return parseQuoteAcceptanceKeyring(ring);
  if (!isValidSecret(key)) throw invalidKey();
  return { current: key };
}

/** The host receives an existing private keyring file; this function provisions nothing. */
export async function readQuoteAcceptanceKeyring(path: string): Promise<PromotionAcceptanceKeyring> {
  const bytes = await readFile(path);
  if (bytes.length > 8192) throw invalidKey();
  return validateKeyring(JSON.parse(bytes.toString('utf8')));
}

async function readNoFollowKeyring(path: string): Promise<PromotionAcceptanceKeyring> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { throw (error as NodeJS.ErrnoException).code === 'ELOOP' ? invalidKey() : error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 8192) throw invalidKey();
    return parseQuoteAcceptanceKeyring((await handle.readFile()).toString('utf8'));
  } finally { await handle.close(); }
}

/** Load a persisted keyring file in `dataDir`, publishing a `0600` keyring atomically via temp+link when `createIfMissing` is true. */
export async function resolvePersistedQuoteKeyring(dataDir: string, createIfMissing: boolean): Promise<PromotionAcceptanceKeyring | undefined> {
  const path = resolve(dataDir, 'quote-acceptance-keyring.json');
  try { return await readNoFollowKeyring(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { if (!createIfMissing) return undefined; } else throw error; }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmp = resolve(dataDir, `.quote-acceptance-keyring.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(JSON.stringify({ current: randomBytes(32).toString('base64url') }) + '\n');
    await handle.sync();
    await handle.close(); handle = undefined;
    try { await link(tmp, path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { await handle?.close().catch(() => {}); await unlink(tmp).catch(() => {}); }
  return readNoFollowKeyring(path);
}
