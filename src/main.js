import { Plugin, requestUrl, Notice } from "obsidian";
import { md5 } from "js-md5";
import { NetdiskSettingsTab, ReceivePairing } from "./settings";
import {
  addToCatalog,
  identity,
  legacyId,
  markerFile,
  newVaultId,
  vaultName,
} from "./catalog";
import { managedVaults, manageVault } from "./management";
import { decryptPairing, generatePairing } from "./pairing";
import { reconcileAddons } from "./addons";
import { normalizeExcluded } from "./addon-files";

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
function editorHasPendingText(workspace, file, bytes) {
  if (file.extension.toLowerCase() !== "md") return false;
  const leaves = workspace.getLeavesOfType?.("markdown") || [];
  for (const { view } of leaves) {
    if (
      view.file?.path !== file.path ||
      !view.editor ||
      view.getMode?.() === "preview"
    )
      continue;
    const disk = new TextDecoder().decode(bytes).replace(/\r\n/g, "\n");
    if (view.editor.getValue().replace(/\r\n/g, "\n") !== disk) return true;
  }
  return false;
}
function packet(path, parent, bytes) {
  return join(encode(parent + "\n" + path + "\n"), bytes);
}
function unpack(bytes, entry, key) {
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
    md5(bytes) !== entry.id ||
    md5(path) !== key ||
    !allowed(path)
  ) {
    throw new Error("云端版本校验失败");
  }
  return { path, deleted, data: bytes.slice(end + 1) };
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
      if (typeof data === "string" && data.length < 1800)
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
      // A newly created file may be moved or removed before its first upload commits.
      const uploading = this.uploading;
      if (
        uploading &&
        (uploading === path || uploading.startsWith(path + "/"))
      ) {
        pending[md5(uploading)] = {
          destination: destination
            ? destination + uploading.slice(path.length)
            : null,
        };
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
  forgetAccount() {
    this.resetSync();
    this.profile = this.verifiedToken = this.session = undefined;
    this.directory = new Map();
    this.loadedDirectory = false;
    this.secret = "";
    this.expectedOwner = undefined;
    this.persist();
    return "已清除本仓库的百度授权";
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
  }
  async access() {
    if (!this.session?.token) throw new Error("请先授权");
    if (Date.now() + 300000 >= this.session.expires) {
      const { result } = await json(
        "续期",
        endpoint(oauth + "/token", {
          grant_type: "refresh_token",
          refresh_token: this.session.refresh,
          client_id: this.appKey,
          client_secret: this.secret,
        }),
      );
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
  async bindVault({ id, name, group }) {
    if (this.binding || this.legacyGroup) throw new Error("请先解除原仓库绑定");
    await this.refreshDirectory();
    const existing = Boolean(id);
    if (existing) {
      const item = this.directory.get(id);
      if (!item) throw new Error("找不到该云端仓库，请刷新后重试");
      if (item.trashed)
        throw new Error("该云端仓库已移入回收站或已删除，无法绑定");
      if (!item.name && legacyId(group) !== id)
        throw new Error("原同步组名称与仓库编号不符");
      name = item.name || vaultName(group);
    } else {
      name = vaultName(name);
      id = newVaultId();
    }
    const binding = { id, name, owner: this.profile.key };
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
    // Reconcile publishes a missing marker only after the binding is durable.
    return this.sync();
  }
  async makePairing() {
    return generatePairing(this);
  }
  async importPairing(link, code) {
    if (this.session?.token || this.binding || this.legacyGroup)
      throw new Error("请在未绑定、未授权的仓库中配对");
    const config = await decryptPairing(link, code);
    this.resetSync();
    Object.assign(this, config);
    this.persist();
    return this.start();
  }
  async list(dir, prefix, token, previous, collect) {
    const directory = previous ? this.directory : new Map();
    const groups = previous?.groups || new Map();
    const changed = new Set();
    const addonPrefix =
      prefix && prefix.startsWith("obs1-") ? "bvs3-" + prefix.slice(5) : null;
    const addonGroups = previous?.addonGroups || new Map();
    const addonChanged = new Set();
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
        const isNote = name.startsWith(prefix);
        const isAddon = !isNote && addonPrefix && name.startsWith(addonPrefix);
        if (!isNote && !isAddon) continue;
        const match =
          /^([a-f0-9]{32})-([a-f0-9]{32})-([a-f0-9]{32})\.bin$/.exec(
            name.slice((isNote ? prefix : addonPrefix).length),
          );
        if (!match || !/^\d+$/.test(file.fs_id)) continue;
        const [, key, parent, id] = match;
        const targetGroups = isNote ? groups : addonGroups;
        const targetChanged = isNote ? changed : addonChanged;
        if (!targetGroups.has(key)) targetGroups.set(key, new Map());
        if (!targetGroups.get(key).has(id)) targetChanged.add(key);
        targetGroups.get(key).set(id, { id, parent, fsId: file.fs_id });
      }
      if (files.length < pageSize) break;
      // Read through timestamp ties. If a burst filled the page, catch up in one full scan.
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
    await vault.createBinary(path, bytes.buffer);
  }
  async sync(mode = "full", edits = new Map()) {
    try {
      return await this.reconcile(mode, edits);
    } catch (error) {
      this.cache = null;
      throw error;
    }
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
    // Check the latest control markers even for an edit with a warm cache.
    const listing = await this.list(dir, prefix, token, cached);
    const remote = this.directory.get(this.binding.id);
    if (remote?.trashed || (!remote && Object.keys(state).length)) {
      this.resetSync();
      this.persist();
      throw new Error(
        "云端仓库已移入回收站、已删除或不可用，已暂停同步并保留本地文件",
      );
    }
    this.lastCheck = Date.now();
    const { groups, changed, full } = listing;
    if (full && !this.directory.get(this.binding.id)?.name) {
      await this.publishMarker(this.binding.id, this.binding.name);
    }
    const locals = new Map();
    if (full) {
      for (const f of vault.getFiles())
        if (allowed(f.path)) locals.set(md5(f.path), f);
    } else {
      for (const key of new Set([
        ...edits.keys(),
        ...changed,
        ...Object.keys(pending),
      ])) {
        const path = edits.get(key) || state[key]?.path;
        const file = path && vault.getAbstractFileByPath(path);
        if (file?.stat && !file.children && allowed(file.path))
          locals.set(key, file);
      }
    }
    let sent = 0,
      received = 0,
      conflicts = 0,
      skipped = 0;
    const keys = new Set();
    const active = this.app.workspace.getActiveFile?.();
    if (active && locals.has(md5(active.path))) keys.add(md5(active.path));
    for (const key of edits.keys()) if (locals.has(key)) keys.add(key);
    for (const key of locals.keys()) keys.add(key);
    for (const key of full ? groups.keys() : changed) keys.add(key);
    for (const key of Object.keys(pending)) keys.add(key);
    for (const key of keys) {
      if (this.closed) throw new Error("同步已停止");
      const file = locals.get(key);
      const base = state[key];
      if (!file && base && !base.path) {
        skipped++;
        continue;
      }
      const versions = groups.get(key) || new Map();
      if (base && !versions.has(base.id)) {
        skipped++;
        continue;
      }
      if (!file && !base && !versions.size) continue;
      if (file && file.stat.size > limit) {
        skipped++;
        continue;
      }
      const local = file && new Uint8Array(await vault.readBinary(file));
      const hash = local ? md5(local) : null;
      const path = file?.path || base?.path;
      if (file && md5(path) !== key) {
        skipped++;
        continue;
      }
      const removal = pending[key];
      const deleting =
        !file &&
        removal &&
        base?.hash &&
        base.path &&
        !vault.getAbstractFileByPath(base.path);
      if (deleting && removal.destination) {
        const dest = md5(removal.destination);
        const moved = locals.get(dest);
        if (
          !moved ||
          !state[dest]?.hash ||
          moved.stat.size > limit ||
          md5(await vault.readBinary(moved)) !== state[dest].hash
        ) {
          skipped++;
          continue;
        }
      }
      if (deleting && (md5(path) !== key || !allowed(path)))
        throw new Error("本地版本记录异常");
      if ((file && hash !== base?.hash) || deleting) {
        const parent = base?.id || root;
        const bytes = deleting
          ? packet("\0" + path, parent, new Uint8Array())
          : packet(path, parent, local);
        const id = md5(bytes);
        if (!versions.has(id)) {
          this.uploading = deleting ? undefined : path;
          try {
            await this.upload(
              dir + "/" + prefix + key + "-" + parent + "-" + id + ".bin",
              bytes,
              token,
            );
          } finally {
            this.uploading = undefined;
          }
          versions.set(id, { id, parent });
          groups.set(key, versions);
          const entry = this.directory.get(this.binding.id);
          if (entry) entry.updated = Math.floor(Date.now() / 1000);
          sent++;
        }
        state[key] = { id, hash, path, seen: base?.seen || [] };
        await this.saveData(this.history);
      }
      const parents = new Set([...versions.values()].map((v) => v.parent));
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
      if (!heads.length) continue;
      const current = state[key];
      const winner = heads[0];
      const fetchVersion = async (v) => {
        if (v.id === current?.id && (local || current.hash === null))
          return { path, data: local, deleted: current.hash === null };
        return unpack(await this.download(v.fsId, token), v, key);
      };
      const seen = new Set(current?.seen || []);
      const incoming = await fetchVersion(winner);
      if (file && file.path !== incoming.path)
        throw new Error("同步期间路径变化，请重试");
      for (const other of heads.slice(1)) {
        if (seen.has(other.id)) continue;
        const copy = await fetchVersion(other);
        if (
          !copy.deleted &&
          (incoming.deleted || md5(copy.data) !== md5(incoming.data))
        ) {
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
        seen.add(other.id);
      }
      const nextHash = incoming.deleted ? null : md5(incoming.data);
      if (nextHash !== hash) {
        if (this.closed) throw new Error("同步已停止");
        if (!file) await this.create(incoming.path, incoming.data);
        else {
          if (
            file.path !== path ||
            md5(await vault.readBinary(file)) !== hash
          ) {
            this.dirty.set(key, path);
            this.queued = true;
            skipped++;
            continue;
          }
          // Obsidian can still have keystrokes in its editor before vault.modify fires.
          if (editorHasPendingText(this.app.workspace, file, local)) {
            this.dirty.set(key, path);
            continue;
          }
          if (incoming.deleted) {
            await vault.trash(file, false);
          } else if (file.extension.toLowerCase() === "md") {
            await vault.process(file, (text) => {
              if (
                md5(encode(text)) !== hash ||
                editorHasPendingText(this.app.workspace, file, local)
              ) {
                throw new Error("笔记正在编辑，稍后重试");
              }
              return new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: true,
              }).decode(incoming.data);
            });
          } else await vault.modifyBinary(file, incoming.data.buffer);
        }
        received++;
      }
      if (
        !current?.path ||
        current.id !== winner.id ||
        seen.size !== current.seen?.length
      ) {
        state[key] = {
          id: winner.id,
          path: incoming.path,
          hash: nextHash,
          seen: [...seen],
        };
        await this.saveData(this.history);
      }
      if (
        pending[key] &&
        (state[key]?.hash === null ||
          (pending[key] === removal &&
            (deleting || vault.getAbstractFileByPath(path))))
      ) {
        delete pending[key];
        this.saveRemovals();
      }
    }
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
      addonGroups: listing.addonGroups,
      addonChanged: listing.addonChanged,
      scanLocal: scanLocalAddons,
      full,
    });
    if (scanLocalAddons) {
      this.lastAddonScan = Date.now();
      this.addonRescan = false;
    }
    this.cache = {
      scope,
      groups,
      addonGroups: listing.addonGroups,
      newest: listing.newest,
      recent: listing.recent,
      started: listing.started,
    };
    const addonActivity = Boolean(
      addonResult.sent ||
        addonResult.received ||
        addonResult.removed ||
        addonResult.conflicts ||
        addonResult.skipped,
    );
    this.hadActivity = Boolean(
      sent || received || conflicts || skipped || addonActivity,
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
    if (addonActivity) {
      const parts = [];
      if (addonResult.sent) parts.push("上传 " + addonResult.sent);
      if (addonResult.received) parts.push("更新 " + addonResult.received);
      if (addonResult.removed) parts.push("卸载 " + addonResult.removed);
      if (addonResult.conflicts) parts.push("配置冲突 " + addonResult.conflicts);
      if (addonResult.skipped) parts.push("跳过 " + addonResult.skipped);
      summary += "；插件：" + parts.join("，");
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
      const { result: location } = await json(
        "获取上传域名",
        endpoint("https://d.pcs.baidu.com/rest/2.0/pcs/file", {
          method: "locateupload",
          appid: "250528",
          access_token: token,
          path,
          uploadid: init.uploadid,
          upload_version: "2.0",
        }),
      );
      if (!location.host) throw new Error("百度未返回上传域名");
      const host = trustedUrl("https://" + location.host);
      for (const index of init.block_list) {
        if (this.closed) throw new Error("同步已停止");
        if (!Number.isInteger(index) || !blocks[index])
          throw new Error("分片编号异常");
        const chunk = bytes.subarray(
          index * chunkSize,
          (index + 1) * chunkSize,
        );
        const url = endpoint(host.origin + "/rest/2.0/pcs/superfile2", {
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
      }
    }
    await json(
      "创建版本文件",
      rest("create"),
      postForm({ ...fields, uploadid: init.uploadid }),
    );
  }
  async download(fsId, token) {
    const { result } = await json(
      "查询版本文件",
      endpoint("https://pan.baidu.com/rest/2.0/xpan/multimedia", {
        method: "filemetas",
        access_token: token,
        fsids: "[" + fsId + "]",
        dlink: "1",
      }),
    );
    const link = result.list?.[0]?.dlink;
    if (!link) throw new Error("百度未返回文件下载地址");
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
};
