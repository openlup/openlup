import { inflateRawSync } from 'node:zlib';

const MAX_ARTIFACT_BYTES = 16 * 1024;
export class ReuseEvidenceError extends Error {
  constructor(message, retryable) {
    super(message);
    this.retryable = retryable;
  }
}

export const shortStatus = value => (typeof value === 'string' && value.length > 0 ? value.slice(0, 32) : 'missing');

export function extractSingleZipEntry(zipBuffer, expectedName, maxUncompressedBytes = MAX_ARTIFACT_BYTES) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22 || zipBuffer.length > maxUncompressedBytes * 2) {
    throw new ReuseEvidenceError('invalid artifact zip buffer', false);
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end.
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let offset = zipBuffer.length - 22; offset >= minOffset; offset -= 1) {
    if (zipBuffer.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new ReuseEvidenceError('artifact zip EOCD not found', false);
  const diskEntries = zipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (diskEntries !== 1 || totalEntries !== 1) throw new ReuseEvidenceError('artifact zip must contain exactly one entry', false);
  if (cdOffset + cdSize > eocdOffset || cdSize < 46) throw new ReuseEvidenceError('artifact zip central directory out of bounds', false);
  if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) throw new ReuseEvidenceError('artifact zip central directory signature invalid', false);
  const compressionMethod = zipBuffer.readUInt16LE(cdOffset + 10);
  const compressedSize = zipBuffer.readUInt32LE(cdOffset + 20);
  const uncompressedSize = zipBuffer.readUInt32LE(cdOffset + 24);
  const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
  const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);
  if (cdOffset + 46 + nameLen > eocdOffset) throw new ReuseEvidenceError('artifact zip filename out of bounds', false);
  const entryName = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
  if (entryName !== expectedName) throw new ReuseEvidenceError(`unexpected artifact entry ${shortStatus(entryName)}`, false);
  if (compressedSize > maxUncompressedBytes || uncompressedSize > maxUncompressedBytes) {
    throw new ReuseEvidenceError('artifact entry exceeds size limit', false);
  }
  if (localHeaderOffset + 30 > cdOffset || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
    throw new ReuseEvidenceError('artifact zip local header invalid', false);
  }
  const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
  const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > cdOffset) throw new ReuseEvidenceError('artifact zip data out of bounds', false);
  const compressed = zipBuffer.subarray(dataStart, dataEnd);
  let output;
  if (compressionMethod === 0) {
    output = compressed;
  } else if (compressionMethod === 8) {
    try {
      output = inflateRawSync(compressed, { maxOutputLength: maxUncompressedBytes });
    } catch {
      throw new ReuseEvidenceError('artifact zip inflate failed', false);
    }
  } else {
    throw new ReuseEvidenceError(`unsupported artifact zip compression ${compressionMethod}`, false);
  }
  if (output.length !== uncompressedSize) throw new ReuseEvidenceError('artifact zip uncompressed size mismatch', false);
  return output.toString('utf8');
}
