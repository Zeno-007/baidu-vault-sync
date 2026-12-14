import { Modal, Notice, Setting } from "obsidian";
import { buildMergedFromChoices } from "./merge";

function addBtn(row, label, onClick, style = "") {
  row.addButton((b) => {
    b.setButtonText(label).onClick(onClick);
    if (style === "primary") b.setCta();
    if (style === "warning") b.setWarning();
  });
}

function renderCodeBlock(parent, title, lines, bgColor, borderColor) {
  const box = parent.createDiv();
  box.style.margin = "6px 0";
  box.style.padding = "8px 10px";
  box.style.borderRadius = "6px";
  box.style.border = "1px solid " + borderColor;
  box.style.background = bgColor;

  const header = box.createDiv({ text: title });
  header.style.fontSize = "12px";
  header.style.fontWeight = "600";
  header.style.marginBottom = "4px";
  header.style.opacity = "0.85";

  const pre = box.createEl("pre", {
    text: lines.length ? lines.join("\n") : "（此分支删除了该段内容）",
  });
  pre.style.margin = "0";
  pre.style.whiteSpace = "pre-wrap";
  pre.style.wordBreak = "break-word";
  pre.style.fontSize = "13px";
  pre.style.lineHeight = "1.5";
  return box;
}

export class ConflictMergeModal extends Modal {
  constructor(plugin, initialPath = "") {
    super(plugin.app);
    this.plugin = plugin;
    this.selectedPath = initialPath;
    this.choices = {};
    this.manualText = null;
  }

  onOpen() {
    this.setTitle("解决同步冲突（可视化对比合并）");
    this.modalEl.style.width = "min(860px, 92vw)";
    this.render();
  }

  onClose() {
    this.contentEl.empty();
  }

  currentItem() {
    const list = this.plugin.getPendingConflicts();
    if (!list.length) return null;
    if (!this.selectedPath || !list.some((x) => x.path === this.selectedPath)) {
      this.selectedPath = list[0].path;
      this.choices = {};
      this.manualText = null;
    }
    return list.find((x) => x.path === this.selectedPath) || list[0];
  }

  render() {
    const { contentEl: el, plugin } = this;
    el.empty();
    const list = plugin.getPendingConflicts();
    if (!list.length) {
      el.createEl("p", { text: "当前没有待解决的文本同步冲突。" });
      addBtn(new Setting(el), "关闭", () => this.close(), "primary");
      return;
    }

    const item = this.currentItem();
    if (list.length > 1) {
      new Setting(el)
        .setName("待解决冲突文件（" + list.length + " 个）")
        .addDropdown((dd) => {
          for (const entry of list) {
            dd.addOption(
              entry.path,
              entry.path + "（" + entry.conflictCount + " 处重叠）",
            );
          }
          dd.setValue(item.path).onChange((value) => {
            this.selectedPath = value;
            this.choices = {};
            this.manualText = null;
            this.render();
          });
        });
    } else {
      new Setting(el)
        .setName(item.path)
        .setDesc(
          "检测到 " +
            item.conflictCount +
            " 处同行重叠修改；非重叠段落已自动合并。请选择每一处冲突的保留方式。",
        );
    }

    // 快捷批量选择栏
    const batchRow = new Setting(el)
      .setName("快速选择全部冲突块")
      .setDesc(
        "左侧：主版本（" +
          item.winnerId.slice(0, 8) +
          "） · 右侧：并行版本（" +
          item.otherId.slice(0, 8) +
          "）",
      );
    const setAll = (choice) => {
      for (const chunk of item.chunks) {
        if (chunk.type === "conflict") this.choices[chunk.index] = choice;
      }
      this.manualText = null;
      this.render();
    };
    addBtn(batchRow, "全部保留左侧", () => setAll("left"));
    addBtn(batchRow, "全部保留右侧", () => setAll("right"));
    addBtn(batchRow, "全部两者保留", () => setAll("both-lr"));

    // 逐块渲染差异与上下文
    const diffContainer = el.createDiv();
    diffContainer.style.maxHeight = "44vh";
    diffContainer.style.overflowY = "auto";
    diffContainer.style.padding = "6px 2px";
    diffContainer.style.borderTop = "1px solid var(--background-modifier-border)";
    diffContainer.style.borderBottom =
      "1px solid var(--background-modifier-border)";

    for (const chunk of item.chunks) {
      if (chunk.type === "common") {
        const lines = chunk.lines;
        if (!lines.length) continue;
        const previewLines =
          lines.length <= 6
            ? lines
            : [
                ...lines.slice(0, 2),
                "……（省略 " + (lines.length - 4) + " 行已一致或已自动合并内容）……",
                ...lines.slice(-2),
              ];
        const ctx = diffContainer.createEl("pre", {
          text: previewLines.join("\n"),
        });
        ctx.style.margin = "6px 0";
        ctx.style.padding = "6px 10px";
        ctx.style.fontSize = "12px";
        ctx.style.opacity = "0.7";
        ctx.style.whiteSpace = "pre-wrap";
        ctx.style.background = "var(--background-secondary)";
        ctx.style.borderRadius = "4px";
        continue;
      }

      const card = diffContainer.createDiv();
      card.style.margin = "10px 0";
      card.style.padding = "10px";
      card.style.border = "1px solid var(--text-warning)";
      card.style.borderRadius = "8px";
      card.style.background = "var(--background-primary-alt)";

      const currentChoice = this.choices[chunk.index] || "left";
      const header = new Setting(card).setName(
        "冲突块 #" + (chunk.index + 1),
      );
      const pick = (mode) => {
        this.choices[chunk.index] = mode;
        this.manualText = null;
        this.render();
      };
      addBtn(
        header,
        "保留左侧",
        () => pick("left"),
        currentChoice === "left" ? "primary" : "",
      );
      addBtn(
        header,
        "保留右侧",
        () => pick("right"),
        currentChoice === "right" ? "primary" : "",
      );
      addBtn(
        header,
        "先左后右",
        () => pick("both-lr"),
        currentChoice === "both-lr" ? "primary" : "",
      );
      addBtn(
        header,
        "先右后左",
        () => pick("both-rl"),
        currentChoice === "both-rl" ? "primary" : "",
      );

      if (chunk.base?.length) {
        renderCodeBlock(
          card,
          "共同祖先（修改前）",
          chunk.base,
          "rgba(128, 128, 128, 0.08)",
          "rgba(128, 128, 128, 0.3)",
        );
      }
      renderCodeBlock(
        card,
        "左侧 · 主版本（" + item.winnerId.slice(0, 8) + "）",
        chunk.left,
        "rgba(46, 160, 67, 0.12)",
        "rgba(46, 160, 67, 0.45)",
      );
      renderCodeBlock(
        card,
        "右侧 · 并行版本（" + item.otherId.slice(0, 8) + "）",
        chunk.right,
        "rgba(248, 81, 73, 0.12)",
        "rgba(248, 81, 73, 0.45)",
      );
    }

    // 合并结果预览与微调框
    const computed =
      this.manualText !== null
        ? this.manualText
        : buildMergedFromChoices(item.chunks, this.choices, item.eol);

    new Setting(el)
      .setName("最终合并结果预览（可直接手工微调）")
      .setDesc("点击下方确认后将覆盖原笔记、自动清理冲突副本并同步至所有设备。");
    const preview = el.createEl("textarea");
    preview.value = computed;
    preview.rows = 8;
    preview.style.width = "100%";
    preview.style.fontFamily = "var(--font-monospace)";
    preview.style.fontSize = "13px";
    preview.addEventListener("input", () => {
      this.manualText = preview.value;
    });

    const footer = new Setting(el);
    addBtn(footer, "稍后处理", () => this.close());
    addBtn(
      footer,
      "忽略此提示（保留冲突副本）",
      () => {
        plugin.dismissPendingConflict(item.path);
        this.choices = {};
        this.manualText = null;
        this.render();
      },
    );
    addBtn(
      footer,
      "保存合并结果并同步",
      async () => {
        if (plugin.busy) return new Notice("正在同步，请稍后再试");
        const finalContent =
          this.manualText !== null
            ? this.manualText
            : buildMergedFromChoices(item.chunks, this.choices, item.eol);
        const ok = await plugin.tab.run(() =>
          plugin.resolveConflict(item.path, finalContent),
        );
        if (!ok) return;
        this.choices = {};
        this.manualText = null;
        if (!plugin.getPendingConflicts().length) {
          this.close();
          new Notice("冲突已合并并同步到云端");
        } else {
          this.render();
        }
      },
      "primary",
    );
  }
}
