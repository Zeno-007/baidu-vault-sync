import { Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { CloudManager } from "./manager-view";
import { readQR } from "./pairing";
import { legacyId } from "./catalog";
import { normalizeExcluded } from "./addon-files";

const defaultGroup = legacyId("我的笔记");

function button(row, label, run, primary = false) {
  row.addButton((control) => {
    control.setButtonText(label).onClick(run);
    if (primary) control.setCta();
  });
}
function input(el, label, value, update, secret = false) {
  new Setting(el).setName(label).addText((field) => {
    if (secret) field.inputEl.type = "password";
    field.inputEl.autocomplete = "off";
    field.setValue(value).onChange(update);
  });
}

function statusFor(plugin, entry) {
  const current = plugin.binding?.id === entry.id;
  const time = entry.updated
    ? "最近更新 " + new Date(entry.updated * 1000).toLocaleString()
    : "尚无云端版本";
  return [
    current
      ? plugin.auto
        ? "当前仓库 · 自动同步"
        : "当前仓库 · 已暂停"
      : "云端",
    (entry.id === defaultGroup ? "旧版默认组 · 编号 " : "编号 ") +
      entry.id.slice(0, 8),
    time,
  ].join(" · ");
}

class BindDialog extends Modal {
  constructor(plugin, entry) {
    super(plugin.app);
    this.plugin = plugin;
    this.entry = entry;
  }
  onOpen() {
    const { plugin, entry, contentEl: el } = this;
    const local = plugin.app.vault.getName();
    this.setTitle(entry ? "连接已有云端仓库" : "新建独立云端仓库");
    let name = local,
      group = "";
    new Setting(el)
      .setName("本地仓库")
      .setDesc(local + " · " + plugin.app.vault.getFiles().length + " 个文件");
    if (entry) {
      new Setting(el)
        .setName(entry.name || "旧版仓库")
        .setDesc("云端编号 " + entry.id);
      if (entry.id === defaultGroup)
        el.createEl("p", {
          text: "这是旧版默认同步组，可能包含多个仓库的文件。若已分离笔记，请取消并选择对应的新编号。",
        });
      if (!entry.name)
        input(el, "原同步组名称", "", (value) => (group = value));
      el.createEl("p", {
        text: "只下载这个编号的内容。首次连接请使用空仓库。已混合的旧云端仓库请勿连接。绑定后修改和删除会双向同步。",
      });
    } else {
      input(el, "云端名称", name, (v) => (name = v));
      el.createEl("p", {
        text: "将分配新编号并上传当前仓库支持的文件。同名仓库彼此独立。",
      });
    }
    const row = new Setting(el);
    button(row, "取消", () => this.close());
    button(
      row,
      entry ? "绑定并开启同步" : "创建并开启同步",
      () => {
        if (plugin.busy) return new Notice("请等待当前操作完成");
        this.close();
        plugin.tab.run(() => plugin.bindVault({ id: entry?.id, name, group }));
      },
      true,
    );
  }
}

class Confirm extends Modal {
  constructor(plugin, title, detail, action) {
    super(plugin.app);
    this.plugin = plugin;
    this.title = title;
    this.detail = detail;
    this.action = action;
  }
  onOpen() {
    this.setTitle(this.title);
    this.contentEl.createEl("p", { text: this.detail });
    const row = new Setting(this.contentEl);
    button(row, "取消", () => this.close());
    button(row, this.title, () => {
      if (this.plugin.busy) return new Notice("正在同步，请稍后再试");
      this.close();
      this.plugin.tab.run(this.action);
    });
  }
}

class ShowPairing extends Modal {
  constructor(plugin, bundle) {
    super(plugin.app);
    this.bundle = bundle;
  }
  onOpen() {
    this.setTitle("配对新设备或其他仓库");
    const el = this.contentEl;
    el.createEl("p", {
      text: "请在目标仓库启用插件后扫码，或复制加密链接。配对信息含应用密钥，不含登录令牌。请在 10 分钟内完成导入。",
    });
    el.createEl("img", {
      attr: {
        src: this.bundle.image,
        alt: "百度网盘应用配置配对码",
        width: "300",
      },
    });
    const key = new Setting(el).setName("配对密钥");
    let show = false;
    key.addButton((b) =>
      b.setButtonText("显示密钥").onClick(() => {
        show = !show;
        key.setDesc(show ? this.bundle.code : "");
        b.setButtonText(show ? "隐藏密钥" : "显示密钥");
      }),
    );
    button(new Setting(el).setName("加密链接"), "复制链接", async () => {
      try {
        await navigator.clipboard.writeText(this.bundle.link);
        new Notice("已复制加密链接");
      } catch {
        new Setting(el).addTextArea((t) => {
          t.setValue(this.bundle.link);
          t.inputEl.readOnly = true;
          t.inputEl.select();
        });
      }
    });
    el.createEl("p", {
      text: "只在自己的设备之间使用。请将密钥与二维码分开保管。",
    });
    this.timeout = window.setTimeout(
      () => this.close(),
      Math.max(0, this.bundle.expires - Date.now()),
    );
  }
  onClose() {
    window.clearTimeout(this.timeout);
    this.bundle = null;
    this.contentEl.empty();
  }
}

export class ReceivePairing extends Modal {
  constructor(plugin, value = "") {
    super(plugin.app);
    this.plugin = plugin;
    this.value = value;
  }
  onOpen() {
    this.setTitle("导入加密配对");
    const { plugin, contentEl: el } = this;
    el.createEl("p", {
      text:
        "目标仓库：" +
        plugin.app.vault.getName() +
        "。仅导入自己生成的配置，随后需前往百度独立授权。",
    });
    let field,
      code = "";
    new Setting(el).setName("配对链接").addTextArea((t) => {
      field = t;
      t.setValue(this.value)
        .setPlaceholder("粘贴加密链接或选择二维码图片")
        .onChange((v) => (this.value = v));
    });
    const file = el.createEl("input", {
      attr: { type: "file", accept: "image/*" },
    });
    file.hidden = true;
    file.onchange = async () => {
      if (!file.files?.length) return;
      try {
        this.value = await readQR(file.files[0]);
        field.setValue(this.value);
      } catch (error) {
        new Notice(error.message);
      } finally {
        file.value = "";
      }
    };
    button(new Setting(el).setName("拍照或从相册导入"), "选择二维码", () =>
      file.click(),
    );
    input(el, "配对密钥", "", (v) => (code = v), true);
    const row = new Setting(el);
    button(row, "取消", () => this.close());
    button(
      row,
      "导入并申请设备码",
      async () => {
        if (plugin.busy) return new Notice("请等待当前操作完成");
        const ok = await plugin.tab.run(() =>
          plugin.importPairing(this.value, code),
        );
        if (!ok) return;
        this.setTitle("百度授权");
        el.empty();
        el.createEl("p", { text: plugin.message });
        el.createEl("a", {
          text: "打开百度授权页面",
          href: plugin.session.verification,
          attr: { target: "_blank", rel: "noopener noreferrer" },
        });
        button(
          new Setting(el),
          "已授权，读取仓库",
          async () => {
            if (await plugin.tab.run(() => plugin.connect())) {
              this.close();
              new Notice("请在 Baidu Vault Sync 设置中选择云端仓库");
            }
          },
          true,
        );
      },
      true,
    );
  }
  onClose() {
    this.value = "";
    this.contentEl.empty();
  }
}

export class NetdiskSettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  async run(job) {
    const p = this.plugin;
    if (p.busy || p.closed) {
      new Notice("正在同步或授权，请稍后再试");
      return false;
    }
    p.busy = true;
    p.message = "处理中…";
    if (this.status?.isConnected) this.status.setText(p.message);
    try {
      p.message = await job();
      return true;
    } catch (error) {
      p.message = error.message;
      new Notice(p.message);
      return false;
    } finally {
      p.busy = false;
      p.planPoll();
      if (this.containerEl?.isConnected) this.display();
    }
  }
  snapshot() {
    const p = this.plugin;
    return JSON.stringify([
      p.binding,
      p.needsReview,
      p.profile?.key,
      p.auto,
      p.syncAddons,
      p.hasLocalSyncHistory(),
      p.loadedDirectory,
      Array.from(p.directory.values()),
    ]);
  }
  updateSummary() {
    if (this.lastSnapshot !== this.snapshot()) this.display();
    else this.status.textContent = this.plugin.message || "已同步";
  }
  hide() {
    this.refreshAttempted = false;
    const p = this.plugin;
    if (p.auto && p.syncAddons && p.binding && !p.needsReview && !p.closed) {
      p.addonRescan = true;
      p.runAuto("resume");
    }
  }
  display() {
    const { containerEl: el, plugin: p } = this;
    this.lastSnapshot = this.snapshot();
    el.empty();
    const action = (row, label, fn, primary = false) =>
      button(row, label, () => this.run(fn), primary);
    const heading = (text) => new Setting(el).setName(text).setHeading();
    const local = p.app.vault.getName();
    heading("仓库管理");
    const binding = p.binding;
    const summary = binding
      ? binding.name + " · " + binding.id.slice(0, 8)
      : p.legacyGroup
        ? "旧同步组 · " + p.legacyGroup
        : "尚未绑定";
    new Setting(el)
      .setName(local)
      .setDesc(
        binding
          ? (p.needsReview ? "待核对 · " : "仅同步 · ") + summary
          : summary,
      );
    this.status = el.createEl("p", {
      text: p.message || (p.auto ? "已开启自动同步" : "等待操作"),
      attr: { role: "status" },
    });
    if (!p.session?.token) {
      if (!binding && !p.legacyGroup)
        button(
          new Setting(el).setName("已有授权设备"),
          "扫码或粘贴链接",
          () => new ReceivePairing(p).open(),
          true,
        );
      heading("百度网盘授权");
      el.createEl("p", {
        text: "密钥和令牌在本机明文保存。云端版本含原始内容，绑定后会同步新增、修改和删除。",
      });
      const entry = (label, key, secret = false) =>
        input(
          el,
          label,
          p[key],
          (value) => {
            if (p.busy) return;
            p.session = undefined;
            if (key !== "secret" && p[key] !== value.trim())
              p.expectedOwner = undefined;
            p[key] = value.trim();
            p.persist();
          },
          secret,
        );
      entry("应用名称", "appName");
      entry("AppKey", "appKey");
      entry("SecretKey", "secret", true);
      action(new Setting(el), "生成设备码", () => p.start());
      if (p.session?.verification) {
        el.createEl("a", {
          text: "打开百度授权页面",
          href: p.session.verification,
          attr: { target: "_blank", rel: "noopener noreferrer" },
        });
        action(new Setting(el), "已授权，读取仓库", () => p.connect(), true);
      }
    } else {
      const account = new Setting(el)
        .setName(p.profile?.label || "百度账号")
        .setDesc(p.appName);
      action(account, "刷新仓库", () => p.refreshDirectory());
      if (binding && p.directory.get(binding.id)?.trashed) {
        new Setting(el)
          .setName("云端仓库已移入回收站或已删除")
          .setDesc(
            "同步已暂停，本地文件不变。请在云端仓库管理中核对状态，或解除绑定。",
          );
      } else if (p.needsReview) {
        const review = new Setting(el)
          .setName("旧绑定已暂停")
          .setDesc(
            "多个仓库可能共用了旧编号。若已混入其他仓库的笔记，请保持暂停，先备份并分离文件。",
          );
        if (binding)
          button(review, "核对原绑定", () =>
            new Confirm(
              p,
              "确认原绑定",
              local +
                " ↔ " +
                binding.name +
                " · " +
                binding.id +
                "。仅当两端都只包含这个仓库的笔记时确认。确认后仍保持暂停。",
              () => p.confirmBinding(),
            ).open(),
          );
      } else if (binding) {
        const current = new Setting(el).setName(
          p.auto ? "自动同步已开启" : "自动同步已暂停",
        );
        action(current, "立即同步", () => p.sync());
        action(
          current,
          p.auto ? "暂停" : "开启自动同步",
          async () => {
            p.auto = !p.auto;
            p.persist();
            return p.auto ? p.sync() : "已暂停自动同步";
          },
          !p.auto,
        );
        new Setting(el).setName("前台检查间隔").addDropdown((menu) =>
          menu
            .addOption("1500", "快速 · 1.5 秒")
            .addOption("5000", "均衡 · 5 秒")
            .addOption("15000", "省电 · 15 秒")
            .setValue(String(p.interval))
            .onChange((value) => {
              p.interval = Number(value);
              p.persist();
              p.planPoll();
            }),
        );
        new Setting(el)
          .setName("同步其他插件")
          .setDesc(
            "同步其他第三方插件的版本、设置（data.json）和启停状态。本插件自身始终不同步。设置文件以明文保存在百度网盘，含敏感密钥的插件请加入排除列表。",
          )
          .addToggle((toggle) =>
            toggle.setValue(p.syncAddons).onChange((value) => {
              p.syncAddons = value;
              if (value) p.addonRescan = true;
              p.persist();
              this.display();
            }),
          );
        if (p.syncAddons) {
          new Setting(el)
            .setName("排除的插件 ID")
            .setDesc(
              "用逗号或换行分隔插件目录名，排除列表中的插件不会上传、下载或同步卸载。",
            )
            .addTextArea((field) => {
              field.inputEl.spellcheck = false;
              field
                .setPlaceholder("例如：obsidian-git, copilot")
                .setValue((p.excludedAddons || []).join(", "))
                .onChange((value) => {
                  p.excludedAddons = normalizeExcluded(value);
                  p.addonRescan = true;
                  p.persist();
                });
            });
        }
      }
      heading("云端仓库");
      button(
        new Setting(el).setName("版本、占用空间与回收站"),
        "管理云端仓库",
        () => {
          if (p.busy) return new Notice("正在同步或授权，请稍后再试");
          new CloudManager(p).open();
        },
      );
      const available = [...p.directory.values()].filter(
        (item) => !item.trashed,
      );
      if (!binding && !p.legacyGroup) {
        button(
          new Setting(el).setName("将本地仓库独立上传"),
          "新建云端仓库",
          () => new BindDialog(p).open(),
          true,
        );
      }
      if (!binding && !p.legacyGroup && available.length)
        el.createEl("p", {
          text: "首次连接已有编号需要空仓库。有笔记的独立仓库请新建云端仓库。",
        });
      if (!available.length)
        el.createEl("p", {
          text: p.loadedDirectory
            ? "此应用目录下暂无云端仓库"
            : "请刷新仓库列表",
        });
      const entries = available.sort(
        (a, b) =>
          Number(b.id === binding?.id) - Number(a.id === binding?.id) ||
          b.updated - a.updated,
      );
      for (const entry of entries) {
        const row = new Setting(el)
          .setName(entry.name || "旧版仓库")
          .setDesc(statusFor(p, entry));
        if (!binding && !p.legacyGroup)
          button(row, "连接", () => new BindDialog(p, entry).open());
      }
      if (binding)
        el.createEl("p", {
          text: "每个本地仓库只连接一个云端仓库。请在其他本地仓库启用插件并分别连接。",
        });
      heading("账号与设备");
      action(
        new Setting(el).setName("复用应用配置"),
        "生成配对码",
        async () => {
          new ShowPairing(p, await p.makePairing()).open();
          return "请在目标仓库完成配对";
        },
      );
      action(new Setting(el).setName("授权过期时使用"), "重新授权", () =>
        p.start(),
      );
      if (!p.loadedDirectory && !p.busy && !this.refreshAttempted) {
        this.refreshAttempted = true;
        this.run(() => p.refreshDirectory());
      }
    }
    if (binding || p.legacyGroup) {
      button(new Setting(el).setName("断开当前仓库"), "解除绑定", () =>
        new Confirm(p, "解除绑定", "将暂停此仓库同步，保留两端文件。", () =>
          p.unlink(),
        ).open(),
      );
    } else if (p.hasLocalSyncHistory()) {
      button(
        new Setting(el)
          .setName("重置本地历史账本")
          .setDesc(
            "如果原云端仓库仍存在，但你确认要将当前本地仓库作为全新云端仓库独立上传，可先清除本地同步记录。",
          ),
        "清除本地同步记录",
        () =>
          new Confirm(
            p,
            "清除本地同步记录",
            "将清除当前仓库在本地保存的历史同步记录（不会删除任何本地笔记、插件或云端文件）。清除后可将本仓库作为全新独立云端仓库上传。请先确认本地文件未混入其他仓库的笔记。",
            () => p.clearSyncHistory(),
          ).open(),
      );
    }
    if (p.secret || p.session)
      button(new Setting(el), "清除本机授权", () =>
        new Confirm(
          p,
          "清除本机授权",
          "将清除当前仓库的密钥和令牌并暂停同步，保留原仓库绑定。",
          () => p.forgetAccount(),
        ).open(),
      );
  }
}
