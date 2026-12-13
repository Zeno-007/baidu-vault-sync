import { Platform } from "obsidian";
import { md5 } from "js-md5";
import {
  addonKeyHash,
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

function orderHeads(versions) {
  const parents = new Set([...versions.values()].map((v) => v.parent));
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

async function saveAddonEntry(plugin, scope, key, entry) {
  const store = getAddonStore(plugin, scope, true);
  store[key] = entry;
  await plugin.saveData(plugin.history);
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
  const needManifestReload = [...changes.values()].some((c) => c.pkgChanged || c.removed);

  // 先在目标 community-plugins.json 集合上计算最终期望启停状态，始终保护本插件和排除插件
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
      if (change.pkgChanged || change.dataChanged || change.stateChanged || change.removed) {
        if (!(isMobile && change.isDesktopOnly && !change.removed)) {
          needRestart.push(id);
        }
      }
    }
    return { needRestart: [...new Set(needRestart)] };
  }

  // 1. 兜底禁用尚未停用的待卸载插件
  for (const [id, change] of changes) {
    if (!change.removed || id === selfId || excludedSet.has(id)) continue;
    if (!(await disableRunningAddon(plugin, id))) {
      needRestart.push(id);
    }
  }

  // 2. 如果有新插件安装或更新/卸载，刷新 Obsidian 插件清单
  if (needManifestReload && typeof manager.loadManifests === "function") {
    try {
      await manager.loadManifests();
    } catch {
      // 清单刷新失败时继续逐个尝试，并在无法加载时标记需重启
    }
  }

  // 3. 应用启用、禁用及热重载
  for (const [id, change] of changes) {
    if (change.removed || id === selfId || excludedSet.has(id)) continue;
    if (isMobile && change.isDesktopOnly) continue;

    const currentlyEnabled = Boolean(
      manager.enabledPlugins?.has?.(id) || manager.plugins?.[id],
    );
    const shouldBeEnabled =
      change.desiredEnabled !== undefined ? change.desiredEnabled : currentlyEnabled;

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

  // 确保磁盘上的 community-plugins.json 与期望集合一致且保留本插件与排除插件
  if (communityDirty) {
    const existingList = await readCommunityPlugins(vault);
    const latest = new Set(existingList);
    for (const [id, change] of changes) {
      if (id === selfId || excludedSet.has(id)) continue;
      if (change.removed || change.desiredEnabled === false) {
        latest.delete(id);
      } else if (change.desiredEnabled === true && !(isMobile && change.isDesktopOnly)) {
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

export async function reconcileAddons(
  plugin,
  { token, dir, scope, addonGroups, addonChanged, scanLocal, full },
) {
  const emptyResult = {
    sent: 0,
    received: 0,
    removed: 0,
    conflicts: 0,
    skipped: 0,
    needRestart: [],
  };
  if (!plugin.syncAddons || !plugin.app.vault.adapter) return emptyResult;
  if (!scanLocal && !addonChanged.size) return emptyResult;

  const vault = plugin.app.vault;
  const selfId = plugin.manifest?.id || "baidu-vault-sync";
  const excludedSet = new Set(normalizeExcluded(plugin.excludedAddons));
  const isMobile = Boolean(plugin.isMobile ?? Platform?.isMobile);
  const addonPrefix = "bvs3-" + plugin.binding.id + "-";

  let sent = 0;
  let received = 0;
  let removed = 0;
  let conflicts = 0;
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

  // 汇总本次需要处理的云端 key -> 关联到对应的 pluginId
  const remoteKeysToInspect = new Set();
  if (full || scanLocal) {
    for (const key of addonGroups.keys()) remoteKeysToInspect.add(key);
  } else {
    for (const key of addonChanged) remoteKeysToInspect.add(key);
  }

  // 通过历史账本与本地扫描建立 key -> { kind, pluginId } 映射；未知云端新 key 下载主版本识别
  const decodedCache = new Map();
  const pluginIds = new Set();

  for (const id of localScan.addons.keys()) pluginIds.add(id);
  for (const record of Object.values(store)) {
    if (
      record?.pluginId &&
      validPluginId(record.pluginId) &&
      record.pluginId !== selfId &&
      !excludedSet.has(record.pluginId)
    ) {
      if (scanLocal) pluginIds.add(record.pluginId);
    }
  }

  const fetchAddonVersion = async (v, key) => {
    const cacheKey = key + ":" + v.id;
    if (decodedCache.has(cacheKey)) return decodedCache.get(cacheKey);
    const bytes = await plugin.download(v.fsId, token);
    const parsed = unpackAddon(bytes, v, key, selfId);
    decodedCache.set(cacheKey, parsed);
    return parsed;
  };

  for (const key of remoteKeysToInspect) {
    if (plugin.closed) throw new Error("同步已停止");
    const known = store[key];
    if (known?.pluginId) {
      if (known.pluginId !== selfId && !excludedSet.has(known.pluginId)) {
        pluginIds.add(known.pluginId);
      }
      continue;
    }
    const versions = addonGroups.get(key);
    if (!versions?.size) continue;
    const heads = orderHeads(versions);
    if (!heads.length) continue;
    try {
      const winner = await fetchAddonVersion(heads[0], key);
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

  const uploadAddon = async (key, versions, bytes) => {
    const id = md5(bytes);
    const parent = bytes.length >= 32 ? new TextDecoder().decode(bytes.slice(0, 32)) : root;
    if (!versions.has(id)) {
      await plugin.upload(
        dir + "/" + addonPrefix + key + "-" + parent + "-" + id + ".bin",
        bytes,
        token,
      );
      versions.set(id, { id, parent });
      addonGroups.set(key, versions);
      const entry = plugin.directory.get(plugin.binding.id);
      if (entry) entry.updated = Math.floor(Date.now() / 1000);
      sent++;
    }
    return id;
  };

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

  for (const pluginId of [...pluginIds].sort()) {
    if (plugin.closed) throw new Error("同步已停止");
    if (pluginId === selfId || excludedSet.has(pluginId)) continue;

    // 增量模式下若云端推来了该插件变更，按需读取当前单个本地插件目录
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

    const pkgKey = addonKeyHash("pkg", pluginId);
    const dataKey = addonKeyHash("data", pluginId);
    const stateKey = addonKeyHash("state", pluginId);

    const pkgBase = getAddonStore(plugin, scope, false)[pkgKey];
    const pkgVersions = addonGroups.get(pkgKey) || new Map();

    // 如果历史账本记录的版本在云端不存在，谨慎跳过防止覆盖
    if (pkgBase && !pkgVersions.has(pkgBase.id)) {
      skipped++;
      continue;
    }

    // ---------- 1. 同步插件代码包（pkg） ----------
    const localUninstalled =
      scanLocal && !dirPresent && Boolean(pkgBase?.hash);
    let activePkgDeleted = false;
    let activeIsDesktopOnly = Boolean(local?.isDesktopOnly);
    let selfInitiatedUninstall = false;

    if ((local && local.pkgHash !== pkgBase?.hash) || localUninstalled) {
      const parent = pkgBase?.id || root;
      const bytes = localUninstalled
        ? packAddon({ kind: "pkg", pluginId, parent, deleted: true })
        : packAddon({
            kind: "pkg",
            pluginId,
            parent,
            meta: local.pkgMeta,
            payload: local.pkgPayload,
          });
      const newId = await uploadAddon(pkgKey, pkgVersions, bytes);
      if (localUninstalled) selfInitiatedUninstall = true;
      await saveAddonEntry(plugin, scope, pkgKey, {
        kind: "pkg",
        pluginId,
        id: newId,
        hash: localUninstalled ? null : local.pkgHash,
        version: localUninstalled ? "" : local.version,
        isDesktopOnly: localUninstalled ? false : local.isDesktopOnly,
        seen: pkgBase?.seen || [],
      });
    }

    const pkgHeads = orderHeads(pkgVersions);
    if (pkgHeads.length) {
      const currentPkg = getAddonStore(plugin, scope, false)[pkgKey];
      const pkgWinner = pkgHeads[0];
      const seenPkg = new Set(currentPkg?.seen || []);
      let incomingPkg;
      if (pkgWinner.id === currentPkg?.id && (local || currentPkg.hash === null)) {
        incomingPkg = currentPkg.hash === null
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
        incomingPkg = await fetchAddonVersion(pkgWinner, pkgKey);
      }
      for (const other of pkgHeads.slice(1)) {
        seenPkg.add(other.id);
      }

      if (incomingPkg.deleted) {
        activePkgDeleted = true;
        if (dirPresent) {
          // 卸载前先停用运行中的插件，避免 onunload 回写文件或产生文件占用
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
        await saveAddonEntry(plugin, scope, pkgKey, {
          kind: "pkg",
          pluginId,
          id: pkgWinner.id,
          hash: nextPkgHash,
          version: incomingPkg.deleted ? "" : incomingPkg.version,
          isDesktopOnly: incomingPkg.deleted ? false : activeIsDesktopOnly,
          seen: [...seenPkg],
        });
      }
    }

    // ---------- 2. 同步插件设置（data.json） ----------
    const dataBase = getAddonStore(plugin, scope, false)[dataKey];
    const dataVersions = addonGroups.get(dataKey) || new Map();

    if (activePkgDeleted) {
      // 若是本端卸载，补发 data 删除墓碑使云端状态干净一致
      if (selfInitiatedUninstall && dataBase?.hash && dataVersions.has(dataBase.id)) {
        const bytes = packAddon({
          kind: "data",
          pluginId,
          parent: dataBase.id,
          deleted: true,
        });
        const newId = await uploadAddon(dataKey, dataVersions, bytes);
        await saveAddonEntry(plugin, scope, dataKey, {
          kind: "data",
          pluginId,
          id: newId,
          hash: null,
          seen: dataBase.seen || [],
        });
      } else if (dataVersions.size) {
        const dataHeads = orderHeads(dataVersions);
        if (dataHeads.length) {
          await saveAddonEntry(plugin, scope, dataKey, {
            kind: "data",
            pluginId,
            id: dataHeads[0].id,
            hash: null,
            seen: dataHeads.slice(1).map((h) => h.id),
          });
        }
      }
    } else if (!dataBase || dataVersions.has(dataBase.id)) {
      const localData = local?.dataBytes || null;
      const localDataHash = local?.dataHash || null;
      const dataDeletedLocally =
        scanLocal && hadLocalBefore && dirPresent && !localData && Boolean(dataBase?.hash);

      if (
        hadLocalBefore &&
        ((localData && localDataHash !== dataBase?.hash) || dataDeletedLocally)
      ) {
        const parent = dataBase?.id || root;
        const bytes = dataDeletedLocally
          ? packAddon({ kind: "data", pluginId, parent, deleted: true })
          : packAddon({
              kind: "data",
              pluginId,
              parent,
              payload: localData,
            });
        const newId = await uploadAddon(dataKey, dataVersions, bytes);
        await saveAddonEntry(plugin, scope, dataKey, {
          kind: "data",
          pluginId,
          id: newId,
          hash: dataDeletedLocally ? null : localDataHash,
          seen: dataBase?.seen || [],
        });
      }

      const dataHeads = orderHeads(dataVersions);
      if (dataHeads.length) {
        const currentData = getAddonStore(plugin, scope, false)[dataKey];
        const dataWinner = dataHeads[0];
        const seenData = new Set(currentData?.seen || []);
        const fetchDataVersion = async (v) => {
          if (v.id === currentData?.id && (localData || currentData.hash === null)) {
            return currentData.hash === null
              ? { kind: "data", pluginId, deleted: true }
              : { kind: "data", pluginId, deleted: false, data: localData, hash: localDataHash };
          }
          return fetchAddonVersion(v, dataKey);
        };
        const incomingData = await fetchDataVersion(dataWinner);

        for (const other of dataHeads.slice(1)) {
          if (seenData.has(other.id)) continue;
          const copy = await fetchDataVersion(other);
          if (
            !copy.deleted &&
            (incomingData.deleted || copy.hash !== incomingData.hash)
          ) {
            if (await writeAddonDataConflict(vault, pluginId, other.id, copy.data)) {
              conflicts++;
            }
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
          await saveAddonEntry(plugin, scope, dataKey, {
            kind: "data",
            pluginId,
            id: dataWinner.id,
            hash: nextDataHash,
            seen: [...seenData],
          });
        }
      }
    } else {
      skipped++;
    }

    // ---------- 3. 同步插件启用状态（state） ----------
    const stateBase = getAddonStore(plugin, scope, false)[stateKey];
    const stateVersions = addonGroups.get(stateKey) || new Map();

    if (activePkgDeleted) {
      if (selfInitiatedUninstall && stateBase?.hash && stateVersions.has(stateBase.id)) {
        const bytes = packAddon({
          kind: "state",
          pluginId,
          parent: stateBase.id,
          deleted: true,
        });
        const newId = await uploadAddon(stateKey, stateVersions, bytes);
        await saveAddonEntry(plugin, scope, stateKey, {
          kind: "state",
          pluginId,
          id: newId,
          hash: null,
          enabled: false,
          seen: stateBase.seen || [],
        });
      } else if (stateVersions.size) {
        const stateHeads = orderHeads(stateVersions);
        if (stateHeads.length) {
          await saveAddonEntry(plugin, scope, stateKey, {
            kind: "state",
            pluginId,
            id: stateHeads[0].id,
            hash: null,
            enabled: false,
            seen: stateHeads.slice(1).map((h) => h.id),
          });
        }
      }
    } else if (!stateBase || stateVersions.has(stateBase.id)) {
      // 移动端遇到桌面端专属插件时，绝不上传本地的“未启用”状态，也不启用该插件
      const desktopOnlyOnMobile = isMobile && activeIsDesktopOnly;
      const localEnabled = localScan.enabledSet.has(pluginId);
      const localStateHash = stateHash(localEnabled);

      if (
        !desktopOnlyOnMobile &&
        hadLocalBefore &&
        dirPresent &&
        localStateHash !== stateBase?.hash
      ) {
        const parent = stateBase?.id || root;
        const bytes = packAddon({
          kind: "state",
          pluginId,
          parent,
          meta: { enabled: localEnabled },
        });
        const newId = await uploadAddon(stateKey, stateVersions, bytes);
        await saveAddonEntry(plugin, scope, stateKey, {
          kind: "state",
          pluginId,
          id: newId,
          hash: localStateHash,
          enabled: localEnabled,
          seen: stateBase?.seen || [],
        });
      }

      const stateHeads = orderHeads(stateVersions);
      if (stateHeads.length) {
        const currentState = getAddonStore(plugin, scope, false)[stateKey];
        const stateWinner = stateHeads[0];
        const seenState = new Set(currentState?.seen || []);
        let incomingState;
        if (stateWinner.id === currentState?.id && currentState?.hash !== undefined) {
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
          incomingState = await fetchAddonVersion(stateWinner, stateKey);
        }
        for (const other of stateHeads.slice(1)) {
          seenState.add(other.id);
        }

        const nextEnabled = incomingState.deleted ? false : Boolean(incomingState.enabled);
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
          await saveAddonEntry(plugin, scope, stateKey, {
            kind: "state",
            pluginId,
            id: stateWinner.id,
            hash: nextStateHash,
            enabled: nextEnabled,
            seen: [...seenState],
          });
        }
      }
    } else {
      skipped++;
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

  return { sent, received, removed, conflicts, skipped, needRestart };
}
