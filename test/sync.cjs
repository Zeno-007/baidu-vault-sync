const assert = require("node:assert/strict");
const crypto = require("node:crypto");
let failPart = false,
  reads = 0,
  lists = 0,
  seq = 100,
  offline = false;
let blockNext,
  failDelete = false;
let uk = "9223372036854775801";
const md5 = (value) => crypto.createHash("md5").update(value).digest("hex");
const requests = [];
const files = new Map(),
  pending = new Map();
const obs = {
  Plugin: class {},
  Modal: class {},
  PluginSettingTab: class {},
  Notice: class {},
  async requestUrl(req) {
    const url = new URL(req.url),
      q = url.searchParams,
      method = q.get("method");
    const form = new URLSearchParams(
      typeof req.body === "string" ? req.body : "",
    );
    const ok = (obj) => ({ status: 200, text: JSON.stringify(obj) });
    if (url.pathname.endsWith("/device/code"))
      return ok({
        device_code: "code",
        user_code: "abc",
        verification_url: "https://openapi.baidu.com/device",
      });
    if (url.pathname.endsWith("/token"))
      return ok({
        access_token: "test",
        refresh_token: "renew",
        expires_in: 3600,
      });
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
    if (method === "locateupload") return ok({ host: "c.pcs.baidu.com" });
    if (method === "upload") {
      const b = Buffer.from(req.body),
        data = b.subarray(b.indexOf("\r\n\r\n") + 4, b.lastIndexOf("\r\n--"));
      if (failPart && q.get("partseq") === "1") throw Error("offline");
      const path = q.get("path");
      pending.set(
        path,
        q.get("partseq") === "0"
          ? data
          : Buffer.concat([pending.get(path), data]),
      );
      return ok({ md5: crypto.createHash("md5").update(data).digest("hex") });
    }
    if (method === "create") {
      const path = form.get("path");
      assert.equal(pending.get(path).length, Number(form.get("size")));
      files.set(path, {
        id: files.size + 1,
        time: ++seq,
        data: pending.get(path),
      });
      return ok({ errno: 0 });
    }
    if (method === "filemetas")
      return ok({
        list: [
          { dlink: "https://d.pcs.baidu.com/" + JSON.parse(q.get("fsids"))[0] },
        ],
      });
    const f = [...files.values()].find(
      (x) => x.id === Number(url.pathname.slice(1)),
    );
    return { status: 200, arrayBuffer: Uint8Array.from(f.data).buffer };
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
async function device(group = "test", options = {}) {
  const storage = options.storage || new Map();
  const data = options.data || new Map(),
    p = new Sync();
  const file = (path) => ({
    path,
    extension: path.split(".").pop(),
    stat: { size: data.get(path).length },
  });
  const events = new (require("events").EventEmitter)();
  const vault = {
    getName: () => "test",
    on: events.on.bind(events),
    trash: async (f) => {
      p.trash.set(f.path, data.get(f.path));
      data.delete(f.path);
      events.emit("delete", f);
    },
    getFiles: () => [...data.keys()].map(file),
    getAbstractFileByPath: (path) => (data.has(path) ? file(path) : null),
    readBinary: (f) => (reads++, Uint8Array.from(data.get(f.path)).buffer),
    createFolder: async () => {},
    createBinary: (path, b) => {
      assert(!data.has(path));
      data.set(path, Buffer.from(b));
    },
    process: (f, fn) =>
      data.set(f.path, Buffer.from(fn(data.get(f.path).toString()))),
    modifyBinary: (f, b) => data.set(f.path, Buffer.from(b)),
  };
  Object.assign(p, {
    app: {
      vault,
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) =>
        v === null ? storage.delete(k) : storage.set(k, v),
      workspace: { onLayoutReady: (fn) => fn(), on: events.on.bind(events) },
    },
    events,
    trash: new Map(),
    loadData: async () => options.history || {},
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
      this.manualSync = command.callback;
    },
    addSettingTab() {},
    history: {},
    appName: "笔记",
    appKey: "test",
    group: "test",
    saveData: async () => {},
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
  files.set(oldFile, { id: files.size + 1, time: ++seq, data: oldVersion });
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
