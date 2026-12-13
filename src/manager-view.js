import { Modal, Setting, Notice } from "obsidian";
import { legacyId } from "./catalog";

function size(bytes) {
  if (bytes === null) return "大小未知";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MB";
  return (bytes / 1024 ** 3).toFixed(2) + " GB";
}
function label(item) {
  return (
    item.name ||
    (item.id === legacyId("我的笔记") ? "我的笔记" : "未命名的旧仓库")
  );
}
function details(item) {
  return [
    item.retired ? "删除未完成" : item.connection,
    item.encrypted ? "端到端加密" : "",
    item.id === legacyId("我的笔记") ? "旧版默认组" : "",
    item.id.slice(0, 8),
    item.versions + " 个版本",
    size(item.bytes),
    item.updated ? new Date(item.updated * 1000).toLocaleString() : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
function action(row, text, run, style) {
  row.addButton((b) => {
    b.setButtonText(text).onClick(run);
    if (style === "primary") b.setCta();
    if (style === "warning") b.setWarning();
  });
}

export class CloudManager extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.trash = false;
  }
  onOpen() {
    this.active = true;
    this.setTitle("云端仓库管理");
    this.refresh();
  }
  onClose() {
    this.active = false;
    this.contentEl.empty();
  }
  async refresh(job) {
    const p = this.plugin;
    if (this.loading || p.busy || p.closed)
      return new Notice("同步或授权正在进行，请稍后再试");
    this.loading = true;
    const el = this.contentEl;
    el.empty();
    const status = el.createEl("p", {
      text: job ? "正在核对仓库…" : "正在读取云端仓库…",
      attr: { role: "status" },
    });
    let message;
    const done = await p.tab.run(async () => {
      if (job) {
        const result = await job((text) => status.setText(text));
        this.items = result.items;
        message = result.message;
      } else this.items = await p.getManagedVaults();
      return message || "已刷新云端仓库";
    });
    this.loading = false;
    if (!this.active) return;
    if (!done) {
      status.setText(p.message);
      action(new Setting(el), "刷新仓库", () => this.refresh());
      return;
    }
    this.list(message);
  }
  list(message) {
    const el = this.contentEl;
    el.empty();
    if (message) el.createEl("p", { text: message, attr: { role: "status" } });
    const active = this.items.filter((i) => !i.trashed);
    const trash = this.items.filter((i) => i.trashed);
    const row = new Setting(el)
      .setName(this.plugin.profile?.label || "百度网盘")
      .setDesc(this.plugin.appName);
    action(row, "刷新", () => this.refresh());
    const sections = new Setting(el);
    action(
      sections,
      "云端仓库 (" + active.length + ")",
      () => {
        this.trash = false;
        this.list();
      },
      !this.trash ? "primary" : "",
    );
    action(
      sections,
      "回收站 (" + trash.length + ")",
      () => {
        this.trash = true;
        this.list();
      },
      this.trash ? "primary" : "",
    );
    const entries = this.trash ? trash : active;
    if (this.trash)
      el.createEl("p", {
        text: "插件回收站中的版本仍占用网盘空间。一旦开始从网盘删除，插件就无法还原。",
      });
    else
      el.createEl("p", {
        text: "版本数包含文件历史及删除记录。管理云端仓库不会删除本地文件。",
      });
    if (!entries.length)
      el.createEl("p", { text: this.trash ? "回收站为空" : "暂无云端仓库" });
    for (const item of entries.sort(
      (a, b) => b.updated - a.updated || a.id.localeCompare(b.id),
    )) {
      const line = new Setting(el).setName(label(item)).setDesc(details(item));
      if (item.connection && !item.trashed) {
        line.setDesc(details(item) + " · 请先解除绑定");
      } else if (!this.trash) {
        action(line, "移入回收站", () => this.confirm(item, "trash"));
      } else {
        if (item.connection)
          line.setDesc(details(item) + " · 删除前请先解除绑定");
        if (!item.retired)
          action(line, "还原", () => this.confirm(item, "restore"));
        if (!item.connection)
          action(
            line,
            item.retired ? "继续清理" : "从网盘删除",
            () => this.confirm(item, "purge"),
            "warning",
          );
      }
    }
  }
  confirm(item, mode) {
    const el = this.contentEl;
    el.empty();
    const title = {
      trash: "确认移入回收站",
      restore: "确认还原",
      purge: "确认从网盘删除",
    }[mode];
    new Setting(el).setName(label(item)).setDesc(details(item));
    el.createEl("p", { text: "完整编号 " + item.id });
    if (item.id === legacyId("我的笔记"))
      el.createEl("p", {
        text: "旧版默认组可能混有多个仓库的笔记，请核对各设备备份。",
      });
    let code = "";
    if (mode === "restore") {
      el.createEl("p", {
        text: "还原后可以重新连接此编号。请在每台设备核对同步状态。",
      });
    } else {
      el.createEl("p", {
        text: "请先在所有设备解除此编号的绑定，确认备份完整。插件无法检查其他设备的绑定，旧版插件仍可能重新上传。",
      });
      if (mode === "purge") {
        el.createEl("p", {
          text: "将删除此编号的全部云端版本和名称，仅保留防止重新同步的停用标记。开始后插件无法还原。本地文件不变。",
        });
        new Setting(el)
          .setName("输入编号前 8 位 " + item.id.slice(0, 8))
          .addText((field) => {
            field.inputEl.autocomplete = "off";
            field.inputEl.spellcheck = false;
            field.onChange((value) => (code = value));
          });
      } else
        el.createEl("p", {
          text: "将暂停此仓库在新版插件中的同步。保留本地文件和网盘版本，可以从插件回收站还原。",
        });
    }
    const row = new Setting(el);
    action(row, "取消", () => this.list());
    action(
      row,
      title,
      () => {
        if (mode === "purge" && code.trim() !== item.id.slice(0, 8))
          return new Notice("请输入对应的仓库编号前 8 位");
        this.refresh((progress) =>
          this.plugin.manageCloudVault(item, mode, code, progress),
        );
      },
      mode === "purge" ? "warning" : "primary",
    );
  }
}
