import {
  Plugin,
  PluginSettingTab,
  Setting,
  requestUrl,
  Notice,
} from "obsidian";
import { md5 } from "js-md5";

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

class NetdiskSettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl: el, plugin } = this;
    el.empty();
    el.createEl("p", {
      text: "请使用自己的百度网盘开放平台应用。密钥和令牌在本机明文保存。同步组相同的设备会同步支持的笔记、附件及删除操作，网盘版本未加密。",
    });
    const entry = (label, key, password = false) => {
      new Setting(el).setName(label).addText((input) => {
        input.setValue(plugin[key] || "").onChange((value) => {
          if (plugin.busy) return;
          if (key !== "group") plugin.session = undefined;
          plugin.auto = false;
          plugin.cache = null;
          plugin[key] = value.trim();
          plugin.persist();
        });
        if (password) input.inputEl.type = "password";
        input.inputEl.autocomplete = "off";
        input.setDisabled(Boolean(plugin.busy));
      });
    };
    entry("应用名称（与百度控制台一致）", "appName");
    entry("AppKey", "appKey");
    entry("SecretKey", "secret", true);
    entry("同步组", "group");
    new Setting(el)
      .setName("前台检查间隔")
      .setDesc("仅影响接收端。间隔越短，网络请求和耗电越多。")
      .addDropdown((menu) =>
        menu
          .addOption("1500", "快速 · 1.5 秒")
          .addOption("5000", "均衡 · 5 秒")
          .addOption("15000", "省电 · 15 秒")
          .setValue(String(plugin.interval))
          .onChange((value) => {
            plugin.interval = Number(value);
            plugin.persist();
            plugin.planPoll();
          }),
      );
    const status = el.createEl("p", { text: plugin.message || "等待操作" });
    this.status = status;
    status.setAttr("role", "status");
    if (plugin.session?.verification) {
      el.createEl("a", {
        text: "打开百度授权页面",
        href: plugin.session.verification,
        attr: { target: "_blank", rel: "noopener noreferrer" },
      });
    }
    const action = (label, run) => {
      new Setting(el).addButton((button) =>
        button
          .setButtonText(label)
          .setDisabled(Boolean(plugin.busy))
          .onClick(async () => {
            if (plugin.busy) return;
            plugin.busy = true;
            plugin.message = "正在执行：" + label;
            this.display();
            try {
              plugin.message = await run();
            } catch (error) {
              plugin.message = error.message;
            } finally {
              plugin.busy = false;
              plugin.planPoll();
              if (this.containerEl.isConnected) this.display();
            }
          }),
      );
    };
    action("生成设备码", () => plugin.start());
    action("浏览器授权后，确认连接", () => plugin.connect());
    action("立即双向同步", () => plugin.sync());
    action(plugin.auto ? "暂停自动同步" : "开启自动同步", async () => {
      if (!plugin.session?.token) throw new Error("请先授权");
      plugin.auto = !plugin.auto;
      plugin.persist();
      return plugin.auto ? plugin.sync() : "已暂停";
    });
    action("清除本机授权", async () => {
      plugin.auto = false;
      plugin.session = undefined;
      plugin.secret = "";
      plugin.persist();
      return "已清除本机密钥和令牌";
    });
  }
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
module.exports = class VaultSync extends Plugin {
  async onload() {
    this.storageKey =
      "baidu-sync-v1:" +
      this.app.vault.getName() +
      ":" +
      this.app.vault.configDir +
      ":" +
      (this.app.appId || "");
    const config = JSON.parse(
      this.app.loadLocalStorage(this.storageKey) || "{}",
    );
    this.appName = config.appName || "";
    this.group = config.group || "我的笔记";
    this.secret = config.secret || "";
    this.appKey = config.appKey || "";
    this.session = config.session;
    this.auto = Boolean(config.auto && this.session?.token);
    this.interval = [1500, 5000, 15000].includes(config.interval)
      ? config.interval
      : 1500;
    this.dirty = new Map();
    this.retryCount = 0;
    this.retryAt = 0;
    this.history = (await this.loadData()) || {};
    this.removals = JSON.parse(
      this.app.loadLocalStorage(this.storageKey + ":removed") || "{}",
    );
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
      if (this.closed || !path) return;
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
        if (this.tab.containerEl.querySelector("input:disabled"))
          this.tab.display();
        else this.tab.status.textContent = this.message || "已同步";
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
    return md5(
      this.appKey + "//apps/" + this.appName + "/obs1-" + md5(this.group) + "-",
    );
  }
  persist() {
    const { appName, appKey, secret, group, session, auto } = this;
    this.app.saveLocalStorage(
      this.storageKey,
      JSON.stringify({
        appName,
        appKey,
        secret,
        group,
        session: session?.token ? session : null,
        auto,
        interval: this.interval,
      }),
    );
  }
  setToken(result) {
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
  async list(dir, prefix, token, previous) {
    const groups = previous?.groups || new Map();
    const changed = new Set();
    const pageSize = previous ? 32 : 500;
    let newest = previous?.newest || 0;
    let recent;
    for (let start = 0; ; start += pageSize) {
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
        newest = Math.max(newest, Number(file.server_mtime) || 0);
        const name = file.server_filename || file.path.split("/").pop();
        if (!name.startsWith(prefix)) continue;
        const match =
          /^([a-f0-9]{32})-([a-f0-9]{32})-([a-f0-9]{32})\.bin$/.exec(
            name.slice(prefix.length),
          );
        if (!match || !/^\d+$/.test(file.fs_id)) continue;
        const [, key, parent, id] = match;
        if (!groups.has(key)) groups.set(key, new Map());
        if (!groups.get(key).has(id)) changed.add(key);
        groups.get(key).set(id, { id, parent, fsId: file.fs_id });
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
    return {
      groups,
      newest,
      recent,
      changed,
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
    if (!/^[\p{L}\p{N} _-]{1,12}$/u.test(this.appName) || !this.group.trim())
      throw new Error("请检查应用名称和同步组");
    const token = await this.access();
    const vault = this.app.vault;
    const dir = "/apps/" + this.appName;
    const prefix = "obs1-" + md5(this.group) + "-";
    const scope = this.scope();
    const pending = (this.removals[scope] ||= {});
    const state = (this.history[scope] ||= {});
    const cached =
      mode !== "full" && this.cache?.scope === scope ? this.cache : null;
    // Local revisions have immutable names. Publish immediately using the last known parent.
    const listing =
      mode === "edit" && cached
        ? { ...cached, full: false, changed: new Set() }
        : await this.list(dir, prefix, token, cached);
    if (mode !== "edit" || !cached) this.lastCheck = Date.now();
    const { groups, changed, full } = listing;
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
    this.cache = {
      scope,
      groups,
      newest: listing.newest,
      recent: listing.recent,
      started: listing.started,
    };
    this.hadActivity = Boolean(sent || received || conflicts || skipped);
    const summary =
      "上传 " +
      sent +
      "，下载 " +
      received +
      "，冲突副本 " +
      conflicts +
      "，跳过 " +
      skipped;
    if (conflicts || (skipped && this.message !== summary)) new Notice(summary);
    return summary;
  }
  async start() {
    if (!this.appKey || !this.secret)
      throw new Error("请填写 AppKey 和 SecretKey");
    this.auto = false;
    this.cache = null;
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
    return "百度已授权，可开启自动同步。";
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
