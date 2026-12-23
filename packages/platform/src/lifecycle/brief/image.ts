export type ImageFacts = { format: "jpeg" | "png" | "webp" | "avif"; width: number; height: number };

/** Segments that may stand before the frame header: tables, restart interval, application data and comments. */
const JPEG_SEGMENTS = new Set([0xc4, 0xcc, 0xdb, 0xdd, 0xfe, ...Array.from({ length: 16 }, (_, index) => 0xe0 + index)]);

function jpegSize(bytes: Buffer): [number, number] | undefined {
  let at = 2;
  while (at + 9 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (!JPEG_SEGMENTS.has(marker)) {
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8;
      return isFrame ? [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)] : undefined;
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
}

function webpSize(bytes: Buffer): [number, number] | undefined {
  const kind = bytes.toString("latin1", 12, 16);
  if (kind === "VP8X") return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (kind === "VP8L" && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return kind === "VP8 " && bytes.readUIntBE(23, 3) === 0x9d012a ? [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff] : undefined;
}

/** The contents of every box called `name` directly inside `bytes`. */
function boxes(bytes: Buffer, name: string): Buffer[] {
  const found: Buffer[] = [];
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8) break;
    if (bytes.toString("latin1", at + 4, at + 8) === name) found.push(bytes.subarray(at + 8, at + size));
    at += size;
  }
  return found;
}

/** The declared picture with the longest side: a file may also hold tiles, an alpha plane or a thumbnail. */
function avifSize(bytes: Buffer): [number, number] | undefined {
  // `meta` and `ispe` start with four bytes of version and flags.
  const properties = boxes(bytes, "meta").flatMap(meta => boxes(meta.subarray(4), "iprp")).flatMap(iprp => boxes(iprp, "ipco"));
  let longest: [number, number] | undefined;
  for (const box of properties.flatMap(ipco => boxes(ipco, "ispe"))) {
    if (box.length < 12) continue;
    const found: [number, number] = [box.readUInt32BE(4), box.readUInt32BE(8)];
    if (Math.min(...found) > 0 && (!longest || Math.max(...found) > Math.max(...longest))) longest = found;
  }
  return longest;
}

/** Recognises an image by its content and reads the size that it declares. The picture is not decoded and the file name is never used. */
export function readImageFacts(bytes: Buffer): ImageFacts | undefined {
  if (bytes.length < 30) return undefined;
  const text = (start: number, end: number) => bytes.toString("latin1", start, end);
  let format: ImageFacts["format"];
  let size: [number, number] | undefined;
  if (text(0, 16) === "\x89PNG\r\n\x1a\n\0\0\0\rIHDR") [format, size] = ["png", [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]];
  else if (bytes.readUIntBE(0, 3) === 0xffd8ff) [format, size] = ["jpeg", jpegSize(bytes)];
  else if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") [format, size] = ["webp", webpSize(bytes)];
  // `avis` is an animated AVIF.
  else if (text(4, 12) === "ftypavif" || text(4, 12) === "ftypavis") [format, size] = ["avif", avifSize(bytes)];
  else return undefined;
  return size && size[0] > 0 && size[1] > 0 ? { format, width: size[0], height: size[1] } : undefined;
}
