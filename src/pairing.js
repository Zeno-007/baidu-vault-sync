import encodeQR from "qr";
import decodeQR from "qr/decode.js";
import { base64url, decode64 } from "./catalog";

const encoder = new TextEncoder();
const prefix = "obsidian://baidu-vault-pair?data=";
const ttl = 10 * 60 * 1000;
const aad = encoder.encode("baidu-vault-sync/pairing/v1");

async function keyFor(code, salt) {
  if (!globalThis.crypto?.subtle)
    throw new Error("此设备不支持安全配对，请手动填写应用信息");
  const normalized = code.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-9]{16}$/.test(normalized))
    throw new Error("请输入 16 位配对密钥");
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(normalized),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function generatePairing(plugin, options = {}) {
  const owner = (await plugin.ensureAccount()).key;
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (b) => alphabet[b % 32],
  )
    .join("")
    .match(/.{4}/g)
    .join("-");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const expires = Date.now() + ttl;
  // 按用户勾选决定是否附带当前百度登录凭证（免网页授权）与端到端加密口令，绝不导出本地路径或历史记录
  const content = {
    owner,
    expires,
    appKey: plugin.appKey,
    appName: plugin.appName,
    secret: plugin.secret,
  };
  let includedSession = false;
  let includedPassphrase = false;
  if (options.includeSession) {
    await plugin.access();
    if (plugin.session?.token) {
      content.session = {
        token: plugin.session.token,
        refresh: plugin.session.refresh || "",
        expires: Number(plugin.session.expires) || Date.now() + 3600 * 1000,
      };
      includedSession = true;
    }
  }
  if (options.includePassphrase) {
    const pass =
      typeof options.passphrase === "string"
        ? options.passphrase.trim()
        : plugin.getSavedPassphrase?.(plugin.binding?.id) || "";
    if (pass) {
      content.passphrase = pass;
      if (plugin.binding?.id && /^[0-9a-f]{32}$/.test(plugin.binding.id)) {
        content.vaultId = plugin.binding.id;
      }
      includedPassphrase = true;
    }
  }
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    await keyFor(code, salt),
    encoder.encode(JSON.stringify(content)),
  );
  const payload = [
    "v1",
    base64url(salt),
    base64url(iv),
    base64url(new Uint8Array(encrypted)),
  ].join(".");
  const link = prefix + payload;
  const qrOptions =
    link.length > 450 ? { scale: 4, ecc: "low" } : { scale: 5, ecc: "medium" };
  return {
    link,
    code,
    expires,
    includedSession,
    includedPassphrase,
    image: encodeQR(link, "data-url", qrOptions),
  };
}

export async function decryptPairing(value, code) {
  const text = value.trim();
  const payload = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  if (
    !/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{32,3600}$/.test(
      payload,
    )
  )
    throw new Error("无效的配对链接");
  const [, salt, iv, cipher] = payload.split(".");
  const key = await keyFor(code, decode64(salt));
  let data;
  try {
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decode64(iv), additionalData: aad },
      key,
      decode64(cipher),
    );
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("配对密钥错误或链接已损坏");
  }
  if (
    !Number.isSafeInteger(data.expires) ||
    data.expires <= Date.now() ||
    data.expires > Date.now() + ttl + 60000
  )
    throw new Error("配对已过期或设备时间不一致，请重新生成");
  if (
    !/^[a-f0-9]{32}$/.test(data.owner) ||
    !/^[\p{L}\p{N} _-]{1,12}$/u.test(data.appName) ||
    ![data.secret, data.appKey].every(
      (v) =>
        typeof v === "string" &&
        v.length > 0 &&
        v.length <= 200 &&
        !/\s/.test(v),
    )
  )
    throw new Error("配对数据无效");
  if (
    data.passphrase !== undefined &&
    (typeof data.passphrase !== "string" ||
      data.passphrase.trim().length < 6 ||
      data.passphrase.trim().length > 256)
  )
    throw new Error("配对数据中的加密口令无效");
  if (data.vaultId !== undefined && !/^[0-9a-f]{32}$/.test(data.vaultId))
    throw new Error("配对数据中的仓库编号无效");
  let session;
  if (data.session !== undefined) {
    if (
      !data.session ||
      typeof data.session !== "object" ||
      typeof data.session.token !== "string" ||
      !data.session.token ||
      data.session.token.length > 1024 ||
      /\s/.test(data.session.token) ||
      (data.session.refresh !== undefined &&
        (typeof data.session.refresh !== "string" ||
          data.session.refresh.length > 1024 ||
          /\s/.test(data.session.refresh))) ||
      !Number.isSafeInteger(data.session.expires) ||
      data.session.expires <= Date.now()
    ) {
      throw new Error("配对数据中的百度登录凭证无效或已过期，请重新生成");
    }
    session = {
      token: data.session.token,
      refresh: data.session.refresh || undefined,
      expires: data.session.expires,
    };
  }
  return {
    appKey: data.appKey,
    appName: data.appName,
    secret: data.secret,
    expectedOwner: data.owner,
    session,
    passphrase: data.passphrase ? data.passphrase.trim() : undefined,
    vaultId: data.vaultId,
  };
}

export async function readQR(file) {
  if (!file || file.size > 16 * 1024 * 1024)
    throw new Error("请选择 16 MiB 以内的二维码图片");
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
    const ratio = Math.min(
      1,
      1600 / Math.max(img.naturalWidth, img.naturalHeight),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * ratio);
    canvas.height = Math.round(img.naturalHeight * ratio);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const link = decodeQR(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (!link.startsWith(prefix)) throw new Error();
    return link;
  } catch {
    throw new Error("未识别到配对二维码，请重拍或粘贴配对链接");
  } finally {
    URL.revokeObjectURL(img.src);
  }
}
