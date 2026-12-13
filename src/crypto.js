import { md5 } from "js-md5";
import { base64url, decode64 } from "./catalog";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const magic = encoder.encode("BVE1");
const flagCompressed = 1;
const defaultIterations = 310000;
const minIterations = 100000;
const maxIterations = 2000000;
const maxPayloadBytes = 64 * 1024 * 1024;
const maxUncompressedBytes = 65 * 1024 * 1024;

// 已内置高压缩率的二进制格式跳过再次压缩，避免无谓 CPU 开销
const incompressibleExt =
  /\.(png|jpg|jpeg|gif|webp|avif|heic|mp3|m4a|ogg|opus|mp4|mov|webm|flac|pdf|docx|xlsx|pptx|zip|gz|7z|rar|woff2)$/i;

function joinBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function toHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function ensureWebCrypto() {
  if (!globalThis.crypto?.subtle) {
    throw new Error("当前设备不支持 Web Crypto，无法使用端到端加密");
  }
}

export function normalizePassphrase(value) {
  return String(value || "").trim();
}

export function validatePassphrase(value) {
  const text = normalizePassphrase(value);
  if (text.length < 6 || text.length > 256) {
    throw new Error("加密口令长度请设为 6 至 256 个字符");
  }
  return text;
}

export function generatePassphrase() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const raw = Array.from(
    crypto.getRandomValues(new Uint8Array(24)),
    (b) => alphabet[b % 32],
  ).join("");
  return raw.match(/.{4}/g).join("-");
}

export function shouldCompress(hint, bytes) {
  if (!bytes || bytes.length < 128) return false;
  if (typeof CompressionStream !== "function") return false;
  if (typeof hint === "string" && incompressibleExt.test(hint)) return false;
  return true;
}

async function readStreamWithLimit(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
    total += chunk.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("云端数据解压后体积超出安全上限");
    }
    chunks.push(chunk);
  }
  return joinBytes(...chunks);
}

export async function compressBytes(bytes) {
  if (typeof CompressionStream !== "function") return null;
  const stream = new CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reading = readStreamWithLimit(stream.readable, bytes.length + 1024 * 1024);
  try {
    await writer.write(bytes);
    await writer.close();
  } catch {
    await reading.catch(() => {});
    return null;
  }
  return reading;
}

export async function decompressBytes(bytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("当前设备不支持解压已压缩的加密数据");
  }
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reading = readStreamWithLimit(stream.readable, maxUncompressedBytes);
  try {
    await writer.write(bytes);
    await writer.close();
  } catch {
    await reading.catch(() => {});
    throw new Error("云端加密数据解压失败");
  }
  return reading;
}

async function deriveSubKeys(passphrase, salt, iterations) {
  ensureWebCrypto();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const masterBits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    256,
  );
  const hkdfKey = await crypto.subtle.importKey(
    "raw",
    masterBits,
    "HKDF",
    false,
    ["deriveKey"],
  );
  const emptySalt = new Uint8Array(0);
  const [encKey, keyMacKey, verifyKey] = await Promise.all([
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: emptySalt,
        info: encoder.encode("baidu-vault-sync/e2ee/v1/enc"),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: emptySalt,
        info: encoder.encode("baidu-vault-sync/e2ee/v1/key"),
      },
      hkdfKey,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    ),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: emptySalt,
        info: encoder.encode("baidu-vault-sync/e2ee/v1/verify"),
      },
      hkdfKey,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    ),
  ]);
  return { encKey, keyMacKey, verifyKey };
}

function verifyPayload(vaultId) {
  return encoder.encode("bvs-e2ee-verify:v1:" + vaultId);
}

function buildAad(vaultId, kind, key, parent) {
  return encoder.encode("bve1:" + vaultId + ":" + kind + ":" + key + ":" + parent);
}

export class VaultCrypto {
  constructor(vaultId, meta, keys, passphraseHash) {
    this.vaultId = vaultId;
    this.meta = meta;
    this.encKey = keys.encKey;
    this.keyMacKey = keys.keyMacKey;
    this.passphraseHash = passphraseHash;
    this.keyCache = new Map();
  }

  async keyFor(logicalName) {
    const cached = this.keyCache.get(logicalName);
    if (cached) return cached;
    const sig = await crypto.subtle.sign(
      "HMAC",
      this.keyMacKey,
      encoder.encode(logicalName),
    );
    const id = toHex(new Uint8Array(sig).subarray(0, 16));
    this.keyCache.set(logicalName, id);
    return id;
  }

  async seal({ kind, key, parent, plaintext, compressHint = "" }) {
    let body = plaintext;
    let flags = 0;
    if (shouldCompress(compressHint, plaintext)) {
      const compressed = await compressBytes(plaintext);
      if (compressed && compressed.length < plaintext.length * 0.92) {
        body = compressed;
        flags |= flagCompressed;
      }
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = buildAad(this.vaultId, kind, key, parent);
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      this.encKey,
      body,
    );
    const wrapped = joinBytes(
      magic,
      new Uint8Array([flags]),
      iv,
      new Uint8Array(cipherBuf),
    );
    if (wrapped.length > maxPayloadBytes) {
      throw new Error("加密后的文件超过 64 MiB 上限");
    }
    return wrapped;
  }

  async open({ kind, key, parent, expectedId, bytes }) {
    if (expectedId && md5(bytes) !== expectedId) {
      throw new Error("云端加密文件完整性校验失败");
    }
    if (
      bytes.length < 33 ||
      bytes[0] !== magic[0] ||
      bytes[1] !== magic[1] ||
      bytes[2] !== magic[2] ||
      bytes[3] !== magic[3]
    ) {
      throw new Error("云端加密文件格式异常");
    }
    const flags = bytes[4];
    if (flags & ~flagCompressed) {
      throw new Error("不支持的云端加密格式版本，请升级插件");
    }
    const iv = bytes.subarray(5, 17);
    const cipher = bytes.subarray(17);
    const aad = buildAad(this.vaultId, kind, key, parent);
    let plainBuf;
    try {
      plainBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        this.encKey,
        cipher,
      );
    } catch {
      throw new Error("云端密文解密或防篡改校验失败");
    }
    const plain = new Uint8Array(plainBuf);
    return flags & flagCompressed ? decompressBytes(plain) : plain;
  }
}

export async function createEncMeta(vaultId, rawPassphrase) {
  if (!/^[0-9a-f]{32}$/.test(vaultId)) throw new Error("无效的云端仓库编号");
  const passphrase = validatePassphrase(rawPassphrase);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveSubKeys(passphrase, salt, defaultIterations);
  const verifierSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", keys.verifyKey, verifyPayload(vaultId)),
  );
  const meta = {
    v: 1,
    id: vaultId,
    kdf: "PBKDF2-SHA256",
    iterations: defaultIterations,
    salt: base64url(salt),
    verifier: base64url(verifierSig),
  };
  const bytes = encoder.encode(JSON.stringify(meta));
  const cryptoCtx = new VaultCrypto(
    vaultId,
    meta,
    keys,
    md5(meta.salt + ":" + passphrase),
  );
  return { meta, bytes, crypto: cryptoCtx };
}

export function parseEncMeta(bytes, expectedVaultId) {
  let meta;
  try {
    meta = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error("云端加密配置损坏");
  }
  if (
    !meta ||
    meta.v !== 1 ||
    meta.id !== expectedVaultId ||
    meta.kdf !== "PBKDF2-SHA256" ||
    !Number.isSafeInteger(meta.iterations) ||
    meta.iterations < minIterations ||
    meta.iterations > maxIterations ||
    typeof meta.salt !== "string" ||
    typeof meta.verifier !== "string"
  ) {
    throw new Error("不支持的云端加密配置格式");
  }
  let salt;
  let verifier;
  try {
    salt = decode64(meta.salt);
    verifier = decode64(meta.verifier);
  } catch {
    throw new Error("云端加密配置编码异常");
  }
  if (salt.length !== 16 || verifier.length !== 32) {
    throw new Error("云端加密配置参数异常");
  }
  return { meta, salt, verifier };
}

export async function unlockEncMeta(vaultId, bytes, rawPassphrase) {
  const passphrase = normalizePassphrase(rawPassphrase);
  if (!passphrase) {
    throw new Error("此云端仓库已开启端到端加密，请先输入加密口令");
  }
  const { meta, salt, verifier } = parseEncMeta(bytes, vaultId);
  const keys = await deriveSubKeys(passphrase, salt, meta.iterations);
  const actual = new Uint8Array(
    await crypto.subtle.sign("HMAC", keys.verifyKey, verifyPayload(vaultId)),
  );
  if (!constantTimeEqual(actual, verifier)) {
    throw new Error("端到端加密口令错误，请检查后重试");
  }
  return new VaultCrypto(
    vaultId,
    meta,
    keys,
    md5(meta.salt + ":" + passphrase),
  );
}
