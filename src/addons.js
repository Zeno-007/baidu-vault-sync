import { Platform } from "obsidian";
import { md5 } from "js-md5";
import { findCommonAncestor, threeWayMergeJson } from "./merge";
import {
  addonKeyHash,
  addonLogicalKey,
  normalizeExcluded,
  packAddon,
  readCommunityPlugins,
  readLocalAddon,
  scanLocalAddons,
  trashAddonDataFile,
  trashAddonDir,
  unpackAddon,
  validPluginId,
  writeAddonData,
  writeAddonDataConflict,
  writeAddonPackage,
  writeCommunityPlugins,
} from "./addon-files";

const root = "0".repeat(32);

function orderHeads(versions, keyMergeEdges) {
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
      if (!node || ++head.depth > versions.size) {
        throw new Error("插件版本链不完整，请稍后重试");
      }
    }
  }
  heads.sort((a, b) => b.depth - a.depth || (a.id < b.id ? -1 : 1));
  return heads;
}

function stateHash(enabled) {
  return md5(JSON.stringify({ enabled: Boolean(enabled) }));
}

function getAddonStore(plugin, scope, create = false) {
  const state = (plugin.history[scope] ||= {});
  if (!state.__addons__ && create) state.__addons__ = {};
  return state.__addons__ || {};
}

function saveAddonEntry(plugin, scope, key, entry) {
  const store = getAddonStore(plugin, scope, true);
  store[key] = entry;
  plugin.markHistoryDirty?.();
}

async function disableRunningAddon(plugin, id) {
  const manager = plugin.app.plugins;
  if (!manager) return false;
  const running =
    manager.enabledPlugins?.has?.(id) || Boolean(manager.plugins?.[id]);
  if (!running) return true;
  try {
    if (typeof manager.disablePluginAndSave === "function") {
      await manager.disablePluginAndSave(id);
      return true;
    }
    if (typeof manager.disablePlugin === "function") {
      await manager.disablePlugin(id);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function applyAddonRuntime(plugin, changes, isMobile, selfId, excludedSet) {
  const vault = plugin.app.vault;
  const manager = plugin.app.plugins;
  const currentCommunity = new Set(await readCommunityPlugins(vault));
  let communityDirty = false;
  const needRestart = [];
  const needManifestReload = [...changes.values()].some(
    (c) => c.pkgChanged || c.removed,
  );

  for (const [id, change] of changes) {
    if (id === selfId || excludedSet.has(id)) continue;
    if (change.disableFailed) needRestart.push(id);
    if (change.removed) {
      if (currentCommunity.delete(id)) communityDirty = true;
      continue;
    }
    if (change.desiredEnabled === true) {
      if (isMobile && change.isDesktopOnly) continue;
      if (!currentCommunity.has(id)) {
        currentCommunity.add(id);
        communityDirty = true;
      }
    } else if (change.desiredEnabled === false) {
      if (currentCommunity.delete(id)) communityDirty = true;
    }
  }

  if (!manager) {
    if (communityDirty) {
      currentCommunity.add(selfId);
      await writeCommunityPlugins(vault, [...currentCommunity]);
    }
    for (const [id, change] of changes) {
      if (
        change.pkgChanged ||
        change.dataChanged ||
        change.stateChanged ||
        change.removed
      ) {
        if (!(isMobile && change.isDesktopOnly && !change.removed)) {
          needRestart.push(id);
        }
      }
    }
    return { needRestart: [...new Set(needRestart)] };
  }

  for (const [id, change] of changes) {
    if (!change.removed || id === selfId || excludedSet.has(id)) continue;
    if (!(await disableRunningAddon(plugin, id))) {
      needRestart.push(id);
    }
  }

  if (needManifestReload && typeof manager.loadManifests === "function") {
    try {
      await manager.loadManifests();
    } catch {
      // 清单刷新失败时交由后续加载结果判定是否需重启
    }
  }

  for (const [id, change] of changes) {
    if (change.removed || id === selfId || excludedSet.has(id)) continue;
    if (isMobile && change.isDesktopOnly) continue;

    const currentlyEnabled = Boolean(
      manager.enabledPlugins?.has?.(id) || manager.plugins?.[id],
    );
    const shouldBeEnabled =
      change.desiredEnabled !== undefined
        ? change.desiredEnabled
        : currentlyEnabled;

    try {
      if (!shouldBeEnabled) {
        if (currentlyEnabled) {
          if (typeof manager.disablePluginAndSave === "function") {
            await manager.disablePluginAndSave(id);
          } else if (typeof manager.disablePlugin === "function") {
            await manager.disablePlugin(id);
          } else {
            needRestart.push(id);
          }
        }
      } else if (!currentlyEnabled) {
        if (typeof manager.enablePluginAndSave === "function") {
          await manager.enablePluginAndSave(id);
        } else if (typeof manager.enablePlugin === "function") {
          await manager.enablePlugin(id);
        } else {
          needRestart.push(id);
        }
        if (manager.plugins && !manager.plugins[id]) {
          needRestart.push(id);
        }
      } else if (change.pkgChanged || change.dataChanged) {
        if (
          typeof manager.disablePlugin === "function" &&
          typeof manager.enablePlugin === "function"
        ) {
          await manager.disablePlugin(id);
          await manager.enablePlugin(id);
          if (manager.plugins && !manager.plugins[id]) {
            needRestart.push(id);
          }
        } else {
          needRestart.push(id);
        }
      }
    } catch {
      needRestart.push(id);
    }
  }

  if (communityDirty) {
    const existingList = await readCommunityPlugins(vault);
    const latest = new Set(existingList);
    for (const [id, change] of changes) {
      if (id === selfId || excludedSet.has(id)) continue;
      if (change.removed || change.desiredEnabled === false) {
        latest.delete(id);
      } else if (
        change.desiredEnabled === true &&
        !(isMobile && change.isDesktopOnly)
      ) {
        latest.add(id);
      }
    }
    latest.add(selfId);
    const nextList = [...latest];
    const unchanged =
      existingList.length === nextList.length &&
      existingList.every((item, idx) => item === nextList[idx]);
    if (!unchanged) {
      await writeCommunityPlugins(vault, nextList);
    }
  }

  return { needRestart: [...new Set(needRestart)] };
}

async function decodeRemoteAddon(
  bytes,
  versionEntry,
  key,
  selfId,
  cryptoCtx,
  encrypted,
) {
  if (!encrypted) {
    return unpackAddon(bytes, versionEntry, key, selfId);
  }
  const plain = await cryptoCtx.open({
    kind: "addon",
    key,
    parent: versionEntry.parent,
    expectedId: versionEntry.id,
    bytes,
  });
  const parsed = unpackAddon(plain, versionEntry, key, selfId, {
    skipIdCheck: true,
    deferKeyCheck: true,
  });
  const expected = await cryptoCtx.keyFor(
    addonLogicalKey(parsed.kind, parsed.pluginId),
  );
  if (expected !== key) {
    throw new Error("云端加密插件键名校验失败");
  }
  return parsed;
}

export async function reconcileAddons(
  plugin,
  {
    token,
    dir,
    scope,
    addonGroups,
    addonChanged,
    mergeEdges = null,
    legacyAddonGroups = null,
    cryptoCtx = null,
    scanLocal,
    full,
  },
) {
  const emptyResult = {
    sent: 0,
    received: 0,
    removed: 0,
    conflicts: 0,
    merged: 0,
    skipped: 0,
    needRestart: [],
  };
  if (!plugin.syncAddons || !plugin.app.vault.adapter) return emptyResult;
  const hasLegacyToMigrate = Boolean(
    cryptoCtx && full && legacyAddonGroups && legacyAddonGroups.size,
  );
  if (!scanLocal && !addonChanged.size && !hasLegacyToMigrate) {
    return emptyResult;
  }

  const vault = plugin.app.vault;
  const selfId = plugin.manifest?.id || "baidu-vault-sync";
  const excludedSet = new Set(normalizeExcluded(plugin.excludedAddons));
  const isMobile = Boolean(plugin.isMobile ?? Platform?.isMobile);
  const encrypted = Boolean(cryptoCtx);
  const addonPrefix = (encrypted ? "bve3-" : "bvs3-") + plugin.binding.id + "-";
  const edgesOf = (key) => mergeEdges?.get(key) || null;
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  const utf8Encoder = new TextEncoder();

  const keyFor = async (kind, pluginId) =>
    encrypted
      ? cryptoCtx.keyFor(addonLogicalKey(kind, pluginId))
      : addonKeyHash(kind, pluginId);

  let sent = 0;
  let received = 0;
  let removed = 0;
  let conflicts = 0;
  let merged = 0;
  let skipped = 0;

  const store = getAddonStore(plugin, scope, false);
  const localScan = scanLocal
    ? await scanLocalAddons(vault, selfId, excludedSet)
    : {
        presentDirs: new Set(),
        addons: new Map(),
        skipped: 0,
        enabledSet: new Set(await readCommunityPlugins(vault)),
      };
  skipped += localScan.skipped;

  const remoteKeysToInspect = new Set();
  if (full || scanLocal) {
    for (const key of addonGroups.keys()) remoteKeysToInspect.add(key);
  } else {
    for (const key of addonChanged) remoteKeysToInspect.add(key);
  }

  const decodedCache = new Map();
  const downloadedBytes = new Map();
  const pluginIds = new Set();

  for (const id of localScan.addons.keys()) pluginIds.add(id);
  for (const record of Object.values(store)) {
    if (
      record?.pluginId &&
      validPluginId(record.pluginId) &&
      record.pluginId !== selfId &&
      !excludedSet.has(record.pluginId) &&
      scanLocal
    ) {
      pluginIds.add(record.pluginId);
    }
  }

  // 批量预拉取云端插件版本（一次 filemetas 批量查最多 100 个 fsId）
  const prefetchList = [];
  const unknownEntries = [];
  for (const key of remoteKeysToInspect) {
    const known = store[key];
    if (known?.pluginId && (!encrypted || known.encrypted)) {
      if (known.pluginId !== selfId && !excludedSet.has(known.pluginId)) {
        pluginIds.add(known.pluginId);
      }
      const versions = addonGroups.get(key);
      if (versions?.size) {
        const heads = orderHeads(versions, edgesOf(key));
        for (const h of heads) {
          if (h.fsId && h.id !== known.id && !(known.seen || []).includes(h.id)) {
            prefetchList.push(h.fsId);
          }
        }
      }
      continue;
    }
    const versions = addonGroups.get(key);
    if (!versions?.size) continue;
    const heads = orderHeads(versions, edgesOf(key));
    if (!heads.length) continue;
    unknownEntries.push({ key, head: heads[0] });
    for (const h of heads) {
      if (h.fsId) prefetchList.push(h.fsId);
    }
  }

  const legacyEntries = [];
  if (hasLegacyToMigrate) {
    for (const [legacyKey, versions] of legacyAddonGroups) {
      if (!versions?.size) continue;
      const heads = orderHeads(versions);
      if (!heads.length) continue;
      if (heads[0].fsId) {
        legacyEntries.push({ legacyKey, head: heads[0] });
        prefetchList.push(heads[0].fsId);
      }
    }
  }

  if (prefetchList.length) {
    const fetched = await plugin.batchDownload(prefetchList, token);
    for (const [fsId, bytes] of fetched) downloadedBytes.set(fsId, bytes);
  }

  const fetchAddonVersion = async (v, key, isEncrypted = encrypted) => {
    const cacheKey = (isEncrypted ? "e:" : "p:") + key + ":" + v.id;
    if (decodedCache.has(cacheKey)) return decodedCache.get(cacheKey);
    let bytes = downloadedBytes.get(v.fsId);
    if (!bytes) {
      bytes = await plugin.download(v.fsId, token);
      downloadedBytes.set(v.fsId, bytes);
    }
    const parsed = await decodeRemoteAddon(
      bytes,
      v,
      key,
      selfId,
      cryptoCtx,
      isEncrypted,
    );
    decodedCache.set(cacheKey, parsed);
    return parsed;
  };

  for (const item of unknownEntries) {
    if (plugin.closed) throw new Error("同步已停止");
    try {
      const winner = await fetchAddonVersion(item.head, item.key, encrypted);
      if (
        validPluginId(winner.pluginId) &&
        winner.pluginId !== selfId &&
        !excludedSet.has(winner.pluginId)
      ) {
        pluginIds.add(winner.pluginId);
      }
    } catch {
      skipped++;
    }
  }

  const changes = new Map();
  const markChange = (id, patch) => {
    const prev = changes.get(id) || {
      pkgChanged: false,
      dataChanged: false,
      stateChanged: false,
      removed: false,
      isDesktopOnly: false,
      desiredEnabled: undefined,
    };
    changes.set(id, { ...prev, ...patch });
  };

  // 明文仓库升级加密过渡期：兼容读取尚未迁移到密文链的旧明文插件
  if (legacyEntries.length) {
    const legacyByPlugin = new Map();
    for (const { legacyKey, head } of legacyEntries) {
      try {
        const parsed = await fetchAddonVersion(head, legacyKey, false);
        if (
          !validPluginId(parsed.pluginId) ||
          parsed.pluginId === selfId ||
          excludedSet.has(parsed.pluginId)
        )
          continue;
        if (!legacyByPlugin.has(parsed.pluginId)) {
          legacyByPlugin.set(parsed.pluginId, {});
        }
        legacyByPlugin.get(parsed.pluginId)[parsed.kind] = parsed;
      } catch {
        // 忽略损坏旧包
      }
    }
    for (const [pid, bundle] of legacyByPlugin) {
      if (!bundle.pkg || bundle.pkg.deleted) continue;
      const encPkgKey = await keyFor("pkg", pid);
      if (addonGroups.has(encPkgKey)) continue;
      if (localScan.presentDirs.has(pid) || localScan.addons.has(pid)) continue;
      await writeAddonPackage(vault, pid, bundle.pkg.files);
      if (bundle.data && !bundle.data.deleted) {
        await writeAddonData(vault, pid, bundle.data.data);
      }
      const inspected = await readLocalAddon(vault, pid);
      if (inspected?.exists && !inspected.invalid && !inspected.oversized) {
        localScan.presentDirs.add(pid);
        localScan.addons.set(pid, inspected);
        pluginIds.add(pid);
        const wantEnabled = Boolean(
          bundle.state && !bundle.state.deleted && bundle.state.enabled,
        );
        if (wantEnabled && !(isMobile && inspected.isDesktopOnly)) {
          localScan.enabledSet.add(pid);
        }
        markChange(pid, {
          pkgChanged: true,
          dataChanged: Boolean(bundle.data && !bundle.data.deleted),
          stateChanged: wantEnabled && !(isMobile && inspected.isDesktopOnly),
          desiredEnabled: wantEnabled,
          isDesktopOnly: inspected.isDesktopOnly,
        });
        received++;
      }
    }
  }

  // ---------- 阶段一：规划全部待上传插件任务并并发上传（每条成功后再提交账本） ----------
  const sortedIds = [...pluginIds].sort();
  const contexts = [];
  const uploadTasks = [];

  const queueUpload = async ({
    key,
    versions,
    plainBytes,
    compressHint = "",
    buildCommitEntry,
  }) => {
    const parent =
      plainBytes.length >= 32
        ? new TextDecoder().decode(plainBytes.slice(0, 32))
        : root;
    const wireBytes = encrypted
      ? await cryptoCtx.seal({
          kind: "addon",
          key,
          parent,
          plaintext: plainBytes,
          compressHint,
        })
      : plainBytes;
    const id = md5(wireBytes);
    const entry = buildCommitEntry(id);
    if (versions.has(id)) {
      saveAddonEntry(plugin, scope, key, entry);
      return id;
    }
    uploadTasks.push({
      key,
      versions,
      parent,
      id,
      path: dir + "/" + addonPrefix + key + "-" + parent + "-" + id + ".bin",
      bytes: wireBytes,
      entry,
    });
    return id;
  };

  for (const pluginId of sortedIds) {
    if (plugin.closed) throw new Error("同步已停止");
    if (pluginId === selfId || excludedSet.has(pluginId)) continue;

    let local = localScan.addons.get(pluginId) || null;
    let dirPresent = localScan.presentDirs.has(pluginId);
    if (!scanLocal) {
      const inspected = await readLocalAddon(vault, pluginId);
      if (inspected?.exists) {
        dirPresent = true;
        if (inspected.invalid || inspected.oversized) {
          skipped++;
          continue;
        }
        local = inspected;
      } else {
        dirPresent = false;
        local = null;
      }
    }
    const hadLocalBefore = Boolean(local);
    const pkgKey = await keyFor("pkg", pluginId);
    const dataKey = await keyFor("data", pluginId);
    const stateKey = await keyFor("state", pluginId);

    const currentStore = getAddonStore(plugin, scope, false);
    const pkgBase = currentStore[pkgKey];
    const pkgVersions = addonGroups.get(pkgKey) || new Map();
    if (pkgBase && !pkgVersions.has(pkgBase.id)) {
      skipped++;
      continue;
    }

    const localUninstalled =
      scanLocal && !dirPresent && Boolean(pkgBase?.hash);
    let selfInitiatedUninstall = false;

    let skipInitialPkgUpload = false;
    if (encrypted && !pkgBase && local && pkgVersions.size) {
      const existingHeads = orderHeads(pkgVersions, edgesOf(pkgKey));
      if (existingHeads.length) {
        const remoteWinner = await fetchAddonVersion(existingHeads[0], pkgKey, true);
        if (!remoteWinner.deleted && remoteWinner.hash === local.pkgHash) {
          skipInitialPkgUpload = true;
        }
      }
    }

    if (
      !skipInitialPkgUpload &&
      ((local && local.pkgHash !== pkgBase?.hash) || localUninstalled)
    ) {
      const parent = pkgBase?.id || root;
      const plainBytes = localUninstalled
        ? packAddon({ kind: "pkg", pluginId, parent, deleted: true })
        : packAddon({
            kind: "pkg",
            pluginId,
            parent,
            meta: local.pkgMeta,
            payload: local.pkgPayload,
          });
      if (localUninstalled) selfInitiatedUninstall = true;
      await queueUpload({
        key: pkgKey,
        versions: pkgVersions,
        plainBytes,
        compressHint: localUninstalled ? "" : "addon.js",
        buildCommitEntry: (id) => ({
          kind: "pkg",
          pluginId,
          id,
          hash: localUninstalled ? null : local.pkgHash,
          version: localUninstalled ? "" : local.version,
          isDesktopOnly: localUninstalled ? false : local.isDesktopOnly,
          encrypted,
          seen: pkgBase?.seen || [],
        }),
      });
    }

    // 规划 data.json 上传
    const dataBase = currentStore[dataKey];
    const dataVersions = addonGroups.get(dataKey) || new Map();
    if (selfInitiatedUninstall) {
      if (dataBase?.hash && dataVersions.has(dataBase.id)) {
        const plainBytes = packAddon({
          kind: "data",
          pluginId,
          parent: dataBase.id,
          deleted: true,
        });
        await queueUpload({
          key: dataKey,
          versions: dataVersions,
          plainBytes,
          buildCommitEntry: (id) => ({
            kind: "data",
            pluginId,
            id,
            hash: null,
            encrypted,
            seen: dataBase.seen || [],
          }),
        });
      }
    } else if (!dataBase || dataVersions.has(dataBase.id)) {
      const localData = local?.dataBytes || null;
      const localDataHash = local?.dataHash || null;
      const dataDeletedLocally =
        scanLocal && hadLocalBefore && dirPresent && !localData && Boolean(dataBase?.hash);

      let skipInitialDataUpload = false;
      if (encrypted && !dataBase && hadLocalBefore && localData && dataVersions.size) {
        const existingHeads = orderHeads(dataVersions, edgesOf(dataKey));
        if (existingHeads.length) {
          const remoteWinner = await fetchAddonVersion(existingHeads[0], dataKey, true);
          if (!remoteWinner.deleted && remoteWinner.hash === localDataHash) {
            skipInitialDataUpload = true;
          }
        }
      }

      if (
        !skipInitialDataUpload &&
        hadLocalBefore &&
        ((localData && localDataHash !== dataBase?.hash) || dataDeletedLocally)
      ) {
        const parent = dataBase?.id || root;
        const plainBytes = dataDeletedLocally
          ? packAddon({ kind: "data", pluginId, parent, deleted: true })
          : packAddon({
              kind: "data",
              pluginId,
              parent,
              payload: localData,
            });
        await queueUpload({
          key: dataKey,
          versions: dataVersions,
          plainBytes,
          compressHint: dataDeletedLocally ? "" : "data.json",
          buildCommitEntry: (id) => ({
            kind: "data",
            pluginId,
            id,
            hash: dataDeletedLocally ? null : localDataHash,
            encrypted,
            seen: dataBase?.seen || [],
          }),
        });
      }
    }

    // 规划启停状态上传
    const stateBase = currentStore[stateKey];
    const stateVersions = addonGroups.get(stateKey) || new Map();
    if (selfInitiatedUninstall) {
      if (stateBase?.hash && stateVersions.has(stateBase.id)) {
        const plainBytes = packAddon({
          kind: "state",
          pluginId,
          parent: stateBase.id,
          deleted: true,
        });
        await queueUpload({
          key: stateKey,
          versions: stateVersions,
          plainBytes,
          buildCommitEntry: (id) => ({
            kind: "state",
            pluginId,
            id,
            hash: null,
            enabled: false,
            encrypted,
            seen: stateBase.seen || [],
          }),
        });
      }
    } else if (!stateBase || stateVersions.has(stateBase.id)) {
      const desktopOnlyOnMobile = isMobile && Boolean(local?.isDesktopOnly);
      const localEnabled = localScan.enabledSet.has(pluginId);
      const localStateHash = stateHash(localEnabled);

      let skipInitialStateUpload = false;
      if (
        encrypted &&
        !stateBase &&
        !desktopOnlyOnMobile &&
        hadLocalBefore &&
        stateVersions.size
      ) {
        const existingHeads = orderHeads(stateVersions, edgesOf(stateKey));
        if (existingHeads.length) {
          const remoteWinner = await fetchAddonVersion(existingHeads[0], stateKey, true);
          if (!remoteWinner.deleted && remoteWinner.hash === localStateHash) {
            skipInitialStateUpload = true;
          }
        }
      }

      if (
        !skipInitialStateUpload &&
        !desktopOnlyOnMobile &&
        hadLocalBefore &&
        dirPresent &&
        localStateHash !== stateBase?.hash
      ) {
        const parent = stateBase?.id || root;
        const plainBytes = packAddon({
          kind: "state",
          pluginId,
          parent,
          meta: { enabled: localEnabled },
        });
        await queueUpload({
          key: stateKey,
          versions: stateVersions,
          plainBytes,
          buildCommitEntry: (id) => ({
            kind: "state",
            pluginId,
            id,
            hash: localStateHash,
            enabled: localEnabled,
            encrypted,
            seen: stateBase?.seen || [],
          }),
        });
      }
    }

    contexts.push({
      pluginId,
      local,
      dirPresent,
      pkgKey,
      dataKey,
      stateKey,
    });
  }

  // 并发上传：严格在单条 upload 成功后才更新版本图和本地账本
  if (uploadTasks.length) {
    await plugin.uploadPool.map(
      uploadTasks,
      async (task) => {
        await plugin.upload(task.path, task.bytes, token);
        task.versions.set(task.id, { id: task.id, parent: task.parent });
        addonGroups.set(task.key, task.versions);
        saveAddonEntry(plugin, scope, task.key, task.entry);
        const entry = plugin.directory.get(plugin.binding.id);
        if (entry) entry.updated = Math.floor(Date.now() / 1000);
        sent++;
      },
      () => plugin.closed,
    );
  }

  // ---------- 阶段二：应用云端主版本裁决、落盘写入与冲突备份 ----------
  for (const ctx of contexts) {
    if (plugin.closed) throw new Error("同步已停止");
    const { pluginId, pkgKey, dataKey, stateKey } = ctx;
    let { local, dirPresent } = ctx;

    const pkgVersions = addonGroups.get(pkgKey) || new Map();
    const pkgHeads = orderHeads(pkgVersions, edgesOf(pkgKey));
    let activePkgDeleted = false;
    let activeIsDesktopOnly = Boolean(local?.isDesktopOnly);

    if (pkgHeads.length) {
      const currentPkg = getAddonStore(plugin, scope, false)[pkgKey];
      const pkgWinner = pkgHeads[0];
      const seenPkg = new Set(currentPkg?.seen || []);
      let incomingPkg;
      if (pkgWinner.id === currentPkg?.id && (local || currentPkg.hash === null)) {
        incomingPkg =
          currentPkg.hash === null
            ? { kind: "pkg", pluginId, deleted: true }
            : {
                kind: "pkg",
                pluginId,
                deleted: false,
                version: local.version,
                isDesktopOnly: local.isDesktopOnly,
                files: local.pkgFiles,
                hash: local.pkgHash,
              };
      } else {
        incomingPkg = await fetchAddonVersion(pkgWinner, pkgKey, encrypted);
      }
      for (const other of pkgHeads.slice(1)) {
        seenPkg.add(other.id);
      }

      if (incomingPkg.deleted) {
        activePkgDeleted = true;
        if (dirPresent) {
          const disabled = await disableRunningAddon(plugin, pluginId);
          await trashAddonDir(vault, pluginId);
          dirPresent = false;
          local = null;
          removed++;
          markChange(pluginId, {
            removed: true,
            desiredEnabled: false,
            disableFailed: !disabled,
          });
        }
      } else {
        activeIsDesktopOnly = Boolean(incomingPkg.isDesktopOnly);
        if (incomingPkg.hash !== (local?.pkgHash || null)) {
          await writeAddonPackage(vault, pluginId, incomingPkg.files);
          dirPresent = true;
          received++;
          markChange(pluginId, {
            pkgChanged: true,
            isDesktopOnly: activeIsDesktopOnly,
          });
        }
      }

      const nextPkgHash = incomingPkg.deleted ? null : incomingPkg.hash;
      if (
        !currentPkg ||
        currentPkg.id !== pkgWinner.id ||
        currentPkg.hash !== nextPkgHash ||
        seenPkg.size !== (currentPkg.seen?.length || 0)
      ) {
        saveAddonEntry(plugin, scope, pkgKey, {
          kind: "pkg",
          pluginId,
          id: pkgWinner.id,
          hash: nextPkgHash,
          version: incomingPkg.deleted ? "" : incomingPkg.version,
          isDesktopOnly: incomingPkg.deleted ? false : activeIsDesktopOnly,
          encrypted,
          seen: [...seenPkg],
        });
      }
    }

    // 应用 data.json 裁决（支持不同配置键自动三路合并）
    const dataBase = getAddonStore(plugin, scope, false)[dataKey];
    const dataVersions = addonGroups.get(dataKey) || new Map();
    if (activePkgDeleted) {
      if (dataVersions.size) {
        const dataHeads = orderHeads(dataVersions, edgesOf(dataKey));
        if (dataHeads.length) {
          saveAddonEntry(plugin, scope, dataKey, {
            kind: "data",
            pluginId,
            id: dataHeads[0].id,
            hash: null,
            encrypted,
            seen: dataHeads.slice(1).map((h) => h.id),
          });
        }
      }
    } else if (dataBase && !dataVersions.has(dataBase.id)) {
      skipped++;
    } else if (dataVersions.size) {
      const localData = local?.dataBytes || null;
      const localDataHash = local?.dataHash || null;
      const dataHeads = orderHeads(dataVersions, edgesOf(dataKey));
      if (dataHeads.length) {
        const currentData = getAddonStore(plugin, scope, false)[dataKey];
        let dataWinner = dataHeads[0];
        const seenData = new Set(currentData?.seen || []);
        const fetchDataVersion = async (v) => {
          if (v.id === currentData?.id && (localData || currentData.hash === null)) {
            return currentData.hash === null
              ? { kind: "data", pluginId, deleted: true }
              : {
                  kind: "data",
                  pluginId,
                  deleted: false,
                  data: localData,
                  hash: localDataHash,
                };
          }
          return fetchAddonVersion(v, dataKey, encrypted);
        };
        let incomingData = await fetchDataVersion(dataWinner);

        for (const other of dataHeads.slice(1)) {
          if (seenData.has(other.id)) continue;
          const copy = await fetchDataVersion(other);
          if (
            !copy.deleted &&
            (incomingData.deleted || copy.hash !== incomingData.hash)
          ) {
            let autoMerged = false;
            if (!incomingData.deleted) {
              try {
                const lca = findCommonAncestor(
                  dataVersions,
                  dataWinner,
                  other,
                  root,
                );
                const baseVersion = lca ? await fetchDataVersion(lca) : null;
                const baseText =
                  baseVersion && !baseVersion.deleted
                    ? utf8Decoder.decode(baseVersion.data)
                    : "";
                const leftText = utf8Decoder.decode(incomingData.data);
                const rightText = utf8Decoder.decode(copy.data);
                const jsonMerged = threeWayMergeJson(
                  baseText,
                  leftText,
                  rightText,
                );
                if (jsonMerged.ok) {
                  const mergedBytes = utf8Encoder.encode(jsonMerged.merged);
                  const mergedPlain = packAddon({
                    kind: "data",
                    pluginId,
                    parent: dataWinner.id,
                    payload: mergedBytes,
                  });
                  const mergedWire = encrypted
                    ? await cryptoCtx.seal({
                        kind: "addon",
                        key: dataKey,
                        parent: dataWinner.id,
                        plaintext: mergedPlain,
                        compressHint: "data.json",
                      })
                    : mergedPlain;
                  const mergedId = md5(mergedWire);
                  if (!dataVersions.has(mergedId)) {
                    await plugin.upload(
                      dir +
                        "/" +
                        addonPrefix +
                        dataKey +
                        "-" +
                        dataWinner.id +
                        "-" +
                        mergedId +
                        ".bin",
                      mergedWire,
                      token,
                    );
                    dataVersions.set(mergedId, {
                      id: mergedId,
                      parent: dataWinner.id,
                      mergedFrom: [other.id],
                    });
                    addonGroups.set(dataKey, dataVersions);
                    sent++;
                  }
                  await plugin.publishMergeEdge(
                    dir,
                    dataKey,
                    other.id,
                    mergedId,
                    token,
                    mergeEdges,
                  );
                  dataWinner = dataVersions.get(mergedId);
                  incomingData = {
                    kind: "data",
                    pluginId,
                    deleted: false,
                    data: mergedBytes,
                    hash: md5(mergedBytes),
                  };
                  merged++;
                  autoMerged = true;
                }
              } catch {
                // JSON 自动合并异常时回退为保留冲突副本
              }
            }
            if (!autoMerged) {
              if (
                await writeAddonDataConflict(vault, pluginId, other.id, copy.data)
              ) {
                conflicts++;
              }
            }
          } else if (
            !copy.deleted &&
            !incomingData.deleted &&
            copy.hash === incomingData.hash
          ) {
            await plugin.publishMergeEdge(
              dir,
              dataKey,
              other.id,
              dataWinner.id,
              token,
              mergeEdges,
            );
          }
          seenData.add(other.id);
        }

        const nextDataHash = incomingData.deleted ? null : incomingData.hash;
        if (nextDataHash !== localDataHash) {
          if (incomingData.deleted) {
            await trashAddonDataFile(vault, pluginId);
          } else {
            await writeAddonData(vault, pluginId, incomingData.data);
          }
          received++;
          markChange(pluginId, {
            dataChanged: true,
            isDesktopOnly: activeIsDesktopOnly,
          });
        }

        if (
          !currentData ||
          currentData.id !== dataWinner.id ||
          currentData.hash !== nextDataHash ||
          seenData.size !== (currentData.seen?.length || 0)
        ) {
          saveAddonEntry(plugin, scope, dataKey, {
            kind: "data",
            pluginId,
            id: dataWinner.id,
            hash: nextDataHash,
            encrypted,
            seen: [...seenData],
          });
        }
      }
    }

    // 应用启停状态裁决
    const stateBase = getAddonStore(plugin, scope, false)[stateKey];
    const stateVersions = addonGroups.get(stateKey) || new Map();
    if (activePkgDeleted) {
      if (stateVersions.size) {
        const stateHeads = orderHeads(stateVersions, edgesOf(stateKey));
        if (stateHeads.length) {
          saveAddonEntry(plugin, scope, stateKey, {
            kind: "state",
            pluginId,
            id: stateHeads[0].id,
            hash: null,
            enabled: false,
            encrypted,
            seen: stateHeads.slice(1).map((h) => h.id),
          });
        }
      }
    } else if (stateBase && !stateVersions.has(stateBase.id)) {
      skipped++;
    } else if (stateVersions.size) {
      const desktopOnlyOnMobile = isMobile && activeIsDesktopOnly;
      const localEnabled = localScan.enabledSet.has(pluginId);
      const stateHeads = orderHeads(stateVersions, edgesOf(stateKey));
      if (stateHeads.length) {
        const currentState = getAddonStore(plugin, scope, false)[stateKey];
        const stateWinner = stateHeads[0];
        const seenState = new Set(currentState?.seen || []);
        let incomingState;
        if (
          stateWinner.id === currentState?.id &&
          currentState?.hash !== undefined
        ) {
          incomingState =
            currentState.hash === null
              ? { kind: "state", pluginId, deleted: true }
              : {
                  kind: "state",
                  pluginId,
                  deleted: false,
                  enabled: Boolean(currentState.enabled),
                  hash: currentState.hash,
                };
        } else {
          incomingState = await fetchAddonVersion(stateWinner, stateKey, encrypted);
        }
        for (const other of stateHeads.slice(1)) {
          seenState.add(other.id);
        }

        const nextEnabled = incomingState.deleted
          ? false
          : Boolean(incomingState.enabled);
        const nextStateHash = incomingState.deleted ? null : incomingState.hash;

        if (!desktopOnlyOnMobile && nextEnabled !== localEnabled) {
          received++;
          markChange(pluginId, {
            stateChanged: true,
            desiredEnabled: nextEnabled,
            isDesktopOnly: activeIsDesktopOnly,
          });
        } else if (changes.has(pluginId) && !changes.get(pluginId).removed) {
          markChange(pluginId, {
            desiredEnabled: desktopOnlyOnMobile ? false : nextEnabled,
            isDesktopOnly: activeIsDesktopOnly,
          });
        }

        if (
          !currentState ||
          currentState.id !== stateWinner.id ||
          currentState.hash !== nextStateHash ||
          seenState.size !== (currentState.seen?.length || 0)
        ) {
          saveAddonEntry(plugin, scope, stateKey, {
            kind: "state",
            pluginId,
            id: stateWinner.id,
            hash: nextStateHash,
            enabled: nextEnabled,
            encrypted,
            seen: [...seenState],
          });
        }
      }
    }
  }

  let needRestart = [];
  if (changes.size) {
    const applied = await applyAddonRuntime(
      plugin,
      changes,
      isMobile,
      selfId,
      excludedSet,
    );
    needRestart = applied.needRestart;
  }

  return { sent, received, removed, conflicts, merged, skipped, needRestart };
}
