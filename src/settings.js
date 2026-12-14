import { Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { CloudManager } from "./manager-view";
import { ConflictMergeModal } from "./conflict-view";
import { readQR } from "./pairing";
import { legacyId } from "./catalog";
import { normalizeExcluded } from "./addon-files";
import { generatePassphrase } from "./crypto";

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
    entry.encrypted ? "端到端加密" : "",
    (entry.id === defaultGroup ? "旧版默认组 · 编号 " : "编号 ") +
      entry.id.slice(0, 8),
    time,
  ]
    .filter(Boolean)
    .join(" · ");
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    new Notice(successMsg);
    return true;
  } catch {
    return false;
  }
}

class PassphraseModal extends Modal {
  constructor(plugin, mode) {
    super(plugin.app);
    this.plugin = plugin;
    this.mode = mode;
  }
  onOpen() {
    const { plugin, mode, contentEl: el } = this;
    if (mode === "backup") {
      this.setTitle("查看或备份加密口令");
      const saved = plugin.getSavedPassphrase(plugin.binding?.id);
      if (!saved) {
        el.createEl("p", { text: "当前仓库尚未在本机保存加密口令。" });
        button(new Setting(el), "关闭", () => this.close());
        return;
      }
      el.createEl("p", {
        text: "请妥善离线备份此口令。忘记口令将无法解密百度网盘中的密文内容。",
      });
      const row = new Setting(el).setName("端到端加密口令");
      let visible = false;
      row.addButton((b) =>
        b.setButtonText("显示口令").onClick(() => {
          visible = !visible;
          row.setDesc(visible ? saved : "");
          b.setButtonText(visible ? "隐藏口令" : "显示口令");
        }),
      );
      button(row, "复制口令", async () => {
        if (!(await copyText(saved, "已复制加密口令"))) {
          row.setDesc(saved);
        }
      });
      button(new Setting(el), "关闭", () => this.close());
      return;
    }

    const isEnable = mode === "enable";
    this.setTitle(isEnable ? "开启端到端加密" : "输入端到端加密口令");
    let passphrase = isEnable ? generatePassphrase() : "";
    let show = isEnable;

    if (isEnable) {
      el.createEl("p", {
        text: "开启后，笔记内容、路径和插件设置将在本机使用 AES-256-GCM 压缩加密后上传到百度网盘。旧明文历史仍兼容读取，后续增量全部加密。请务必先复制备份口令，忘记口令将无法恢复云端密文。",
      });
    } else {
      el.createEl("p", {
        text: "当前云端仓库已开启端到端加密，请输入与原设备一致的加密口令以解锁同步。",
      });
    }

    let field;
    const inputRow = new Setting(el)
      .setName("加密口令")
      .setDesc(isEnable ? "可使用自动生成的高强度口令，或自定义 6 位以上口令" : "")
      .addText((t) => {
        field = t;
        t.inputEl.type = show ? "text" : "password";
        t.inputEl.autocomplete = "off";
        t.inputEl.spellcheck = false;
        t.setValue(passphrase).onChange((v) => (passphrase = v));
      });
    if (isEnable) {
      inputRow.addButton((b) =>
        b.setButtonText("随机生成").onClick(() => {
          passphrase = generatePassphrase();
          field.setValue(passphrase);
        }),
      );
      inputRow.addButton((b) =>
        b.setButtonText("复制").onClick(() => {
          if (passphrase.trim()) copyText(passphrase.trim(), "已复制加密口令");
        }),
      );
    } else {
      inputRow.addButton((b) =>
        b.setButtonText("显示").onClick(() => {
          show = !show;
          field.inputEl.type = show ? "text" : "password";
          b.setButtonText(show ? "隐藏" : "显示");
        }),
      );
    }

    const actions = new Setting(el);
    button(actions, "取消", () => this.close());
    button(
      actions,
      isEnable ? "开启并加密同步" : "验证并同步",
      () => {
        if (plugin.busy) return new Notice("请等待当前操作完成");
        if (passphrase.trim().length < 6) {
          return new Notice("加密口令长度请至少 6 个字符");
        }
        this.close();
        plugin.tab.run(() =>
          isEnable
            ? plugin.enableEncryption(passphrase)
            : plugin.unlockCurrentVault(passphrase),
        );
      },
      true,
    );
  }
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
      group = "",
      encrypt = !entry,
      passphrase = entry
        ? entry.encrypted
          ? plugin.getSavedPassphrase(entry.id)
          : ""
        : generatePassphrase();

    const render = () => {
      el.empty();
      new Setting(el)
        .setName("本地仓库")
        .setDesc(local + " · " + plugin.app.vault.getFiles().length + " 个文件");
      if (entry) {
        new Setting(el)
          .setName(entry.name || "旧版仓库")
          .setDesc(
            (entry.encrypted ? "端到端加密 · " : "") + "云端编号 " + entry.id,
          );
        if (entry.id === defaultGroup)
          el.createEl("p", {
            text: "这是旧版默认同步组，可能包含多个仓库的文件。若已分离笔记，请取消并选择对应的新编号。",
          });
        if (!entry.name)
          input(el, "原同步组名称", group, (value) => (group = value));
        if (entry.encrypted) {
          input(
            el,
            "端到端加密口令",
            passphrase,
            (value) => (passphrase = value),
            true,
          );
          el.createEl("p", {
            text: passphrase
              ? "已自动带入本机/配对保存的加密口令，连接前将自动核对口令正确性。"
              : "此云端仓库已开启端到端加密，请输入与原设备相同的加密口令。",
          });
        }
        el.createEl("p", {
          text: "只下载这个编号的内容。首次连接请使用空仓库。已混合的旧云端仓库请勿连接。绑定后修改和删除会双向同步。",
        });
      } else {
        input(el, "云端名称", name, (v) => (name = v));
        new Setting(el)
          .setName("开启端到端加密（推荐）")
          .setDesc(
            "上传前在本机压缩并以 AES-256-GCM 加密笔记内容、文件名和插件设置，百度网盘侧无法看到明文。",
          )
          .addToggle((toggle) =>
            toggle.setValue(encrypt).onChange((value) => {
              encrypt = value;
              if (encrypt && !passphrase) passphrase = generatePassphrase();
              render();
            }),
          );
        if (encrypt) {
          let passField;
          const passRow = new Setting(el)
            .setName("加密口令")
            .setDesc("请务必备份此口令；忘记后将无法解密云端数据")
            .addText((field) => {
              passField = field;
              field.inputEl.autocomplete = "off";
              field.inputEl.spellcheck = false;
              field.setValue(passphrase).onChange((v) => (passphrase = v));
            });
          passRow.addButton((b) =>
            b.setButtonText("随机生成").onClick(() => {
              passphrase = generatePassphrase();
              passField.setValue(passphrase);
            }),
          );
          passRow.addButton((b) =>
            b.setButtonText("复制").onClick(() => {
              if (passphrase.trim())
                copyText(passphrase.trim(), "已复制加密口令");
            }),
          );
        }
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
          if ((!entry && encrypt) || entry?.encrypted) {
            if (passphrase.trim().length < 6)
              return new Notice("请输入至少 6 位端到端加密口令");
          }
          this.close();
          plugin.tab.run(() =>
            plugin.bindVault({
              id: entry?.id,
              name,
              group,
              encrypt: !entry && encrypt,
              passphrase,
            }),
          );
        },
        true,
      );
    };
    render();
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
    this.setTitle(
      this.bundle.includedSession ? "多设备快速授权" : "配对新设备或其他仓库",
    );
    const el = this.contentEl;
    const parts = ["应用配置"];
    if (this.bundle.includedSession) parts.push("百度登录凭证（目标设备免网页验证）");
    if (this.bundle.includedPassphrase) parts.push("当前仓库端到端加密口令");
    el.createEl("p", {
      text:
        "请在目标仓库启用插件后扫码，或复制加密链接。本次加密分享包含：" +
        parts.join("、") +
        "（均经 AES-256-GCM 加密）。请在 10 分钟内完成导入。",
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
    this.setTitle("导入快速授权或配对码");
    const { plugin, contentEl: el } = this;
    el.createEl("p", {
      text:
        "目标仓库：" +
        plugin.app.vault.getName() +
        "。仅导入自己设备生成的加密分享。若含百度登录凭证，导入后将直接完成授权并读取云端仓库，无需跳转网页验证。",
    });
    let field,
      code = "";
    new Setting(el).setName("快速授权链接").addTextArea((t) => {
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
    input(el, "16 位配对密钥", "", (v) => (code = v), true);
    const row = new Setting(el);
    button(row, "取消", () => this.close());
    button(
      row,
      "导入并授权",
      async () => {
        if (plugin.busy) return new Notice("请等待当前操作完成");
        const ok = await plugin.tab.run(() =>
          plugin.importPairing(this.value, code),
        );
        if (!ok) return;
        // 若快速授权码携带了百度登录凭证，已直接完成授权并拉取云端仓库列表
        if (plugin.session?.token) {
          this.close();
          new Notice(
            plugin.binding
              ? "已完成百度快速授权，可直接继续同步"
              : "已完成百度快速授权，请在设置中选择或新建云端仓库",
          );
          return;
        }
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
      p.conflictMode,
      p.pendingConflicts?.size || 0,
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
      const sharedAuth = p.getSharedAuth();
      if (sharedAuth) {
        action(
          new Setting(el)
            .setName("本机已有百度授权")
            .setDesc(
              sharedAuth.label +
                " · " +
                sharedAuth.appName +
                "（同设备其他仓库无需再次验证）",
            ),
          "一键复用本机授权",
          () => p.reuseDeviceAuth(),
          true,
        );
      }
      button(
        new Setting(el)
          .setName("从已有授权设备快速导入")
          .setDesc(
            "扫描或粘贴另一台设备生成的快速授权码，免网页登录即可读取云端仓库。",
          ),
        "扫码或粘贴快速授权",
        () => new ReceivePairing(p).open(),
        !sharedAuth,
      );
      heading("手动配置与百度网页授权");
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
        if (p.pendingConflicts?.size) {
          button(
            new Setting(el)
              .setName("待解决的文本冲突（" + p.pendingConflicts.size + " 个）")
              .setDesc(
                "检测到同一行重叠修改；非重叠修改已自动合并。点击下方按钮逐块对比并一键解决。",
              ),
            "可视化对比合并",
            () => new ConflictMergeModal(p).open(),
            true,
          );
        }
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
          .setName("文本冲突处理方式")
          .setDesc(
            "不同行/段落的并发编辑均会自动三路合并；仅在同一行发生重叠修改时按此方式处理。",
          )
          .addDropdown((menu) =>
            menu
              .addOption("modal", "自动合并 + 弹窗可视化解决（推荐）")
              .addOption("inline", "自动合并 + 行内标记（<<<<<<<）")
              .setValue(p.conflictMode || "modal")
              .onChange((value) => {
                p.conflictMode = value === "inline" ? "inline" : "modal";
                p.persist();
              }),
          );
        const remoteEntry = p.directory.get(binding.id);
        const isEncrypted = Boolean(remoteEntry?.encrypted);
        const hasSavedPass = Boolean(p.getSavedPassphrase(binding.id));
        if (isEncrypted) {
          const encRow = new Setting(el)
            .setName("端到端加密 · 已开启")
            .setDesc(
              hasSavedPass
                ? "所有笔记内容、路径与插件设置均在本机压缩加密后上传。"
                : "本机尚未保存此仓库的加密口令，请输入口令以解锁同步。",
            );
          if (hasSavedPass) {
            button(encRow, "查看/备份口令", () =>
              new PassphraseModal(p, "backup").open(),
            );
          }
          button(
            encRow,
            hasSavedPass ? "重新输入口令" : "输入加密口令",
            () => new PassphraseModal(p, "unlock").open(),
            !hasSavedPass,
          );
        } else if (p.loadedDirectory) {
          button(
            new Setting(el)
              .setName("端到端加密 · 未开启")
              .setDesc(
                "当前云端仓库以明文存储。可一键开启端到端加密，开启后将自动以密文重新上传并兼容读取旧版本。",
              ),
            "开启端到端加密",
            () => new PassphraseModal(p, "enable").open(),
          );
        }
        new Setting(el)
          .setName("同步其他插件")
          .setDesc(
            isEncrypted
              ? "同步其他第三方插件的版本、设置（data.json）和启停状态（随端到端加密一起加密上传）。本插件自身始终不同步。"
              : "同步其他第三方插件的版本、设置（data.json）和启停状态。本插件自身始终不同步。未开启端到端加密时设置文件以明文保存，含敏感密钥的插件请开启加密或加入排除列表。",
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
      heading("多设备快速授权与账号");
      if (this.shareSession === undefined) {
        this.shareSession = true;
      }
      new Setting(el)
        .setName("附带百度登录凭证（免网页授权，推荐）")
        .setDesc(
          "开启后，其他设备扫码并输入配对密钥即可直接同步，无需逐个仓库打开百度网页验证。请仅在自己设备间使用。",
        )
        .addToggle((toggle) =>
          toggle
            .setValue(Boolean(this.shareSession))
            .onChange((value) => (this.shareSession = value)),
        );
      const canSharePassphrase = Boolean(
        binding &&
          p.directory.get(binding.id)?.encrypted &&
          p.getSavedPassphrase(binding.id),
      );
      if (this.sharePassphrase === undefined) {
        this.sharePassphrase = canSharePassphrase;
      }
      if (canSharePassphrase) {
        new Setting(el)
          .setName("同时附带端到端加密口令")
          .setDesc(
            "开启后，快速授权码将一并加密传递当前仓库的端到端加密口令，目标设备免手输直接解锁。",
          )
          .addToggle((toggle) =>
            toggle
              .setValue(Boolean(this.sharePassphrase))
              .onChange((value) => (this.sharePassphrase = value)),
          );
      }
      action(
        new Setting(el)
          .setName("分享给新设备")
          .setDesc("同设备其他仓库打开插件后可直接点击「一键复用本机授权」，无需扫码。"),
        "生成快速授权码",
        async () => {
          const includeSession = Boolean(this.shareSession);
          const includePassphrase = Boolean(
            canSharePassphrase && this.sharePassphrase,
          );
          new ShowPairing(
            p,
            await p.makePairing({
              includeSession,
              includePassphrase,
            }),
          ).open();
          return "请在目标设备或仓库完成导入";
        },
        true,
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
