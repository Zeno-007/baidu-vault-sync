import { Plugin, requestUrl, Notice } from "obsidian";
import { md5 } from "js-md5";
import { NetdiskSettingsTab, ReceivePairing } from "./settings";
import { ConflictMergeModal } from "./conflict-view";
import {
  addToCatalog,
  encControlName,
  identity,
  legacyId,
  markerFile,
  mergeEdgeName,
  newVaultId,
  vaultName,
} from "./catalog";
import { managedVaults, manageVault } from "./management";
import { decryptPairing, generatePairing } from "./pairing";
import { reconcileAddons } from "./addons";
import { normalizeExcluded, toArrayBuffer } from "./addon-files";
import {
  createEncMeta,
  normalizePassphrase,
  unlockEncMeta,
  validatePassphrase,
} from "./crypto";
import { AdaptivePool, chunkArray } from "./transfer";
import {
  applyEditorPatches,
  findCommonAncestor,
  threeWayMergeText,
} from "./merge";

const oauth = "https://openapi.baidu.com/oauth/2.0";
const xpan = "https://pan.baidu.com/rest/2.0/xpan/file";
const headers = { "User-Agent": "pan.baidu.com" };
function endpoint(base, params) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value);
  return url.toString();
}

function trustedUrl(address) {
  const url = new URL(address);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !/(^|\.)(baidu\.com|baidupcs\.com)$/.test(url.hostname)
  ) {
    throw new Error("百度返回的网址不在预期范围内");
  }
  return url;
}

async function send(stage, url, options = {}) {
  try {
    return await requestUrl({
      url,
      throw: false,
      ...options,
      headers: { ...headers, ...options.headers },
    });
  } catch {
    throw new Error(stage + "：网络请求失败");
  }
}

async function json(stage, url, options) {
  const response = await send(stage, url, options);
  let result;
  try {
    result = JSON.parse(response.text);
  } catch {
    throw new Error(stage + "：返回格式异常，HTTP " + response.status);
  }
  const code =
    result.error ||
    result.errno ||
    result.error_code ||
    result.data?.error_code;
  if (response.status !== 200 || code) {
    const safeCode = /^[a-z0-9_-]{1,50}$/i.test(String(code))
      ? code
      : response.status;
    throw new Error(stage + "：百度返回 " + safeCode);
  }
  return { result, raw: response.text };
}

function postForm(fields) {
  return {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams(fields).toString(),
  };
}

const encode = (text) => new TextEncoder().encode(text);
const chunkSize = 4 * 1024 * 1024;
const limit = 64 * 1024 * 1024;
const root = "0".repeat(32);
function join(...parts) {
  const bytes = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
function allowed(path) {
  return (
    /\.(md|png|jpg|jpeg|gif|webp|bmp|pdf|canvas|avif|heic|mp3|m4a|wav|ogg|webm|mp4|mov|flac|opus|txt|base|docx|xlsx|pptx)$/i.test(
      path,
    ) &&
    !path.includes(".sync-conflict-") &&
    path
      .split("/")
      .every((part) => part && !/^[.]|[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part))
  );
}
function isMergeableTextPath(path) {
  return /\.(md|txt|base)$/i.test(path);
}
function findPendingMarkdownView(workspace, file, bytes) {
  if (file.extension.toLowerCase() !== "md") return null;
  const leaves = workspace.getLeavesOfType?.("markdown") || [];
  for (const { view } of leaves) {
    if (
      view.file?.path !== file.path ||
      !view.editor ||
      view.getMode?.() === "preview"
    )
      continue;
    const disk = new TextDecoder().decode(bytes).replace(/\r\n/g, "\n");
    if (view.editor.getValue().replace(/\r\n/g, "\n") !== disk) return view;
  }
  return null;
}
function editorHasPendingText(workspace, file, bytes) {
  return Boolean(findPendingMarkdownView(workspace, file, bytes));
}
function packet(path, parent, bytes) {
  return join(encode(parent + "\n" + path + "\n"), bytes);
}
function unpack(bytes, entry, key, options = {}) {
  const end = bytes.indexOf(10, 33);
  const decode = (data) =>
    new TextDecoder("utf-8", { fatal: true }).decode(data);
  const deleted = bytes[33] === 0;
  const path = decode(bytes.slice(deleted ? 34 : 33, end));
  if (deleted && bytes.length !== end + 1) throw new Error("无效的删除标记");
  if (
    end < 34 ||
    bytes[32] !== 10 ||
    decode(bytes.slice(0, 32)) !== entry.parent ||
    (!options.skipIdCheck && md5(bytes) !== entry.id) ||
    (!options.deferKeyCheck && md5(path) !== key) ||
    !allowed(path)
  ) {
    throw new Error("云端版本校验失败");
  }
  return { path, deleted, data: bytes.slice(end + 1) };
}
function orderNoteHeads(versions, keyMergeEdges) {
  const parents = new Set([...versions.values()].map((v) => v.parent));
  if (keyMergeEdges) {
    for (const [mergedId, absorbedSet] of keyMergeEdges) {
      const target = versions.get(mergedId);
      if (!target) continue;
      for (const absorbedId of absorbedSet) {
        if (absorbedId !== mergedId && versions.has(absorbedId)) {
          parents.add(absorbedId);
          target.mergedFrom ||= [];
          if (!target.mergedFrom.includes(absorbedId)) {
            target.mergedFrom.push(absorbedId);
          }
        }
      }
    }
  }
  const heads = [...versions.values()].filter((v) => !parents.has(v.id));
  for (const head of heads) {
    let node = head;
    head.depth = 1;
    while (node.parent !== root) {
      node = versions.get(node.parent);
      if (!node || ++head.depth > versions.size)
        throw new Error("版本链不完整，请稍后重试");
    }
  }
  heads.sort((a, b) => b.depth - a.depth || (a.id < b.id ? -1 : 1));
  return heads;
}
function bindingScope(binding) {
  return md5("vault:" + binding.owner + ":" + binding.id);
}
module.exports = class VaultSync extends Plugin {
  async onload() {
    const oldKey =
      "baidu-sync-v1:" +
      this.app.vault.getName() +
      ":" +
      this.app.vault.configDir +
      ":" +
      (this.app.appId || "");
    this.storageKey = "baidu-vault-sync:v2";
    const saved = this.app.loadLocalStorage(this.storageKey);
    const legacy = !saved && this.app.loadLocalStorage(oldKey);
    const config = JSON.parse(saved || legacy || "{}");
    this.appName = config.appName || "";
    this.appKey = config.appKey || "";
    this.secret = config.secret || "";
    this.session = config.session;
    this.binding = config.binding || null;
    this.expectedOwner = config.expectedOwner;
    this.legacyGroup =
      config.legacyGroup ||
      (legacy && config.session?.token && config.group) ||
      undefined;
    this.directory = new Map();
    this.approvedScope = config.approvedScope;
    this.localId = config.localId || newVaultId();
    this.deviceStorage = window.localStorage;
    this.auto = Boolean(
      config.auto && this.session?.token && this.binding && !this.needsReview,
    );
    this.interval = [1500, 5000, 15000].includes(config.interval)
      ? config.interval
      : 1500;
    this.syncAddons = config.syncAddons !== false;
    this.excludedAddons = normalizeExcluded(config.excludedAddons);
    this.conflictMode = config.conflictMode === "inline" ? "inline" : "modal";
    this.pendingConflicts = new Map();
    this.passphrases =
      config.passphrases && typeof config.passphrases === "object"
        ? { ...config.passphrases }
        : {};
    this.defaultPassphrase =
      typeof config.defaultPassphrase === "string"
        ? config.defaultPassphrase
        : "";
    this.encMetaCache = new Map();
    this.cryptoCache = new Map();
    this.uploadHostCache = null;
    this.locateHostPromise = null;
    this.uploadPool = new AdaptivePool({ max: 4, min: 1 });
    this.downloadPool = new AdaptivePool({ max: 6, min: 1 });
    this.chunkPool = new AdaptivePool({ max: 4, min: 1 });
    this.uploadingPaths = new Map();
    this.historyDirty = false;
    this.historyDirtyCount = 0;
    this.lastHistorySave = 0;
    this.lastAddonScan = 0;
    this.addonRescan = false;
    this.dirty = new Map();
    this.retryCount = 0;
    this.retryAt = 0;
    this.history = (await this.loadData()) || {};
    this.removals = JSON.parse(
      this.app.loadLocalStorage(this.storageKey + ":removed") ||
        (legacy && this.app.loadLocalStorage(oldKey + ":removed")) ||
        "{}",
    );
    if (legacy) {
      this.saveRemovals();
      this.persist();
      this.app.saveLocalStorage(oldKey, null);
      this.app.saveLocalStorage(oldKey + ":removed", null);
    }
    this.registerObsidianProtocolHandler("baidu-vault-pair", ({ data }) => {
      if (
        this.binding ||
        this.legacyGroup ||
        this.session?.token ||
        this.busy
      ) {
        new Notice("请先切换到需要配对的未授权仓库");
        return;
      }
      if (typeof data === "string" && data.length < 3800)
        new ReceivePairing(this, data).open();
    });
    this.tab = new NetdiskSettingsTab(this.app, this);
    this.addSettingTab(this.tab);
    this.app.workspace.onLayoutReady(() => {
      this.ready = true;
      this.runAuto("resume");
    });
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.hidden) this.flushEdits();
      else this.runAuto("resume");
    });
    this.registerDomEvent(window, "online", () => {
      this.retryAt = 0;
      this.runAuto("resume");
    });
    this.registerDomEvent(window, "focus", () => this.runAuto("resume"));
    this.registerDomEvent(window, "blur", () => this.flushEdits());
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file && Date.now() - this.lastCheck > 750) this.runAuto("resume");
      }),
    );
    const schedule = (file, oldPath) => {
      if (!this.auto || !this.ready || this.closed) return;
      if (file.children) {
        if (!oldPath && !Object.keys(this.removals[this.scope()] || {}).length)
          return;
        this.rescan = true;
      } else if (!allowed(file.path) && !oldPath) return;
      if (allowed(file.path)) this.dirty.set(md5(file.path), file.path);
      if (oldPath && allowed(oldPath)) this.dirty.set(md5(oldPath), oldPath);
      const now = Date.now();
      this.firstEdit ??= now;
      const delay = Math.max(0, Math.min(350, this.firstEdit + 2000 - now));
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.runAuto("edit"), delay);
    };
    const rememberRemoval = (path, destination) => {
      if (this.closed || !path || !this.binding || this.needsReview) return;
      const scope = this.scope();
      const pending = (this.removals[scope] ||= {});
      for (const item of Object.values(pending)) {
        const old = item.destination;
        if (old && (old === path || old.startsWith(path + "/"))) {
          item.destination = destination
            ? destination + old.slice(path.length)
            : null;
        }
      }
      for (const [key, record] of Object.entries(this.history[scope] || {})) {
        if (!record.hash || !record.path) continue;
        if (record.path === path || record.path.startsWith(path + "/")) {
          pending[key] = {
            destination: destination
              ? destination + record.path.slice(path.length)
              : null,
          };
        }
      }
      // 首次上传进行中文件若被移动或删除，登记到待删列表避免遗漏
      for (const [uploadingPath, uploadingKey] of this.uploadingPaths) {
        if (
          uploadingPath === path ||
          uploadingPath.startsWith(path + "/")
        ) {
          pending[uploadingKey] = {
            destination: destination
              ? destination + uploadingPath.slice(path.length)
              : null,
          };
        }
      }
      this.saveRemovals();
    };
    this.registerEvent(
      this.app.vault.on("rename", (file, previous) =>
        rememberRemoval(previous, file.path),
      ),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => rememberRemoval(file.path)),
    );
    for (const event of ["create", "modify", "rename", "delete"]) {
      this.registerEvent(this.app.vault.on(event, schedule));
    }
    this.addCommand({
      id: "sync",
      name: "立即同步",
      callback: async () => {
        if (this.busy) return new Notice("同步或授权正在进行");
        this.busy = true;
        try {
          this.message = await this.sync();
        } catch (error) {
          this.message = error.message;
        } finally {
          this.busy = false;
          this.planPoll();
        }
        new Notice(this.message);
      },
    });
    this.addCommand({
      id: "resolve-conflicts",
      name: "解决同步冲突",
      callback: () => {
        if (!this.pendingConflicts.size) {
          new Notice("当前没有待解决的文本同步冲突");
          return;
        }
        new ConflictMergeModal(this).open();
      },
    });
  }
  onunload() {
    this.closed = true;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.pollTimer);
  }
  flushEdits() {
    if (this.dirty.size || this.rescan) this.runAuto("edit");
  }
  planPoll() {
    window.clearTimeout(this.pollTimer);
    if (!this.auto || this.closed || !this.ready) return;
    if (document.hidden && !(this.queued && this.dirty.size)) return;
    const due = (this.lastCheck ?? Date.now()) + this.interval;
    const flush = this.queued && this.dirty.size > 0;
    const delay = this.queued ? 0 : Math.max(0, due - Date.now());
    this.queued = false;
    this.pollTimer = window.setTimeout(
      () => this.runAuto(flush ? "edit" : "poll"),
      Math.max(delay, this.retryAt - Date.now()),
    );
  }
  async runAuto(reason) {
    if (
      !this.auto ||
      !this.ready ||
      this.closed ||
      (document.hidden && reason !== "edit")
    )
      return;
    if (this.busy) {
      if (reason !== "poll") this.queued = true;
      return;
    }
    if (Date.now() < this.retryAt) return this.planPoll();
    this.busy = true;
    window.clearTimeout(this.pollTimer);
    const edits = this.dirty;
    this.dirty = new Map();
    window.clearTimeout(this.timer);
    this.firstEdit = undefined;
    const full =
      this.rescan ||
      !this.cache ||
      this.cache.scope !== this.scope() ||
      Date.now() - this.cache.started >= 600000;
    this.rescan = false;
    try {
      const result = await this.sync(full ? "full" : reason, edits);
      if (this.retryCount) this.message = result;
      this.retryAt = this.retryCount = 0;
      if (this.hadActivity || full || !this.message) this.message = result;
    } catch (error) {
      for (const [key, path] of edits)
        if (!this.dirty.has(key)) this.dirty.set(key, path);
      this.retryAt =
        Date.now() + Math.min(60000, 3000 * 2 ** this.retryCount++);
      if (this.message !== error.message && !this.closed)
        new Notice("百度同步：" + error.message);
      this.message = error.message;
    } finally {
      this.busy = false;
      this.planPoll();
      if (this.tab.status?.isConnected) {
        this.tab.updateSummary();
      }
    }
  }
  saveRemovals() {
    this.app.saveLocalStorage(
      this.storageKey + ":removed",
      JSON.stringify(this.removals),
    );
  }

  scope() {
    if (this.legacyGroup && !this.binding)
      return md5(
        this.appKey +
          "//apps/" +
          this.appName +
          "/obs1-" +
          legacyId(this.legacyGroup) +
          "-",
      );
    if (!this.binding) return "";
    return bindingScope(this.binding);
  }
  get needsReview() {
    return Boolean(
      this.legacyGroup || (this.binding && this.approvedScope !== this.scope()),
    );
  }

  // Only opaque IDs are shared between vaults in the same Obsidian storage profile.
  // Keep credentials and the approved destination in vault-specific storage.
  claimKey(scope) {
    return this.storageKey + ":owner:" + scope;
  }
  async claim(scope) {
    const key = this.claimKey(scope);
    const store = this.deviceStorage;
    const reserve = () => {
      if (this.closed) throw new Error("插件已关闭");
      const owner = store.getItem(key);
      if (owner && owner !== this.localId)
        throw new Error(
          "此云端编号已连接本机其他仓库。请先在原仓库解除绑定，或选择其他编号。",
        );
      if (!owner) store.setItem(key, this.localId);
    };
    const locks = window.navigator?.locks;
    if (locks) await locks.request(key, reserve);
    else reserve();
  }
  releaseClaim(scope) {
    const key = this.claimKey(scope);
    if (this.deviceStorage.getItem(key) === this.localId)
      this.deviceStorage.removeItem(key);
  }
  persist() {
    const {
      appName,
      appKey,
      secret,
      session,
      auto,
      binding,
      expectedOwner,
      legacyGroup,
    } = this;
    this.app.saveLocalStorage(
      this.storageKey,
      JSON.stringify({
        appName,
        appKey,
        secret,
        binding,
        expectedOwner,
        legacyGroup,
        session: session?.token ? session : null,
        auto,
        interval: this.interval,
        syncAddons: this.syncAddons,
        excludedAddons: this.excludedAddons,
        conflictMode: this.conflictMode,
        passphrases: this.passphrases,
        defaultPassphrase: this.defaultPassphrase,
        localId: this.localId,
        approvedScope: this.approvedScope,
      }),
    );
  }
  resetSync() {
    this.auto = false;
    this.cache = null;
    this.lastCheck = undefined;
    this.lastAddonScan = 0;
    this.addonRescan = false;
    this.retryCount = this.retryAt = 0;
    this.firstEdit = undefined;
    this.rescan = this.queued = false;
    this.dirty.clear();
    window.clearTimeout(this.timer);
    window.clearTimeout(this.pollTimer);
  }
  sharedAuthKey() {
    return this.storageKey + ":shared-auth";
  }
  getSharedAuth() {
    try {
      const raw = this.deviceStorage?.getItem?.(this.sharedAuthKey());
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (
        !data ||
        typeof data !== "object" ||
        !data.appName ||
        !data.appKey ||
        !data.secret ||
        !data.session?.token ||
        !/^[0-9a-f]{32}$/.test(data.owner || "")
      ) {
        return null;
      }
      if (this.binding && this.binding.owner !== data.owner) return null;
      if (this.expectedOwner && this.expectedOwner !== data.owner) return null;
      return data;
    } catch {
      return null;
    }
  }
  saveSharedAuth(user) {
    if (
      !this.deviceStorage?.setItem ||
      !this.session?.token ||
      !this.appName ||
      !this.appKey ||
      !this.secret
    )
      return;
    const owner = user?.key || this.profile?.key || this.expectedOwner;
    if (!owner || !/^[0-9a-f]{32}$/.test(owner)) return;
    try {
      this.deviceStorage.setItem(
        this.sharedAuthKey(),
        JSON.stringify({
          appName: this.appName,
          appKey: this.appKey,
          secret: this.secret,
          owner,
          label: user?.label || this.profile?.label || "百度账号",
          session: {
            token: this.session.token,
            refresh: this.session.refresh || undefined,
            expires: this.session.expires,
          },
          updatedAt: Date.now(),
        }),
      );
    } catch {
      // 忽略本地共享存储配额异常，不影响当前仓库正常工作
    }
  }
  clearSharedAuth() {
    try {
      const existing = this.deviceStorage?.getItem?.(this.sharedAuthKey());
      if (!existing) return;
      const data = JSON.parse(existing);
      const currentOwner =
        this.profile?.key || this.expectedOwner || this.binding?.owner;
      if (!currentOwner || !data?.owner || data.owner === currentOwner) {
        this.deviceStorage.removeItem(this.sharedAuthKey());
      }
    } catch {
      this.deviceStorage?.removeItem?.(this.sharedAuthKey());
    }
  }
  async reuseDeviceAuth() {
    if (this.session?.token) throw new Error("当前仓库已授权");
    const shared = this.getSharedAuth();
    if (!shared) throw new Error("本机未找到可复用的百度授权");
    this.resetSync();
    this.appName = shared.appName;
    this.appKey = shared.appKey;
    this.secret = shared.secret;
    this.expectedOwner = shared.owner;
    this.session = {
      token: shared.session.token,
      refresh: shared.session.refresh,
      expires: shared.session.expires,
    };
    this.persist();
    const summary = await this.refreshDirectory();
    return "已复用本机百度授权，" + summary;
  }
  forgetAccount() {
    const ownerToClear =
      this.profile?.key || this.expectedOwner || this.binding?.owner;
    this.resetSync();
    this.profile = this.verifiedToken = this.session = undefined;
    this.directory = new Map();
    this.loadedDirectory = false;
    this.secret = "";
    this.expectedOwner = undefined;
    this.passphrases = {};
    this.defaultPassphrase = "";
    this.encMetaCache.clear();
    this.cryptoCache.clear();
    this.uploadHostCache = null;
    if (ownerToClear) {
      try {
        const raw = this.deviceStorage?.getItem?.(this.sharedAuthKey());
        if (raw && JSON.parse(raw)?.owner === ownerToClear) {
          this.deviceStorage.removeItem(this.sharedAuthKey());
        }
      } catch {
        this.deviceStorage?.removeItem?.(this.sharedAuthKey());
      }
    }
    this.persist();
    return "已清除本仓库及本机共享的百度授权";
  }
  getSavedPassphrase(vaultId) {
    if (vaultId && this.passphrases?.[vaultId]) return this.passphrases[vaultId];
    return this.defaultPassphrase || "";
  }
  setSavedPassphrase(vaultId, passphrase) {
    const clean = normalizePassphrase(passphrase);
    if (!clean) return;
    if (!this.passphrases || typeof this.passphrases !== "object") {
      this.passphrases = {};
    }
    if (vaultId && /^[0-9a-f]{32}$/.test(vaultId)) {
      this.passphrases[vaultId] = clean;
      this.cryptoCache.delete(vaultId);
    }
    this.defaultPassphrase = clean;
    this.persist();
  }
  markHistoryDirty() {
    this.historyDirty = true;
    this.historyDirtyCount++;
  }
  async flushHistory(force = false) {
    if (!this.historyDirty) return;
    const now = Date.now();
    if (!force && this.historyDirtyCount < 20 && now - this.lastHistorySave < 1000) {
      return;
    }
    this.historyDirty = false;
    this.historyDirtyCount = 0;
    this.lastHistorySave = now;
    await this.saveData(this.history);
  }
  async downloadEncMeta(vaultId, fsId, token) {
    const cached = this.encMetaCache.get(vaultId);
    if (cached && cached.fsId === String(fsId)) return cached.bytes;
    const bytes = await this.download(fsId, token);
    this.encMetaCache.set(vaultId, { fsId: String(fsId), bytes });
    return bytes;
  }
  async ensureVaultCrypto(vaultId, entry, token, explicitPassphrase, required = false) {
    if (!entry?.encrypted && !required) return null;
    let targetEntry = entry;
    if (!targetEntry?.encFsId) {
      if (required && explicitPassphrase === undefined && this.cryptoCache.has(vaultId)) {
        return this.cryptoCache.get(vaultId);
      }
      await this.list("/apps/" + this.appName, null, token);
      targetEntry = this.directory.get(vaultId);
      if (!targetEntry?.encFsId) {
        if (required && explicitPassphrase === undefined && this.cryptoCache.has(vaultId)) {
          return this.cryptoCache.get(vaultId);
        }
        if (this.binding?.id === vaultId && this.auto) {
          this.resetSync();
          this.persist();
        }
        throw new Error(
          "此仓库已开启端到端加密，但云端缺少加密配置标记，已暂停同步以防明文泄露",
        );
      }
    }
    const metaBytes = await this.downloadEncMeta(
      vaultId,
      targetEntry.encFsId,
      token,
    );
    const passphrase = normalizePassphrase(
      explicitPassphrase !== undefined
        ? explicitPassphrase
        : this.getSavedPassphrase(vaultId),
    );
    const cached = this.cryptoCache.get(vaultId);
    if (
      cached &&
      passphrase &&
      cached.passphraseHash === md5(cached.meta.salt + ":" + passphrase)
    ) {
      return cached;
    }
    try {
      const ctx = await unlockEncMeta(vaultId, metaBytes, passphrase);
      this.cryptoCache.set(vaultId, ctx);
      return ctx;
    } catch (error) {
      if (this.binding?.id === vaultId && this.auto) {
        this.resetSync();
        this.persist();
      }
      throw error;
    }
  }
  async unlockCurrentVault(passphrase) {
    if (!this.binding) throw new Error("当前尚未绑定云端仓库");
    const clean = validatePassphrase(passphrase);
    await this.refreshDirectory();
    const entry = this.directory.get(this.binding.id);
    if (!entry?.encrypted) throw new Error("当前云端仓库未开启端到端加密");
    await this.ensureVaultCrypto(
      this.binding.id,
      entry,
      this.session.token,
      clean,
    );
    this.setSavedPassphrase(this.binding.id, clean);
    return this.sync("full");
  }
  async enableEncryption(rawPassphrase) {
    if (this.needsReview) {
      throw new Error("请先核对原绑定后再开启端到端加密");
    }
    if (!this.binding) throw new Error("请先绑定云端仓库");
    const clean = validatePassphrase(rawPassphrase);
    await this.refreshDirectory();
    const id = this.binding.id;
    const entry = this.directory.get(id);
    if (entry?.trashed) {
      throw new Error("云端仓库已移入回收站或已删除，无法开启加密");
    }
    if (entry?.encrypted) {
      await this.ensureVaultCrypto(id, entry, this.session.token, clean, true);
      this.binding.encrypted = true;
      this.setSavedPassphrase(id, clean);
      return this.sync("full");
    }
    const { bytes, crypto: cryptoCtx } = await createEncMeta(id, clean);
    const encPath = "/apps/" + this.appName + "/" + encControlName(id);
    await this.upload(encPath, bytes, this.session.token);
    addToCatalog(this.directory, { server_filename: encControlName(id) });
    this.binding.encrypted = true;
    this.cryptoCache.set(id, cryptoCtx);
    this.setSavedPassphrase(id, clean);
    // 刷新以记录云端 encFsId 并立即以密文全量同步
    await this.refreshDirectory();
    const refreshed = this.directory.get(id);
    if (refreshed?.encFsId) {
      this.encMetaCache.set(id, { fsId: refreshed.encFsId, bytes });
    }
    this.cache = null;
    this.addonRescan = true;
    return this.sync("full");
  }
  unlink() {
    const scope = this.scope();
    this.resetSync();
    if (scope) {
      this.releaseClaim(scope);
      delete this.removals[scope];
      this.saveRemovals();
    }
    this.legacyGroup = undefined;
    this.binding = null;
    this.persist();
    return "已解除绑定，保留本地文件和云端版本";
  }
  nonEmptyHistoryScopes() {
    return Object.entries(this.history || {})
      .filter(([, value]) => value && Object.keys(value).length > 0)
      .map(([key]) => key);
  }
  hasLocalSyncHistory() {
    return Boolean(this.approvedScope || this.nonEmptyHistoryScopes().length);
  }
  activeRemoteScopes() {
    const scopes = new Set();
    if (!this.profile?.key) return scopes;
    for (const entry of this.directory.values()) {
      if (entry.trashed || entry.retired) continue;
      scopes.add(bindingScope({ id: entry.id, owner: this.profile.key }));
      if (this.appKey && this.appName) {
        scopes.add(
          md5(
            this.appKey + "//apps/" + this.appName + "/obs1-" + entry.id + "-",
          ),
        );
      }
    }
    return scopes;
  }
  async clearSyncHistory() {
    if (this.binding || this.legacyGroup) {
      throw new Error("请先解除当前仓库绑定，再清除本地同步记录");
    }
    this.resetSync();
    this.approvedScope = undefined;
    this.history = {};
    this.removals = {};
    await this.saveData(this.history);
    this.saveRemovals();
    this.persist();
    return "已清除本地同步记录，保留所有本地文件和云端版本";
  }
  setToken(result) {
    this.verifiedToken = undefined;
    this.session = {
      token: result.access_token,
      refresh: result.refresh_token || this.session?.refresh,
      expires: Date.now() + Number(result.expires_in || 2592000) * 1000,
    };
    this.persist();
    if (this.profile?.key) this.saveSharedAuth(this.profile);
  }
  async access() {
    if (!this.session?.token) throw new Error("请先授权");
    if (Date.now() + 300000 >= this.session.expires) {
      // 优先检查同设备其他仓库是否刚刚续期出更新的有效令牌，避免多仓库互相挤掉 refresh_token
      const shared = this.getSharedAuth();
      const myOwner = this.profile?.key || this.expectedOwner || this.binding?.owner;
      if (
        shared &&
        myOwner &&
        shared.owner === myOwner &&
        shared.appKey === this.appKey &&
        shared.appName === this.appName &&
        shared.session.token !== this.session.token &&
        shared.session.expires > Date.now() + 300000
      ) {
        this.verifiedToken = undefined;
        this.session = {
          token: shared.session.token,
          refresh: shared.session.refresh || this.session.refresh,
          expires: shared.session.expires,
        };
        this.persist();
        return this.session.token;
      }
      if (!this.session.refresh) {
        throw new Error(
          "共享的百度授权已过期，请在已授权设备重新生成快速授权码导入，或点击「重新授权」",
        );
      }
      let result;
      try {
        ({ result } = await json(
          "续期",
          endpoint(oauth + "/token", {
            grant_type: "refresh_token",
            refresh_token: this.session.refresh,
            client_id: this.appKey,
            client_secret: this.secret,
          }),
        ));
      } catch (error) {
        if (/invalid_grant|110|111/i.test(error.message)) {
          throw new Error(
            "百度授权已过期（可能是其他设备已续期），请重新扫码快速授权或点击「重新授权」",
          );
        }
        throw error;
      }
      if (!result.access_token) throw new Error("请重新授权");
      this.setToken(result);
    }
    return this.session.token;
  }
  async ensureAccount(force = false) {
    if (!/^[\p{L}\p{N} _-]{1,12}$/u.test(this.appName) || !this.appKey)
      throw new Error("请检查应用名称和 AppKey");
    const token = await this.access();
    if (
      !force &&
      this.verifiedToken === token &&
      this.profile &&
      (!this.binding || this.binding.owner === this.profile.key)
    )
      return this.profile;
    const { raw } = await json(
      "核对百度账号",
      endpoint("https://pan.baidu.com/rest/2.0/xpan/nas", {
        method: "uinfo",
        access_token: token,
      }),
    );
    const user = identity(raw, this.appKey, this.appName);
    if (
      (this.expectedOwner && this.expectedOwner !== user.key) ||
      (this.binding && this.binding.owner !== user.key)
    ) {
      this.resetSync();
      this.session = this.profile = this.verifiedToken = undefined;
      this.directory.clear();
      this.loadedDirectory = false;
      this.persist();
      throw new Error("百度账号或应用与原绑定不符，已暂停。请使用原账号授权");
    }
    if (this.closed) throw new Error("插件已关闭");
    if (this.legacyGroup && !this.binding) {
      const id = legacyId(this.legacyGroup);
      const oldScope = md5(
        this.appKey + "//apps/" + this.appName + "/obs1-" + id + "-",
      );
      let name;
      try {
        name = vaultName(this.legacyGroup);
      } catch {
        name = "旧版仓库 " + id.slice(0, 8);
      }
      const migrated = { id, name, owner: user.key };
      const scope = bindingScope(migrated);
      // Keep the source keys until the new ledger has been saved, so a failed migration can retry.
      if (this.history[oldScope]) {
        const next = {
          ...this.history,
          [scope]: this.history[scope] || this.history[oldScope],
        };
        delete next[oldScope];
        await this.saveData(next);
        this.history = next;
      }
      if (this.removals[oldScope]) {
        const pending = {
          ...this.removals,
          [scope]: this.removals[scope] || this.removals[oldScope],
        };
        delete pending[oldScope];
        this.app.saveLocalStorage(
          this.storageKey + ":removed",
          JSON.stringify(pending),
        );
        this.removals = pending;
      }
      this.binding = migrated;
      this.legacyGroup = undefined;
    }
    this.profile = user;
    this.verifiedToken = token;
    this.expectedOwner = user.key;
    this.persist();
    this.saveSharedAuth(user);
    return user;
  }
  async refreshDirectory() {
    await this.ensureAccount();
    await this.list("/apps/" + this.appName, null, this.session.token);
    const active = Array.from(this.directory.values()).filter(
      (item) => !item.trashed,
    );
    return "发现 " + active.length + " 个云端仓库，刷新列表不会下载笔记";
  }
  getManagedVaults() {
    return managedVaults(this);
  }
  manageCloudVault(preview, operation, confirmation, progress) {
    return manageVault(this, preview, operation, confirmation, progress);
  }
  localConnection(id) {
    if (
      this.binding?.id === id ||
      (this.legacyGroup && legacyId(this.legacyGroup) === id)
    )
      return "当前仓库已绑定";
    const scope = bindingScope({ id, owner: this.profile.key });
    return this.deviceStorage.getItem(this.claimKey(scope))
      ? "本机其他仓库已绑定"
      : "";
  }
  async deleteCloudFiles(id, paths, restore = false) {
    if (this.closed) throw new Error("插件已关闭");
    if (!restore && this.localConnection(id)) throw new Error("请先解除绑定");
    const dir = "/apps/" + this.appName + "/";
    const safe =
      paths.length &&
      paths.every((path) => {
        const record = addToCatalog(new Map(), { path });
        return (
          record &&
          record.id === id &&
          path === dir + record.name &&
          (restore ? record.kind === "trash" : record.kind !== "retired")
        );
      });
    if (!safe) throw new Error("删除范围与目标云端仓库不符");
    const entry = this.directory.get(id);
    if (!entry?.trashed || (restore ? entry.retired : !entry.retired))
      throw new Error("仓库状态已变化，请刷新后核对");
    const { result } = await json(
      "删除网盘文件",
      endpoint(xpan, {
        method: "filemanager",
        opera: "delete",
        access_token: this.session.token,
      }),
      postForm({ async: "0", filelist: JSON.stringify(paths) }),
    );
    if (result.taskid) throw new Error("网盘正在异步处理，请稍后刷新核对结果");
    if (
      result.errno !== 0 ||
      !Array.isArray(result.info) ||
      result.info.length !== paths.length ||
      result.info.some(
        (item) => item.errno !== 0 || !paths.includes(item.path),
      ) ||
      new Set(result.info.map((item) => item.path)).size !== paths.length
    )
      throw new Error("网盘未确认所有文件均已删除，请刷新核对剩余文件");
  }
  async publishMarker(id, name) {
    const marker = markerFile(id, name);
    await this.upload(
      "/apps/" + this.appName + "/" + marker.path,
      marker.bytes,
      this.session.token,
    );
    addToCatalog(this.directory, { server_filename: marker.path });
  }
  async approveBinding(binding, auto, checkLocal) {
    const scope = bindingScope(binding);
    const original = this.binding;
    const previousScope = this.approvedScope;
    checkLocal();
    await this.claim(scope);
    try {
      if (this.closed || this.binding !== original)
        throw new Error("绑定状态已变化，请重新核对");
      checkLocal();
      this.resetSync();
      this.binding = binding;
      this.approvedScope = scope;
      this.auto = auto;
      this.persist();
    } catch (error) {
      if (this.binding === binding) {
        this.binding = original;
        this.auto = false;
        this.approvedScope = previousScope;
      }
      if (this.approvedScope !== scope || this.scope() !== scope)
        this.releaseClaim(scope);
      throw error;
    }
  }
  async confirmBinding() {
    if (!this.needsReview) throw new Error("无需重复确认");
    await this.refreshDirectory();
    if (!this.binding || !this.directory.has(this.binding.id))
      throw new Error("未找到原云端编号，请核对绑定");
    if (this.directory.get(this.binding.id).trashed)
      throw new Error("云端仓库已移入回收站或已删除，不能恢复绑定");
    const scope = this.scope();
    if (
      Object.keys(this.history).some(
        (key) => key !== scope && Object.keys(this.history[key]).length,
      )
    )
      throw new Error("此本地仓库有多个同步记录，请先在新仓库中分离笔记");
    await this.approveBinding(this.binding, false, () => {
      if (
        !Object.keys(this.history[scope] || {}).length &&
        this.app.vault.getFiles().some((f) => allowed(f.path))
      )
        throw new Error(
          "本地已有文件且缺少原同步记录，不能直接合并。请从空仓库连接",
        );
    });
    return "已确认绑定，仍暂停同步。请核对后选择立即同步或开启自动同步";
  }
  async bindVault({ id, name, group, encrypt = false, passphrase = "" }) {
    if (this.binding || this.legacyGroup) throw new Error("请先解除原仓库绑定");
    await this.refreshDirectory();
    const existing = Boolean(id);
    let cleanPass = "";
    if (existing) {
      const item = this.directory.get(id);
      if (!item) throw new Error("找不到该云端仓库，请刷新后重试");
      if (item.trashed)
        throw new Error("该云端仓库已移入回收站或已删除，无法绑定");
      if (!item.name && legacyId(group) !== id)
        throw new Error("原同步组名称与仓库编号不符");
      if (item.encrypted) {
        cleanPass = normalizePassphrase(
          passphrase || this.getSavedPassphrase(id),
        );
        await this.ensureVaultCrypto(id, item, this.session.token, cleanPass);
      }
      name = item.name || vaultName(group);
    } else {
      name = vaultName(name);
      if (encrypt) cleanPass = validatePassphrase(passphrase);
      id = newVaultId();
    }
    const binding = {
      id,
      name,
      owner: this.profile.key,
      ...(Boolean(existing ? this.directory.get(id)?.encrypted : encrypt)
        ? { encrypted: true }
        : {}),
    };
    const scope = bindingScope(binding);
    const activeScopes = !existing ? this.activeRemoteScopes() : null;
    const historyScopes = !existing ? this.nonEmptyHistoryScopes() : [];
    const localScopes = new Set(historyScopes);
    if (!existing && this.approvedScope) localScopes.add(this.approvedScope);
    const hasActiveOrigin =
      !existing && [...localScopes].some((s) => activeScopes.has(s));
    const hasMultipleHistories = !existing && historyScopes.length > 1;
    await this.approveBinding(binding, true, () => {
      if (!this.ready) throw new Error("仓库尚未加载完成，请稍后再试");
      if (this.binding || this.legacyGroup)
        throw new Error("请先解除原仓库绑定");
      if (!this.app.vault.getFiles().some((f) => allowed(f.path))) return;
      if (existing && this.approvedScope !== scope)
        throw new Error(
          "本地已有笔记，请用空仓库连接。独立上传请选择「新建云端仓库」",
        );
      if (!existing && hasActiveOrigin)
        throw new Error(
          "原云端仓库仍在同步列表中且本地有过同步记录。请直接连接原编号；若确认要独立新建，请先点击「清除本地同步记录」",
        );
      if (!existing && hasMultipleHistories)
        throw new Error(
          "本地存在多条历史同步记录，请先核对文件未混杂，再点击「清除本地同步记录」后新建，或复制到新本地仓库上传",
        );
    });
    if (cleanPass) {
      this.setSavedPassphrase(id, cleanPass);
    }
    if (!existing && encrypt) {
      const { bytes, crypto: cryptoCtx } = await createEncMeta(id, cleanPass);
      await this.upload(
        "/apps/" + this.appName + "/" + encControlName(id),
        bytes,
        this.session.token,
      );
      addToCatalog(this.directory, { server_filename: encControlName(id) });
      this.cryptoCache.set(id, cryptoCtx);
    }
    // 若旧云端仓库已删除或移入回收站，在成功新建绑定后清理失效的旧历史记录
    if (!existing && localScopes.size) {
      let historyChanged = false;
      let removalsChanged = false;
      for (const oldScope of Object.keys(this.history || {})) {
        if (oldScope !== scope && !activeScopes.has(oldScope)) {
          delete this.history[oldScope];
          historyChanged = true;
        }
      }
      for (const oldScope of Object.keys(this.removals || {})) {
        if (oldScope !== scope && !activeScopes.has(oldScope)) {
          delete this.removals[oldScope];
          removalsChanged = true;
        }
      }
      if (historyChanged) await this.saveData(this.history);
      if (removalsChanged) this.saveRemovals();
    }
    // 绑定持久化后由 sync 发布缺失的仓库名称标记并执行同步
    return this.sync();
  }
  async makePairing(options = {}) {
    return generatePairing(this, options);
  }
  async importPairing(link, code) {
    if (this.session?.token)
      throw new Error("请在未绑定、未授权的仓库中配对");
    const config = await decryptPairing(link, code);
    if (!config.session?.token && (this.binding || this.legacyGroup)) {
      throw new Error("请在未绑定、未授权的仓库中配对");
    }
    if (this.binding && this.binding.owner !== config.expectedOwner) {
      throw new Error("快速授权的百度账号或应用与当前绑定不符");
    }
    this.resetSync();
    this.appKey = config.appKey;
    this.appName = config.appName;
    this.secret = config.secret;
    this.expectedOwner = config.expectedOwner;
    if (config.passphrase) {
      this.setSavedPassphrase(config.vaultId, config.passphrase);
    }
    if (config.session?.token) {
      this.session = {
        token: config.session.token,
        refresh: config.session.refresh,
        expires: config.session.expires,
      };
      this.persist();
      const summary = await this.refreshDirectory();
      return "已完成百度快速授权，" + summary;
    }
    this.persist();
    return this.start();
  }
  getPendingConflicts() {
    return [...this.pendingConflicts.values()];
  }
  dismissPendingConflict(path) {
    this.pendingConflicts.delete(path);
  }
  async publishMergeEdge(dir, key, absorbedId, mergedId, token, mergeEdges) {
    if (!this.binding?.id || absorbedId === mergedId) return;
    if (mergeEdges) {
      let byMerged = mergeEdges.get(key);
      if (!byMerged) {
        byMerged = new Map();
        mergeEdges.set(key, byMerged);
      }
      let absorbed = byMerged.get(mergedId);
      if (!absorbed) {
        absorbed = new Set();
        byMerged.set(mergedId, absorbed);
      }
      if (absorbed.has(absorbedId)) return;
      absorbed.add(absorbedId);
    }
    const edgeFile = mergeEdgeName(this.binding.id, key, absorbedId, mergedId);
    await this.upload(
      dir + "/" + edgeFile,
      encode(JSON.stringify({ v: 1 })),
      token,
    );
  }
  async resolveConflict(path, finalText) {
    const conflict = this.pendingConflicts.get(path);
    if (!conflict) throw new Error("未找到该冲突记录，请刷新后再试");
    await this.ensureAccount();
    if (!this.binding) throw new Error("当前尚未绑定云端仓库");
    const token = this.session.token;
    const vault = this.app.vault;
    const dir = "/apps/" + this.appName;
    const scope = this.scope();
    const state = (this.history[scope] ||= {});
    const remote = this.directory.get(this.binding.id);
    if (remote?.trashed) {
      throw new Error("云端仓库已移入回收站或已删除，无法提交合并结果");
    }
    const cryptoCtx = await this.ensureVaultCrypto(
      this.binding.id,
      remote,
      token,
      undefined,
      Boolean(this.binding.encrypted),
    );
    const encrypted = Boolean(cryptoCtx);
    const notePrefix = (encrypted ? "bve1-" : "obs1-") + this.binding.id + "-";
    const bytes = encode(finalText);
    const hash = md5(bytes);

    // 写入合并后的最终文本到本地原文件
    const existing = vault.getAbstractFileByPath(path);
    if (!existing) {
      await this.create(path, bytes);
    } else if (existing.extension.toLowerCase() === "md") {
      await vault.process(existing, () => finalText);
    } else {
      await vault.modifyBinary(existing, toArrayBuffer(bytes));
    }

    const parent = conflict.winnerId;
    const plainBytes = packet(path, parent, bytes);
    const wireBytes = encrypted
      ? await cryptoCtx.seal({
          kind: "note",
          key: conflict.key,
          parent,
          plaintext: plainBytes,
          compressHint: path,
        })
      : plainBytes;
    const mergedId = md5(wireBytes);
    await this.upload(
      dir + "/" + notePrefix + conflict.key + "-" + parent + "-" + mergedId + ".bin",
      wireBytes,
      token,
    );
    const cacheEdges = this.cache?.mergeEdges || new Map();
    await this.publishMergeEdge(
      dir,
      conflict.key,
      conflict.otherId,
      mergedId,
      token,
      cacheEdges,
    );
    const targetGroups = encrypted ? this.cache?.encGroups : this.cache?.groups;
    if (targetGroups) {
      if (!targetGroups.has(conflict.key)) targetGroups.set(conflict.key, new Map());
      targetGroups.get(conflict.key).set(mergedId, {
        id: mergedId,
        parent,
        mergedFrom: [conflict.otherId],
      });
    }
    const latestFile = vault.getAbstractFileByPath(path);
    const prevSeen = new Set(state[conflict.key]?.seen || []);
    prevSeen.add(conflict.otherId);
    state[conflict.key] = {
      id: mergedId,
      path,
      hash,
      encrypted,
      statMtime: latestFile?.stat?.mtime,
      statSize: latestFile?.stat?.size,
      seen: [...prevSeen],
    };
    this.markHistoryDirty();
    await this.flushHistory(true);

    // 合并并同步完成后自动将冲突副本移入回收站
    if (conflict.conflictFile) {
      const conflictObj = vault.getAbstractFileByPath(conflict.conflictFile);
      if (conflictObj) {
        await vault.trash(conflictObj, false).catch(() => {});
      }
    }
    this.pendingConflicts.delete(path);
    return "已合并并同步：" + path;
  }
  async list(dir, prefix, token, previous, collect) {
    const directory = previous ? this.directory : new Map();
    const groups = previous?.groups || new Map();
    const changed = new Set();
    const vaultId = prefix && prefix.startsWith("obs1-") ? prefix.slice(5) : null;
    const addonPrefix = vaultId ? "bvs3-" + vaultId : null;
    const encPrefix = vaultId ? "bve1-" + vaultId : null;
    const encAddonPrefix = vaultId ? "bve3-" + vaultId : null;
    const mergePrefix = vaultId ? "bvm1-" + vaultId : null;
    const addonGroups = previous?.addonGroups || new Map();
    const addonChanged = new Set();
    const encGroups = previous?.encGroups || new Map();
    const encChanged = new Set();
    const encAddonGroups = previous?.encAddonGroups || new Map();
    const encAddonChanged = new Set();
    const mergeEdges = previous?.mergeEdges || new Map();
    const pageSize = previous ? 32 : 500;
    let newest = previous?.newest || 0;
    let recent;
    for (let start = 0; ; start += pageSize) {
      if (this.closed) throw new Error("插件已关闭");
      const url = endpoint(xpan, {
        method: "list",
        access_token: token,
        dir,
        start,
        limit: pageSize,
        order: "time",
        desc: 1,
      });
      const { raw } = await json("列出版本", url).catch((error) => {
        if (start === 0 && error.message.endsWith("返回 -9"))
          return { raw: '{"list":[]}' };
        throw error;
      });
      const files = JSON.parse(
        raw.replace(/"fs_id"\s*:\s*(\d+)/g, '"fs_id":"$1"'),
      ).list;
      if (!Array.isArray(files)) throw new Error("网盘目录读取失败");
      if (start === 0)
        recent = files
          .slice(0, 32)
          .map((file) => file.fs_id)
          .join(",");
      for (const file of files) {
        if (file.isdir) continue;
        const name = file.server_filename || file.path?.split("/").pop();
        if (!name || (file.path && file.path !== dir + "/" + name)) continue;
        const record = addToCatalog(directory, file);
        if (record && collect) collect(record, file);
        if (!prefix) continue;
        newest = Math.max(newest, Number(file.server_mtime) || 0);
        if (mergePrefix && name.startsWith(mergePrefix)) {
          const mm =
            /^([a-f0-9]{32})-([a-f0-9]{32})-([a-f0-9]{32})\.json$/.exec(
              name.slice(mergePrefix.length),
            );
          if (mm) {
            const [, key, absorbedId, mergedId] = mm;
            if (!mergeEdges.has(key)) mergeEdges.set(key, new Map());
            const byMerged = mergeEdges.get(key);
            if (!byMerged.has(mergedId)) byMerged.set(mergedId, new Set());
            byMerged.get(mergedId).add(absorbedId);
          }
          continue;
        }
        let targetGroups = null;
        let targetChanged = null;
        let matchedPrefix = null;
        if (name.startsWith(prefix)) {
          targetGroups = groups;
          targetChanged = changed;
          matchedPrefix = prefix;
        } else if (addonPrefix && name.startsWith(addonPrefix)) {
          targetGroups = addonGroups;
          targetChanged = addonChanged;
          matchedPrefix = addonPrefix;
        } else if (encPrefix && name.startsWith(encPrefix)) {
          targetGroups = encGroups;
          targetChanged = encChanged;
          matchedPrefix = encPrefix;
        } else if (encAddonPrefix && name.startsWith(encAddonPrefix)) {
          targetGroups = encAddonGroups;
          targetChanged = encAddonChanged;
          matchedPrefix = encAddonPrefix;
        }
        if (!matchedPrefix) continue;
        const match =
          /^([a-f0-9]{32})-([a-f0-9]{32})-([a-f0-9]{32})\.bin$/.exec(
            name.slice(matchedPrefix.length),
          );
        if (!match || !/^\d+$/.test(file.fs_id)) continue;
        const [, key, parent, id] = match;
        if (!targetGroups.has(key)) targetGroups.set(key, new Map());
        if (!targetGroups.get(key).has(id)) targetChanged.add(key);
        targetGroups.get(key).set(id, { id, parent, fsId: file.fs_id });
      }
      if (files.length < pageSize) break;
      // 读完相同时间戳的边界；若突发超出单页，直接回退一次全量扫描补齐
      if (previous) {
        const oldest = Number(files[files.length - 1].server_mtime);
        if (
          recent === previous.recent ||
          (oldest > 0 && oldest < previous.newest)
        )
          break;
        return this.list(dir, prefix, token);
      }
    }
    this.directory = directory;
    this.loadedDirectory = true;
    if (this.binding && directory.get(this.binding.id)?.trashed && this.auto) {
      this.resetSync();
      this.persist();
    }
    return {
      groups,
      changed,
      addonGroups,
      addonChanged,
      encGroups,
      encChanged,
      encAddonGroups,
      encAddonChanged,
      mergeEdges,
      newest,
      recent,
      started: previous?.started ?? Date.now(),
      full: !previous,
    };
  }
  async create(path, bytes) {
    const vault = this.app.vault;
    const parts = path.split("/");
    parts.pop();
    let dir = "";
    for (const part of parts) {
      dir = dir ? dir + "/" + part : part;
      if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
    }
    if (this.closed) throw new Error("同步已停止");
    await vault.createBinary(path, toArrayBuffer(bytes));
  }
  async sync(mode = "full", edits = new Map()) {
    try {
      return await this.reconcile(mode, edits);
    } catch (error) {
      this.cache = null;
      throw error;
    } finally {
      await this.flushHistory(true).catch(() => {});
    }
  }
  async decodeNoteVersion(bytes, entry, key, cryptoCtx) {
    if (!cryptoCtx) return unpack(bytes, entry, key);
    const plain = await cryptoCtx.open({
      kind: "note",
      key,
      parent: entry.parent,
      expectedId: entry.id,
      bytes,
    });
    const parsed = unpack(plain, entry, key, {
      skipIdCheck: true,
      deferKeyCheck: true,
    });
    const expected = await cryptoCtx.keyFor("note:" + parsed.path);
    if (expected !== key) throw new Error("云端加密版本路径校验失败");
    return parsed;
  }
  async reconcile(mode, edits) {
    if (this.needsReview)
      throw new Error(
        "已暂停旧绑定。请先在仓库管理中核对云端编号，已混入其他笔记时请勿继续",
      );
    await this.ensureAccount();
    if (!this.binding || !/^[a-f0-9]{32}$/.test(this.binding.id))
      throw new Error("请先在仓库管理中选择或新建云端仓库");
    const token = this.session.token;
    const vault = this.app.vault;
    const dir = "/apps/" + this.appName;
    const prefix = "obs1-" + this.binding.id + "-";
    const scope = this.scope();
    if (this.deviceStorage.getItem(this.claimKey(scope)) !== this.localId) {
      this.resetSync();
      this.approvedScope = undefined;
      this.persist();
      throw new Error("本机绑定已变化，同步已暂停，请重新核对云端编号");
    }
    const pending = (this.removals[scope] ||= {});
    const state = (this.history[scope] ||= {});
    const cached =
      mode !== "full" && this.cache?.scope === scope ? this.cache : null;

    // 增量编辑时把读取本地待上传文件与云端控制标记检查并行执行，压低端到端延迟
    const preloadedReads = new Map();
    const listPromise = this.list(dir, prefix, token, cached);
    const preloadPromise =
      mode === "edit" && cached && edits.size > 0 && edits.size <= 8
        ? Promise.all(
            [...edits.values()].map(async (editPath) => {
              const file = vault.getAbstractFileByPath(editPath);
              if (!file?.stat || file.children || !allowed(file.path)) return;
              if (file.stat.size > limit) return;
              try {
                const bytes = new Uint8Array(await vault.readBinary(file));
                preloadedReads.set(editPath, {
                  bytes,
                  hash: md5(bytes),
                  mtime: file.stat.mtime,
                  size: file.stat.size,
                });
              } catch {
                // 预读失败时在主流程按常规重新读取
              }
            }),
          )
        : Promise.resolve();

    const [listing] = await Promise.all([listPromise, preloadPromise]);
    const remote = this.directory.get(this.binding.id);
    if (remote?.trashed || (!remote && Object.keys(state).length)) {
      this.resetSync();
      this.persist();
      throw new Error(
        "云端仓库已移入回收站、已删除或不可用，已暂停同步并保留本地文件",
      );
    }
    this.lastCheck = Date.now();
    if (remote?.encrypted && !this.binding.encrypted) {
      this.binding.encrypted = true;
      this.persist();
    }
    const cryptoCtx = await this.ensureVaultCrypto(
      this.binding.id,
      remote,
      token,
      undefined,
      Boolean(this.binding.encrypted),
    );
    const encrypted = Boolean(cryptoCtx);
    const notePrefix = (encrypted ? "bve1-" : "obs1-") + this.binding.id + "-";
    const noteGroups = encrypted ? listing.encGroups : listing.groups;
    const noteChanged = encrypted ? listing.encChanged : listing.changed;
    const { full } = listing;

    if (full && !this.directory.get(this.binding.id)?.name) {
      await this.publishMarker(this.binding.id, this.binding.name);
    }

    const noteKey = async (path) =>
      encrypted ? cryptoCtx.keyFor("note:" + path) : md5(path);

    // 将 edits 统一按当前模式（明文/密文）映射为对应的云端 key
    const editKeys = new Map();
    for (const editPath of edits.values()) {
      if (allowed(editPath)) {
        editKeys.set(await noteKey(editPath), editPath);
      }
    }

    const locals = new Map();
    if (full) {
      for (const f of vault.getFiles()) {
        if (allowed(f.path)) locals.set(await noteKey(f.path), f);
      }
    } else {
      for (const key of new Set([
        ...editKeys.keys(),
        ...noteChanged,
        ...Object.keys(pending),
      ])) {
        const path = editKeys.get(key) || state[key]?.path;
        const file = path && vault.getAbstractFileByPath(path);
        if (file?.stat && !file.children && allowed(file.path))
          locals.set(key, file);
      }
    }

    let sent = 0,
      received = 0,
      conflicts = 0,
      mergedCount = 0,
      skipped = 0;
    const edgesOf = (key) => listing.mergeEdges.get(key) || null;
    const keys = new Set();
    const active = this.app.workspace.getActiveFile?.();
    if (active && allowed(active.path)) {
      const activeKey = await noteKey(active.path);
      if (locals.has(activeKey)) keys.add(activeKey);
    }
    for (const key of editKeys.keys()) if (locals.has(key)) keys.add(key);
    for (const key of locals.keys()) keys.add(key);
    for (const key of full ? noteGroups.keys() : noteChanged) keys.add(key);
    for (const key of Object.keys(pending)) {
      if (!encrypted || state[key]?.encrypted) keys.add(key);
    }

    // ---------- 阶段 A：极速本地 stat 扫描与传输任务规划 ----------
    const items = [];
    const uploadTasks = [];
    const pendingDeleteItems = [];
    const prefetchFsIds = new Set();

    for (const key of keys) {
      if (this.closed) throw new Error("同步已停止");
      const file = locals.get(key);
      const base = state[key];
      if (!file && base && !base.path) {
        skipped++;
        continue;
      }
      const versions = noteGroups.get(key) || new Map();
      if (base && (!encrypted || base.encrypted) && !versions.has(base.id)) {
        skipped++;
        continue;
      }
      const effectiveBase =
        base && (!encrypted || base.encrypted) ? base : undefined;
      if (!file && !effectiveBase && !versions.size) continue;
      if (file && file.stat.size > limit) {
        skipped++;
        continue;
      }

      // stat 缓存命中：本地 mtime 与 size 未变、非编辑触发且云端版本存在时跳过 readBinary 与 md5
      const statHit = Boolean(
        file &&
          effectiveBase?.hash &&
          effectiveBase.path === file.path &&
          !editKeys.has(key) &&
          Number.isFinite(file.stat?.mtime) &&
          effectiveBase.statMtime === file.stat.mtime &&
          effectiveBase.statSize === file.stat.size &&
          versions.has(effectiveBase.id),
      );

      let local = null;
      let hash = null;
      if (statHit) {
        hash = effectiveBase.hash;
        // 进一步快速短路：本地未变、云端无新分支、无待删除记录时零开销直接跳过
        const removal = pending[key];
        if (!removal && versions.size) {
          const quickHeads = orderNoteHeads(versions, edgesOf(key));
          const seenSet = new Set(effectiveBase.seen || []);
          const hasUnseenConflict = quickHeads
            .slice(1)
            .some((h) => !seenSet.has(h.id));
          if (
            quickHeads.length &&
            quickHeads[0].id === effectiveBase.id &&
            !hasUnseenConflict
          ) {
            continue;
          }
        }
      } else if (file) {
        const pre = preloadedReads.get(file.path);
        if (
          pre &&
          pre.size === file.stat.size &&
          pre.mtime === file.stat.mtime
        ) {
          local = pre.bytes;
          hash = pre.hash;
        } else {
          local = new Uint8Array(await vault.readBinary(file));
          hash = md5(local);
        }
      }

      const path = file?.path || effectiveBase?.path;
      if (file && (await noteKey(path)) !== key) {
        skipped++;
        continue;
      }
      const removal = pending[key];
      const deleting = Boolean(
        !file &&
          removal &&
          effectiveBase?.hash &&
          effectiveBase.path &&
          !vault.getAbstractFileByPath(effectiveBase.path),
      );
      if (deleting && ((await noteKey(path)) !== key || !allowed(path))) {
        throw new Error("本地版本记录异常");
      }

      // 加密模式下无本地账本但云端已有版本：先预拉解密比对，避免随机 IV 造成重复上传
      const deferCompareBeforeUpload = Boolean(
        encrypted && !effectiveBase && file && versions.size > 0,
      );

      const item = {
        key,
        file,
        base: effectiveBase,
        versions,
        local,
        hash,
        path,
        removal,
        deleting,
        statHit,
        deferCompareBeforeUpload,
      };
      items.push(item);

      if (deleting) {
        pendingDeleteItems.push(item);
      } else if (file && hash !== effectiveBase?.hash && !deferCompareBeforeUpload) {
        const parent = effectiveBase?.id || root;
        const plainBytes = packet(path, parent, local);
        const wireBytes = encrypted
          ? await cryptoCtx.seal({
              kind: "note",
              key,
              parent,
              plaintext: plainBytes,
              compressHint: path,
            })
          : plainBytes;
        const id = md5(wireBytes);
        if (versions.has(id)) {
          state[key] = {
            id,
            hash,
            path,
            encrypted,
            statMtime: file.stat?.mtime,
            statSize: file.stat?.size,
            seen: effectiveBase?.seen || [],
          };
          this.markHistoryDirty();
        } else {
          uploadTasks.push({
            item,
            key,
            parent,
            id,
            remotePath:
              dir + "/" + notePrefix + key + "-" + parent + "-" + id + ".bin",
            bytes: wireBytes,
            isDelete: false,
          });
        }
      }

      // 收集本轮可能需要从云端下载的版本 fsId，供批量 filemetas 预取
      if (versions.size) {
        const preHeads = orderNoteHeads(versions, edgesOf(key));
        const seenSet = new Set(effectiveBase?.seen || []);
        for (let i = 0; i < preHeads.length; i++) {
          const h = preHeads[i];
          if (!h.fsId) continue;
          if (i === 0) {
            if (h.id !== effectiveBase?.id || deferCompareBeforeUpload) {
              prefetchFsIds.add(h.fsId);
            }
          } else if (!seenSet.has(h.id)) {
            prefetchFsIds.add(h.fsId);
          }
        }
      }
    }

    // ---------- 阶段 B：全双工并行——并发上传非删除文件 + 批量 filemetas 并发下载 ----------
    const downloadedBytes = new Map();
    const runUploadTask = async (task) => {
      const { item, key, parent, id, remotePath, bytes, isDelete } = task;
      if (!isDelete && item.path) this.uploadingPaths.set(item.path, key);
      try {
        await this.upload(remotePath, bytes, token);
      } finally {
        if (!isDelete && item.path) this.uploadingPaths.delete(item.path);
      }
      item.versions.set(id, { id, parent });
      noteGroups.set(key, item.versions);
      const entry = this.directory.get(this.binding.id);
      if (entry) entry.updated = Math.floor(Date.now() / 1000);
      sent++;
      state[key] = {
        id,
        hash: isDelete ? null : item.hash,
        path: item.path,
        encrypted,
        statMtime: isDelete ? undefined : item.file?.stat?.mtime,
        statSize: isDelete ? undefined : item.file?.stat?.size,
        seen: item.base?.seen || [],
      };
      this.markHistoryDirty();
      await this.flushHistory(false);
    };

    await Promise.all([
      uploadTasks.length
        ? this.uploadPool.map(uploadTasks, runUploadTask, () => this.closed)
        : Promise.resolve(),
      prefetchFsIds.size
        ? this.batchDownload([...prefetchFsIds], token).then((map) => {
            for (const [fsId, bytes] of map) downloadedBytes.set(fsId, bytes);
          })
        : Promise.resolve(),
    ]);

    // ---------- 阶段 C：加密模式下无本地账本但内容与云端不一致的文件补传 ----------
    const decodedVersions = new Map();
    const fetchVersion = async (item, v) => {
      const current = state[item.key];
      if (
        v.id === current?.id &&
        (item.local || current.hash === null || item.statHit)
      ) {
        if (current.hash === null) {
          return { path: item.path, data: new Uint8Array(), deleted: true };
        }
        if (!item.local && item.file) {
          item.local = new Uint8Array(await vault.readBinary(item.file));
        }
        return { path: item.path, data: item.local, deleted: false };
      }
      const cacheId = item.key + ":" + v.id;
      if (decodedVersions.has(cacheId)) return decodedVersions.get(cacheId);
      let rawBytes = downloadedBytes.get(v.fsId);
      if (!rawBytes) {
        rawBytes = await this.download(v.fsId, token);
        downloadedBytes.set(v.fsId, rawBytes);
      }
      const parsed = await this.decodeNoteVersion(
        rawBytes,
        v,
        item.key,
        cryptoCtx,
      );
      decodedVersions.set(cacheId, parsed);
      return parsed;
    };

    const deferredUploadTasks = [];
    for (const item of items) {
      if (!item.deferCompareBeforeUpload) continue;
      const heads = orderNoteHeads(item.versions, edgesOf(item.key));
      if (!heads.length) continue;
      const remoteWinner = await fetchVersion(item, heads[0]);
      const remoteHash = remoteWinner.deleted ? null : md5(remoteWinner.data);
      if (remoteHash !== item.hash) {
        const parent = root;
        const plainBytes = packet(item.path, parent, item.local);
        const wireBytes = await cryptoCtx.seal({
          kind: "note",
          key: item.key,
          parent,
          plaintext: plainBytes,
          compressHint: item.path,
        });
        const id = md5(wireBytes);
        deferredUploadTasks.push({
          item,
          key: item.key,
          parent,
          id,
          remotePath:
            dir + "/" + notePrefix + item.key + "-" + parent + "-" + id + ".bin",
          bytes: wireBytes,
          isDelete: false,
        });
      }
    }
    if (deferredUploadTasks.length) {
      await this.uploadPool.map(
        deferredUploadTasks,
        runUploadTask,
        () => this.closed,
      );
    }

    // ---------- 阶段 D：所有新文件/重命名目标传完后，校验并并发上传删除墓碑 ----------
    const deleteTasks = [];
    for (const item of pendingDeleteItems) {
      if (item.removal.destination) {
        const dest = await noteKey(item.removal.destination);
        const moved = locals.get(dest);
        if (
          !moved ||
          !state[dest]?.hash ||
          moved.stat.size > limit ||
          md5(await vault.readBinary(moved)) !== state[dest].hash
        ) {
          item.skipAfterDeleteCheck = true;
          skipped++;
          continue;
        }
      }
      const parent = item.base?.id || root;
      const plainBytes = packet("\0" + item.path, parent, new Uint8Array());
      const wireBytes = encrypted
        ? await cryptoCtx.seal({
            kind: "note",
            key: item.key,
            parent,
            plaintext: plainBytes,
          })
        : plainBytes;
      const id = md5(wireBytes);
      if (item.versions.has(id)) {
        state[item.key] = {
          id,
          hash: null,
          path: item.path,
          encrypted,
          seen: item.base?.seen || [],
        };
        this.markHistoryDirty();
      } else {
        deleteTasks.push({
          item,
          key: item.key,
          parent,
          id,
          remotePath:
            dir + "/" + notePrefix + item.key + "-" + parent + "-" + id + ".bin",
          bytes: wireBytes,
          isDelete: true,
        });
      }
    }
    if (deleteTasks.length) {
      await this.uploadPool.map(deleteTasks, runUploadTask, () => this.closed);
    }

    // ---------- 阶段 E：三路自动合并、编辑器无感融合、冲突可视化登记与安全落盘 ----------
    const utf8Decoder = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    });
    let addedPendingConflict = false;
    const uploadMergedNote = async (item, parentId, mergedBytes, absorbedId) => {
      const plainBytes = packet(item.path, parentId, mergedBytes);
      const wireBytes = encrypted
        ? await cryptoCtx.seal({
            kind: "note",
            key: item.key,
            parent: parentId,
            plaintext: plainBytes,
            compressHint: item.path,
          })
        : plainBytes;
      const mergedId = md5(wireBytes);
      if (!item.versions.has(mergedId)) {
        await this.upload(
          dir +
            "/" +
            notePrefix +
            item.key +
            "-" +
            parentId +
            "-" +
            mergedId +
            ".bin",
          wireBytes,
          token,
        );
        item.versions.set(mergedId, {
          id: mergedId,
          parent: parentId,
          mergedFrom: [absorbedId],
        });
        noteGroups.set(item.key, item.versions);
        const entry = this.directory.get(this.binding.id);
        if (entry) entry.updated = Math.floor(Date.now() / 1000);
        sent++;
      }
      await this.publishMergeEdge(
        dir,
        item.key,
        absorbedId,
        mergedId,
        token,
        listing.mergeEdges,
      );
      return item.versions.get(mergedId);
    };

    for (const item of items) {
      if (this.closed) throw new Error("同步已停止");
      if (item.skipAfterDeleteCheck) continue;
      const { key, file, versions, removal, deleting } = item;
      const heads = orderNoteHeads(versions, edgesOf(key));
      if (!heads.length) continue;
      const current = state[key];
      let winner = heads[0];
      const seen = new Set(current?.seen || []);
      let incoming = await fetchVersion(item, winner);
      if (file && file.path !== incoming.path)
        throw new Error("同步期间路径变化，请重试");

      if (heads.length === 1 && this.pendingConflicts.has(incoming.path)) {
        this.pendingConflicts.delete(incoming.path);
      }

      for (const other of heads.slice(1)) {
        if (seen.has(other.id)) continue;
        const copy = await fetchVersion(item, other);
        if (
          !copy.deleted &&
          !incoming.deleted &&
          md5(copy.data) === md5(incoming.data)
        ) {
          // 双端内容完全一致（例如加密随机 IV 产生的等值分支），发一条合并边直接收敛
          await this.publishMergeEdge(
            dir,
            key,
            other.id,
            winner.id,
            token,
            listing.mergeEdges,
          );
          seen.add(other.id);
          continue;
        }
        if (
          !copy.deleted &&
          (incoming.deleted || md5(copy.data) !== md5(incoming.data))
        ) {
          let handledByMerge = false;
          if (!incoming.deleted && isMergeableTextPath(incoming.path)) {
            let baseText = "";
            let leftText = null;
            let rightText = null;
            try {
              leftText = utf8Decoder.decode(incoming.data);
              rightText = utf8Decoder.decode(copy.data);
              const lca = findCommonAncestor(versions, winner, other, root);
              if (lca) {
                const baseVer = await fetchVersion(item, lca);
                if (!baseVer.deleted) {
                  baseText = utf8Decoder.decode(baseVer.data);
                }
              }
            } catch {
              leftText = null;
              rightText = null;
            }
            if (leftText !== null && rightText !== null) {
              const mergeRes = threeWayMergeText(
                baseText,
                leftText,
                rightText,
                {
                  leftLabel: "主版本 (" + winner.id.slice(0, 8) + ")",
                  rightLabel: "并行版本 (" + other.id.slice(0, 8) + ")",
                },
              );
              if (mergeRes.ok) {
                // 第 1 层：非重叠改动全自动无感三路合并，零冲突副本
                const mergedBytes = encode(mergeRes.merged);
                winner = await uploadMergedNote(
                  item,
                  winner.id,
                  mergedBytes,
                  other.id,
                );
                incoming = {
                  path: incoming.path,
                  deleted: false,
                  data: mergedBytes,
                };
                mergedCount++;
                handledByMerge = true;
              } else if (this.conflictMode === "inline") {
                // 第 3 层可选模式：行内写入 <<<<<<< / ======= / >>>>>>> 标记并收敛版本图
                const markedBytes = encode(mergeRes.merged);
                winner = await uploadMergedNote(
                  item,
                  winner.id,
                  markedBytes,
                  other.id,
                );
                incoming = {
                  path: incoming.path,
                  deleted: false,
                  data: markedBytes,
                };
                conflicts++;
                handledByMerge = true;
              } else {
                // 第 3 层默认模式：落盘安全兜底副本 + 登记可视化对比合并弹窗条目
                const target = copy.path.replace(
                  /(\.[^.]+)$/,
                  ".sync-conflict-" + other.id.slice(0, 12) + "$1",
                );
                const existing = vault.getAbstractFileByPath(target);
                if (!existing) await this.create(target, copy.data);
                else if (md5(await vault.readBinary(existing)) !== md5(copy.data))
                  throw new Error("冲突副本已编辑，请先改名");
                this.pendingConflicts.set(incoming.path, {
                  path: incoming.path,
                  key,
                  winnerId: winner.id,
                  otherId: other.id,
                  baseText,
                  leftText,
                  rightText,
                  chunks: mergeRes.chunks,
                  conflictCount: mergeRes.conflictCount,
                  eol: mergeRes.eol,
                  conflictFile: target,
                  encrypted,
                });
                addedPendingConflict = true;
                conflicts++;
                handledByMerge = true;
              }
            }
          }
          if (!handledByMerge) {
            const target = copy.path.replace(
              /(\.[^.]+)$/,
              ".sync-conflict-" + other.id.slice(0, 12) + "$1",
            );
            const existing = vault.getAbstractFileByPath(target);
            if (!existing) await this.create(target, copy.data);
            else if (md5(await vault.readBinary(existing)) !== md5(copy.data))
              throw new Error("冲突副本已编辑，请先改名");
            conflicts++;
          }
        }
        seen.add(other.id);
      }

      const nextHash = incoming.deleted ? null : md5(incoming.data);
      let wroteFile = false;
      let fusedInEditor = false;
      if (nextHash !== item.hash) {
        if (this.closed) throw new Error("同步已停止");
        if (!file) {
          await this.create(incoming.path, incoming.data);
          wroteFile = true;
        } else {
          if (!item.local) {
            item.local = new Uint8Array(await vault.readBinary(file));
          }
          if (
            file.path !== item.path ||
            md5(await vault.readBinary(file)) !== item.hash
          ) {
            this.dirty.set(md5(item.path), item.path);
            this.queued = true;
            skipped++;
            continue;
          }
          // 第 2 层：若活动编辑器存在未落盘输入，尝试三路合并并以最小行补丁无感缝合（不跳光标）
          const pendingView = findPendingMarkdownView(
            this.app.workspace,
            file,
            item.local,
          );
          if (pendingView) {
            let fused = false;
            if (!incoming.deleted) {
              try {
                const diskBase = utf8Decoder.decode(item.local);
                const editorText = pendingView.editor.getValue();
                const remoteText = utf8Decoder.decode(incoming.data);
                const liveMerge = threeWayMergeText(
                  diskBase,
                  editorText,
                  remoteText,
                );
                if (
                  liveMerge.ok &&
                  applyEditorPatches(
                    pendingView.editor,
                    editorText,
                    liveMerge.merged,
                  )
                ) {
                  fused = true;
                  fusedInEditor = true;
                  mergedCount++;
                  // 标记脏路径，等编辑器落盘后直接以 winner.id 为父节点单线上传融合结果
                  this.dirty.set(md5(item.path), item.path);
                }
              } catch {
                fused = false;
              }
            }
            if (!fused) {
              this.dirty.set(md5(item.path), item.path);
              continue;
            }
          } else if (incoming.deleted) {
            await vault.trash(file, false);
            wroteFile = true;
          } else if (file.extension.toLowerCase() === "md") {
            await vault.process(file, (text) => {
              if (
                md5(encode(text)) !== item.hash ||
                editorHasPendingText(this.app.workspace, file, item.local)
              ) {
                throw new Error("笔记正在编辑，稍后重试");
              }
              return utf8Decoder.decode(incoming.data);
            });
            wroteFile = true;
          } else {
            await vault.modifyBinary(file, toArrayBuffer(incoming.data));
            wroteFile = true;
          }
        }
        received++;
      }

      const latestFile = incoming.deleted
        ? null
        : vault.getAbstractFileByPath(incoming.path) || file;
      const latestMtime = fusedInEditor ? undefined : latestFile?.stat?.mtime;
      const latestSize = fusedInEditor ? undefined : latestFile?.stat?.size;
      if (
        !current?.path ||
        current.id !== winner.id ||
        current.hash !== nextHash ||
        current.encrypted !== encrypted ||
        seen.size !== (current.seen?.length || 0) ||
        wroteFile ||
        fusedInEditor ||
        (latestMtime !== undefined && current.statMtime !== latestMtime)
      ) {
        state[key] = {
          id: winner.id,
          path: incoming.path,
          hash: nextHash,
          encrypted,
          statMtime: latestMtime,
          statSize: latestSize,
          seen: [...seen],
        };
        this.markHistoryDirty();
        await this.flushHistory(false);
      }
      if (
        pending[key] &&
        (state[key]?.hash === null ||
          (pending[key] === removal &&
            (deleting || vault.getAbstractFileByPath(item.path))))
      ) {
        delete pending[key];
        this.saveRemovals();
      }
    }

    // ---------- 阶段 F：明文仓库一键开启加密过渡期——兼容捞取旧 obs1- 中尚未迁移的文件 ----------
    if (encrypted && full && listing.groups.size) {
      const legacyToFetch = [];
      for (const [legacyKey, legacyVersions] of listing.groups) {
        if (!legacyVersions.size) continue;
        const legacyHeads = orderNoteHeads(legacyVersions);
        if (!legacyHeads.length || !legacyHeads[0].fsId) continue;
        legacyToFetch.push({ legacyKey, head: legacyHeads[0] });
      }
      if (legacyToFetch.length) {
        const legacyMap = await this.batchDownload(
          legacyToFetch.map((x) => x.head.fsId),
          token,
        );
        const migrateUploadTasks = [];
        for (const { legacyKey, head } of legacyToFetch) {
          const raw = legacyMap.get(head.fsId);
          if (!raw) continue;
          let parsed;
          try {
            parsed = unpack(raw, head, legacyKey);
          } catch {
            continue;
          }
          if (parsed.deleted) continue;
          const encKey = await noteKey(parsed.path);
          if (noteGroups.has(encKey) || state[encKey]?.encrypted) continue;
          if (vault.getAbstractFileByPath(parsed.path)) continue;
          await this.create(parsed.path, parsed.data);
          received++;
          const migratedFile = vault.getAbstractFileByPath(parsed.path);
          const dataHash = md5(parsed.data);
          const plainBytes = packet(parsed.path, root, parsed.data);
          const wireBytes = await cryptoCtx.seal({
            kind: "note",
            key: encKey,
            parent: root,
            plaintext: plainBytes,
            compressHint: parsed.path,
          });
          const newId = md5(wireBytes);
          const versions = noteGroups.get(encKey) || new Map();
          migrateUploadTasks.push({
            item: {
              key: encKey,
              file: migratedFile,
              base: undefined,
              versions,
              local: parsed.data,
              hash: dataHash,
              path: parsed.path,
            },
            key: encKey,
            parent: root,
            id: newId,
            remotePath:
              dir + "/" + notePrefix + encKey + "-" + root + "-" + newId + ".bin",
            bytes: wireBytes,
            isDelete: false,
          });
        }
        if (migrateUploadTasks.length) {
          await this.uploadPool.map(
            migrateUploadTasks,
            runUploadTask,
            () => this.closed,
          );
        }
      }
    }

    // ---------- 阶段 G：第三方插件并发加密/明文同步 ----------
    const scanLocalAddons = Boolean(
      this.syncAddons &&
        (full ||
          this.addonRescan ||
          (mode === "resume" && Date.now() - (this.lastAddonScan || 0) >= 5000)),
    );
    const addonResult = await reconcileAddons(this, {
      token,
      dir,
      scope,
      addonGroups: encrypted ? listing.encAddonGroups : listing.addonGroups,
      addonChanged: encrypted ? listing.encAddonChanged : listing.addonChanged,
      mergeEdges: listing.mergeEdges,
      legacyAddonGroups: encrypted ? listing.addonGroups : null,
      cryptoCtx,
      scanLocal: scanLocalAddons,
      full,
    });
    if (scanLocalAddons) {
      this.lastAddonScan = Date.now();
      this.addonRescan = false;
    }

    await this.flushHistory(true);

    this.cache = {
      scope,
      groups: listing.groups,
      addonGroups: listing.addonGroups,
      encGroups: listing.encGroups,
      encAddonGroups: listing.encAddonGroups,
      mergeEdges: listing.mergeEdges,
      newest: listing.newest,
      recent: listing.recent,
      started: listing.started,
    };
    const addonActivity = Boolean(
      addonResult.sent ||
        addonResult.received ||
        addonResult.removed ||
        addonResult.conflicts ||
        addonResult.merged ||
        addonResult.skipped,
    );
    this.hadActivity = Boolean(
      sent || received || conflicts || mergedCount || skipped || addonActivity,
    );
    let summary =
      "上传 " +
      sent +
      "，下载 " +
      received +
      "，冲突副本 " +
      conflicts +
      "，跳过 " +
      skipped;
    if (mergedCount) {
      summary += "，自动合并 " + mergedCount;
    }
    if (addonActivity) {
      const parts = [];
      if (addonResult.sent) parts.push("上传 " + addonResult.sent);
      if (addonResult.received) parts.push("更新 " + addonResult.received);
      if (addonResult.merged) parts.push("自动合并 " + addonResult.merged);
      if (addonResult.removed) parts.push("卸载 " + addonResult.removed);
      if (addonResult.conflicts) parts.push("配置冲突 " + addonResult.conflicts);
      if (addonResult.skipped) parts.push("跳过 " + addonResult.skipped);
      summary += "；插件：" + parts.join("，");
    }
    if (addedPendingConflict && !this.closed) {
      new Notice(
        "检测到同行重叠冲突，请在插件设置或命令面板运行「解决同步冲突」进行可视化合并",
      );
    }
    if (addonResult.needRestart.length) {
      summary += "（部分插件需重启生效）";
      if (!this.closed) {
        new Notice(
          "插件 " +
            addonResult.needRestart.join("、") +
            " 已同步，请重启 Obsidian 以生效",
        );
      }
    }
    if (
      conflicts ||
      addonResult.conflicts ||
      ((skipped || addonResult.skipped) && this.message !== summary)
    )
      new Notice(summary);
    return summary;
  }
  async start() {
    if (!/^[\p{L}\p{N} _-]{1,12}$/u.test(this.appName))
      throw new Error("请检查应用名称");
    if (!this.appKey || !this.secret)
      throw new Error("请填写 AppKey 和 SecretKey");
    this.resetSync();
    this.profile = this.verifiedToken = undefined;
    this.directory.clear();
    this.loadedDirectory = false;
    this.session = undefined;
    this.persist();
    const { result } = await json(
      "生成设备码",
      endpoint(oauth + "/device/code", {
        response_type: "device_code",
        client_id: this.appKey,
        scope: "basic,netdisk",
      }),
    );
    if (!result.device_code || !result.user_code || !result.verification_url) {
      throw new Error("百度返回的设备授权信息不完整");
    }
    this.session = {
      deviceCode: result.device_code,
      verification: trustedUrl(result.verification_url).href,
      expires: Date.now() + Number(result.expires_in || 300) * 1000,
    };
    return (
      "设备码：" +
      result.user_code +
      "。请打开百度授权页面输入设备码，再返回确认连接。"
    );
  }

  async connect() {
    const session = this.session;
    if (!session?.deviceCode || session.expires <= Date.now())
      throw new Error("请重新生成设备码");
    const { result } = await json(
      "确认授权",
      endpoint(oauth + "/token", {
        grant_type: "device_token",
        code: session.deviceCode,
        client_id: this.appKey,
        client_secret: this.secret,
      }),
    );
    if (!result.access_token) throw new Error("百度未返回访问凭证");
    this.setToken(result);
    return this.refreshDirectory();
  }

  async locateUploadHost(path, uploadid, token, forceRefresh = false) {
    if (
      !forceRefresh &&
      this.uploadHostCache &&
      Date.now() < this.uploadHostCache.expires
    ) {
      return this.uploadHostCache.host;
    }
    if (!forceRefresh && this.locateHostPromise) {
      return this.locateHostPromise;
    }
    const req = (async () => {
      const { result: location } = await json(
        "获取上传域名",
        endpoint("https://d.pcs.baidu.com/rest/2.0/pcs/file", {
          method: "locateupload",
          appid: "250528",
          access_token: token,
          path,
          uploadid,
          upload_version: "2.0",
        }),
      );
      if (!location.host) throw new Error("百度未返回上传域名");
      const host = trustedUrl("https://" + location.host);
      this.uploadHostCache = { host, expires: Date.now() + 5 * 60 * 1000 };
      return host;
    })();
    this.locateHostPromise = req;
    try {
      return await req;
    } finally {
      if (this.locateHostPromise === req) this.locateHostPromise = null;
    }
  }

  async upload(path, bytes, token) {
    const blocks = [];
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      blocks.push(md5(bytes.subarray(offset, offset + chunkSize)));
    }
    const fields = {
      path,
      size: String(bytes.length),
      isdir: "0",
      rtype: "3",
      block_list: JSON.stringify(blocks),
    };
    const rest = (method) => endpoint(xpan, { method, access_token: token });
    const { result: init } = await json(
      "预上传",
      rest("precreate"),
      postForm({ ...fields, autoinit: "1" }),
    );
    if (!init.uploadid) {
      if (Number(init.return_type) === 2) return;
      throw new Error("百度未返回上传任务编号");
    }
    if (!Array.isArray(init.block_list))
      throw new Error("百度未返回待上传分片列表");
    if (init.block_list.length) {
      const usedCache = Boolean(
        this.uploadHostCache && Date.now() < this.uploadHostCache.expires,
      );
      let host = await this.locateUploadHost(path, init.uploadid, token, false);
      const uploadOnePart = async (index, targetHost) => {
        if (this.closed) throw new Error("同步已停止");
        if (!Number.isInteger(index) || !blocks[index])
          throw new Error("分片编号异常");
        const chunk = bytes.subarray(
          index * chunkSize,
          (index + 1) * chunkSize,
        );
        const url = endpoint(targetHost.origin + "/rest/2.0/pcs/superfile2", {
          method: "upload",
          type: "tmpfile",
          access_token: token,
          path,
          uploadid: init.uploadid,
          partseq: String(index),
        });
        const boundary = "ObsidianSync" + blocks[index];
        const head =
          "--" +
          boundary +
          "\r\n" +
          'Content-Disposition: form-data; name="file"; filename="block.bin"\r\n' +
          "Content-Type: application/octet-stream\r\n\r\n";
        const tail = "\r\n--" + boundary + "--\r\n";
        const { result: part } = await json("上传分片", url, {
          method: "POST",
          contentType: "multipart/form-data; boundary=" + boundary,
          body: join(encode(head), chunk, encode(tail)).buffer,
        });
        if (part.md5 !== blocks[index])
          throw new Error("分片的 MD5 与百度返回值不一致");
      };

      const sendParts = async (targetHost) => {
        if (init.block_list.length === 1) {
          await uploadOnePart(init.block_list[0], targetHost);
        } else {
          await this.chunkPool.map(
            init.block_list,
            (idx) => uploadOnePart(idx, targetHost),
            () => this.closed,
          );
        }
      };

      try {
        await sendParts(host);
      } catch (error) {
        if (!usedCache || this.closed) throw error;
        // 缓存的上传节点失效时刷新节点并重试一次
        this.uploadHostCache = null;
        host = await this.locateUploadHost(path, init.uploadid, token, true);
        await sendParts(host);
      }
    }
    await json(
      "创建版本文件",
      rest("create"),
      postForm({ ...fields, uploadid: init.uploadid }),
    );
  }
  async fetchDownloadLinks(fsIds, token) {
    const unique = [
      ...new Set(fsIds.filter((id) => id !== undefined && id !== null).map(String)),
    ];
    const links = new Map();
    if (!unique.length) return links;
    const batches = chunkArray(unique, 100);
    await this.downloadPool.map(
      batches,
      async (batch) => {
        const { raw } = await json(
          "查询版本文件",
          endpoint("https://pan.baidu.com/rest/2.0/xpan/multimedia", {
            method: "filemetas",
            access_token: token,
            fsids: "[" + batch.join(",") + "]",
            dlink: "1",
          }),
        );
        const parsed = JSON.parse(
          raw.replace(/"fs_id"\s*:\s*(\d+)/g, '"fs_id":"$1"'),
        );
        const list = Array.isArray(parsed.list) ? parsed.list : [];
        if (list.length === 1 && batch.length === 1 && list[0]?.dlink) {
          links.set(batch[0], list[0].dlink);
          return;
        }
        for (const entry of list) {
          if (entry?.fs_id && entry?.dlink) {
            links.set(String(entry.fs_id), entry.dlink);
          }
        }
      },
      () => this.closed,
    );
    return links;
  }
  async fetchByLink(link, token) {
    const url = trustedUrl(link);
    url.hash = "";
    const separator = url.search ? "&" : "?";
    const response = await send(
      "下载版本文件",
      url.href + separator + "access_token=" + encodeURIComponent(token),
    );
    if (response.status !== 200)
      throw new Error("下载版本文件：HTTP " + response.status);
    return new Uint8Array(response.arrayBuffer);
  }
  async batchDownload(fsIds, token) {
    const unique = [
      ...new Set(fsIds.filter((id) => id !== undefined && id !== null).map(String)),
    ];
    const result = new Map();
    if (!unique.length) return result;
    const links = await this.fetchDownloadLinks(unique, token);
    await this.downloadPool.map(
      unique,
      async (fsId) => {
        let link = links.get(fsId);
        if (!link) {
          const fallback = await this.fetchDownloadLinks([fsId], token);
          link = fallback.get(fsId);
        }
        if (!link) throw new Error("百度未返回文件下载地址");
        result.set(fsId, await this.fetchByLink(link, token));
      },
      () => this.closed,
    );
    return result;
  }
  async download(fsId, token) {
    const links = await this.fetchDownloadLinks([fsId], token);
    const link = links.get(String(fsId));
    if (!link) throw new Error("百度未返回文件下载地址");
    return this.fetchByLink(link, token);
  }
};
