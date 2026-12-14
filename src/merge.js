// 基于共同祖先（LCA）的文本三路合并、JSON 键级三路合并与编辑器最小增量补丁模块

const maxDiffSteps = 4000;
const maxMergeLines = 15000;

function detectEol(text) {
  return text.includes("\r\n") && !/(^|[^\r])\n/.test(text) ? "\r\n" : "\n";
}

function splitLines(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return [];
  return normalized.split("\n");
}

function joinLines(lines, eol = "\n") {
  return lines.join(eol);
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Myers 最短编辑脚本算法（行级），返回基于 base 的变更区间列表：
// [{ baseStart, baseEnd, lines }]；超过安全步数返回 null 以触发保守降级
export function diffLines(base, target) {
  const n = base.length;
  const m = target.length;
  if (n + m > maxMergeLines * 2) return null;

  // 先裁掉公共前后缀，大幅缩小矩阵规模
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && base[prefix] === target[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    base[n - 1 - suffix] === target[m - 1 - suffix]
  ) {
    suffix++;
  }

  const a = base.slice(prefix, n - suffix);
  const b = target.slice(prefix, m - suffix);
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ baseStart: prefix, baseEnd: prefix, lines: b }];
  if (M === 0) return [{ baseStart: prefix, baseEnd: prefix + N, lines: [] }];

  const maxD = Math.min(N + M, maxDiffSteps);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) return null;

  // 回溯得到操作序列
  const ops = [];
  let x = N;
  let y = M;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: "eq", a: x - 1, b: y - 1 });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: "ins", a: x, b: y - 1 });
      y--;
    } else {
      ops.push({ type: "del", a: x - 1, b: y });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: "eq", a: x - 1, b: y - 1 });
    x--;
    y--;
  }
  ops.reverse();

  // 将连续非 eq 操作归并为基于 base 坐标的替换区间
  const edits = [];
  let cur = null;
  for (const op of ops) {
    if (op.type === "eq") {
      if (cur) {
        edits.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) {
      cur = {
        baseStart: prefix + op.a,
        baseEnd: prefix + op.a,
        lines: [],
      };
    }
    if (op.type === "del") {
      cur.baseEnd = prefix + op.a + 1;
    } else {
      cur.lines.push(b[op.b]);
    }
  }
  if (cur) edits.push(cur);
  return edits;
}

function applyEditsToSlice(base, edits, start, end) {
  const out = [];
  let pos = start;
  for (const edit of edits) {
    while (pos < edit.baseStart) out.push(base[pos++]);
    for (const line of edit.lines) out.push(line);
    pos = edit.baseEnd;
  }
  while (pos < end) out.push(base[pos++]);
  return out;
}

export function formatInlineConflict(
  chunks,
  leftLabel = "主版本",
  rightLabel = "并行版本",
  eol = "\n",
) {
  const lines = [];
  for (const chunk of chunks) {
    if (chunk.type === "common") {
      for (const l of chunk.lines) lines.push(l);
    } else {
      lines.push("<<<<<<< " + leftLabel);
      for (const l of chunk.left) lines.push(l);
      lines.push("=======");
      for (const l of chunk.right) lines.push(l);
      lines.push(">>>>>>> " + rightLabel);
    }
  }
  return joinLines(lines, eol);
}

export function buildMergedFromChoices(chunks, choices, eol = "\n") {
  const lines = [];
  for (const chunk of chunks) {
    if (chunk.type === "common") {
      for (const l of chunk.lines) lines.push(l);
      continue;
    }
    const choice = choices[chunk.index] || "left";
    if (choice === "left") {
      for (const l of chunk.left) lines.push(l);
    } else if (choice === "right") {
      for (const l of chunk.right) lines.push(l);
    } else if (choice === "both-lr") {
      for (const l of chunk.left) lines.push(l);
      for (const l of chunk.right) lines.push(l);
    } else if (choice === "both-rl") {
      for (const l of chunk.right) lines.push(l);
      for (const l of chunk.left) lines.push(l);
    } else if (choice === "base") {
      for (const l of chunk.base) lines.push(l);
    }
  }
  return joinLines(lines, eol);
}

// 确定性三路文本合并：无重叠修改自动融合，重叠修改输出结构化冲突块与可选行内标记
export function threeWayMergeText(
  baseText,
  leftText,
  rightText,
  options = {},
) {
  const eol = detectEol(leftText || baseText || rightText || "");
  const leftNorm = leftText.replace(/\r\n/g, "\n");
  const rightNorm = rightText.replace(/\r\n/g, "\n");
  const baseNorm = baseText.replace(/\r\n/g, "\n");

  if (leftNorm === rightNorm) {
    return {
      ok: true,
      merged: joinLines(splitLines(leftNorm), eol),
      chunks: [{ type: "common", lines: splitLines(leftNorm) }],
      conflictCount: 0,
      eol,
    };
  }
  if (leftNorm === baseNorm) {
    return {
      ok: true,
      merged: joinLines(splitLines(rightNorm), eol),
      chunks: [{ type: "common", lines: splitLines(rightNorm) }],
      conflictCount: 0,
      eol,
    };
  }
  if (rightNorm === baseNorm) {
    return {
      ok: true,
      merged: joinLines(splitLines(leftNorm), eol),
      chunks: [{ type: "common", lines: splitLines(leftNorm) }],
      conflictCount: 0,
      eol,
    };
  }

  const base = splitLines(baseNorm);
  const left = splitLines(leftNorm);
  const right = splitLines(rightNorm);

  const leftEdits = diffLines(base, left);
  const rightEdits = diffLines(base, right);

  // 若文件过大超出 Diff 步数保护，保守退化为整文件冲突块
  if (!leftEdits || !rightEdits) {
    const chunks = [
      { type: "conflict", index: 0, base, left, right },
    ];
    return {
      ok: false,
      merged: formatInlineConflict(
        chunks,
        options.leftLabel,
        options.rightLabel,
        eol,
      ),
      chunks,
      conflictCount: 1,
      eol,
    };
  }

  // 将两侧变更归并到互不重叠的 base 同步区间
  const all = [
    ...leftEdits.map((e) => ({ ...e, side: "left" })),
    ...rightEdits.map((e) => ({ ...e, side: "right" })),
  ].sort(
    (a, b) =>
      a.baseStart - b.baseStart ||
      a.baseEnd - b.baseEnd ||
      (a.side === "left" ? -1 : 1),
  );

  const regions = [];
  for (const edit of all) {
    const last = regions[regions.length - 1];
    // 严格重叠或在完全同一点插入归为同一冲突候选区间；紧邻非空修改区间（如第 0 行改与第 1 行改）互不重叠
    const overlaps =
      last &&
      (edit.baseStart < last.end ||
        (edit.baseStart === last.end &&
          ((edit.baseStart === edit.baseEnd && last.start === last.end) ||
            (edit.baseStart === edit.baseEnd && last.hasOtherSideInsert) ||
            (last.start === last.end && edit.baseStart === last.end))));
    if (overlaps) {
      last.end = Math.max(last.end, edit.baseEnd);
      last[edit.side].push(edit);
      if (edit.baseStart === edit.baseEnd) last.hasOtherSideInsert = true;
    } else {
      regions.push({
        start: edit.baseStart,
        end: edit.baseEnd,
        left: edit.side === "left" ? [edit] : [],
        right: edit.side === "right" ? [edit] : [],
        hasOtherSideInsert: edit.baseStart === edit.baseEnd,
      });
    }
  }

  const chunks = [];
  const pushCommon = (lines) => {
    if (!lines.length) return;
    const prev = chunks[chunks.length - 1];
    if (prev && prev.type === "common") {
      for (const l of lines) prev.lines.push(l);
    } else {
      chunks.push({ type: "common", lines: [...lines] });
    }
  };

  let cursor = 0;
  let conflictCount = 0;

  for (const region of regions) {
    if (region.start > cursor) {
      pushCommon(base.slice(cursor, region.start));
    }
    const baseSlice = base.slice(region.start, region.end);
    if (!region.right.length) {
      pushCommon(applyEditsToSlice(base, region.left, region.start, region.end));
    } else if (!region.left.length) {
      pushCommon(applyEditsToSlice(base, region.right, region.start, region.end));
    } else {
      const leftSlice = applyEditsToSlice(
        base,
        region.left,
        region.start,
        region.end,
      );
      const rightSlice = applyEditsToSlice(
        base,
        region.right,
        region.start,
        region.end,
      );
      if (arraysEqual(leftSlice, rightSlice)) {
        pushCommon(leftSlice);
      } else {
        chunks.push({
          type: "conflict",
          index: conflictCount++,
          base: baseSlice,
          left: leftSlice,
          right: rightSlice,
        });
      }
    }
    cursor = region.end;
  }

  if (cursor < base.length) {
    pushCommon(base.slice(cursor));
  }

  const merged =
    conflictCount === 0
      ? joinLines(
          chunks.flatMap((c) => c.lines),
          eol,
        )
      : formatInlineConflict(
          chunks,
          options.leftLabel,
          options.rightLabel,
          eol,
        );

  return {
    ok: conflictCount === 0,
    merged,
    chunks,
    conflictCount,
    eol,
  };
}

// 递归结构化 JSON 键级三路合并（主要用于插件 data.json 配置自动合并）
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function mergeJsonNode(base, left, right) {
  if (deepEqual(left, right)) return { ok: true, value: left };
  if (deepEqual(left, base)) return { ok: true, value: right };
  if (deepEqual(right, base)) return { ok: true, value: left };
  if (isPlainObject(left) && isPlainObject(right)) {
    const baseObj = isPlainObject(base) ? base : {};
    const keys = new Set([
      ...Object.keys(baseObj),
      ...Object.keys(left),
      ...Object.keys(right),
    ]);
    const out = {};
    for (const k of keys) {
      const hasBase = Object.prototype.hasOwnProperty.call(baseObj, k);
      const hasLeft = Object.prototype.hasOwnProperty.call(left, k);
      const hasRight = Object.prototype.hasOwnProperty.call(right, k);
      const bVal = hasBase ? baseObj[k] : undefined;
      const lVal = hasLeft ? left[k] : undefined;
      const rVal = hasRight ? right[k] : undefined;

      if (hasLeft === hasRight && deepEqual(lVal, rVal)) {
        if (hasLeft) out[k] = lVal;
      } else if (hasLeft === hasBase && deepEqual(lVal, bVal)) {
        if (hasRight) out[k] = rVal;
      } else if (hasRight === hasBase && deepEqual(rVal, bVal)) {
        if (hasLeft) out[k] = lVal;
      } else if (hasLeft && hasRight && isPlainObject(lVal) && isPlainObject(rVal)) {
        const sub = mergeJsonNode(hasBase ? bVal : {}, lVal, rVal);
        if (!sub.ok) return { ok: false };
        out[k] = sub.value;
      } else {
        return { ok: false };
      }
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

export function threeWayMergeJson(baseText, leftText, rightText) {
  let baseObj = {};
  let leftObj;
  let rightObj;
  try {
    if (baseText && baseText.trim()) baseObj = JSON.parse(baseText);
    leftObj = JSON.parse(leftText);
    rightObj = JSON.parse(rightText);
  } catch {
    return { ok: false };
  }
  if (!isPlainObject(leftObj) || !isPlainObject(rightObj)) {
    return { ok: false };
  }
  const merged = mergeJsonNode(baseObj, leftObj, rightObj);
  if (!merged.ok) return { ok: false };
  return {
    ok: true,
    merged: JSON.stringify(merged.value, null, 2) + "\n",
  };
}

// 在支持多父合并边（mergedFrom）的版本 DAG 中查找两个并行头的最近共同祖先（LCA）
export function findCommonAncestor(versions, headA, headB, rootId) {
  const parentsOf = (node) => {
    if (!node) return [];
    const list = [];
    if (node.parent && node.parent !== rootId) list.push(node.parent);
    if (Array.isArray(node.mergedFrom)) {
      for (const extra of node.mergedFrom) {
        if (extra && extra !== rootId && !list.includes(extra)) list.push(extra);
      }
    }
    return list;
  };

  const bfs = (startId) => {
    const dist = new Map([[startId, 0]]);
    const queue = [startId];
    while (queue.length) {
      const cur = queue.shift();
      const d = dist.get(cur);
      const node = versions.get(cur);
      for (const p of parentsOf(node)) {
        if (!dist.has(p) && versions.has(p)) {
          dist.set(p, d + 1);
          queue.push(p);
        }
      }
    }
    return dist;
  };

  const distA = bfs(headA.id);
  const distB = bfs(headB.id);
  let bestId = null;
  let bestScore = Infinity;
  let bestDepth = -1;

  for (const [id, dA] of distA) {
    if (!distB.has(id)) continue;
    const score = dA + distB.get(id);
    const depth = versions.get(id)?.depth || 0;
    if (score < bestScore || (score === bestScore && depth > bestDepth)) {
      bestId = id;
      bestScore = score;
      bestDepth = depth;
    }
  }
  return bestId ? versions.get(bestId) : null;
}

// 计算从当前编辑器文本到目标合并文本的最小行级局部补丁（倒序，直接兼容 editor.replaceRange）
export function computeEditorPatches(currentText, nextText) {
  const eol = detectEol(currentText || nextText || "");
  const curNorm = currentText.replace(/\r\n/g, "\n");
  const nextNorm = nextText.replace(/\r\n/g, "\n");
  if (curNorm === nextNorm) return [];

  const curLines = curNorm.split("\n");
  const nextLines = nextNorm.split("\n");
  const edits = diffLines(curLines, nextLines);
  if (!edits) {
    const lastLine = Math.max(0, curLines.length - 1);
    return [
      {
        from: { line: 0, ch: 0 },
        to: { line: lastLine, ch: (curLines[lastLine] || "").length },
        text: nextLines.join(eol),
      },
    ];
  }

  const patches = [];
  // 倒序生成补丁，应用时前面的行号绝不会错位，光标所在未改行无缝保持
  for (let i = edits.length - 1; i >= 0; i--) {
    const edit = edits[i];
    const start = edit.baseStart;
    const end = edit.baseEnd;
    const inserted = edit.lines;

    if (start === end) {
      // 纯插入：在 start 行之前插入 inserted 换行
      if (start < curLines.length) {
        patches.push({
          from: { line: start, ch: 0 },
          to: { line: start, ch: 0 },
          text: inserted.join(eol) + eol,
        });
      } else {
        const lastLine = Math.max(0, curLines.length - 1);
        patches.push({
          from: { line: lastLine, ch: (curLines[lastLine] || "").length },
          to: { line: lastLine, ch: (curLines[lastLine] || "").length },
          text: eol + inserted.join(eol),
        });
      }
    } else if (inserted.length === 0) {
      // 纯删除：[start, end)
      if (end < curLines.length) {
        patches.push({
          from: { line: start, ch: 0 },
          to: { line: end, ch: 0 },
          text: "",
        });
      } else if (start > 0) {
        const prevLine = start - 1;
        const lastLine = end - 1;
        patches.push({
          from: { line: prevLine, ch: (curLines[prevLine] || "").length },
          to: { line: lastLine, ch: (curLines[lastLine] || "").length },
          text: "",
        });
      } else {
        const lastLine = end - 1;
        patches.push({
          from: { line: 0, ch: 0 },
          to: { line: lastLine, ch: (curLines[lastLine] || "").length },
          text: "",
        });
      }
    } else {
      // 行区间替换：[start, end - 1]
      const endLine = end - 1;
      patches.push({
        from: { line: start, ch: 0 },
        to: { line: endLine, ch: (curLines[endLine] || "").length },
        text: inserted.join(eol),
      });
    }
  }
  return patches;
}

export function applyEditorPatches(editor, currentText, nextText) {
  if (!editor) return false;
  const patches = computeEditorPatches(currentText, nextText);
  if (!patches.length) return true;
  if (typeof editor.transaction === "function") {
    try {
      editor.transaction({ changes: patches });
      return true;
    } catch {
      // 某些环境若不支持 transaction，自动降级为倒序 replaceRange
    }
  }
  if (typeof editor.replaceRange === "function") {
    for (const patch of patches) {
      editor.replaceRange(patch.text, patch.from, patch.to);
    }
    return true;
  }
  return false;
}
