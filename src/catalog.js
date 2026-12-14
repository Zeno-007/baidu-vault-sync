import { md5 } from "js-md5";

const marker = /^bvs1-([0-9a-f]{32})-([A-Za-z0-9_-]{1,128})\.json$/;
const control = /^bvs2-(trash|retired)-([0-9a-f]{32})\.json$/;
const encControl = /^bvs2-enc-([0-9a-f]{32})\.json$/;
const revision =
  /^obs1-([0-9a-f]{32})-([0-9a-f]{32})-[0-9a-f]{32}-[0-9a-f]{32}\.bin$/;
const addonRevision =
  /^bvs3-([0-9a-f]{32})-([0-9a-f]{32})-[0-9a-f]{32}-[0-9a-f]{32}\.bin$/;
const encRevision =
  /^bve1-([0-9a-f]{32})-([0-9a-f]{32})-[0-9a-f]{32}-[0-9a-f]{32}\.bin$/;
const encAddon =
  /^bve3-([0-9a-f]{32})-([0-9a-f]{32})-[0-9a-f]{32}-[0-9a-f]{32}\.bin$/;
const mergeEdge =
  /^bvm1-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{32})\.json$/;
const encoder = new TextEncoder();

export function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function decode64(text) {
  return Uint8Array.from(
    atob(text.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
}

export function vaultName(value) {
  const name = value.trim().normalize("NFC");
  if (
    !name ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) ||
    encoder.encode(name).length > 96
  )
    throw new Error("仓库名称请使用 1 至 96 字节的可见文字（约 32 个汉字）");
  return name;
}

export function newVaultId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function markerFile(id, name) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("无效的仓库编号");
  const label = vaultName(name);
  return {
    path: "bvs1-" + id + "-" + base64url(encoder.encode(label)) + ".json",
    bytes: encoder.encode(JSON.stringify({ version: 1, id, name: label })),
  };
}

export function controlName(kind, id) {
  if (!["trash", "retired"].includes(kind) || !/^[0-9a-f]{32}$/.test(id))
    throw new Error("无效的云端仓库标记");
  return "bvs2-" + kind + "-" + id + ".json";
}

export function encControlName(id) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("无效的云端仓库加密标记");
  return "bvs2-enc-" + id + ".json";
}

export function mergeEdgeName(vaultId, key, absorbedId, mergedId) {
  if (
    ![vaultId, key, absorbedId, mergedId].every((v) => /^[0-9a-f]{32}$/.test(v))
  ) {
    throw new Error("无效的合并边标识");
  }
  return "bvm1-" + vaultId + "-" + key + "-" + absorbedId + "-" + mergedId + ".json";
}

// 每个仓库发布各自标记，避免多设备互相覆盖共享索引
export function addToCatalog(catalog, file) {
  if (file.isdir) return;
  const name = file.server_filename || file.path?.split("/").pop();
  if (typeof name !== "string" || /[\r\n]/.test(name)) return;
  const state = control.exec(name);
  const encMeta = !state && encControl.exec(name);
  const descriptor = !state && !encMeta && marker.exec(name);
  const version = !state && !encMeta && !descriptor && revision.exec(name);
  const addon =
    !state && !encMeta && !descriptor && !version && addonRevision.exec(name);
  const encVer =
    !state && !encMeta && !descriptor && !version && !addon && encRevision.exec(name);
  const encAdd =
    !state &&
    !encMeta &&
    !descriptor &&
    !version &&
    !addon &&
    !encVer &&
    encAddon.exec(name);
  const merge =
    !state &&
    !encMeta &&
    !descriptor &&
    !version &&
    !addon &&
    !encVer &&
    !encAdd &&
    mergeEdge.exec(name);
  if (
    !descriptor &&
    !version &&
    !addon &&
    !encVer &&
    !encAdd &&
    !merge &&
    !state &&
    !encMeta
  )
    return;
  const id = state
    ? state[2]
    : (encMeta || descriptor || version || addon || encVer || encAdd || merge)[1];
  const kind = state
    ? state[1]
    : encMeta
      ? "enc"
      : descriptor
        ? "marker"
        : merge
          ? "merge"
          : addon
            ? "addon"
            : encVer
              ? "encRevision"
              : encAdd
                ? "encAddon"
                : "revision";
  const entry = catalog.get(id) || { id, name: "", updated: 0 };
  if (state) {
    entry.trashed = true;
    if (kind === "retired") entry.retired = true;
  } else if (encMeta) {
    entry.encrypted = true;
    if (file.fs_id && /^\d+$/.test(String(file.fs_id))) {
      entry.encFsId = String(file.fs_id);
    }
  } else if (descriptor) {
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
        decode64(descriptor[2]),
      );
      const label = vaultName(decoded);
      if (markerFile(id, label).path !== name) return;
      if (!entry.name || label < entry.name) entry.name = label;
    } catch {
      return;
    }
  } else {
    if (encVer || encAdd) entry.encrypted = true;
    entry.updated = Math.max(entry.updated, Number(file.server_mtime) || 0);
  }
  catalog.set(id, entry);
  return { id, kind, name };
}

export function identity(raw, appKey, appName) {
  // Preserve integer account IDs even if a provider sends more than 53 bits.
  const user = JSON.parse(raw.replace(/"uk"\s*:\s*(\d+)/g, '"uk":"$1"'));
  if (!/^[1-9]\d{0,19}$/.test(user.uk))
    throw new Error("百度未返回有效的用户 ID");
  const name = user.netdisk_name || user.baidu_name || "百度用户";
  return {
    key: md5(JSON.stringify([String(user.uk), appKey, appName])),
    label: String(name).slice(0, 64) + " · 尾号 " + String(user.uk).slice(-4),
  };
}

export function legacyId(group) {
  if (!group?.trim()) throw new Error("请填写原同步组名称");
  return md5(group.trim());
}
