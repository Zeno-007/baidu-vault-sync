import { md5 } from "js-md5";
import { controlName } from "./catalog";

const changed = "仓库内容或状态已变化，请刷新后重新核对";
const bound = "请先在已绑定的本地仓库解除绑定，再管理此云端仓库";
const batchSize = 50;
const isVersionKind = (kind) =>
  kind === "revision" ||
  kind === "addon" ||
  kind === "encRevision" ||
  kind === "encAddon";

// Only the full, freshly authenticated directory is authoritative for deletion.
// Never take a path from the UI, a prefix match or the incremental sync cache.
async function inventory(plugin, verifyAccount = false) {
  const account = await plugin.ensureAccount(verifyAccount);
  const dir = "/apps/" + plugin.appName;
  const groups = new Map();
  const collect = (record, file) => {
    const path = dir + "/" + record.name;
    if (file.path !== path || !/^\d+$/.test(file.fs_id))
      throw new Error("网盘文件信息不完整，请刷新后再试");
    if (!groups.has(record.id)) groups.set(record.id, new Map());
    const records = groups.get(record.id);
    if (records.has(path)) throw new Error(changed);
    records.set(path, {
      path,
      kind: record.kind,
      size:
        Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : null,
      stamp: [file.fs_id, file.server_mtime, file.md5],
    });
  };
  await plugin.list(dir, null, plugin.session.token, undefined, collect);
  if (plugin.closed || plugin.profile?.key !== account.key)
    throw new Error("授权已变化，请重新打开管理页面");
  const result = new Map();
  for (const [id, files] of groups) {
    const records = [...files.values()].sort((a, b) =>
      a.path < b.path ? -1 : 1,
    );
    const data = records.filter(
      (record) =>
        record.kind === "marker" ||
        record.kind === "enc" ||
        record.kind === "merge" ||
        isVersionKind(record.kind),
    );
    const entry = plugin.directory.get(id);
    // A retired ID survives deletion as a tiny, nameless sync stop marker.
    if (entry.retired && records.length === 1) continue;
    const summary = {
      ...entry,
      owner: account.key,
      connection: plugin.localConnection(id),
      versions: data.filter((r) => isVersionKind(r.kind)).length,
      bytes: data.some((r) => r.size === null)
        ? null
        : data.reduce((n, r) => n + r.size, 0),
      fingerprint: md5(
        JSON.stringify(records.filter((r) => r.kind !== "retired")),
      ),
    };
    result.set(id, { summary, records });
  }
  return result;
}

function summaries(snapshot) {
  return Array.from(snapshot.values(), (item) => item.summary);
}
export async function managedVaults(plugin) {
  return summaries(await inventory(plugin, true));
}

function verify(plugin, preview, current, operation) {
  if (
    !current ||
    current.owner !== preview.owner ||
    current.fingerprint !== preview.fingerprint ||
    !!current.trashed !== !!preview.trashed ||
    !!current.retired !== !!preview.retired
  )
    throw new Error(changed);
  if (operation === "restore") {
    if (!current.trashed || current.retired)
      throw new Error("删除已开始，无法还原");
  } else {
    if (plugin.localConnection(current.id)) throw new Error(bound);
    if (operation === "trash" && current.trashed) throw new Error(changed);
    if (operation === "purge" && !current.trashed) throw new Error(changed);
  }
}

export async function manageVault(
  plugin,
  preview,
  operation,
  confirmation = "",
  progress = () => {},
) {
  if (
    !["trash", "restore", "purge"].includes(operation) ||
    !/^[0-9a-f]{32}$/.test(preview.id)
  )
    throw new Error("无效的仓库操作");
  const id = preview.id;
  if (operation === "purge" && confirmation.trim() !== id.slice(0, 8))
    throw new Error("输入的仓库编号不匹配");
  const before = (await inventory(plugin, true)).get(id);
  verify(plugin, preview, before?.summary, operation);
  const marker = (kind) =>
    "/apps/" + plugin.appName + "/" + controlName(kind, id);
  const write = (kind) =>
    plugin.upload(
      marker(kind),
      new TextEncoder().encode(JSON.stringify({ id, kind })),
      plugin.session.token,
    );
  if (operation === "trash") {
    await write("trash");
    const after = await inventory(plugin);
    const next = after.get(id)?.summary;
    if (!next?.trashed || next.retired) throw new Error(changed);
    return {
      items: summaries(after),
      message: "已移入插件回收站，仍占用网盘空间。本地文件不变",
    };
  }
  if (operation === "restore") {
    await plugin.deleteCloudFiles(id, [marker("trash")], true);
    const after = await inventory(plugin);
    const next = after.get(id)?.summary;
    if (!next || next.trashed) throw new Error(changed);
    return {
      items: summaries(after),
      message: "已还原云端仓库，暂停的同步需手动开启",
    };
  }

  // Mark before removing data. A partially deleted history must never be restored.
  if (!before.summary.retired) await write("retired");
  const locked = (await inventory(plugin)).get(id);
  verify(
    plugin,
    { ...preview, retired: true, trashed: true },
    locked?.summary,
    "purge",
  );
  const paths = locked.records
    .filter((r) => r.kind !== "retired")
    .sort(
      (a, b) =>
        Number(isVersionKind(b.kind) || b.kind === "merge") -
        Number(isVersionKind(a.kind) || a.kind === "merge"),
    )
    .map((r) => r.path);
  for (let start = 0; start < paths.length; start += batchSize) {
    if (
      plugin.closed ||
      plugin.profile?.key !== preview.owner ||
      plugin.localConnection(id)
    )
      throw new Error("清理已中断，请刷新后核对绑定和剩余文件");
    const batch = paths.slice(start, start + batchSize);
    progress(
      "正在从网盘删除 " +
        (start + 1) +
        "–" +
        (start + batch.length) +
        " / " +
        paths.length,
    );
    await plugin.deleteCloudFiles(id, batch);
  }
  const after = await inventory(plugin);
  if (after.has(id) || !plugin.directory.get(id)?.retired)
    throw new Error("未能确认删除完成，请刷新后核对剩余文件");
  return {
    items: summaries(after),
    message: "已从网盘删除仓库及历史版本，保留本地文件和云端停用标记",
  };
}
