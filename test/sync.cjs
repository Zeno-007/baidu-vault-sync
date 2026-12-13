const assert = require("node:assert/strict");
const crypto = require("node:crypto");
let failPart = false,
  reads = 0,
  lists = 0,
  seq = 100,
  offline = false;
let blockNext;
const requests = [];
const files = new Map(),
  pending = new Map();
const obs = {
  Plugin: class {},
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
    if (method === "list") {
      lists++;
      if (offline) throw Error("offline");
      assert.equal(q.get("order"), "time");
      assert.equal(q.get("desc"), "1");
      const start = Number(q.get("start")),
        limit = Number(q.get("limit"));
      const list = [...files]
        .map(([path, f]) => ({ path, fs_id: f.id, server_mtime: f.time }))
        .sort((a, b) => b.server_mtime - a.server_mtime);
      return ok({ list: list.slice(start, start + limit) });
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
async function device() {
  const data = new Map(),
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
      loadLocalStorage: () => null,
      saveLocalStorage: () => {},
      workspace: { onLayoutReady: (fn) => fn(), on: events.on.bind(events) },
    },
    events,
    trash: new Map(),
    loadData: async () => null,
    registerEvent() {},
    registerDomEvent(target, event, fn) {
      this.events.on(event, fn);
    },
    registerInterval() {},
    addCommand() {},
    addSettingTab() {},
    history: {},
    appName: "笔记",
    appKey: "test",
    group: "test",
    saveData: async () => {},
    data,
  });
  await p.onload();
  p.appName = "笔记";
  p.appKey = "key";
  p.secret = "fake";
  await p.start();
  await p.connect();
  p.session.expires = 0;
  assert.equal(await p.access(), "test");
  return p;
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
  const auto = await device();
  auto.group = "自动";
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
  const peer = await device();
  peer.group = "自动";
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
  const writer = await device(),
    reader = await device();
  writer.group = reader.group = "speed";
  for (let i = 0; i < 120; i++)
    writer.data.set(i + ".md", Buffer.from("大库测试" + i));
  await writer.sync();
  await reader.sync();
  writer.auto = reader.auto = true;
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
  assert.equal(lists, 0);
  assert.equal(reads, 1);
  await reader.pollTimer.fn();
  assert.equal(reader.data.get("1.md").toString(), "三");
  console.log(
    "PASS: 120 notes, idle reads 0, local edit reads 1, pre-upload lists 0, automatic receive",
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
  const left = await device(),
    right = await device();
  left.auto = right.auto = true;
  left.group = right.group = "未保存";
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
  const staging = await device(),
    observer = await device();
  staging.group = observer.group = "删除进行中";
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

  const latA = await device(),
    latB = await device();
  latA.group = latB.group = "timing";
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

  const d = await device();
  d.group = "独立";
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
