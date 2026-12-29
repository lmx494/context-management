/**
 * handoff.js — 内置交接卡引擎（分析口径/布局参考 token-governance/scripts/handoff.py）
 *
 * 目的：让本插件的核心能力（生成高质量交接卡）完全在本仓库内实现，不依赖
 * token-governance。分析口径、截断规则、渲染布局与 handoff.py 保持一致，
 * 便于二者互为对照/回退。
 *
 * 硬约束（沿用 handoff.py）：卡片 ≤3k token，只写结论、路径、下一步，不回放对话。
 *
 * 章节：
 *   文本工具             squash / cutSentence / cleanNote / noteOk / blocksText
 *   文件改动收集          collectEdits（接收事件流的 JSONL 文本，仅计 tool/result 成功的写入）/ trimSnippet
 *   会话分析              analyzeEvents
 *   渲染                 renderCard / buildCardFromEvents
 */

export const DEFAULT_PRICES = { input: 0.15, cached: 0.003, output: 0.6 };
export const DEFAULT_RATE = 7.1;

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "ops_write_file", "notebook_edit"]);
/* 临时路径：目录名 tmp/temp、或文件名带 _tmp_/_temp_ 前缀。与 handoff.py 的 TMP_PATH 同口径。 */
const TMP_PATH = /(^|[\\/_.-])(tmp|temp)([\\/_.-]|$)/i;

const LANG_BY_EXT = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".ts": "ts", ".py": "python",
  ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".md": "md",
  ".css": "css", ".html": "html", ".ps1": "powershell", ".sh": "bash",
};
/* 「关键片段」只优先取这些扩展名：正文类（.md/.txt）常自带围栏，且往往不是接手重点 */
const CODE_PREF = new Set(Object.keys(LANG_BY_EXT).filter((k) => k !== ".md"));

/* ---------------- 文本工具 ---------------- */

export function squash(text) {
  return String(text || "").split(/\s+/).join(" ").trim();
}

export function cutSentence(text, limit) {
  /* 按句读切到 limit 以内：能整句收就整句收，硬切才带省略号。
     硬切会把「你认为该方案可行吗」这类尾巴丢掉，读起来像结论已定。 */
  const t = squash(text);
  if (t.length <= limit) return t;
  const head = t.slice(0, limit - 1);
  for (let i = head.length - 1; i > Math.max(Math.floor(head.length / 3), 0); i--) {
    const ch = head[i];
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === "，" || ch === "、") {
      return head.slice(0, i + 1);
    }
    /* 西文标点只在其后是空格/结尾时才算句读：否则会把 C:\x\00-card.md 切成 00-card. */
    if ((ch === "." || ch === "!" || ch === "?" || ch === ";" || ch === ",") &&
      (i + 1 >= head.length || head[i + 1] === " ")) {
      return head.slice(0, i + 1);
    }
  }
  return head + "…";
}

export function cleanNote(text) {
  /* 助手文本压成一行：去掉围栏标记、剥掉行首井号，免得把卡片自己的代码块搅乱 */
  const t = String(text || "").replace(/```+[A-Za-z0-9_+-]*/g, " ").replace(/^[ \t]*#+[ \t]*/gm, "");
  return squash(t);
}

export function noteOk(t, least = 12, ratioThreshold = 0.35) {
  /* 够不够当「最后一句」：纯表格、框线、进度符号洗完只剩标点的不要。 */
  const text = String(t || "");
  const n = (text.match(/[0-9A-Za-z\u4e00-\u9fff]/g) || []).length;
  return n >= least && n / Math.max(text.length, 1) >= ratioThreshold;
}

/* 把 content 块数组拼成纯文本。只认 type=text：推理块和工具调用块不算结论。
   兼容日志格式变体：content 直接是字符串。 */
function blocksText(blocks) {
  if (typeof blocks === "string") return blocks;
  const out = [];
  for (const b of blocks || []) {
    if (b && typeof b === "object" && b.type === "text" && b.text) out.push(String(b.text));
  }
  return out.join("\n");
}

/* ---------------- 文件改动收集 ---------------- */

function splitExt(path) {
  const i = String(path || "").lastIndexOf(".");
  return i >= 0 ? String(path).slice(i).toLowerCase() : "";
}

/* 解析 apply_patch 的补丁正文：返回每个被改文件及新增行（用于关键片段/改过清单）。 */
function parseApplyPatch(patchText) {
  const files = [];
  let cur = null;
  for (const line of String(patchText || "").replace(/\r\n/g, "\n").split("\n")) {
    const m = line.match(/^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/);
    if (m) {
      cur = { op: m[1].toLowerCase(), path: m[2].trim(), added: [] };
      files.push(cur);
      continue;
    }
    if (/^\*\*\* (End Patch|End of File|Begin Patch)/.test(line)) { cur = null; continue; }
    if (!cur) continue;
    if (line.startsWith("*** Move to:")) continue;
    if (cur.op !== "delete" && line.startsWith("+") && !line.startsWith("+++")) {
      cur.added.push(line.slice(1));
    }
  }
  return files.map((f) => ({ path: f.path, op: f.op, body: f.added.join("\n") }));
}

/* 读 tool/result 的调用 ID 和错误标志，口径与 collectEdits 的写入成功判定一致。 */
function toolResultMeta(o) {
  const d = o.data || {};
  const raw = d.message;
  const msg = raw && typeof raw === "object" ? raw : d;
  const id = msg.toolCallId || d.toolCallId || msg.callId || d.callId ||
    (msg.source && msg.source.callId) || "";
  const isError = msg.isError === true || d.isError === true || d.ok === false ||
    msg.status === "error" || d.status === "error";
  return { id: String(id || ""), isError };
}

/* 从失败的工具结果里取可读错误文本（优先消息/错误字段，再退到文本块）。 */
function resultErrorText(o) {
  const d = o.data || {};
  const raw = d.message;
  const msg = raw && typeof raw === "object" ? raw : {};
  const candidates = [
    msg.error, d.error, msg.content, d.content,
    typeof raw === "string" ? raw : "", msg.result, d.result,
    msg.message, raw && typeof raw !== "object" ? "" : d.message,
    msg.statusText, d.statusText,
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === "string") {
      if (c.trim()) return c;
      continue;
    }
    if (typeof c !== "object") continue;
    const text = blocksText(c);
    if (text.trim()) return text;
    try {
      const json = JSON.stringify(c);
      if (json && json !== "{}" && json !== "[]") return json;
    } catch { /* 忽略无法序列化的错误对象 */ }
  }
  return "";
}

/* 从最近助手回复里找明确的待办句（下一步/接下来/还需/未完成等），找不到返回空。 */
function extractActionSentence(text) {
  const sentences = String(text || "").match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [];
  for (let i = sentences.length - 1; i >= 0; i--) {
    const s = squash(sentences[i]);
    if (!s) continue;
    if (/(下一步|接下来|还需|还需要|待办|未完成|剩余|后续|待补|待修|需要补|要补|请确认|请提供|继续推?进|继续执?行|TODO)/i.test(s)) return s;
  }
  return "";
}

const CHITCHAT_ONLY = /^(?:谢谢|多谢|感谢|好的?|好吧|行|可以|嗯+|哦+|收到|明白了?|知道了|没问题|不客气|你好|您好|早|早上好|晚上好|继续|加油|辛苦了?|好嘞|棒|牛|厉害|对|是|ok|okay|thanks?|thank you|yes|no)[\s!！。.,，~～?？]*$/i;
const ACTION_HINTS = /(?:请|帮|修|改|实现|添加|增加|删|移除|检查|测试|补|运行|执行|写|重构|优化|排查|分析|确认|处理|完成|部署|提交|合并|更新|生成|安装|配置|迁移|调查|看|读|审查|清理|保存|导出|对比|验证|继续|下一步|接下来|待办|TODO|需要|要|把|将|做|弄|调|查|试|fix|implement|add|remove|delete|update|refactor|check|test|run|write|read|review|clean|debug|deploy|commit|merge|verify|continue)/i;

/* 只有像指令/待办的真人文本才能当成下一步；「谢谢」「好的」这类确认词不能伪装成动作。 */
function isActionableInstruction(text) {
  const t = squash(text);
  return !!t && !CHITCHAT_ONLY.test(t) && ACTION_HINTS.test(t);
}

/* 从会话日志里收「动过哪些文件」+「最后一次成功改动的代码」。
   同一个文件可能用 / 和 \\ 两种写法出现（MSYS vs Windows），按归一化小写去重，
   保留绝对路径写法。只统计 tool/result 明确成功（存在匹配的 callId 且非错误）的写入；
   未执行、失败或无结果的工具调用不计入。代码片段支持 write/content、edit/new_string、
   MultiEdit 的 edits[].new_string 以及 apply_patch 的新增行，行数与字数都设上限。 */
export function collectEdits(raw) {
  const calls = [];
  const results = new Map();
  for (const line of String(raw || "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    if (o.type === "tool/result") {
      const info = toolResultMeta(o);
      if (!info.id) continue;
      results.set(info.id, { isError: info.isError });
    } else if (o.type === "tool/call") {
      calls.push(o);
    }
  }
  const order = [];
  const count = new Map();
  const alias = new Map();
  const candidates = [];
  const recordPath = (path) => {
    const key = path.replace(/\//g, "\\").toLowerCase();
    if (!count.has(key)) {
      order.push(key);
      alias.set(key, path);
      count.set(key, 0);
    } else if (path.includes("\\") && !alias.get(key).includes("\\")) {
      alias.set(key, path); // 优先留绝对路径
    }
    count.set(key, count.get(key) + 1);
  };
  const recordEdit = (path, body) => {
    recordPath(path);
    const b = String(body || "");
    const key = path.replace(/\//g, "\\").toLowerCase();
    if (b.trim()) candidates.push({ path, key, text: b });
    else {
      /* 成功写入为空/删除文件：该路径此前的内容已不在磁盘，不能继续当最终片段。 */
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].key === key) candidates.splice(i, 1);
      }
    }
  };
  for (const o of calls) {
    const d = o.data || {};
    const tool = String(d.name || "").toLowerCase();
    if (!WRITE_TOOLS.has(tool)) continue;
    const callId = String(d.callId || d.toolCallId || d.id || (d.message && d.message.toolCallId) || "");
    const result = callId ? results.get(callId) : null;
    if (!result || result.isError) continue; // 无结果/失败：不算改过
    let args = d.arguments;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = tool === "apply_patch" ? { input: args } : null; }
    }
    if (!args || typeof args !== "object") continue;
    if (tool === "apply_patch") {
      const patch = args.input || args.patch || args.patchText || "";
      for (const f of parseApplyPatch(patch)) {
        recordEdit(f.path, f.op === "delete" ? "" : f.body);
      }
      continue;
    }
    const path = args.file_path || args.path || args.filePath || "";
    if (typeof path !== "string" || !path.trim()) continue;
    const target = path.trim();
    if (Array.isArray(args.edits)) {
      /* MultiEdit 的 edits 按顺序作用同一文件：最终状态取最后一个编辑本身（包括空串删除），
         不能用更早的非空编辑顶替已被删除的最终内容。 */
      let latest = null;
      for (const e of args.edits) {
        if (!e || typeof e !== "object") continue;
        latest = String(e.new_string ?? e.content ?? "");
      }
      if (latest === null) latest = args.content ?? args.new_string ?? args.new_source ?? args.text ?? "";
      recordEdit(target, latest);
      continue;
    }
    const body = args.content ?? args.new_string ?? args.new_source ?? args.text ?? "";
    recordEdit(target, body);
  }
  /* 优先取「最后一段够长的代码」：只改一行的收尾动作往往不是接手的重点；
     .md/.txt 里的片段常自带围栏，优先级最低。全量倒序扫，不设窗口：长会话末段
     全是文档时，设窗口就永远取不到代码。 */
  let snippet = null;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i];
    if (TMP_PATH.test(c.path)) continue;
    const ext = splitExt(c.path);
    if (CODE_PREF.has(ext) && c.text.trim().split("\n").length >= 3) {
      snippet = c;
      break;
    }
  }
  if (!snippet) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const c = candidates[i];
      if (!TMP_PATH.test(c.path)) {
        snippet = c;
        break;
      }
    }
  }
  return { edits: order.map((k) => [alias.get(k), count.get(k)]), snippet };
}

export function trimSnippet(sn, maxLines = 8, maxChars = 600) {
  if (!sn) return null;
  const text = String(sn.text).replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  const lines = text.split("\n");
  let cut = false;
  if (lines.length > maxLines) {
    lines.length = maxLines;
    cut = true;
  }
  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars);
    cut = true;
  }
  return { path: sn.path, text: out, cut };
}

/* ---------------- 会话分析 ---------------- */

export function analyzeEvents(events, { prices = DEFAULT_PRICES, rate = DEFAULT_RATE } = {}) {
  if (!Array.isArray(events)) return null;
  let steps = 0;
  let turns = 0;
  let inTok = 0;
  let readTok = 0;
  let outTok = 0;
  let first = 0;
  let last = 0;
  const users = [];
  const notes = [];
  let title = "";
  const callNames = new Map();
  const resultIds = new Set();
  const failedCalls = new Map();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const t = ev.type;
    const d = ev.data || {};
    if (t === "session/title") {
      if (d.title) title = String(d.title);
    } else if (t === "user/message" || t === "user/delta") {
      turns += 1;
      if (t === "user/message") {
        const src = (d.source && d.source.kind) || "";
        const body = blocksText(d.content || (d.message && d.message.content));
        /* 只认真人输入：宿主注入的 system-reminder / 时间快照 / 技能目录都不算「目标」。
           老日志没有 source 字段，用「首字符不是 <」兜一层。 */
        if (body && (src === "user" || (!src && !body.trimStart().startsWith("<")))) {
          const flat = squash(body);
          if (flat) users.push(flat);
        }
      }
    } else if (t === "assistant/message") {
      const note = cleanNote(blocksText(d.message && d.message.content));
      if (note) notes.push(note);
      const u = d.usage || {};
      const i = u.inputTokens || 0;
      const c = u.cacheReadTokens || 0;
      steps += 1;
      inTok += i;
      readTok += c;
      outTok += u.outputTokens || 0;
      if (!first) first = i + c;
      last = i + c;
    } else if (t === "tool/call") {
      const cid = String(d.callId || d.toolCallId || d.id || (d.message && d.message.toolCallId) || "");
      if (cid) callNames.set(cid, String(d.name || "工具"));
    } else if (t === "tool/result") {
      const info = toolResultMeta(ev);
      if (!info.id) continue;
      resultIds.add(info.id);
      const tool = callNames.get(info.id) || "工具";
      if (!callNames.has(info.id)) callNames.set(info.id, tool);
      if (info.isError) failedCalls.set(info.id, { tool, text: resultErrorText(ev) });
      else failedCalls.delete(info.id); // 只清除该 callId 自身失败；其他并发调用/同工具成功不影响
    }
  }
  let activeError = null;
  for (const [id, tool] of callNames) {
    if (failedCalls.has(id)) activeError = failedCalls.get(id);
  }
  let pendingCall = null;
  for (const [id, tool] of callNames) {
    if (!resultIds.has(id)) pendingCall = { tool }; // Map 保持调用顺序，最后一个是最近未返回的
  }
  const pIn = (prices.input || 0) * rate / 1e6;
  const pCache = (prices.cached || 0) * rate / 1e6;
  const pOut = (prices.output || 0) * rate / 1e6;
  const cny = inTok * pIn + readTok * pCache + outTok * pOut;
  const ctx = inTok + readTok;
  const savePer = Math.max(0, (last - first) * pCache);
  const rebuildCny = (first + 3000) * pIn;
  const nStar = savePer > 0 ? Math.ceil((first * pIn + 3000 * pIn) / savePer) : null;
  const net100 = savePer * 100 - rebuildCny;
  const { edits, snippet } = collectEdits(events.map((ev) => JSON.stringify(ev)).join("\n"));
  const hasCode = edits.some((e) => CODE_PREF.has(splitExt(e[0])));
  const real = users.filter((u) => u.length >= 4);
  const goalSrc = real.length ? real[0] : title;
  /* 「最近指令」取最后一条真人输入（哪怕只有「继续」两个字）：它说明上一轮是按语，
     接手者据此判断目标还成不成立，比把它顶成「目标」诚实 */
  const recentSrc = users.length > 1 ? users[users.length - 1] : "";
  /* 「最后一句」不是进度：只是最后说了什么。跳过纯表格/框线的文本往前找。 */
  let noteSrc = "";
  for (let i = notes.length - 1; i >= 0; i--) {
    if (noteOk(notes[i])) {
      noteSrc = notes[i];
      break;
    }
  }
  if (!noteSrc && notes.length) noteSrc = notes[notes.length - 1];

  /* 状态里的「卡在哪」与「下一步」必须来自日志，不能留空让人填：
     最近工具失败/调用无结果优先，其次助手明确说出的待办与最近指令，最后回到目标。 */
  const blocker = activeError
    ? `工具 ${activeError.tool} 调用失败：${cutSentence(activeError.text || "未提供错误详情", 100)}`
    : pendingCall
      ? `工具 ${pendingCall.tool} 已调用但尚无结果，可能未完成或被中断。`
      : noteSrc && /[?？]|请确认|请提供|需要你|等待你/.test(noteSrc)
        ? `等待确认：${cutSentence(noteSrc, 120)}`
        : `未检测到明确阻塞；${noteSrc ? "最后进度：" + cutSentence(noteSrc, 120) : "尚无助手进度说明。"}`;
  const nextSteps = [];
  const pushStep = (s, limit = 120) => {
    const t = cutSentence(s, limit);
    if (t && !nextSteps.includes(t) && nextSteps.length < 3) nextSteps.push(t);
  };
  if (activeError) {
    const reason = activeError.text ? cutSentence(activeError.text, 90) : "检查错误输出";
    pushStep(`处理 ${activeError.tool} 失败：${reason}；修复后重试。`, 140);
  }
  if (pendingCall) pushStep(`确认 ${pendingCall.tool} 调用是否仍在执行；尚无结果则重新运行。`, 100);
  const action = extractActionSentence(noteSrc);
  if (action) pushStep(`按最近助手说明继续：${action}`, 140);
  if (!nextSteps.length) {
    if (isActionableInstruction(recentSrc)) pushStep(`继续执行最近指令：${recentSrc}`, 140);
    else if (isActionableInstruction(goalSrc)) pushStep(`继续推进目标：${goalSrc}`, 140);
  }
  if (!nextSteps.length) pushStep("日志中没有可执行指令，请人工确认下一步。", 60);

  return {
    steps,
    turns: Math.max(turns, 1),
    cny,
    hit: ctx ? readTok / ctx : 0,
    missPerStep: steps ? Math.floor(inTok / steps) : 0,
    ctx,
    startCtx: first,
    savePerStep: savePer,
    nStar,
    rebuildCny,
    net100,
    edits,
    snippet: trimSnippet(snippet),
    hasCode,
    goal: cutSentence(goalSrc, 80) || "",
    recent: cutSentence(recentSrc, 80) || "",
    lastNote: cutSentence(noteSrc, 160) || "",
    blocker,
    nextSteps,
  };
}

/* ---------------- 渲染 ---------------- */

export function renderCard(meta, m) {
  const edits = m.edits || [];
  const sorted = [...edits].sort((a, b) => b[1] - a[1]);
  const keep = sorted.filter((e) => !TMP_PATH.test(e[0]));
  const shown = (keep.length ? keep : sorted).slice(0, 5);
  const rest = edits.length - shown.length;
  const lines = [
    `# ${meta.name} · 交接卡`,
    "",
    `> 会话 ${meta.session} · ${m.turns} 轮 ${m.steps} 步 · ¥${m.cny.toFixed(4)} · ` +
    `ctx ${(m.ctx / 1000).toFixed(0)}k · ${meta.when}`,
    "",
  ];
  if (meta.task) lines.splice(3, 0, `> 任务夹 \`${meta.task}\` · 本卡 \`${meta.card || "00-card.md"}\``);
  lines.push("## 改过什么（本会话写过的文件）", "");
  if (edits.length) {
    for (const [p, n] of shown) lines.push(`- \`${p}\`` + (n > 1 ? ` ×${n}` : ""));
    if (rest > 0) lines.push(`- ……另有 ${rest} 个（含临时文件），共动 ${edits.length} 个`);
  } else {
    lines.push("- （本会话没写文件）");
  }
  lines.push("", "## 关键片段", "");
  const snip = m.snippet;
  if (snip) {
    const ext = splitExt(snip.path);
    const lang = LANG_BY_EXT[ext] || "";
    /* 围栏要比正文里最长的那串反引号更长，否则片段自带的三反引号会把卡片截断 */
    const runs = [...snip.text.matchAll(/`+/g)].map((x) => x[0].length);
    const fence = "`".repeat(Math.max(3, runs.length ? Math.max(...runs) + 1 : 3));
    /* 来源按「本会话有没有改过代码」判，不按「取到的这段是什么扩展名」判：
       否则长会话末段全是 .md 时，明明改过 client.js 也会写成「无代码改动」 */
    const why = CODE_PREF.has(ext) ? "最后一次代码改动"
      : (m.hasCode ? "最后一次改动（代码改动更早，见上面清单）" : "无代码改动，取最后写入的文本");
    lines.push(`\`${snip.path}\`（${why}）` + (snip.cut ? "　…已截断" : ""));
    lines.push("", `${fence}${lang}`, snip.text, fence);
  } else {
    lines.push("（贴接手必需的代码/配置；其余给上面的路径 + 行号）");
  }
  lines.push(
    "",
    "## 状态",
    "",
    `- 目标：${m.goal || "（无）"}`,
  );
  if (m.recent) lines.push(`- 最近指令：${m.recent}`);
  lines.push(
    `- 最后一句：${m.lastNote || "（无）"}`,
    `- 卡在哪：${m.blocker || "未检测到明确阻塞。"}`,
    "",
    "## 下一步",
    "",
  );
  const nextSteps = Array.isArray(m.nextSteps) && m.nextSteps.length
    ? m.nextSteps : ["未从日志识别到可执行动作，请人工确认下一步。"];
  nextSteps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
  lines.push("");
  return lines.join("\n");
}

export function sid8(sid) {
  return String(sid || "").replace(/^session-/, "").replace(/[^0-9a-zA-Z-]/g, "").slice(0, 8);
}

function formatWhen(d) {
  const dt = d instanceof Date ? d : new Date(d || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

/* 从事件流生成完整交接卡。无 usage 记录时指标为零，但仍保留目标/改过文件/
   关键片段/状态/下一步（不是“人工补充”骨架）；只有事件为空/不可读时才返回 null。 */
export function buildCardFromEvents(events, { sid, name, when, prices, rate } = {}) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const metrics = analyzeEvents(events, { prices, rate });
  if (!metrics) return null;
  const key = sid8(sid);
  const meta = {
    name: name || `auto-${key}`,
    session: key,
    when: formatWhen(when || new Date()),
  };
  return { text: renderCard(meta, metrics), metrics };
}
