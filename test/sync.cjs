const assert = require("node:assert/strict");
const crypto = require("node:crypto");
let failPart = false,
  reads = 0,
  lists = 0,
  locateCalls = 0,
  filemetasCalls = 0,
  deviceCodeCalls = 0,
  tokenRefreshCalls = 0,
  nextAccessToken = "test",
  throttleRemaining = 0,
  netDelayMs = 0,
  inFlight = 0,
  maxInFlight = 0,
  seq = 100,
  offline = false;
let blockNext,
  failDelete = false;
let uk = "9223372036854775801";
const md5 = (value) => crypto.createHash("md5").update(value).digest("hex");
const requests = [];
const files = new Map(),
  pending = new Map();
const notices = [];
const obs = {
  Plugin: class {},
  Modal: class {},
  PluginSettingTab: class {},
  Platform: { isMobile: false },
  Notice: class {
    constructor(msg) {
      notices.push(String(msg));
    }
  },
  async requestUrl(req) {
    const url = new URL(req.url),
      q = url.searchParams,
      method = q.get("method");
    const form = new URLSearchParams(
      typeof req.body === "string" ? req.body : "",
    );
    const ok = (obj) => ({ status: 200, text: JSON.stringify(obj) });
    if (url.pathname.endsWith("/device/code")) {
      deviceCodeCalls++;
      return ok({
        device_code: "code",
        user_code: "abc",
        verification_url: "https://openapi.baidu.com/device",
      });
    }
    if (url.pathname.endsWith("/token")) {
      if (q.get("grant_type") === "refresh_token") tokenRefreshCalls++;
      return ok({
        access_token: nextAccessToken,
        refresh_token: "renew",
        expires_in: 3600,
      });
    }
    requests.push(method);
    if (method === "uinfo")
      return {
        status: 200,
        text: '{"errno":0,"uk":' + uk + ',"netdisk_name":"测试用户"}',
      };
    if (method === "list") {
      lists++;
      if (offline) throw Error("offline");
      assert.equal(q.get("order"), "time");
      assert.equal(q.get("desc"), "1");
      const start = Number(q.get("start")),
        limit = Number(q.get("limit"));
      const list = [...files]
        .map(([path, f]) => ({
          path,
          fs_id: f.id,
          server_mtime: f.time,
          size: f.data.length,
          isdir: f.isdir || 0,
        }))
        .sort((a, b) => b.server_mtime - a.server_mtime);
      return ok({ list: list.slice(start, start + limit) });
    }
    if (method === "filemanager") {
      assert.equal(req.method, "POST");
      assert.equal(q.get("opera"), "delete");
      assert.equal(form.get("async"), "0");
      const paths = JSON.parse(form.get("filelist"));
      assert(paths.length > 0 && paths.length <= 50);
      const info = paths.map((path) => {
        if (failDelete) {
          failDelete = false;
          return { path, errno: -7 };
        }
        return { path, errno: files.delete(path) ? 0 : -9 };
      });
      return ok({ errno: 0, info });
    }
    if (method === "precreate" && blockNext) {
      const wait = blockNext;
      blockNext = null;
      await wait;
    }
    if (method === "precreate")
      return ok({
        uploadid: "x",
        block_list: JSON.parse(form.get("block_list")).map((_, i) => i),
      });
    if (method === "locateupload") {
      locateCalls++;
      return ok({ host: "c.pcs.baidu.com" });
    }
    if (method === "upload") {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (netDelayMs > 0) await new Promise((r) => setTimeout(r, netDelayMs));
        if (throttleRemaining > 0) {
          throttleRemaining--;
          return ok({ errno: 31034 });
        }
        const b = Buffer.from(req.body),
          data = b.subarray(b.indexOf("\r\n\r\n") + 4, b.lastIndexOf("\r\n--"));
        if (failPart && q.get("partseq") === "1") throw Error("offline");
        const path = q.get("path");
        const partSeq = Number(q.get("partseq"));
        if (!pending.has(path)) pending.set(path, new Map());
        pending.get(path).set(partSeq, data);
        return ok({ md5: crypto.createHash("md5").update(data).digest("hex") });
      } finally {
        inFlight--;
      }
    }
    if (method === "create") {
      const path = form.get("path");
      const partsMap = pending.get(path);
      const blocks = JSON.parse(form.get("block_list"));
      const ordered = [];
      for (let i = 0; i < blocks.length; i++) ordered.push(partsMap.get(i));
      const fullData = Buffer.concat(ordered);
      assert.equal(fullData.length, Number(form.get("size")));
      const id = ++seq;
      files.set(path, {
        id,
        time: id,
        data: fullData,
      });
      pending.delete(path);
      return ok({ errno: 0 });
    }
    if (method === "filemetas") {
      filemetasCalls++;
      const fsids = JSON.parse(q.get("fsids"));
      return ok({
        list: fsids.map((id) => ({
          fs_id: id,
          dlink: "https://d.pcs.baidu.com/" + id,
        })),
      });
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (netDelayMs > 0) await new Promise((r) => setTimeout(r, netDelayMs));
      const f = [...files.values()].find(
        (x) => x.id === Number(url.pathname.slice(1)),
      );
      return { status: 200, arrayBuffer: Uint8Array.from(f.data).buffer };
    } finally {
      inFlight--;
    }
  },
};
const Module = require("module"),
  orig = Module._load;
Module._load = function (name, ...args) {
  return name === "obsidian" ? obs : orig.call(this, name, ...args);
};
const Sync = require("../main.js");
let tick;
global.window = {
  setTimeout: (fn, delay) => {
    if (delay === 350) tick = fn;
    return { fn, delay };
  },
  clearTimeout: () => {},
  setInterval: () => 0,
};
global.document = { hidden: false };
function sharedStorage() {
  const entries = new Map();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  };
}
function createVirtualAddonEnv(options = {}) {
  const fsMap = options.fs || new Map();
  const configDir = options.configDir || ".obsidian";
  const normalize = (p) => String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const dirs = new Set(["", configDir, configDir + "/plugins"]);
  const markParents = (p) => {
    const parts = normalize(p).split("/");
    parts.pop();
    let cur = "";
    for (const part of parts) {
      cur = cur ? cur + "/" + part : part;
      dirs.add(cur);
    }
  };
  for (const key of fsMap.keys()) markParents(key);

  const adapter = {
    async exists(p) {
      const norm = normalize(p);
      if (fsMap.has(norm) || dirs.has(norm)) return true;
      const prefix = norm + "/";
      for (const k of fsMap.keys()) if (k.startsWith(prefix)) return true;
      for (const d of dirs) if (d.startsWith(prefix)) return true;
      return false;
    },
    async list(dir) {
      const norm = normalize(dir);
      const prefix = norm ? norm + "/" : "";
      const fileSet = new Set();
      const folderSet = new Set();
      for (const k of fsMap.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) fileSet.add(k);
        else folderSet.add(prefix + rest.slice(0, slash));
      }
      for (const d of dirs) {
        if (!d || d === norm || !d.startsWith(prefix)) continue;
        const rest = d.slice(prefix.length);
        const slash = rest.indexOf("/");
        folderSet.add(prefix + (slash === -1 ? rest : rest.slice(0, slash)));
      }
      return { files: [...fileSet], folders: [...folderSet] };
    },
    async read(p) {
      const buf = fsMap.get(normalize(p));
      if (!buf) throw new Error("ENOENT: " + p);
      return buf.toString("utf8");
    },
    async readBinary(p) {
      const buf = fsMap.get(normalize(p));
      if (!buf) throw new Error("ENOENT: " + p);
      return Uint8Array.from(buf).buffer;
    },
    async write(p, text) {
      const norm = normalize(p);
      markParents(norm);
      fsMap.set(norm, Buffer.from(text, "utf8"));
    },
    async writeBinary(p, buf) {
      const norm = normalize(p);
      markParents(norm);
      fsMap.set(norm, Buffer.from(buf));
    },
    async mkdir(dir) {
      const norm = normalize(dir);
      const parts = norm.split("/");
      let cur = "";
      for (const part of parts) {
        cur = cur ? cur + "/" + part : part;
        dirs.add(cur);
      }
    },
    async remove(p) {
      fsMap.delete(normalize(p));
    },
    async rmdir(dir) {
      const norm = normalize(dir);
      const prefix = norm + "/";
      for (const k of [...fsMap.keys()]) {
        if (k === norm || k.startsWith(prefix)) fsMap.delete(k);
      }
      for (const d of [...dirs]) {
        if (d === norm || d.startsWith(prefix)) dirs.delete(d);
      }
    },
  };

  const runtimeLog = [];
  const failReloadIds = new Set(options.failReloadIds || []);
  const enabledPlugins = new Set(["baidu-vault-sync"]);
  const manifests = {};
  const loadedPlugins = {};

  const syncCommunityFile = async () => {
    await adapter.write(
      configDir + "/community-plugins.json",
      JSON.stringify([...enabledPlugins], null, 2) + "\n",
    );
  };

  const manager = {
    manifests,
    enabledPlugins,
    plugins: loadedPlugins,
    runtimeLog,
    failReloadIds,
    async loadManifests() {
      runtimeLog.push("loadManifests");
      for (const k of Object.keys(manifests)) delete manifests[k];
      const { folders } = await adapter.list(configDir + "/plugins");
      for (const folder of folders) {
        const mPath = folder + "/manifest.json";
        if (!(await adapter.exists(mPath))) continue;
        try {
          const parsed = JSON.parse(await adapter.read(mPath));
          if (parsed?.id) manifests[parsed.id] = parsed;
        } catch {}
      }
    },
    async enablePlugin(id) {
      runtimeLog.push("enable:" + id);
      if (failReloadIds.has(id)) throw new Error("mock reload error");
      const mPath = configDir + "/plugins/" + id + "/manifest.json";
      if (!(await adapter.exists(mPath))) throw new Error("missing manifest");
      const manifest = JSON.parse(await adapter.read(mPath));
      const dPath = configDir + "/plugins/" + id + "/data.json";
      const dataText = (await adapter.exists(dPath)) ? await adapter.read(dPath) : null;
      loadedPlugins[id] = { manifest, dataText };
    },
    async enablePluginAndSave(id) {
      enabledPlugins.add(id);
      await syncCommunityFile();
      await this.enablePlugin(id);
    },
    async disablePlugin(id) {
      runtimeLog.push("disable:" + id);
      delete loadedPlugins[id];
    },
    async disablePluginAndSave(id) {
      enabledPlugins.delete(id);
      await syncCommunityFile();
      await this.disablePlugin(id);
    },
  };

  // 初始化默认本插件目录与 community-plugins.json
  const selfDir = configDir + "/plugins/baidu-vault-sync";
  if (!fsMap.has(selfDir + "/manifest.json")) {
    fsMap.set(
      selfDir + "/manifest.json",
      Buffer.from(JSON.stringify({ id: "baidu-vault-sync", version: "0.6.0" })),
    );
    fsMap.set(selfDir + "/main.js", Buffer.from("// self"));
    fsMap.set(selfDir + "/data.json", Buffer.from(JSON.stringify({ localOnly: Math.random() })));
    markParents(selfDir + "/manifest.json");
  }
  if (!fsMap.has(configDir + "/community-plugins.json")) {
    fsMap.set(
      configDir + "/community-plugins.json",
      Buffer.from(JSON.stringify(["baidu-vault-sync"], null, 2)),
    );
  } else {
    enabledPlugins.clear();
    for (const id of JSON.parse(fsMap.get(configDir + "/community-plugins.json").toString("utf8"))) {
      enabledPlugins.add(id);
    }
  }

  const installPlugin = async (id, { version = "1.0.0", isDesktopOnly = false, main = "module.exports = {};", styles = "", extraFiles = {}, dataJson = undefined, enabled = true } = {}) => {
    const dir = configDir + "/plugins/" + id;
    await adapter.mkdir(dir);
    await adapter.write(
      dir + "/manifest.json",
      JSON.stringify({ id, name: id, version, isDesktopOnly }),
    );
    await adapter.write(dir + "/main.js", main);
    if (styles) await adapter.write(dir + "/styles.css", styles);
    for (const [rel, content] of Object.entries(extraFiles)) {
      const full = dir + "/" + rel;
      const slash = full.lastIndexOf("/");
      if (slash > 0) await adapter.mkdir(full.slice(0, slash));
      if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
        await adapter.writeBinary(full, Uint8Array.from(content).buffer);
      } else {
        await adapter.write(full, String(content));
      }
    }
    if (dataJson !== undefined) {
      await adapter.write(
        dir + "/data.json",
        typeof dataJson === "string" ? dataJson : JSON.stringify(dataJson),
      );
    }
    if (enabled) {
      enabledPlugins.add(id);
      await syncCommunityFile();
      await manager.loadManifests();
      await manager.enablePlugin(id);
    }
  };

  return { fsMap, configDir, adapter, manager, installPlugin, syncCommunityFile };
}

async function device(group = "test", options = {}) {
  const storage = options.storage || new Map();
  const data = options.data || new Map(),
    p = new Sync();
  const addonEnv = options.withAddons ? createVirtualAddonEnv(options) : null;
  const mtimes = new Map();
  let mtimeClock = 10000;
  let saveDataCount = 0;
  const setMtime = (path) => mtimes.set(path, ++mtimeClock);
  if (options.trackMtime) {
    for (const k of data.keys()) setMtime(k);
  }
  let savedHistory = options.history || {};
  const file = (path) => ({
    path,
    extension: path.split(".").pop(),
    stat: options.trackMtime
      ? { size: data.get(path).length, mtime: mtimes.get(path) || setMtime(path) }
      : { size: data.get(path).length },
  });
  const events = new (require("events").EventEmitter)();
  const vault = {
    getName: () => "test",
    configDir: addonEnv ? addonEnv.configDir : undefined,
    adapter: addonEnv ? addonEnv.adapter : undefined,
    on: events.on.bind(events),
    trash: async (f) => {
      p.trash.set(f.path, data.get(f.path));
      data.delete(f.path);
      mtimes.delete(f.path);
      events.emit("delete", f);
    },
    getFiles: () => [...data.keys()].map(file),
    getAbstractFileByPath: (path) => (data.has(path) ? file(path) : null),
    readBinary: (f) => (reads++, Uint8Array.from(data.get(f.path)).buffer),
    createFolder: async () => {},
    createBinary: (path, b) => {
      assert(!data.has(path));
      data.set(path, Buffer.from(b));
      if (options.trackMtime) setMtime(path);
    },
    process: (f, fn) => {
      data.set(f.path, Buffer.from(fn(data.get(f.path).toString())));
      if (options.trackMtime) setMtime(f.path);
    },
    modifyBinary: (f, b) => {
      data.set(f.path, Buffer.from(b));
      if (options.trackMtime) setMtime(f.path);
    },
  };
  Object.assign(p, {
    app: {
      vault,
      plugins: addonEnv ? addonEnv.manager : undefined,
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) =>
        v === null ? storage.delete(k) : storage.set(k, v),
      workspace: { onLayoutReady: (fn) => fn(), on: events.on.bind(events) },
    },
    manifest: { id: "baidu-vault-sync" },
    isMobile: Boolean(options.isMobile),
    addonEnv,
    mtimes,
    touchFile: (path, buf) => {
      data.set(path, buf);
      setMtime(path);
    },
    getSaveDataCount: () => saveDataCount,
    resetSaveDataCount: () => (saveDataCount = 0),
    events,
    trash: new Map(),
    loadData: async () => savedHistory,
    storage,
    registerObsidianProtocolHandler(name, handler) {
      this.protocol = handler;
    },
    registerEvent() {},
    registerDomEvent(target, event, fn) {
      this.events.on(event, fn);
    },
    registerInterval() {},
    addCommand(command) {
      if (command.id === "sync") this.manualSync = command.callback;
      this.commands ||= {};
      this.commands[command.id] = command.callback;
    },
    addSettingTab() {},
    history: {},
    appName: "笔记",
    appKey: "test",
    group: "test",
    saveData: async (next) => {
      saveDataCount++;
      savedHistory = next;
    },
    data,
  });
  window.localStorage = options.profile || sharedStorage();
  await p.onload();
  if (options.skipLogin) return p;
  p.appName = "笔记";
  p.appKey = "key";
  p.secret = "fake";
  await p.start();
  await p.connect();
  p.session.expires = 0;
  assert.equal(await p.access(), "test");
  if (group) {
    p.binding = { id: md5(group), name: group, owner: p.profile.key };
    p.approvedScope = p.scope();
    await p.claim(p.scope());
  }
  return p;
}
async function testCloudManager() {
  const profile = sharedStorage();
  const source = await device(null, { profile });
  const desk = await device(null, { profile });
  const peer = await device(null);
  const reader = await device(null);
  source.data.set("one.md", Buffer.from("source"));
  desk.data.set("one.md", Buffer.from("other"));
  await source.bindVault({ name: "相同名称" });
  await desk.bindVault({ name: "相同名称" });
  const id = source.binding.id;
  const code = id.slice(0, 8);
  const entry = async (p = desk) =>
    (await p.getManagedVaults()).find((v) => v.id === id);
  await peer.bindVault({ id });
  const bound = await entry();
  assert.match(bound.connection, /其他仓库/);
  assert.equal(bound.versions, 1);
  assert(bound.bytes > 0);
  await assert.rejects(desk.manageCloudVault(bound, "trash"), /解除绑定/);
  await assert.rejects(
    source.manageCloudVault(await entry(source), "trash"),
    /解除绑定/,
  );
  await assert.rejects(
    desk.deleteCloudFiles(id, ["/apps/笔记/elsewhere"]),
    /解除绑定/,
  );
  const original = uk;
  uk = "999888";
  await assert.rejects(reader.manageCloudVault(bound, "trash"), /账号或应用/);
  uk = original;
  source.unlink();
  const stale = await entry();
  peer.data.set("two.md", Buffer.from("updated"));
  await peer.sync();
  await assert.rejects(desk.manageCloudVault(stale, "trash"), /已变化/);
  await assert.rejects(
    desk.manageCloudVault(await entry(), "purge", code),
    /已变化/,
  );
  await assert.rejects(
    desk.deleteCloudFiles(id, ["/apps/笔记/elsewhere"]),
    /范围/,
  );
  const reader2 = await device(null);
  await desk.manageCloudVault(await entry(), "trash");
  const inTrash = await entry();
  assert(inTrash.trashed);
  assert.equal(inTrash.versions, 2);
  await assert.rejects(reader2.bindVault({ id }), /回收站/);
  const bytes = files.size;
  peer.data.set("offline.md", Buffer.from("local only"));
  peer.events.emit("modify", { path: "offline.md" });
  await peer.runAuto("edit");
  assert(!peer.auto);
  assert.match(peer.message, /回收站/);
  assert.equal(files.size, bytes);
  assert.equal(peer.data.size, 3);
  await desk.manageCloudVault(inTrash, "restore");
  assert(!(await entry()).trashed);
  await peer.sync();
  assert.equal((await entry()).versions, 3);
  await assert.rejects(desk.manageCloudVault(inTrash, "purge", code), /已变化/);
  // Cross several list pages and several deletion batches. Unrelated files must survive.
  const root = "/apps/笔记/";
  const rev = root + "obs1-" + id + "-";
  const fake = (name, extra = {}) =>
    files.set(name, {
      id: ++seq,
      time: seq,
      data: Buffer.from("test"),
      ...extra,
    });
  const validSuffix =
    md5("key") + "-" + md5("parent") + "-" + md5("version") + ".bin";
  fake(rev + "unrecognized.bin");
  fake(rev + validSuffix + ".tmp");
  fake(root + "sub/obs1-" + id + "-" + validSuffix);
  fake(root + "bvs1-" + id + "-a.json");
  fake(rev + validSuffix, { isdir: 1 });
  fake(root + "unrelated.txt");
  const keep = new Map(
    [...files].filter(
      ([path]) =>
        (!path.startsWith(root + "bvs1-" + id + "-") &&
          !path.startsWith(rev)) ||
        path.endsWith(".tmp") ||
        path.endsWith("unrecognized.bin") ||
        path.endsWith("-a.json") ||
        path === rev + validSuffix,
    ),
  );
  for (let i = 0; i < 105; i++)
    fake(
      rev +
        md5("item" + i) +
        "-" +
        md5("parent") +
        "-" +
        md5("version") +
        ".bin",
    );
  for (let i = 0; i < 510; i++) fake(root + "other-" + i + ".txt");
  const full = await entry();
  assert.equal(full.versions, 108);
  await desk.manageCloudVault(full, "trash");
  const preview = await entry();
  await assert.rejects(
    desk.manageCloudVault(preview, "purge", "wrong"),
    /不匹配/,
  );
  assert(![...files.keys()].some((k) => k.includes("bvs2-retired-" + id)));
  failDelete = true;
  await assert.rejects(desk.manageCloudVault(preview, "purge", code), /未确认/);
  const partial = await entry();
  assert(partial.retired && partial.trashed && partial.versions < 108);
  await assert.rejects(desk.manageCloudVault(partial, "restore"), /无法还原/);
  const progress = [];
  await desk.manageCloudVault(partial, "purge", code, (x) => progress.push(x));
  assert(progress.length >= 2);
  assert.equal(await entry(), undefined);
  assert(desk.directory.get(id).retired);
  await assert.rejects(reader2.bindVault({ id }), /回收站/);
  const total = files.size;
  await assert.rejects(peer.sync(), /已删除/);
  assert.equal(files.size, total);
  assert.equal(peer.data.size, 3);
  assert.equal(source.data.size, 1);
  assert.equal(desk.data.size, 1);
  for (const [name, file] of keep) assert.equal(files.get(name), file);
  assert.equal([...files.keys()].filter((p) => p.startsWith(rev)).length, 3);
  assert.deepEqual([...desk.data.values()], [Buffer.from("other")]);
  await desk.sync();
  console.log(
    "PASS: account and binding checks, stale previews, trash, restore, offline edits, verified paged deletes, partial failure retry, isolation",
  );
}
async function testIsolation() {
  const pc = sharedStorage(),
    mobile = sharedStorage();
  const a = await device(null, { profile: pc });
  const b = await device(null, { profile: pc });
  const left = await device(null, { profile: mobile });
  const right = await device(null, { profile: mobile });
  a.data.set("A.md", Buffer.from("first"));
  b.data.set("B.md", Buffer.from("second"));
  await a.bindVault({ name: "同名" });
  const id = a.binding.id;
  await left.bindVault({ id });
  const before = requests.length;
  await assert.rejects(b.bindVault({ id }), /空仓库/);
  await assert.rejects(right.bindVault({ id }), /本机其他仓库/);
  assert.equal(right.binding, null);
  assert.equal(b.binding, null);
  assert(
    requests
      .slice(before)
      .every((method) => ["uinfo", "list"].includes(method)),
  );
  await b.bindVault({ name: "同名" });
  await right.bindVault({ id: b.binding.id });
  a.data.set("shared.md", Buffer.from("a"));
  b.data.set("shared.md", Buffer.from("b"));
  await a.manualSync();
  await b.manualSync();
  await left.refreshDirectory();
  await left.manualSync();
  await right.manualSync();
  assert.deepEqual(left.data, a.data);
  assert.deepEqual(right.data, b.data);
  await b.app.vault.trash(b.app.vault.getAbstractFileByPath("shared.md"));
  await b.manualSync();
  await left.runAuto("poll");
  await right.runAuto("poll");
  assert.deepEqual(left.data, a.data);
  assert.deepEqual(right.data, b.data);
  assert.equal(left.trash.size, 0);
  left.auto = false;
  left.persist();
  left.onunload();
  const restored = await device(null, {
    storage: left.storage,
    profile: mobile,
    skipLogin: true,
    data: left.data,
    history: left.history,
  });
  await restored.manualSync();
  assert.match(restored.message, /上传 0，下载 0/);
  assert.deepEqual(restored.data, a.data);
  restored.unlink();
  const count = files.size;
  await assert.rejects(restored.bindVault({ id: b.binding.id }), /空仓库/);
  await assert.rejects(restored.bindVault({ name: "wrong" }), /同步记录/);
  assert.equal(files.size, count);
  await restored.bindVault({ id });
  assert.deepEqual(restored.data, a.data);

  // 0.5.0 saved auto=true even for a shared destination. Never run on upgrade.
  const old = JSON.parse(a.storage.get(a.storageKey));
  delete old.localId;
  delete old.approvedScope;
  const profile = sharedStorage();
  const upgrade = () =>
    device(null, {
      profile,
      storage: new Map([[a.storageKey, JSON.stringify(old)]]),
      skipLogin: true,
      history: structuredClone(a.history),
      data: new Map(a.data),
    });
  const mark = requests.length;
  const one = await upgrade(),
    two = await upgrade();
  assert(!one.auto && one.needsReview);
  await one.manualSync();
  await two.runAuto("resume");
  assert.match(one.message, /旧绑定/);
  assert.equal(requests.length, mark);
  await one.refreshDirectory();
  await assert.rejects(one.sync(), /旧绑定/);
  await one.confirmBinding();
  await assert.rejects(two.confirmBinding(), /本机其他仓库/);
  two.unlink();
  await one.manualSync();
  assert.match(one.message, /上传 0，下载 0/);
  profile.removeItem(one.claimKey(one.scope()));
  await assert.rejects(one.sync(), /本机绑定/);
  assert(one.needsReview && !one.auto);
  console.log(
    "PASS: two PC vaults and two mobile vaults, manual and auto sync, deletion, restart, rebind, duplicate and upgrade safeguards",
  );
}
async function testVaultManagement() {
  const first = await device(null);
  const second = await device(null);
  const both = "同名仓库 📒";
  first.data.set("第一页.md", Buffer.from("A"));
  second.data.set("第一页.md", Buffer.from("B"));
  second.data.set("only-in-second.md", Buffer.from("never mix"));
  const beforeCreate = files.size;
  await assert.rejects(first.sync(), /请先.*仓库/);
  assert.equal(beforeCreate, files.size);
  await Promise.all([
    first.bindVault({ name: both }),
    second.bindVault({ name: both }),
  ]);
  assert.notEqual(first.binding.id, second.binding.id);
  const phone = await device(null);
  assert.equal(
    [...phone.directory.values()].filter((entry) => entry.name === both).length,
    2,
  );
  assert(phone.directory.get(first.binding.id).updated);
  assert.equal(phone.data.size, 0);
  await phone.bindVault({ id: first.binding.id });
  assert.deepEqual(phone.data, first.data);
  assert(!phone.data.has("only-in-second.md"));
  assert(phone.auto);
  await assert.rejects(phone.bindVault({ id: second.binding.id }), /解除/);
  const id = phone.binding.id;
  const currentScope = phone.scope();
  const records = files.size;
  phone.unlink();
  assert.equal(phone.auto, false);
  assert.equal(phone.binding, null);
  assert.equal(phone.data.get("第一页.md").toString(), "A");
  assert.equal(files.size, records);
  await assert.rejects(phone.sync(), /选择或新建/);
  await phone.bindVault({ id });
  assert.equal(phone.scope(), currentScope);
  assert.equal(files.size, records);
  const originalUser = uk;
  uk = "9223372036854775802";
  phone.session.expires = 0;
  const beforeChange = requests.length;
  await assert.rejects(phone.sync(), /账号或应用/);
  assert.equal(phone.auto, false);
  assert.equal(phone.session, undefined);
  assert.deepEqual(requests.slice(beforeChange), ["uinfo"]);
  assert.equal(files.size, records);
  uk = originalUser;
  console.log(
    "PASS: separate IDs for same names, cloud discovery, explicit binding, unlink, 64-bit account isolation",
  );

  const oldGroup = "之前的笔记";
  const legacyPrefix = md5(oldGroup);
  const oldPath = "旧数据.md";
  const oldScope = md5("key//apps/笔记/obs1-" + legacyPrefix + "-");
  const oldContent = Buffer.from("版本不变");
  const oldVersion = Buffer.concat([
    Buffer.from("0".repeat(32) + "\n" + oldPath + "\n"),
    oldContent,
  ]);
  const oldFile =
    "/apps/笔记/obs1-" +
    legacyPrefix +
    "-" +
    md5(oldPath) +
    "-" +
    "0".repeat(32) +
    "-" +
    md5(oldVersion) +
    ".bin";
  const oldFileId = ++seq;
  files.set(oldFile, { id: oldFileId, time: oldFileId, data: oldVersion });
  const legacyKey = "baidu-sync-v1:test:undefined:";
  const storage = new Map([
    [
      legacyKey,
      JSON.stringify({
        group: oldGroup,
        appName: "笔记",
        appKey: "key",
        secret: "fake",
        session: first.session,
        auto: false,
        interval: 5000,
      }),
    ],
  ]);
  const oldHistory = {
    [oldScope]: {
      [md5(oldPath)]: {
        path: oldPath,
        id: md5(oldVersion),
        hash: md5(oldContent),
        seen: [],
      },
    },
  };
  const migrate = await device(null, {
    storage,
    history: oldHistory,
    skipLogin: true,
  });
  assert(!storage.has(legacyKey));
  assert.equal(migrate.interval, 5000);
  const oldClient = await device(null);
  assert.equal(oldClient.directory.get(legacyPrefix).name, "");
  await assert.rejects(
    oldClient.bindVault({ id: legacyPrefix, group: "错的组" }),
    /不符/,
  );
  migrate.data.set(oldPath, oldContent);
  const priorSize = files.size;
  const writeHistory = migrate.saveData;
  migrate.saveData = async () => {
    throw new Error("模拟磁盘写入失败");
  };
  await assert.rejects(migrate.sync(), /旧绑定/);
  await assert.rejects(migrate.confirmBinding(), /磁盘写入失败/);
  assert.equal(migrate.binding, null);
  assert.equal(migrate.legacyGroup, oldGroup);
  assert.equal(files.size, priorSize);
  migrate.saveData = writeHistory;
  await migrate.confirmBinding();
  assert.equal(migrate.auto, false);
  await migrate.sync();
  assert.equal(migrate.binding.id, legacyPrefix);
  assert.equal(files.size, priorSize + 1);
  assert.deepEqual(migrate.history[migrate.scope()], oldHistory[oldScope]);
  assert(!migrate.history[oldScope]);
  const reopen = await device(null, {
    profile: migrate.deviceStorage,
    storage,
    history: oldHistory,
    skipLogin: true,
  });
  assert.equal(reopen.binding.id, legacyPrefix);
  assert.equal(reopen.needsReview, false);
  await reopen.refreshDirectory();
  assert.equal(reopen.directory.get(legacyPrefix).name, oldGroup);
  await oldClient.bindVault({ id: legacyPrefix });
  assert.deepEqual(oldClient.data, migrate.data);
  console.log(
    "PASS: 0.4.1 storage, history and cloud data migration, reconnect after restart",
  );
  const bundle = await first.makePairing();
  assert.match(bundle.link, /^obsidian:\/\/baidu-vault-pair\?data=v1\./);
  assert.match(bundle.image, /^data:image\/gif;base64,/);
  assert(!bundle.link.includes(bundle.code));
  const target = await device(null, { skipLogin: true });
  const wrongCode = bundle.code.replace(
    /^./,
    bundle.code[0] === "A" ? "B" : "A",
  );
  await assert.rejects(
    target.importPairing(bundle.link, wrongCode),
    /密钥错误/,
  );
  const originalNow = Date.now;
  try {
    Date.now = () => bundle.expires + 1;
    await assert.rejects(
      target.importPairing(bundle.link, bundle.code),
      /过期/,
    );
  } finally {
    Date.now = originalNow;
  }
  assert(!target.secret);
  await target.importPairing(bundle.link, bundle.code);
  assert.equal(target.secret, first.secret);
  assert(!target.session.token && !target.session.refresh && !target.binding);
  uk = "9223372036854775802";
  await assert.rejects(target.connect(), /账号或应用/);
  uk = originalUser;
  await target.start();
  await target.connect();
  assert(target.directory.has(first.binding.id));
  assert.equal(target.binding, null);
  await target.bindVault({ id: second.binding.id });
  assert.deepEqual(target.data, second.data);
  await assert.rejects(
    target.importPairing(bundle.link, bundle.code),
    /未绑定/,
  );
  console.log(
    "PASS: encrypted pairing, expiry, wrong code and different account rejection, fresh device grant",
  );
}
(async () => {
  const [a, b, c] = await Promise.all([device(), device(), device()]),
    path = "学习/笔记.md";
  a.data.set(path, Buffer.from("电脑"));
  a.data.set("图.png", Buffer.from([0, 255, 13, 10]));
  await a.sync();
  await b.sync();
  assert.deepEqual(b.data, a.data);
  b.data.set(path, Buffer.from("安卓"));
  await b.sync();
  await c.sync();
  assert.deepEqual(b.data, c.data);
  c.data.set(path, Buffer.from("苹果"));
  await c.sync();
  await a.sync();
  assert.deepEqual(a.data, c.data);
  await b.sync();
  a.data.set(path, Buffer.from("A"));
  b.data.set(path, Buffer.from("B"));
  await a.sync();
  await b.sync();
  await c.sync();
  await a.sync();
  assert.deepEqual(a.data, c.data);
  assert.deepEqual(b.data, c.data);
  assert.equal(a.data.size, 3);
  const count = files.size;
  await a.sync();
  await b.sync();
  assert.equal(files.size, count);
  a.data.set(path, Buffer.from("合并"));
  await a.sync();
  await b.sync();
  assert.equal(b.data.get(path).toString(), "合并");

  const moved = "目录/移动.md";
  a.data.set(moved, a.data.get(path));
  a.data.delete(path);
  a.events.emit("rename", { path: moved }, path);
  await a.sync();
  await b.sync();
  assert(!b.data.has(path));
  assert(b.data.has(moved));
  assert(b.trash.has(path));
  b.data.delete(moved);
  b.events.emit("delete", { path: moved });
  await b.sync();
  await a.sync();
  assert(!a.data.has(moved));
  assert(a.trash.has(moved));
  const fresh = await device();
  await fresh.sync();
  assert(!fresh.data.has(path));
  assert(!fresh.data.has(moved));
  a.data.set(moved, Buffer.from("恢复"));
  await a.sync();
  await b.sync();
  assert.equal(b.data.get(moved).toString(), "恢复");
  b.data.set(moved, Buffer.from("离线编辑"));
  a.data.delete(moved);
  a.events.emit("delete", { path: moved });
  await a.sync();
  await b.sync();
  await a.sync();
  assert([...a.data.values()].some((x) => x.toString() === "离线编辑"));
  const large = crypto.randomBytes(9 * 1024 * 1024);
  a.data.set("大.pdf", large);
  failPart = true;
  await assert.rejects(a.sync(), /网络请求/);
  failPart = false;
  await a.sync();
  await b.sync();
  assert.deepEqual(b.data.get("大.pdf"), large);
  const auto = await device("自动");
  auto.auto = true;
  auto.data.set("初稿.md", Buffer.from("定时测试"));
  auto.events.emit("modify", { path: "初稿.md" });
  const wait = async (p) => {
    for (let i = 0; i < 100 && p.busy; i++)
      await new Promise((resolve) => setImmediate(resolve));
    assert(!p.busy);
  };
  tick();
  await wait(auto);
  assert.match(auto.message, /上传 1/);
  const peer = await device("自动");
  peer.auto = true;
  peer.events.emit("visibilitychange");
  await wait(peer);
  assert(peer.data.has("初稿.md"));
  auto.data.set("终稿.md", auto.data.get("初稿.md"));
  auto.data.delete("初稿.md");
  auto.events.emit("rename", { path: "草稿.md" }, "初稿.md");
  auto.events.emit("rename", { path: "终稿.md" }, "草稿.md");
  tick();
  await wait(auto);
  peer.events.emit("online");
  await wait(peer);
  assert(peer.data.has("终稿.md"));
  assert(!peer.data.has("初稿.md"));
  console.log("PASS: edit timer, foreground, online, consecutive renames");
  const writer = await device("speed"),
    reader = await device("speed");
  for (let i = 0; i < 120; i++)
    writer.data.set(i + ".md", Buffer.from("大库测试" + i));
  await writer.sync();
  await reader.sync();
  writer.auto = reader.auto = true;
  // Catch up with the 120 new versions the writer just published.
  await writer.runAuto("poll");
  lists = reads = 0;
  await reader.runAuto("poll");
  assert.equal(lists, 1);
  assert.equal(reads, 0);
  assert(reader.pollTimer.delay <= 1500);
  const change = (p, text) => {
    p.data.set("1.md", Buffer.from(text));
    p.events.emit("modify", { path: "1.md" });
  };
  change(writer, "一");
  change(writer, "二");
  change(writer, "三");
  assert.equal(writer.timer.delay, 350);
  lists = reads = 0;
  await writer.timer.fn();
  assert.equal(lists, 1);
  assert.equal(reads, 1);
  await reader.pollTimer.fn();
  assert.equal(reader.data.get("1.md").toString(), "三");
  console.log(
    "PASS: 120 notes, idle reads 0, local edit reads 1, one incremental safety check before upload, automatic receive",
  );
  let release;
  blockNext = new Promise((resolve) => (release = resolve));
  change(writer, "第四次");
  const transfer = writer.timer.fn();
  await new Promise((resolve) => setImmediate(resolve));
  change(writer, "更新中编辑");
  await writer.timer.fn();
  release();
  await transfer;
  assert.equal(writer.pollTimer.delay, 0);
  await writer.pollTimer.fn();
  await reader.runAuto("poll");
  assert.equal(reader.data.get("1.md").toString(), "更新中编辑");
  change(writer, "离开");
  writer.events.emit("blur");
  await wait(writer);
  await reader.runAuto("resume");
  assert.equal(reader.data.get("1.md").toString(), "离开");
  offline = true;
  await reader.runAuto("poll");
  assert(reader.retryAt > Date.now());
  assert(reader.pollTimer.delay > 2000);
  offline = false;
  reader.events.emit("online");
  await wait(reader);
  assert.equal(reader.retryAt, 0);
  console.log(
    "PASS: concurrent edits queued, blur flush, retry backoff and online recovery",
  );
  for (let i = 0; i < 36; i++)
    writer.data.set(i + ".md", Buffer.from("突发" + i));
  await writer.sync();
  await reader.runAuto("poll");
  assert.deepEqual(reader.data, writer.data);
  writer.data.set("1.md", Buffer.from("并发1"));
  reader.data.set("1.md", Buffer.from("并发2"));
  change(writer, "并发1");
  change(reader, "并发2");
  await writer.timer.fn();
  await reader.timer.fn();
  await writer.runAuto("poll");
  await reader.runAuto("poll");
  assert.deepEqual(reader.data, writer.data);
  assert.equal(writer.data.size, 121);
  console.log(
    "PASS: burst spanning multiple pages, concurrent same-path conflicts",
  );
  const left = await device("未保存"),
    right = await device("未保存");
  left.auto = right.auto = true;
  change(left, "初始");
  await left.runAuto("edit");
  await right.runAuto("poll");
  right.app.workspace.getLeavesOfType = () => [
    { view: { file: { path: "1.md" }, editor: { getValue: () => "输入中" } } },
  ];
  change(left, "另一端");
  await left.runAuto("edit");
  await right.runAuto("poll");
  assert.equal(right.data.get("1.md").toString(), "初始");
  change(right, "输入中");
  await right.runAuto("edit");
  await left.runAuto("poll");
  assert.equal(right.data.size, 2);
  assert.deepEqual(right.data, left.data);
  console.log(
    "PASS: unsaved editor buffer deferred and both revisions retained",
  );
  const staging = await device("删除进行中"),
    observer = await device("删除进行中");
  staging.auto = true;
  await staging.sync();
  blockNext = new Promise((resolve) => (release = resolve));
  change(staging, "刚创建");
  const first = staging.timer.fn();
  await new Promise((resolve) => setImmediate(resolve));
  staging.data.delete("1.md");
  staging.events.emit("delete", { path: "1.md" });
  await staging.timer.fn();
  release();
  await first;
  await staging.pollTimer.fn();
  await observer.sync();
  assert(!observer.data.has("1.md"));
  console.log("PASS: deleted during first upload");

  await testVaultManagement();
  await testIsolation();
  const latA = await device("timing"),
    latB = await device("timing");
  await latA.sync();
  await latB.sync();
  global.window = { setTimeout, clearTimeout };
  latA.auto = latB.auto = true;
  const started = performance.now();
  let uploadAt, receivedAt;
  const upload = latA.upload.bind(latA);
  latA.upload = async (...args) => {
    uploadAt = performance.now() - started;
    return upload(...args);
  };
  const create = latB.app.vault.createBinary;
  latB.app.vault.createBinary = (...args) => {
    receivedAt = performance.now() - started;
    return create(...args);
  };
  latB.planPoll();
  change(latA, "计时");
  await new Promise((resolve) => setTimeout(resolve, 1850));
  latA.onunload();
  latB.onunload();
  assert(uploadAt >= 300 && uploadAt < 800);
  assert(receivedAt > 1100 && receivedAt < 1800);
  assert.deepEqual(latA.data, latB.data);
  console.log(
    "Timer measurement in ms (no network):",
    Math.round(uploadAt),
    Math.round(receivedAt),
  );

  await testCloudManager();
  await testAddonSync();
  await testPerformanceOptimization();
  await testEndToEndEncryption();
  await testQuickAuth();
  await testThreeWayMergeAndConflicts();
  const d = await device("独立");
  await d.sync();
  assert.equal(d.data.size, 0);
  console.log(
    "PASS: OAuth, refresh, move, trash, fresh vault, restore, delete conflict, multipart retry, group isolation",
  );
  console.log(
    "PASS: three devices, binary, conflicts, repeat sync, edits after conflict",
    files.size,
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

async function testAddonSync() {
  const deskA = await device(null, { withAddons: true });
  const deskB = await device(null, { withAddons: true });
  const mobile = await device(null, { withAddons: true, isMobile: true });
  const customDirDesk = await device(null, {
    withAddons: true,
    configDir: ".obsidian-work",
  });
  const disabledAddonDesk = await device(null, { withAddons: true });
  disabledAddonDesk.syncAddons = false;

  // 1. 桌面端 A 同时拥有笔记、普通插件、附属资源、设置与本插件自身
  deskA.data.set("欢迎.md", Buffer.from("笔记与插件同传"));
  await deskA.addonEnv.installPlugin("dataview", {
    version: "1.0.0",
    main: "console.log('dv-1.0.0');",
    styles: ".dv { color: red; }",
    extraFiles: {
      "assets/icon.svg": "<svg/>",
      "debug.log": "ignored log",
      ".hotreload": "ignored hidden",
    },
    dataJson: { queryPrefix: "=", refreshInterval: 2500 },
    enabled: true,
  });
  const selfDataBeforeB = deskB.addonEnv.fsMap
    .get(".obsidian/plugins/baidu-vault-sync/data.json")
    .toString("utf8");

  await deskA.bindVault({ name: "含插件仓库" });
  const vaultId = deskA.binding.id;

  // 确认不会上传本插件自身或忽略的日志/隐藏文件
  const selfPkgKey = md5("addon:pkg:baidu-vault-sync");
  assert(
    ![...files.keys()].some((p) =>
      p.includes("bvs3-" + vaultId + "-" + selfPkgKey),
    ),
  );

  // 2. 桌面端 B 首次连接并同步：同时获得笔记、插件版本、设置、附属文件与启用状态
  await deskB.bindVault({ id: vaultId });
  assert.equal(deskB.data.get("欢迎.md").toString(), "笔记与插件同传");
  assert.equal(
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/main.js").toString(),
    "console.log('dv-1.0.0');",
  );
  assert.equal(
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/styles.css").toString(),
    ".dv { color: red; }",
  );
  assert.equal(
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/assets/icon.svg").toString(),
    "<svg/>",
  );
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/dataview/debug.log"));
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/dataview/.hotreload"));
  assert.deepEqual(
    JSON.parse(
      deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/data.json").toString(),
    ),
    { queryPrefix: "=", refreshInterval: 2500 },
  );
  assert(deskB.addonEnv.manager.enabledPlugins.has("dataview"));
  assert.equal(deskB.addonEnv.manager.plugins.dataview.manifest.version, "1.0.0");
  // 本插件自身配置未受影响且仍处于启用态
  assert.equal(
    deskB.addonEnv.fsMap
      .get(".obsidian/plugins/baidu-vault-sync/data.json")
      .toString("utf8"),
    selfDataBeforeB,
  );
  assert(deskB.addonEnv.manager.enabledPlugins.has("baidu-vault-sync"));

  // 3. 插件版本升级 + 清理旧版残留资源 + 前台增量 poll 实时接收 + 自动热重载
  await deskA.addonEnv.adapter.remove(".obsidian/plugins/dataview/assets/icon.svg");
  await deskA.addonEnv.installPlugin("dataview", {
    version: "2.0.0",
    main: "console.log('dv-2.0.0');",
    styles: ".dv { color: blue; }",
    extraFiles: { "assets/engine.wasm": Buffer.from([0, 97, 115, 109]) },
    dataJson: { queryPrefix: "=", refreshInterval: 2500 },
    enabled: true,
  });
  deskB.addonEnv.manager.runtimeLog.length = 0;
  await deskA.sync();
  await deskB.runAuto("poll");
  assert.equal(
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/main.js").toString(),
    "console.log('dv-2.0.0');",
  );
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/dataview/assets/icon.svg"));
  assert.deepEqual(
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/assets/engine.wasm"),
    Buffer.from([0, 97, 115, 109]),
  );
  assert.equal(deskB.addonEnv.manager.plugins.dataview.manifest.version, "2.0.0");
  assert(deskB.addonEnv.manager.runtimeLog.includes("disable:dataview"));
  assert(deskB.addonEnv.manager.runtimeLog.includes("enable:dataview"));

  // 4. 两端离线各自安装不同插件 -> 启停状态自动无冲突合并
  await deskA.addonEnv.installPlugin("plugin-alpha", {
    version: "1.0.0",
    main: "alpha",
    enabled: true,
  });
  await deskB.addonEnv.installPlugin("plugin-beta", {
    version: "1.0.0",
    main: "beta",
    dataJson: { betaFlag: true },
    enabled: true,
  });
  await deskA.sync();
  await deskB.sync();
  await deskA.sync();
  for (const d of [deskA, deskB]) {
    assert(d.addonEnv.manager.enabledPlugins.has("dataview"));
    assert(d.addonEnv.manager.enabledPlugins.has("plugin-alpha"));
    assert(d.addonEnv.manager.enabledPlugins.has("plugin-beta"));
    assert(d.addonEnv.fsMap.has(".obsidian/plugins/plugin-alpha/main.js"));
    assert(d.addonEnv.fsMap.has(".obsidian/plugins/plugin-beta/main.js"));
  }

  // 5. 插件设置 data.json 并发修改 -> 保留冲突副本且主版本一致收敛
  await deskA.addonEnv.adapter.write(
    ".obsidian/plugins/dataview/data.json",
    JSON.stringify({ theme: "dark", from: "A" }),
  );
  await deskB.addonEnv.adapter.write(
    ".obsidian/plugins/dataview/data.json",
    JSON.stringify({ theme: "light", from: "B" }),
  );
  await deskA.sync();
  await deskB.sync();
  await deskA.sync();
  assert.equal(
    deskA.addonEnv.fsMap.get(".obsidian/plugins/dataview/data.json").toString(),
    deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/data.json").toString(),
  );
  const conflictFilesA = [...deskA.addonEnv.fsMap.keys()].filter((p) =>
    p.startsWith(".obsidian/plugins/dataview/data.sync-conflict-"),
  );
  const conflictFilesB = [...deskB.addonEnv.fsMap.keys()].filter((p) =>
    p.startsWith(".obsidian/plugins/dataview/data.sync-conflict-"),
  );
  assert.equal(conflictFilesA.length, 1);
  assert.equal(conflictFilesB.length, 1);
  const countAfterConflict = files.size;
  await deskA.sync();
  await deskB.sync();
  assert.equal(files.size, countAfterConflict);

  // 6. 桌面端专属插件（isDesktopOnly: true）与手机端互操作
  await deskA.addonEnv.installPlugin("desktop-terminal", {
    version: "1.2.0",
    isDesktopOnly: true,
    main: "require('child_process')",
    dataJson: { shell: "pwsh" },
    enabled: true,
  });
  await deskA.sync();
  await mobile.bindVault({ id: vaultId });
  assert(mobile.addonEnv.fsMap.has(".obsidian/plugins/desktop-terminal/main.js"));
  assert(mobile.addonEnv.manager.enabledPlugins.has("dataview"));
  // 手机端绝不启用桌面端专属插件，也不写入 community-plugins.json
  assert(!mobile.addonEnv.manager.enabledPlugins.has("desktop-terminal"));
  assert(!mobile.addonEnv.manager.plugins["desktop-terminal"]);
  const mobileCommunity = JSON.parse(
    mobile.addonEnv.fsMap.get(".obsidian/community-plugins.json").toString(),
  );
  assert(!mobileCommunity.includes("desktop-terminal"));
  // 手机端再全量同步，绝不反向覆盖桌面端启用状态
  const filesBeforeMobileResync = files.size;
  await mobile.sync();
  assert.equal(files.size, filesBeforeMobileResync);
  // 另一台桌面端同步后自动安装并启用该桌面插件
  await deskB.sync();
  assert(deskB.addonEnv.manager.enabledPlugins.has("desktop-terminal"));
  assert(deskB.addonEnv.manager.plugins["desktop-terminal"]);

  // 7. 自定义 configDir 仓库兼容
  await customDirDesk.bindVault({ id: vaultId });
  assert(
    customDirDesk.addonEnv.fsMap.has(
      ".obsidian-work/plugins/dataview/manifest.json",
    ),
  );
  assert(customDirDesk.addonEnv.manager.enabledPlugins.has("desktop-terminal"));

  // 8. 关闭 syncAddons 开关后仅同步笔记，不同步插件
  await disabledAddonDesk.bindVault({ id: vaultId });
  assert.equal(
    disabledAddonDesk.data.get("欢迎.md").toString(),
    "笔记与插件同传",
  );
  assert(
    !disabledAddonDesk.addonEnv.fsMap.has(
      ".obsidian/plugins/dataview/manifest.json",
    ),
  );

  // 9. 禁用/启用状态同步
  await deskA.addonEnv.manager.disablePluginAndSave("plugin-alpha");
  await deskA.sync();
  await deskB.sync();
  assert(!deskB.addonEnv.manager.enabledPlugins.has("plugin-alpha"));
  assert(deskB.addonEnv.fsMap.has(".obsidian/plugins/plugin-alpha/main.js"));
  await deskA.addonEnv.manager.enablePluginAndSave("plugin-alpha");
  await deskA.sync();
  await deskB.sync();
  assert(deskB.addonEnv.manager.enabledPlugins.has("plugin-alpha"));

  // 10. 排除插件 ID 列表（不上传敏感插件、不误传播卸载）
  deskA.excludedAddons = ["secret-ai"];
  await deskA.addonEnv.installPlugin("secret-ai", {
    version: "1.0.0",
    dataJson: { apiKey: "sk-never-upload" },
    enabled: true,
  });
  await deskA.sync();
  await deskB.sync();
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/secret-ai/manifest.json"));

  deskB.excludedAddons = ["plugin-alpha"];
  await deskB.addonEnv.manager.disablePluginAndSave("plugin-alpha");
  await deskB.addonEnv.adapter.rmdir(".obsidian/plugins/plugin-alpha");
  await deskB.sync();
  await deskA.sync();
  // deskA 的 plugin-alpha 不应受到 deskB 排除并卸载的影响
  assert(deskA.addonEnv.fsMap.has(".obsidian/plugins/plugin-alpha/main.js"));
  assert(deskA.addonEnv.manager.enabledPlugins.has("plugin-alpha"));

  // 11. 同步卸载插件 -> 另一端禁用并完整备份至 .trash，之后支持重新安装
  await deskB.addonEnv.adapter.write(
    ".obsidian/plugins/plugin-beta/data.json",
    JSON.stringify({ betaFlag: false, localUnsaved: "keep-in-trash" }),
  );
  await deskA.addonEnv.manager.disablePluginAndSave("plugin-beta");
  await deskA.addonEnv.adapter.rmdir(".obsidian/plugins/plugin-beta");
  await deskA.sync();
  await deskB.sync();
  assert(!deskB.addonEnv.manager.enabledPlugins.has("plugin-beta"));
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/plugin-beta/manifest.json"));
  const trashedBetaData = [...deskB.addonEnv.fsMap.entries()].find(
    ([path]) =>
      path.startsWith(".trash/baidu-vault-sync-plugins/plugin-beta-") &&
      path.endsWith("/data.json"),
  );
  assert(trashedBetaData);
  assert.deepEqual(JSON.parse(trashedBetaData[1].toString()), {
    betaFlag: false,
    localUnsaved: "keep-in-trash",
  });

  // 卸载后再重新安装并启用
  await deskA.addonEnv.installPlugin("plugin-beta", {
    version: "2.0.0",
    main: "beta-v2",
    dataJson: { reinstalled: true },
    enabled: true,
  });
  await deskA.sync();
  await deskB.sync();
  assert(deskB.addonEnv.manager.enabledPlugins.has("plugin-beta"));
  assert.equal(deskB.addonEnv.manager.plugins["plugin-beta"].manifest.version, "2.0.0");
  assert.deepEqual(
    JSON.parse(
      deskB.addonEnv.fsMap.get(".obsidian/plugins/plugin-beta/data.json").toString(),
    ),
    { reinstalled: true },
  );

  // 11.5 损坏的本地插件目录（缺失 manifest.json）应被安全跳过，绝不误判为卸载
  await deskA.addonEnv.adapter.remove(".obsidian/plugins/plugin-alpha/manifest.json");
  const badDirSummary = await deskA.sync();
  assert.match(badDirSummary, /跳过 1/);
  await customDirDesk.sync();
  assert(
    customDirDesk.addonEnv.fsMap.has(
      ".obsidian-work/plugins/plugin-alpha/main.js",
    ),
  );
  assert(customDirDesk.addonEnv.manager.enabledPlugins.has("plugin-alpha"));
  // 恢复 manifest.json 以便后续验证
  await deskA.addonEnv.adapter.write(
    ".obsidian/plugins/plugin-alpha/manifest.json",
    JSON.stringify({ id: "plugin-alpha", name: "plugin-alpha", version: "1.0.0", isDesktopOnly: false }),
  );

  // 11.6 单独删除插件 data.json 同步：对端备份到 .trash 并移除原设置文件
  await deskA.addonEnv.adapter.remove(".obsidian/plugins/plugin-beta/data.json");
  await deskA.sync();
  await deskB.sync();
  assert(!deskB.addonEnv.fsMap.has(".obsidian/plugins/plugin-beta/data.json"));
  assert(
    [...deskB.addonEnv.fsMap.keys()].some((p) =>
      p.startsWith(".trash/baidu-vault-sync-plugins/plugin-beta-data-"),
    ),
  );

  // 12. 某插件不支持热重载时优雅降级并弹出重启提示
  deskB.addonEnv.manager.failReloadIds.add("dataview");
  notices.length = 0;
  await deskA.addonEnv.adapter.write(
    ".obsidian/plugins/dataview/data.json",
    JSON.stringify({ theme: "solarized", v: 3 }),
  );
  await deskA.sync();
  const reloadSummary = await deskB.sync();
  assert.match(reloadSummary, /重启生效/);
  assert(notices.some((msg) => msg.includes("dataview") && msg.includes("重启 Obsidian")));
  assert.deepEqual(
    JSON.parse(
      deskB.addonEnv.fsMap.get(".obsidian/plugins/dataview/data.json").toString(),
    ),
    { theme: "solarized", v: 3 },
  );

  // 13. 云端仓库管理统计与彻底删除应完整清理所有 bvs3- 插件版本文件
  for (const d of [deskA, deskB, mobile, customDirDesk, disabledAddonDesk]) {
    d.unlink();
  }
  // 原云端仍在活跃时，解绑后直接新建云端仓库仍受保护拦截
  assert(deskA.hasLocalSyncHistory());
  await assert.rejects(
    deskA.bindVault({ name: "活跃时误新建" }),
    /同步记录/,
  );
  const managerClient = await device(null);
  const managed = (await managerClient.getManagedVaults()).find(
    (v) => v.id === vaultId,
  );
  assert(managed && managed.versions > 5 && managed.bytes > 0);
  await managerClient.manageCloudVault(managed, "trash");
  const inTrash = (await managerClient.getManagedVaults()).find(
    (v) => v.id === vaultId,
  );
  await managerClient.manageCloudVault(inTrash, "purge", vaultId.slice(0, 8));
  assert(
    ![...files.keys()].some(
      (p) =>
        p.startsWith("/apps/笔记/obs1-" + vaultId + "-") ||
        p.startsWith("/apps/笔记/bvs3-" + vaultId + "-"),
    ),
  );
  assert(files.has("/apps/笔记/bvs2-retired-" + vaultId + ".json"));

  // 14. 原云端已彻底删除后，原本地仓库可直接「新建云端仓库」重新上传并自动清理失效旧记录
  const oldScope = md5("vault:" + deskA.profile.key + ":" + vaultId);
  assert(deskA.history[oldScope]);
  await deskA.bindVault({ name: "删除后重新上传" });
  const freshId = deskA.binding.id;
  assert.notEqual(freshId, vaultId);
  assert(!deskA.history[oldScope]);
  const freshPeer = await device(null, { withAddons: true });
  await freshPeer.bindVault({ id: freshId });
  assert.equal(freshPeer.data.get("欢迎.md").toString(), "笔记与插件同传");
  assert(freshPeer.addonEnv.fsMap.has(".obsidian/plugins/dataview/main.js"));

  // 15. 原云端仍活跃时，通过「清除本地同步记录」确认后也可重新独立上传
  deskA.unlink();
  await assert.rejects(
    deskA.bindVault({ name: "仍活跃未清除" }),
    /同步记录/,
  );
  await deskA.clearSyncHistory();
  assert.equal(deskA.hasLocalSyncHistory(), false);
  await deskA.bindVault({ name: "清除记录后独立上传" });
  assert.notEqual(deskA.binding.id, freshId);
  assert.equal(deskA.data.get("欢迎.md").toString(), "笔记与插件同传");
  deskA.unlink();
  freshPeer.unlink();

  console.log(
    "PASS: third-party plugin sync (versions, settings, conflicts, desktop-only on mobile, custom configDir, exclusions, trash on uninstall, reinstall, reload fallback, cloud purge, reupload after delete)",
  );
}

async function testPerformanceOptimization() {
  const sender = await device(null, { trackMtime: true });
  const receiver = await device(null, { trackMtime: true });
  for (let i = 0; i < 30; i++) {
    sender.touchFile("笔记/第" + i + "篇.md", Buffer.from("快速同步内容 ".repeat(40) + i));
  }
  const bigFile = crypto.randomBytes(9 * 1024 * 1024);
  sender.touchFile("大附件.pdf", bigFile);

  // 1. 验证并发上传、节点缓存（仅 1 次 locateupload）、大文件分片并发及合并落盘
  locateCalls = 0;
  filemetasCalls = 0;
  maxInFlight = 0;
  netDelayMs = 12;
  sender.resetSaveDataCount();
  await sender.bindVault({ name: "极速测试库" });
  const vid = sender.binding.id;
  assert.equal(locateCalls, 1, "31 个文件上传应复用缓存上传节点，仅调用 1 次 locateupload");
  assert(maxInFlight >= 3, "应开启并发上传池，实际并发峰值=" + maxInFlight);
  assert(
    sender.getSaveDataCount() <= 6,
    "应合并保存账本而非每文件写盘，实际写盘次数=" + sender.getSaveDataCount(),
  );

  // 2. 验证批量 filemetas（31 个文件仅 1 次 filemetas）与并发下载
  filemetasCalls = 0;
  maxInFlight = 0;
  receiver.resetSaveDataCount();
  await receiver.bindVault({ id: vid });
  assert.equal(filemetasCalls, 1, "31 个文件下载应合并为 1 次批量 filemetas 请求");
  assert(maxInFlight >= 4, "应开启并发下载池，实际并发峰值=" + maxInFlight);
  assert.equal(receiver.data.size, 31);
  assert.deepEqual(receiver.data.get("大附件.pdf"), bigFile);
  assert(receiver.getSaveDataCount() <= 6);
  netDelayMs = 0;

  // 3. 验证 stat (mtime + size) 快速跳过缓存：全量重扫 0 次磁盘读，改 1 篇仅读 1 次
  reads = 0;
  await sender.sync("full");
  assert.equal(reads, 0, "全量扫描未改动文件应命中 stat 缓存实现 0 磁盘读");
  await receiver.sync("full");
  assert.equal(reads, 0);

  sender.touchFile("笔记/第5篇.md", Buffer.from("仅修改第五篇"));
  reads = 0;
  await sender.sync("full");
  assert.equal(reads, 1, "仅修改 1 篇时全量扫描应只读取改动的 1 篇");
  await receiver.sync("full");
  assert.equal(receiver.data.get("笔记/第5篇.md").toString(), "仅修改第五篇");

  // 4. 验证遇到百度 31034 限频时自适应降并发退避重试并成功完成
  for (let i = 0; i < 6; i++) {
    sender.touchFile("限频/文件" + i + ".md", Buffer.from("限频重试" + i));
  }
  throttleRemaining = 2;
  await sender.sync("full");
  assert.equal(throttleRemaining, 0);
  await receiver.sync("full");
  for (let i = 0; i < 6; i++) {
    assert.equal(receiver.data.get("限频/文件" + i + ".md").toString(), "限频重试" + i);
  }

  sender.unlink();
  receiver.unlink();
  console.log(
    "PASS: speed optimizations (concurrent upload/download pool, locateupload cache, batch filemetas, chunk concurrency, stat skip cache, coalesced saveData, 31034 rate-limit retry)",
  );
}

async function testEndToEndEncryption() {
  const pass = "ABCD-EFGH-JKLM-NPQR-STUV-2345";
  const a = await device(null, { withAddons: true, trackMtime: true });
  const b = await device(null, { withAddons: true, trackMtime: true, skipLogin: true });
  const secretText = "这是绝密日记内容-银行卡号99887766-" + "重复可压缩正文".repeat(300);
  const secretPath = "私密/我的秘密日记.md";
  a.touchFile(secretPath, Buffer.from(secretText));
  a.touchFile("照片.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
  await a.addonEnv.installPlugin("ai-helper", {
    version: "1.5.0",
    main: "console.log('encrypted-addon-code');".repeat(20),
    dataJson: { openaiApiKey: "sk-top-secret-key-123456" },
    enabled: true,
  });

  // 1. 新建端到端加密云端仓库
  await a.bindVault({ name: "加密私人库", encrypt: true, passphrase: pass });
  const encVaultId = a.binding.id;

  const vaultCloudFiles = [...files.entries()].filter(
    ([p]) =>
      p.includes("-" + encVaultId + "-") || p.endsWith("-" + encVaultId + ".json"),
  );
  assert(
    vaultCloudFiles.some(([p]) => p.endsWith("/bvs2-enc-" + encVaultId + ".json")),
    "云端应存在加密元数据标记 bvs2-enc",
  );
  assert(
    vaultCloudFiles.some(([p]) => p.includes("/bve1-" + encVaultId + "-")),
    "云端笔记应使用密文前缀 bve1",
  );
  assert(
    vaultCloudFiles.some(([p]) => p.includes("/bve3-" + encVaultId + "-")),
    "云端插件应使用密文前缀 bve3",
  );
  assert(
    !vaultCloudFiles.some(
      ([p]) =>
        p.includes("/obs1-" + encVaultId + "-") ||
        p.includes("/bvs3-" + encVaultId + "-"),
    ),
    "新建加密仓库不应上传任何明文前缀文件",
  );
  // 校验文件名盲化：绝不含裸 md5(secretPath)
  assert(
    !vaultCloudFiles.some(([p]) => p.includes(md5(secretPath))),
    "加密文件名应使用 HMAC 盲化键，绝不能泄露裸路径 MD5",
  );
  // 校验网盘密文字节绝不包含明文正文、路径、插件 API Key，且重复文本经过压缩明显小于原文
  let encryptedNoteSize = 0;
  for (const [p, f] of vaultCloudFiles) {
    const rawStr = f.data.toString("utf8");
    assert(!rawStr.includes("银行卡号99887766"), "密文中不得出现笔记明文");
    assert(!rawStr.includes("我的秘密日记"), "密文中不得出现原始路径明文");
    assert(!rawStr.includes("sk-top-secret-key-123456"), "密文中不得出现插件密钥明文");
    if (p.includes("/bve1-" + encVaultId + "-") && f.data.length > 80) {
      encryptedNoteSize = f.data.length;
    }
  }
  assert(
    encryptedNoteSize > 0 && encryptedNoteSize < Buffer.byteLength(secretText) * 0.4,
    "文本压缩后再加密应大幅减小传输体积，实际大小=" + encryptedNoteSize,
  );

  // 2. 错误口令在绑定前直接拒绝
  const wrongClient = await device(null, { withAddons: true });
  await assert.rejects(
    wrongClient.bindVault({ id: encVaultId, passphrase: "WRONG-PASSWORD-9999" }),
    /口令错误/,
  );
  assert.equal(wrongClient.binding, null);

  // 3. 配对二维码勾选附带加密口令 -> 设备 B 导入配对后免手输直接解锁同步
  const pairBundle = await a.makePairing({ includePassphrase: true });
  await b.importPairing(pairBundle.link, pairBundle.code);
  await b.connect();
  assert.equal(b.getSavedPassphrase(encVaultId), pass);
  assert(b.directory.get(encVaultId).encrypted);
  await b.bindVault({ id: encVaultId });
  assert.equal(b.data.get(secretPath).toString(), secretText);
  assert.deepEqual(b.data.get("照片.png"), a.data.get("照片.png"));
  assert.deepEqual(
    JSON.parse(
      b.addonEnv.fsMap.get(".obsidian/plugins/ai-helper/data.json").toString(),
    ),
    { openaiApiKey: "sk-top-secret-key-123456" },
  );
  assert(b.addonEnv.manager.enabledPlugins.has("ai-helper"));

  // 4. 密文并发冲突副本与重命名/删除同步
  a.touchFile(secretPath, Buffer.from("加密冲突版本A"));
  b.touchFile(secretPath, Buffer.from("加密冲突版本B"));
  await a.sync("full");
  await b.sync("full");
  await a.sync("full");
  assert.equal(a.data.get(secretPath).toString(), b.data.get(secretPath).toString());
  assert(
    [...a.data.keys()].some((k) => k.includes(".sync-conflict-")),
    "密文并发修改应保留冲突副本",
  );

  // 密文重命名
  const renamed = "私密/已改名.md";
  a.touchFile(renamed, a.data.get(secretPath));
  a.data.delete(secretPath);
  a.events.emit("rename", { path: renamed }, secretPath);
  await a.sync("full");
  await b.sync("full");
  assert(b.data.has(renamed));
  assert(!b.data.has(secretPath));

  // 5. 防篡改与 AAD 校验：篡改密文字节或替换文件名伪装均必须拒绝解密
  const bveEntries = [...files.entries()].filter(([p]) =>
    p.includes("/bve1-" + encVaultId + "-"),
  );
  const bveEntry = bveEntries[bveEntries.length - 1];
  const savedGood = Buffer.from(bveEntry[1].data);
  const tampered = Buffer.from(savedGood);
  tampered[tampered.length - 1] ^= 0xff;
  bveEntry[1].data = tampered;
  const freshCheck = await device(null, { withAddons: true });
  await assert.rejects(
    freshCheck.bindVault({ id: encVaultId, passphrase: pass }),
    /完整性校验失败/,
  );
  bveEntry[1].data = savedGood;
  // 即使攻击者同步伪造新的文件名哈希，AES-GCM AAD 仍应拒绝移花接木
  const fakeKeyPath =
    "/apps/笔记/bve1-" +
    encVaultId +
    "-" +
    "f".repeat(32) +
    "-" +
    "0".repeat(32) +
    "-" +
    md5(savedGood) +
    ".bin";
  files.set(fakeKeyPath, { id: ++seq, time: seq, data: savedGood });
  const freshAad = await device(null, { withAddons: true });
  await assert.rejects(
    freshAad.bindVault({ id: encVaultId, passphrase: pass }),
    /解密或防篡改校验失败/,
  );
  files.delete(fakeKeyPath);
  freshCheck.unlink();
  freshAad.unlink();

  // 6. 已有明文仓库一键开启端到端加密（平滑过渡 + 兼容读取旧明文 + 随机 IV 零冗余分叉）
  const plainA = await device(null, { withAddons: true, trackMtime: true });
  const plainB = await device(null, { withAddons: true, trackMtime: true });
  plainA.touchFile("旧笔记1.md", Buffer.from("原本明文1"));
  plainA.touchFile("旧笔记2.md", Buffer.from("原本明文2"));
  await plainA.addonEnv.installPlugin("legacy-mod", {
    version: "1.0.0",
    dataJson: { mode: "plain" },
    enabled: true,
  });
  await plainA.bindVault({ name: "旧明文升加密" });
  const plainVaultId = plainA.binding.id;
  await plainB.bindVault({ id: plainVaultId });
  assert.equal(plainB.data.get("旧笔记1.md").toString(), "原本明文1");

  // plainA 再传一篇仅在旧明文 obs1- 的笔记，plainB 还没拉取过
  plainA.touchFile("仅旧明文.md", Buffer.from("等加密时顺便迁移"));
  await plainA.sync("full");

  // plainB 一键开启端到端加密
  const migratePass = "MIGRATE-KEY-2026-8888";
  await plainB.enableEncryption(migratePass);
  assert(plainB.directory.get(plainVaultId).encrypted);
  // 兼容捞取了仅存于旧 obs1- 的文件并一起以密文上云
  assert.equal(plainB.data.get("仅旧明文.md").toString(), "等加密时顺便迁移");

  // plainA 尚未输入口令，同步应自动暂停并提示输入口令，绝不再上传明文
  const filesBeforeBlocked = files.size;
  plainA.touchFile("旧笔记2.md", Buffer.from("A离线改动2"));
  await assert.rejects(plainA.sync("full"), /加密口令/);
  assert.equal(plainA.auto, false);
  assert.equal(files.size, filesBeforeBlocked);

  // plainA 输入正确口令解锁同步：内容相同的「旧笔记1.md」「仅旧明文.md」与「legacy-mod」零重复上传，改动的「旧笔记2.md」保留冲突副本
  const filesBeforeUnlock = files.size;
  await plainA.unlockCurrentVault(migratePass);
  // 只有改动了的「旧笔记2.md」需要上传 1 个密文版本，其余全部直接对齐
  assert.equal(
    files.size,
    filesBeforeUnlock + 1,
    "相同明文内容迁移对齐不应因随机 IV 重复上传",
  );
  await plainB.sync("full");
  assert.equal(
    plainA.data.get("旧笔记2.md").toString(),
    plainB.data.get("旧笔记2.md").toString(),
  );
  assert([...plainB.data.keys()].some((k) => k.includes("旧笔记2.sync-conflict-")));

  // 7. 云端仓库管理统计与彻底删除应完整清除 bve1- / bve3- / bvs2-enc-
  a.unlink();
  b.unlink();
  plainA.unlink();
  plainB.unlink();
  const mgr = await device(null);
  const managedEnc = (await mgr.getManagedVaults()).find(
    (v) => v.id === encVaultId,
  );
  assert(managedEnc && managedEnc.encrypted && managedEnc.versions > 3);
  await mgr.manageCloudVault(managedEnc, "trash");
  const encInTrash = (await mgr.getManagedVaults()).find(
    (v) => v.id === encVaultId,
  );
  await mgr.manageCloudVault(encInTrash, "purge", encVaultId.slice(0, 8));
  assert(
    ![...files.keys()].some(
      (p) =>
        p.startsWith("/apps/笔记/bve1-" + encVaultId + "-") ||
        p.startsWith("/apps/笔记/bve3-" + encVaultId + "-") ||
        p === "/apps/笔记/bvs2-enc-" + encVaultId + ".json",
    ),
  );
  assert(files.has("/apps/笔记/bvs2-retired-" + encVaultId + ".json"));

  console.log(
    "PASS: end-to-end encryption (PBKDF2+HKDF+AES-256-GCM, blind HMAC keys, compression, wrong password rejection, pairing passphrase transfer, AAD tamper detection, conflicts, plain-to-encrypted seamless migration, cloud purge)",
  );
}

async function testQuickAuth() {
  const pcProfile = sharedStorage();
  const phoneProfile = sharedStorage();
  const pass = "QUICK-AUTH-PASS-2026-9999";

  // 1. 电脑端仓库 1 完成百度授权并创建加密云端仓库
  const pcVault1 = await device(null, {
    profile: pcProfile,
    withAddons: true,
    trackMtime: true,
  });
  pcVault1.touchFile("快速授权测试.md", Buffer.from("跨设备免验证同步内容"));
  await pcVault1.bindVault({
    name: "快速授权仓库",
    encrypt: true,
    passphrase: pass,
  });
  const vid = pcVault1.binding.id;

  // 2. 跨设备快速授权（附带百度登录凭证 + 端到端加密口令）
  const bundle = await pcVault1.makePairing({
    includeSession: true,
    includePassphrase: true,
  });
  assert.equal(bundle.includedSession, true);
  assert.equal(bundle.includedPassphrase, true);
  assert.match(bundle.image, /^data:image\/gif;base64,/);

  // 手机端仓库 1 扫码导入：零 /device/code 请求、零网页授权，直接列出云端仓库并解密同步
  const phoneVault1 = await device(null, {
    profile: phoneProfile,
    skipLogin: true,
    withAddons: true,
  });
  deviceCodeCalls = 0;
  const importMsg = await phoneVault1.importPairing(bundle.link, bundle.code);
  assert.equal(deviceCodeCalls, 0, "快速授权不应触发百度设备码网页授权");
  assert.match(importMsg, /快速授权/);
  assert(phoneVault1.session?.token);
  assert(phoneVault1.directory.has(vid));
  assert.equal(phoneVault1.getSavedPassphrase(vid), pass);
  await phoneVault1.bindVault({ id: vid });
  assert.equal(
    phoneVault1.data.get("快速授权测试.md").toString(),
    "跨设备免验证同步内容",
  );

  // 3. 同一台手机上再开第二个本地仓库 -> 直接「一键复用本机授权」，零扫码、零网页授权
  const phoneVault2 = await device(null, {
    profile: phoneProfile,
    skipLogin: true,
  });
  const shared = phoneVault2.getSharedAuth();
  assert(shared && shared.appName === "笔记" && shared.session.token);
  deviceCodeCalls = 0;
  const reuseMsg = await phoneVault2.reuseDeviceAuth();
  assert.equal(deviceCodeCalls, 0);
  assert.match(reuseMsg, /已复用本机百度授权/);
  assert(phoneVault2.directory.has(vid));

  // 4. 同设备多仓库续期协同：仓库 1 续期出新 token 后，仓库 2 过期时自动接管最新本机令牌，避免重复刷新互挤
  nextAccessToken = "renewed-token-2";
  tokenRefreshCalls = 0;
  phoneVault1.session.expires = 0;
  assert.equal(await phoneVault1.access(), "renewed-token-2");
  assert.equal(tokenRefreshCalls, 1);

  phoneVault2.session.expires = 0;
  assert.equal(await phoneVault2.access(), "renewed-token-2");
  assert.equal(
    tokenRefreshCalls,
    1,
    "同设备另一仓库应自动复用刚续期的新令牌，不再重复发 refresh_token 请求",
  );
  nextAccessToken = "test";

  // 5. 已绑定仓库清除授权后，也支持重新扫码快速授权秒恢复（同时校验账号一致性）
  phoneVault1.forgetAccount();
  assert.equal(phoneVault1.session, undefined);
  assert.equal(phoneVault2.getSharedAuth(), null, "清除授权应同步清理本机共享授权");
  const originalUk = uk;
  uk = "9999999999";
  await assert.rejects(
    phoneVault1.importPairing(bundle.link, bundle.code),
    /账号或应用/,
  );
  assert.equal(phoneVault1.session, undefined);
  uk = originalUk;
  await phoneVault1.importPairing(bundle.link, bundle.code);
  assert(phoneVault1.session?.token);
  await phoneVault1.sync("full");

  pcVault1.unlink();
  phoneVault1.unlink();
  phoneVault2.unlink();
  console.log(
    "PASS: multi-device quick auth (session+passphrase QR sharing without browser OAuth, same-device one-click auth reuse, shared refresh_token coordination, account mismatch rejection, forget clears shared auth)",
  );
}

function createMockEditor(initialText) {
  let lines = initialText.replace(/\r\n/g, "\n").split("\n");
  const patchLog = [];
  return {
    patchLog,
    getValue: () => lines.join("\n"),
    replaceRange(text, from, to) {
      patchLog.push({ text, from, to });
      const head = (lines[from.line] || "").slice(0, from.ch);
      const tail = (lines[to.line] || "").slice(to.ch);
      const inserted = (head + text + tail).split("\n");
      lines.splice(from.line, to.line - from.line + 1, ...inserted);
    },
  };
}

async function testThreeWayMergeAndConflicts() {
  // 1. 第 1 层：三台设备同时编辑同一笔记的不同段落 -> 自动三路合并，0 冲突副本，离线第三端直接收敛
  const a = await device(null, { withAddons: true, trackMtime: true });
  const b = await device(null, { withAddons: true, trackMtime: true });
  const c = await device(null, { withAddons: true, trackMtime: true });
  const notePath = "计划/周报.md";
  const baseDoc = [
    "# 周报",
    "周一：需求梳理",
    "周二：架构设计",
    "周三：核心编码",
    "周四：联调测试",
    "周五：总结发布",
  ].join("\n");
  a.touchFile(notePath, Buffer.from(baseDoc));
  await a.addonEnv.installPlugin("dataview", {
    version: "1.0.0",
    dataJson: { theme: "default", fontSize: 14, nested: { a: 1, b: 2 } },
    enabled: true,
  });
  await a.bindVault({ name: "三路合并测试库" });
  const vid = a.binding.id;
  await b.bindVault({ id: vid });
  await c.bindVault({ id: vid });

  // A 改开头第 2 行，B 改末尾第 6 行（完全不重叠）
  a.touchFile(
    notePath,
    Buffer.from(baseDoc.replace("周一：需求梳理", "周一：完成需求评审与拆解")),
  );
  b.touchFile(
    notePath,
    Buffer.from(baseDoc.replace("周五：总结发布", "周五：完成压测并正式上线")),
  );
  await a.sync("full");
  const mergeSummary = await b.sync("full");
  assert.match(mergeSummary, /自动合并 1/);
  await a.sync("full");
  const expectedMerged = [
    "# 周报",
    "周一：完成需求评审与拆解",
    "周二：架构设计",
    "周三：核心编码",
    "周四：联调测试",
    "周五：完成压测并正式上线",
  ].join("\n");
  assert.equal(a.data.get(notePath).toString(), expectedMerged);
  assert.equal(b.data.get(notePath).toString(), expectedMerged);
  assert(![...a.data.keys()].some((k) => k.includes(".sync-conflict-")));
  assert(![...b.data.keys()].some((k) => k.includes(".sync-conflict-")));
  assert.equal(a.getPendingConflicts().length, 0);
  assert.equal(b.getPendingConflicts().length, 0);

  // 离线已久的第三台设备 C 上线同步 -> 识别 bvm1- 合并边，直接拿到合并后版本且 0 冲突、不二次上传
  const cloudCountBeforeC = files.size;
  await c.sync("full");
  assert.equal(c.data.get(notePath).toString(), expectedMerged);
  assert(![...c.data.keys()].some((k) => k.includes(".sync-conflict-")));
  assert.equal(files.size, cloudCountBeforeC);

  // 2. 插件设置 data.json 键级三路自动合并（A 改 theme 和 nested.a，B 改 fontSize 和 nested.b）
  await a.addonEnv.adapter.write(
    ".obsidian/plugins/dataview/data.json",
    JSON.stringify({ theme: "dark", fontSize: 14, nested: { a: 10, b: 2 } }),
  );
  await b.addonEnv.adapter.write(
    ".obsidian/plugins/dataview/data.json",
    JSON.stringify({ theme: "default", fontSize: 18, nested: { a: 1, b: 20 } }),
  );
  await a.sync("full");
  await b.sync("full");
  await a.sync("full");
  await c.sync("full");
  const expectedJson = { theme: "dark", fontSize: 18, nested: { a: 10, b: 20 } };
  for (const d of [a, b, c]) {
    assert.deepEqual(
      JSON.parse(
        d.addonEnv.fsMap.get(".obsidian/plugins/dataview/data.json").toString(),
      ),
      expectedJson,
    );
    assert(
      ![...d.addonEnv.fsMap.keys()].some((p) =>
        p.includes("data.sync-conflict-"),
      ),
    );
  }

  // 3. 第 2 层：编辑器正在打字（未落盘）时收到对端对不同段落的修改 -> 增量局部补丁无感缝合，不覆盖输入
  const livePath = "实时编辑.md";
  const liveBase = "第一行标题\n第二行内容\n第三行内容\n第四行内容\n第五行结尾";
  a.touchFile(livePath, Buffer.from(liveBase));
  await a.sync("full");
  await b.sync("full");
  a.auto = b.auto = true;

  // A 端编辑器在第五行继续敲字（尚未落盘，磁盘仍为 liveBase）
  const mockEditor = createMockEditor(
    "第一行标题\n第二行内容\n第三行内容\n第四行内容\n第五行结尾-正在输入中",
  );
  a.app.workspace.getLeavesOfType = () => [
    { view: { file: { path: livePath }, editor: mockEditor } },
  ];

  // B 端修改第一行标题并上传
  b.touchFile(
    livePath,
    Buffer.from("第一行新标题\n第二行内容\n第三行内容\n第四行内容\n第五行结尾"),
  );
  await b.sync("full");

  // A 端前台同步拉取 B 端改动：只对第 0 行做精准 replaceRange，不触碰第 4 行未保存输入
  await a.runAuto("poll");
  assert.equal(mockEditor.patchLog.length, 1, "应仅发送 1 个精准行级补丁");
  assert.equal(mockEditor.patchLog[0].from.line, 0);
  assert.equal(mockEditor.patchLog[0].to.line, 0);
  assert.equal(
    mockEditor.getValue(),
    "第一行新标题\n第二行内容\n第三行内容\n第四行内容\n第五行结尾-正在输入中",
  );

  // 模拟 Obsidian 随后将融合后的编辑器文本落盘，A 端上传 -> B 端直接单线收到完整文本，零冲突
  a.touchFile(livePath, Buffer.from(mockEditor.getValue()));
  a.app.workspace.getLeavesOfType = () => [];
  await a.sync("full");
  await b.sync("full");
  assert.equal(
    b.data.get(livePath).toString(),
    "第一行新标题\n第二行内容\n第三行内容\n第四行内容\n第五行结尾-正在输入中",
  );
  assert(![...a.data.keys()].some((k) => k.includes(".sync-conflict-")));
  assert(![...b.data.keys()].some((k) => k.includes(".sync-conflict-")));

  // 4. 第 2 层重叠保护：若编辑器正在敲的恰好是远端改的同一行，不覆盖打断输入
  const overlapEditor = createMockEditor(
    "本地正改第一行\n第二行内容\n第三行内容\n第四行内容\n第五行结尾-正在输入中",
  );
  a.app.workspace.getLeavesOfType = () => [
    { view: { file: { path: livePath }, editor: overlapEditor } },
  ];
  b.touchFile(
    livePath,
    Buffer.from(
      "远端改第一行\n第二行内容\n第三行内容\n第四行内容\n第五行结尾-正在输入中",
    ),
  );
  await b.sync("full");
  await a.runAuto("poll");
  assert.equal(
    overlapEditor.patchLog.length,
    0,
    "同行重叠修改不得强行覆盖编辑器未落盘文字",
  );
  a.app.workspace.getLeavesOfType = () => [];

  // 5. 第 3 层（默认 modal 模式）：同行重叠真冲突 -> 登记可视化冲突条目 + 兜底副本 -> resolveConflict 一键解决并清理副本
  const conflictPath = "行程.md";
  a.touchFile(conflictPath, Buffer.from("日期：周一\n地点：明天去上海\n备注：带伞"));
  await a.sync("full");
  await b.sync("full");
  a.touchFile(conflictPath, Buffer.from("日期：周一\n地点：明天去北京\n备注：带伞"));
  b.touchFile(conflictPath, Buffer.from("日期：周一\n地点：明天去深圳\n备注：带伞"));
  await a.sync("full");
  await b.sync("full");
  const pendingList = b.getPendingConflicts();
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].path, conflictPath);
  assert.equal(pendingList[0].conflictCount, 1);
  const conflictCopyPath = pendingList[0].conflictFile;
  assert(b.data.has(conflictCopyPath), "未解决前应保留安全冲突副本");

  // 通过可视化合并接口提交最终结果
  await b.resolveConflict(
    conflictPath,
    "日期：周一\n地点：明天先去北京再去深圳\n备注：带伞",
  );
  assert.equal(b.getPendingConflicts().length, 0);
  assert(!b.data.has(conflictCopyPath), "解决冲突后应自动将冲突副本移入回收站");
  assert(b.trash.has(conflictCopyPath));
  await a.sync("full");
  assert.equal(
    a.data.get(conflictPath).toString(),
    "日期：周一\n地点：明天先去北京再去深圳\n备注：带伞",
  );

  // 6. 第 3 层（可选 inline 模式）：同行重叠真冲突直接写入行内冲突标记
  const inlinePath = "行内标记.md";
  a.touchFile(inlinePath, Buffer.from("首行\n原内容\n尾行"));
  await a.sync("full");
  await b.sync("full");
  b.conflictMode = "inline";
  a.touchFile(inlinePath, Buffer.from("首行\n左侧改动\n尾行"));
  b.touchFile(inlinePath, Buffer.from("首行\n右侧改动\n尾行"));
  await a.sync("full");
  await b.sync("full");
  const inlineText = b.data.get(inlinePath).toString();
  assert(inlineText.includes("<<<<<<<"));
  assert(inlineText.includes("======="));
  assert(inlineText.includes(">>>>>>>"));
  assert(inlineText.includes("左侧改动") && inlineText.includes("右侧改动"));
  assert(
    ![...b.data.keys()].some((k) => k.startsWith("行内标记.sync-conflict-")),
    "行内标记模式不应额外产生冲突副本文件",
  );

  // 7. 端到端加密仓库下的自动三路合并 + 云端彻底清理应清除 bvm1- 合并边
  const encPass = "MERGE-E2EE-KEY-2026-7777";
  const ea = await device(null, { trackMtime: true });
  const eb = await device(null, { trackMtime: true });
  const encBase = "标题：机密\n段落A：原文\n段落B：中间不变\n段落C：原文";
  ea.touchFile("机密.md", Buffer.from(encBase));
  await ea.bindVault({ name: "加密合并库", encrypt: true, passphrase: encPass });
  const encVid = ea.binding.id;
  await eb.bindVault({ id: encVid, passphrase: encPass });
  ea.touchFile(
    "机密.md",
    Buffer.from(encBase.replace("段落A：原文", "段落A：电脑补充")),
  );
  eb.touchFile(
    "机密.md",
    Buffer.from(encBase.replace("段落C：原文", "段落C：手机补充")),
  );
  await ea.sync("full");
  await eb.sync("full");
  await ea.sync("full");
  const encExpected =
    "标题：机密\n段落A：电脑补充\n段落B：中间不变\n段落C：手机补充";
  assert.equal(ea.data.get("机密.md").toString(), encExpected);
  assert.equal(eb.data.get("机密.md").toString(), encExpected);
  assert(
    [...files.keys()].some((p) => p.startsWith("/apps/笔记/bvm1-" + encVid + "-")),
    "云端应存在 bvm1- 合并边",
  );
  for (const [p, f] of files) {
    if (p.includes(encVid)) {
      const txt = f.data.toString("utf8");
      assert(!txt.includes("电脑补充") && !txt.includes("手机补充"));
    }
  }

  // 验证彻底清理加密合并仓库会一并清除 bvm1- 合并边
  ea.unlink();
  eb.unlink();
  const mgr = await device(null);
  const managed = (await mgr.getManagedVaults()).find((v) => v.id === encVid);
  await mgr.manageCloudVault(managed, "trash");
  const inTrash = (await mgr.getManagedVaults()).find((v) => v.id === encVid);
  await mgr.manageCloudVault(inTrash, "purge", encVid.slice(0, 8));
  assert(
    ![...files.keys()].some((p) =>
      p.startsWith("/apps/笔记/bvm1-" + encVid + "-"),
    ),
    "彻底删除云端仓库后不应残留任何 bvm1- 合并边文件",
  );

  a.unlink();
  b.unlink();
  c.unlink();
  console.log(
    "PASS: three-layer conflict resolution (LCA 3-way auto-merge, bvm1 merge edges for 3rd peer, JSON key-level plugin settings merge, live editor cursor-safe incremental fusion, visual modal resolve + trash cleanup, inline markers, E2EE 3-way merge & cloud purge)",
  );
}
