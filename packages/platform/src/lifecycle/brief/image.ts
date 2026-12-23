export type ImageFacts = { format: "jpeg" | "png" | "webp" | "avif"; width: number; height: number };

function jpegSize(bytes: Buffer): [number, number] | undefined {
  let at = 2;
  while (at + 9 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    // Start-of-frame markers, without the Huffman, arithmetic and extension tables between them.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
}

function webpSize(bytes: Buffer): [number, number] | undefined {
  const kind = bytes.toString("latin1", 12, 16);
  if (kind === "VP8X") return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (kind === "VP8L") {
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return kind === "VP8 " ? [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff] : undefined;
}

/** The declared picture with the longest side: a file may also hold tiles, an alpha plane or a thumbnail. */
function avifSize(bytes: Buffer): [number, number] | undefined {
  let at = 0;
  while (at + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(at);
    if (size < 8) return undefined;
    if (bytes.toString("latin1", at + 4, at + 8) === "meta") {
      const meta = bytes.subarray(at, at + size);
      let longest: [number, number] | undefined;
      for (let box = meta.indexOf("ispe"); box !== -1 && box + 16 <= meta.length; box = meta.indexOf("ispe", box + 4)) {
        const found: [number, number] = [meta.readUInt32BE(box + 8), meta.readUInt32BE(box + 12)];
        if (!longest || Math.max(...found) > Math.max(...longest)) longest = found;
      }
      return longest;
    }
    at += size;
  }
  return undefined;
}

/** Recognises an image by its content. The file name is never used. */
export function readImageFacts(bytes: Buffer): ImageFacts | undefined {
  if (bytes.length < 30) return undefined;
  const text = (start: number, end: number) => bytes.toString("latin1", start, end);
  let format: ImageFacts["format"];
  let size: [number, number] | undefined;
  if (bytes.readUInt32BE(0) === 0x89504e47 && text(12, 16) === "IHDR") [format, size] = ["png", [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]];
  else if (bytes.readUIntBE(0, 3) === 0xffd8ff) [format, size] = ["jpeg", jpegSize(bytes)];
  else if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") [format, size] = ["webp", webpSize(bytes)];
  else if (text(4, 12) === "ftypavif") [format, size] = ["avif", avifSize(bytes)];
  else return undefined;
  return size && size[0] > 0 && size[1] > 0 ? { format, width: size[0], height: size[1] } : undefined;
}
