import { md5 } from "js-md5";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const pluginIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ignoredNames = new Set([
  "node_modules",
  "thumbs.db",
  "desktop.ini",
]);
const ignoredExt = /\.(log|tmp|temp|bak|lock|swp|swo|orig)$/i;
const maxAddonFiles = 2000;
const maxAddonBytes = 64 * 1024 * 1024;
const root = "0".repeat(32);

export function toArrayBuffer(bytes) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

export function joinBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function validPluginId(id) {
  return (
    typeof id === "string" &&
    id !== "." &&
    id !== ".." &&
    pluginIdPattern.test(id)
  );
}

export function normalizeExcluded(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,，;；]+/)
      : [];
  return [...new Set(list.map((item) => String(item).trim()).filter(validPluginId))];
}

export function allowedAddonRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.length > 512) {
    return false;
  }
  if (relPath === "data.json" || relPath.includes(".sync-conflict-")) {
    return false;
  }
  const parts = relPath.split("/");
  return parts.every((part) => {
    if (!part) return false;
    if (/^[.]|[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part)) return false;
    if (ignoredNames.has(part.toLowerCase())) return false;
    return true;
  }) && !ignoredExt.test(parts[parts.length - 1]);
}

export function addonLogicalKey(kind, pluginId) {
  return "addon:" + kind + ":" + pluginId;
}

export function addonKeyHash(kind, pluginId) {
  return md5(addonLogicalKey(kind, pluginId));
}

export function configBaseDir(vault) {
  return (vault.configDir || ".obsidian").replace(/\/+$/, "");
}

export function pluginsRootDir(vault) {
  return configBaseDir(vault) + "/plugins";
}

export function communityPluginsPath(vault) {
  return configBaseDir(vault) + "/community-plugins.json";
}

export function normalizeAdapterPath(path) {
  return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

async function safeExists(adapter, path) {
  try {
    return Boolean(await adapter.exists(path));
  } catch {
    return false;
  }
}

async function safeList(adapter, dir) {
  if (!(await safeExists(adapter, dir))) return { files: [], folders: [] };
  try {
    const listed = await adapter.list(dir);
    return {
      files: (listed?.files || []).map(normalizeAdapterPath),
      folders: (listed?.folders || []).map(normalizeAdapterPath),
    };
  } catch {
    return { files: [], folders: [] };
  }
}

export async function ensureAdapterDir(adapter, dir) {
  const normalized = normalizeAdapterPath(dir);
  if (!normalized) return;
  const parts = normalized.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? current + "/" + part : part;
    if (!(await safeExists(adapter, current))) {
      await adapter.mkdir(current);
    }
  }
}

async function walkFiles(adapter, rootDir, relPrefix = "", out = []) {
  const { files, folders } = await safeList(adapter, rootDir);
  const prefixWithSlash = rootDir + "/";
  for (const fullPath of files) {
    if (!fullPath.startsWith(prefixWithSlash)) continue;
    const name = fullPath.slice(prefixWithSlash.length);
    if (!name || name.includes("/")) continue;
    const rel = relPrefix ? relPrefix + "/" + name : name;
    out.push({ rel, fullPath });
  }
  for (const subDir of folders) {
    if (!subDir.startsWith(prefixWithSlash)) continue;
    const name = subDir.slice(prefixWithSlash.length);
    if (!name || name.includes("/")) continue;
    if (name.startsWith(".") || ignoredNames.has(name.toLowerCase())) continue;
    const rel = relPrefix ? relPrefix + "/" + name : name;
    await walkFiles(adapter, subDir, rel, out);
  }
  return out;
}

export async function readCommunityPlugins(vault) {
  const adapter = vault.adapter;
  if (!adapter) return [];
  const filePath = communityPluginsPath(vault);
  if (!(await safeExists(adapter, filePath))) return [];
  try {
    const raw = await adapter.read(filePath);
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item) => typeof item === "string" && item.trim()))];
  } catch {
    return [];
  }
}

export async function writeCommunityPlugins(vault, ids) {
  const adapter = vault.adapter;
  if (!adapter) return;
  await ensureAdapterDir(adapter, configBaseDir(vault));
  const unique = [...new Set(ids.filter((item) => typeof item === "string" && item.trim()))];
  await adapter.write(
    communityPluginsPath(vault),
    JSON.stringify(unique, null, 2) + "\n",
  );
}

export async function readLocalAddon(vault, pluginId) {
  const adapter = vault.adapter;
  if (!adapter || !validPluginId(pluginId)) return null;
  const dir = pluginsRootDir(vault) + "/" + pluginId;
  if (!(await safeExists(adapter, dir))) return { exists: false };

  const manifestPath = dir + "/manifest.json";
  if (!(await safeExists(adapter, manifestPath))) {
    return { exists: true, invalid: true };
  }

  let manifestBytes;
  let manifest;
  try {
    manifestBytes = new Uint8Array(await adapter.readBinary(manifestPath));
    manifest = JSON.parse(decoder.decode(manifestBytes));
  } catch {
    return { exists: true, invalid: true };
  }

  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.id !== pluginId ||
    typeof manifest.version !== "string" ||
    !manifest.version.trim()
  ) {
    return { exists: true, invalid: true };
  }

  const allEntries = await walkFiles(adapter, dir);
  const pkgFiles = [];
  let totalSize = 0;
  let dataBytes = null;

  for (const entry of allEntries) {
    if (entry.rel === "data.json") {
      const bytes = new Uint8Array(await adapter.readBinary(entry.fullPath));
      if (bytes.length > maxAddonBytes) {
        return { exists: true, oversized: true };
      }
      dataBytes = bytes;
      continue;
    }
    if (!allowedAddonRelPath(entry.rel)) continue;
    const bytes =
      entry.rel === "manifest.json"
        ? manifestBytes
        : new Uint8Array(await adapter.readBinary(entry.fullPath));
    totalSize += bytes.length;
    if (pkgFiles.length >= maxAddonFiles || totalSize > maxAddonBytes) {
      return { exists: true, oversized: true };
    }
    pkgFiles.push({
      path: entry.rel,
      size: bytes.length,
      md5: md5(bytes),
      bytes,
    });
  }

  pkgFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!pkgFiles.some((f) => f.path === "manifest.json")) {
    return { exists: true, invalid: true };
  }

  const pkgMeta = {
    version: manifest.version.trim(),
    isDesktopOnly: Boolean(manifest.isDesktopOnly),
    files: pkgFiles.map(({ path, size, md5: hash }) => ({ path, size, md5: hash })),
  };
  const pkgPayload = joinBytes(...pkgFiles.map((f) => f.bytes));
  const pkgHash = md5(joinBytes(encoder.encode(JSON.stringify(pkgMeta) + "\n"), pkgPayload));

  return {
    exists: true,
    invalid: false,
    oversized: false,
    pluginId,
    version: pkgMeta.version,
    isDesktopOnly: pkgMeta.isDesktopOnly,
    pkgMeta,
    pkgFiles,
    pkgPayload,
    pkgHash,
    dataBytes,
    dataHash: dataBytes ? md5(dataBytes) : null,
  };
}

export async function scanLocalAddons(vault, selfId, excludedSet) {
  const adapter = vault.adapter;
  const result = {
    presentDirs: new Set(),
    addons: new Map(),
    skipped: 0,
    enabledSet: new Set(await readCommunityPlugins(vault)),
  };
  if (!adapter) return result;

  const rootDir = pluginsRootDir(vault);
  const { folders } = await safeList(adapter, rootDir);
  const prefix = rootDir + "/";

  for (const folder of folders) {
    if (!folder.startsWith(prefix)) continue;
    const id = folder.slice(prefix.length);
    if (!id || id.includes("/")) continue;
    if (!validPluginId(id)) continue;
    if (id === selfId || excludedSet.has(id)) continue;
    result.presentDirs.add(id);
    const addon = await readLocalAddon(vault, id);
    if (!addon || !addon.exists) continue;
    if (addon.invalid || addon.oversized) {
      result.skipped++;
      continue;
    }
    result.addons.set(id, addon);
  }
  return result;
}

export function packAddon({ kind, pluginId, parent = root, deleted = false, meta = {}, payload = new Uint8Array() }) {
  if (!["pkg", "data", "state"].includes(kind) || !validPluginId(pluginId)) {
    throw new Error("无效的插件版本数据");
  }
  const headerObj = deleted
    ? { v: 1, kind, pluginId, deleted: true }
    : kind === "pkg"
      ? {
          v: 1,
          kind,
          pluginId,
          version: meta.version,
          isDesktopOnly: Boolean(meta.isDesktopOnly),
          files: meta.files,
        }
      : kind === "state"
        ? { v: 1, kind, pluginId, enabled: Boolean(meta.enabled) }
        : { v: 1, kind, pluginId };
  const body = deleted ? new Uint8Array() : payload;
  const bytes = joinBytes(
    encoder.encode(parent + "\n" + JSON.stringify(headerObj) + "\n"),
    body,
  );
  if (bytes.length > maxAddonBytes) {
    throw new Error("插件包体积超过 64 MiB 上限");
  }
  return bytes;
}

export function unpackAddon(bytes, entry, key, selfId, options = {}) {
  if (bytes.length < 35 || bytes[32] !== 10) {
    throw new Error("云端插件版本校验失败");
  }
  const secondNewline = bytes.indexOf(10, 33);
  if (secondNewline < 34) {
    throw new Error("云端插件版本校验失败");
  }
  let parent;
  let meta;
  try {
    parent = decoder.decode(bytes.slice(0, 32));
    meta = JSON.parse(decoder.decode(bytes.slice(33, secondNewline)));
  } catch {
    throw new Error("云端插件版本校验失败");
  }
  const expectedKey = options.expectedKey;
  const keyMatches = expectedKey
    ? expectedKey === key
    : addonKeyHash(meta?.kind, meta?.pluginId) === key;
  if (
    parent !== entry.parent ||
    (!options.skipIdCheck && md5(bytes) !== entry.id) ||
    !meta ||
    meta.v !== 1 ||
    !["pkg", "data", "state"].includes(meta.kind) ||
    !validPluginId(meta.pluginId) ||
    meta.pluginId === selfId ||
    (!options.deferKeyCheck && !keyMatches)
  ) {
    throw new Error("云端插件版本校验失败");
  }
  const payload = bytes.slice(secondNewline + 1);
  if (meta.deleted) {
    if (payload.length !== 0) throw new Error("无效的插件删除标记");
    return {
      kind: meta.kind,
      pluginId: meta.pluginId,
      deleted: true,
      payload: new Uint8Array(),
    };
  }
  if (meta.kind === "state") {
    if (typeof meta.enabled !== "boolean" || payload.length !== 0) {
      throw new Error("云端插件状态校验失败");
    }
    return {
      kind: "state",
      pluginId: meta.pluginId,
      deleted: false,
      enabled: meta.enabled,
      hash: md5(JSON.stringify({ enabled: meta.enabled })),
    };
  }
  if (meta.kind === "data") {
    return {
      kind: "data",
      pluginId: meta.pluginId,
      deleted: false,
      data: payload,
      hash: md5(payload),
    };
  }

  // kind === "pkg" 完整校验每个文件清单、路径安全、MD5 与 manifest.id
  if (
    typeof meta.version !== "string" ||
    !meta.version.trim() ||
    !Array.isArray(meta.files) ||
    !meta.files.length ||
    meta.files.length > maxAddonFiles
  ) {
    throw new Error("云端插件包结构无效");
  }
  const seenPaths = new Set();
  const unpackedFiles = [];
  let offset = 0;
  let manifestChecked = false;
  let previousPath = "";

  for (const item of meta.files) {
    if (
      !item ||
      !allowedAddonRelPath(item.path) ||
      seenPaths.has(item.path) ||
      (previousPath && item.path <= previousPath) ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      !/^[a-f0-9]{32}$/.test(item.md5) ||
      offset + item.size > payload.length
    ) {
      throw new Error("云端插件包文件校验失败");
    }
    const slice = payload.slice(offset, offset + item.size);
    if (md5(slice) !== item.md5) {
      throw new Error("云端插件包内容哈希不一致");
    }
    if (item.path === "manifest.json") {
      let manifest;
      try {
        manifest = JSON.parse(decoder.decode(slice));
      } catch {
        throw new Error("云端插件清单格式错误");
      }
      if (!manifest || manifest.id !== meta.pluginId) {
        throw new Error("云端插件清单编号不匹配");
      }
      manifestChecked = true;
    }
    seenPaths.add(item.path);
    previousPath = item.path;
    unpackedFiles.push({
      path: item.path,
      size: item.size,
      md5: item.md5,
      bytes: slice,
    });
    offset += item.size;
  }

  if (offset !== payload.length || !manifestChecked) {
    throw new Error("云端插件包长度或清单不完整");
  }

  const pkgMeta = {
    version: meta.version.trim(),
    isDesktopOnly: Boolean(meta.isDesktopOnly),
    files: unpackedFiles.map(({ path, size, md5: hash }) => ({
      path,
      size,
      md5: hash,
    })),
  };
  const hash = md5(joinBytes(encoder.encode(JSON.stringify(pkgMeta) + "\n"), payload));

  return {
    kind: "pkg",
    pluginId: meta.pluginId,
    deleted: false,
    version: pkgMeta.version,
    isDesktopOnly: pkgMeta.isDesktopOnly,
    files: unpackedFiles,
    hash,
  };
}

export async function writeAddonPackage(vault, pluginId, unpackedFiles) {
  const adapter = vault.adapter;
  const dir = pluginsRootDir(vault) + "/" + pluginId;
  await ensureAdapterDir(adapter, dir);

  const keep = new Set(unpackedFiles.map((f) => f.path));
  // 先写入新包中的全部运行文件，确保最小切换窗口
  for (const file of unpackedFiles) {
    const fullPath = dir + "/" + file.path;
    const slash = fullPath.lastIndexOf("/");
    if (slash > 0) await ensureAdapterDir(adapter, fullPath.slice(0, slash));
    await adapter.writeBinary(fullPath, toArrayBuffer(file.bytes));
  }

  // 清理旧版本遗留的非白名单保留运行文件，绝不删除 data.json、隐藏文件和冲突副本
  const existing = await walkFiles(adapter, dir);
  for (const entry of existing) {
    if (!allowedAddonRelPath(entry.rel)) continue;
    if (!keep.has(entry.rel)) {
      await adapter.remove(entry.fullPath);
    }
  }
}

export async function writeAddonData(vault, pluginId, bytes) {
  const adapter = vault.adapter;
  const dir = pluginsRootDir(vault) + "/" + pluginId;
  await ensureAdapterDir(adapter, dir);
  await adapter.writeBinary(dir + "/data.json", toArrayBuffer(bytes));
}

export async function writeAddonDataConflict(vault, pluginId, verId, bytes) {
  const adapter = vault.adapter;
  const dir = pluginsRootDir(vault) + "/" + pluginId;
  await ensureAdapterDir(adapter, dir);
  const target = dir + "/data.sync-conflict-" + verId.slice(0, 12) + ".json";
  if (await safeExists(adapter, target)) {
    const current = new Uint8Array(await adapter.readBinary(target));
    if (md5(current) === md5(bytes)) return false;
    throw new Error("插件设置冲突副本已编辑，请先改名：" + pluginId);
  }
  await adapter.writeBinary(target, toArrayBuffer(bytes));
  return true;
}

async function copyTreeToTrash(adapter, srcDir, dstDir) {
  await ensureAdapterDir(adapter, dstDir);
  const { files, folders } = await safeList(adapter, srcDir);
  const prefix = srcDir + "/";
  for (const filePath of files) {
    if (!filePath.startsWith(prefix)) continue;
    const name = filePath.slice(prefix.length);
    if (!name || name.includes("/")) continue;
    const bytes = new Uint8Array(await adapter.readBinary(filePath));
    await adapter.writeBinary(dstDir + "/" + name, toArrayBuffer(bytes));
  }
  for (const folderPath of folders) {
    if (!folderPath.startsWith(prefix)) continue;
    const name = folderPath.slice(prefix.length);
    if (!name || name.includes("/")) continue;
    await copyTreeToTrash(adapter, folderPath, dstDir + "/" + name);
  }
}

async function removeTree(adapter, dir) {
  if (!(await safeExists(adapter, dir))) return;
  const { files, folders } = await safeList(adapter, dir);
  for (const filePath of files) {
    await adapter.remove(filePath);
  }
  for (const folderPath of folders) {
    await removeTree(adapter, folderPath);
  }
  if (typeof adapter.rmdir === "function") {
    await adapter.rmdir(dir, true);
  }
}

export async function trashAddonDir(vault, pluginId) {
  const adapter = vault.adapter;
  const dir = pluginsRootDir(vault) + "/" + pluginId;
  if (!(await safeExists(adapter, dir))) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backupDir = ".trash/baidu-vault-sync-plugins/" + pluginId + "-" + stamp;
  let suffix = 1;
  while (await safeExists(adapter, backupDir)) {
    backupDir =
      ".trash/baidu-vault-sync-plugins/" + pluginId + "-" + stamp + "-" + suffix++;
  }
  await copyTreeToTrash(adapter, dir, backupDir);
  await removeTree(adapter, dir);
  return backupDir;
}

export async function trashAddonDataFile(vault, pluginId) {
  const adapter = vault.adapter;
  const filePath = pluginsRootDir(vault) + "/" + pluginId + "/data.json";
  if (!(await safeExists(adapter, filePath))) return null;
  const bytes = new Uint8Array(await adapter.readBinary(filePath));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = ".trash/baidu-vault-sync-plugins";
  await ensureAdapterDir(adapter, backupDir);
  let backupPath = backupDir + "/" + pluginId + "-data-" + stamp + ".json";
  let suffix = 1;
  while (await safeExists(adapter, backupPath)) {
    backupPath =
      backupDir + "/" + pluginId + "-data-" + stamp + "-" + suffix++ + ".json";
  }
  await adapter.writeBinary(backupPath, toArrayBuffer(bytes));
  await adapter.remove(filePath);
  return backupPath;
}
