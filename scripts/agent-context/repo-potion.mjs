import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { endianness } from "node:os";
import { join } from "node:path";

// MinishLab Potion base 8M, MIT. See the pinned model card for attribution.
const revision = "bf8b056651a2c21b8d2565580b8569da283cab23";
export const potionUrl = `https://huggingface.co/minishlab/potion-base-8M/resolve/${revision}/`;
export const potionDimension = 256;
export const potionAssets = {
  "model.safetensors": { bytes: 30236760, sha256: "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2" },
  "tokenizer.json": { bytes: 683666, sha256: "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50" },
};
export const potionIdentity = `minishlab/potion-base-8M@${revision}/bert-wordpiece-mean-normalize-v1`;
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function verifyPotionAsset(name, bytes) {
  const expected = potionAssets[name];
  if (bytes.length !== expected.bytes || digest(bytes) !== expected.sha256) {
    throw new Error(`Invalid Potion asset ${name}: pinned size or SHA-256 did not match`);
  }
  return bytes;
}

export function potionAsset(directory, name) {
  const path = join(directory, name);
  if (!statSync(path).isFile() || statSync(path).size !== potionAssets[name].bytes) {
    throw new Error(`Invalid Potion asset ${name}: expected an ordinary file of the pinned size`);
  }
  return verifyPotionAsset(name, readFileSync(path));
}

// A fixed implementation of the pinned BertNormalizer, BertPreTokenizer and
// WordPiece model. Match added special tokens before normalizing the remainder.
const special = /(\[(?:PAD|UNK|CLS|SEP|MASK)\])/gu;
const specialWord = /^\[(?:PAD|UNK|CLS|SEP|MASK)\]$/u;
const chinese = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}\u{2a700}-\u{2b73f}\u{2b740}-\u{2b81f}\u{2b820}-\u{2ceaf}\u{2f800}-\u{2fa1f}]/gu;
const punctuation = /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e\p{P}]/gu;

export function createPotionTokenizer(vocabulary) {
  const unknown = vocabulary["[UNK]"];
  function wordPieces(word) {
    const direct = vocabulary[word];
    if (Number.isInteger(direct)) return [direct];
    const characters = Array.from(word);
    if (characters.length > 100) return [unknown];
    const pieces = [];
    for (let start = 0; start < characters.length;) {
      let end = characters.length;
      let id;
      for (; end > start; end--) {
        id = vocabulary[(start ? "##" : "") + characters.slice(start, end).join("")];
        if (Number.isInteger(id)) break;
      }
      if (end === start) return [unknown];
      pieces.push(id);
      start = end;
    }
    return pieces;
  }
  return text => {
    const ids = [];
    for (const part of text.split(special)) {
      if (specialWord.test(part)) {
        const id = vocabulary[part];
        if (id !== unknown) ids.push(id);
        continue;
      }
      const words = part.replace(/[\t\r\n]/gu, " ").replace(/[\p{Cc}\p{Cf}\ufffd]/gu, "")
        .replace(chinese, " $& ").normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase()
        .replace(punctuation, " $& ").split(/\p{White_Space}+/u);
      for (const word of words) {
        if (!word) continue;
        for (const id of wordPieces(word)) if (id !== unknown) ids.push(id);
      }
    }
    return ids;
  };
}

export function floatsFromLittleEndian(bytes) {
  if (bytes.byteOffset % Float32Array.BYTES_PER_ELEMENT !== 0 || bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new Error("Unaligned float vector data");
  }
  const aligned = endianness() === "LE" ? bytes : Buffer.from(bytes).swap32();
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / Float32Array.BYTES_PER_ELEMENT);
}

export function loadPotion(directory) {
  const { model: { vocab } } = JSON.parse(potionAsset(directory, "tokenizer.json"));
  const file = potionAsset(directory, "model.safetensors");
  const payload = 8 + Number(file.readBigUInt64LE());
  const { embeddings } = JSON.parse(file.subarray(8, payload));
  if (embeddings.dtype !== "F32" || embeddings.shape[0] !== Object.keys(vocab).length ||
      embeddings.shape[1] !== potionDimension || embeddings.data_offsets[0] !== 0 ||
      embeddings.data_offsets[1] !== file.length - payload) throw new Error("Incompatible Potion embedding table");
  const weights = floatsFromLittleEndian(file.subarray(payload));
  const tokenize = createPotionTokenizer(vocab);
  function embed(text) {
    const ids = tokenize(text);
    const sum = new Float64Array(potionDimension);
    for (const id of ids) {
      const row = id * potionDimension;
      for (let dimension = 0; dimension < potionDimension; dimension++) sum[dimension] += weights[row + dimension];
    }
    const magnitude = Math.sqrt(sum.reduce((squares, value) => squares + value * value, 0));
    return magnitude ? Float32Array.from(sum, value => value / magnitude) : null;
  }
  return { tokenize, embed };
}
