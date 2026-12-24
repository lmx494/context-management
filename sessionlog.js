/**
 * sessionlog.js — 独立版会话日志读取（不依赖其他插件 / token-governance）
 *
 * DSH 会话日志：<DSH_HOME>/sessions/<workspace>/session-<sid>/session.v4.jsonl.zstd
 * 特点：zstd 多帧拼接（每个事件一帧左右），Node 的 zstdDecompressSync 只能解单帧，
 * 所以按 magic (0x28B52FFD) 扫帧边界、逐帧解压；假阳性解压失败就跳过。
 *
 * 只读尾部：ctxTokens 取最后一条 assistant/message 的 usage，窗口取最后一条
 * request/context 的 contextWindow——都在日志尾部，不需要全量解压。
 *
 * 章节：
 *   findLog             按 sid 定位会话日志（常驻路径表 + 全量兜底）
 *   readTailEvents      尾部读 + 逐帧解压 + 解析 jsonl
 *   sessionStats        ctxTokens / window / turns / steps / model
 *   buildStandaloneCard 从事件流生成交接卡 markdown
 */

import { readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const LOG_NAME = "session.v4.jsonl.zstd";
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const TAIL_BYTES = 1024 * 1024; // 1MB 尾部 ≈ 数百帧，足够覆盖最近几轮
const MAX_FRAMES = 400;

/* ---------------- 定位 ---------------- */

export function sidKey(sid) {
  return String(sid || "").toLowerCase().replace(/^session-/, "");
}

function sidOfLog(path) {
  return basename(dirname(String(path || ""))).replace(/^session-/, "").toLowerCase();
}

export function createLogIndex(root, maxDepth = 3) {
  const bySid = new Map(); // sid -> path（命中后常驻）
  let files = null;
  let at = 0;
  const TTL = 2000;

  function walk() {
    const out = [];
    const rec = (dir, depth) => {
      if (depth > maxDepth) return;
      let items;
      try {
        items = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const it of items) {
        const p = join(dir, it.name);
        let isDir = it.isDirectory();
        if (it.isSymbolicLink()) {
          try {
            isDir = statSync(p).isDirectory();
          } catch {
            continue;
          }
        }
        if (isDir) {
          rec(p, depth + 1);
          continue;
        }
        if (it.name !== LOG_NAME) continue;
        try {
          out.push({ path: p, sid: sidOfLog(p), mtimeMs: statSync(p).mtimeMs });
        } catch { /* 刚被删 */ }
      }
    };
    rec(root, 0);
    files = out;
    at = Date.now();
    return out;
  }

  function list() {
    if (!files || Date.now() - at > TTL) walk();
    return files;
  }

  return {
    /* sid 可以是全 uuid、"session-<uuid>" 或 8 位前缀；目录名包含查询即命中 */
    find(sid) {
      const s = sidKey(sid);
      if (!s) return null;
      const match = () => {
        const exact = bySid.get(s);
        if (exact) return exact;
        for (const [k, v] of bySid) if (k.includes(s) || s.includes(k)) return v;
        return null;
      };
      let hit = match();
      if (!hit) {
        for (const f of list()) {
          bySid.set(f.sid, f.path);
          if (f.sid.includes(s) || s.includes(f.sid)) { hit = f.path; break; }
        }
      }
      if (!hit) return null;
      try {
        return { path: hit, mtimeMs: statSync(hit).mtimeMs };
      } catch {
        bySid.delete(sidOfLog(hit));
        return null;
      }
    },
    invalidate() { at = 0; },
  };
}

/* ---------------- 尾部读取 ---------------- */

function frameOffsets(buf) {
  const offs = [];
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] &&
        buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) offs.push(i);
  }
  return offs;
}

/* 读日志尾部，逐帧解压，返回按 seq 排序的事件数组（旧→新）。
   maxFrames 限制解压帧数；tailBytes 限制读取量。 */
export function readTailEvents(path, { tailBytes = TAIL_BYTES, maxFrames = MAX_FRAMES } = {}) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const start = Math.max(0, size - tailBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const offs = frameOffsets(buf);
    const events = [];
    // 只解最后 maxFrames 个候选帧（假阳性会解压失败被跳过）
    for (let i = Math.max(0, offs.length - maxFrames); i < offs.length; i++) {
      try {
        const text = zstdDecompressSync(buf.subarray(offs[i])).toString("utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev && ev.type) events.push(ev);
          } catch { /* 坏行跳过 */ }
        }
      } catch { /* 假 magic 或截断帧：跳过 */ }
    }
    events.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    return events;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 已关 */ } }
  }
}

/* ---------------- 统计 ---------------- */

function textOf(message) {
  const parts = (message && message.content) || [];
  return parts.filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text).join("\n").trim();
}

export function sessionStats(events) {
  let ctxTokens = 0;
  let window = 0;
  let model = "";
  let provider = "";
  let turns = 0;
  let steps = 0;
  let lastUser = "";
  let lastAssistant = "";
  for (const ev of events) {
    const d = ev.data || {};
    if (ev.type === "assistant/message") {
      const u = d.usage || d.message && d.message.usage || {};
      const ctx = (u.inputTokens || 0) + (u.cacheReadTokens || 0);
      if (ctx > 0) ctxTokens = ctx;
      const t = textOf(d.message);
      if (t) lastAssistant = t;
    } else if (ev.type === "user/message") {
      const t = textOf(d.message || d);
      if (t) lastUser = t;
    } else if (ev.type === "request/context") {
      if (d.contextWindow) window = d.contextWindow;
      if (d.provider) provider = d.provider;
      if (d.model) model = d.model;
    } else if (ev.type === "request/header") {
      const cfg = d.header && d.header.config;
      if (cfg && cfg.model) model = cfg.model;
      if (cfg && cfg.provider && !provider) provider = cfg.provider;
    } else if (ev.type === "model/selection") {
      if (d.model) model = d.model;
      if (d.provider) provider = d.provider;
    } else if (ev.type === "turn/start") {
      turns = Math.max(turns, d.turn || 0);
    } else if (ev.type === "step/end") {
      steps = Math.max(steps, d.step || 0);
    }
  }
  return { ctxTokens, window, model, provider, turns, steps, lastUser, lastAssistant };
}

/* request/context 是 contextWindow 的唯一来源，但它很稀疏（长会话里相邻两条
   可能隔几千个 seq），512KB/80 帧的常规尾部经常够不到 → window=0 → ctxRatio=0
   → 前端显示「上下文 0%」。这里从尾部向前逐帧找最近一条 request/context；
   maxFramesBack 封顶，避免超大日志每次轮询都全量解压（结果由调用方缓存）。 */
export function findLastRequestContext(path, { tailBytes = 8 * 1024 * 1024, maxFramesBack = 3000, maxScanMs = 300 } = {}) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const start = Math.max(0, size - tailBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const offs = frameOffsets(buf);
    const deadline = Date.now() + maxScanMs;
    let scanned = 0;
    for (let i = offs.length - 1; i >= 0 && scanned < maxFramesBack; i--, scanned++) {
      // 硬性时间预算：host 内置 zstd 在部分环境逐帧解压极慢，绝不能长时间占满主线程
      if (scanned > 0 && (scanned & 7) === 0 && Date.now() > deadline) break;
      try {
        // 只喂单个帧（到下一个 magic 边界），避免某些 zstd 实现把后续全部帧一起解压
        const end = i + 1 < offs.length ? offs[i + 1] : buf.length;
        const text = zstdDecompressSync(buf.subarray(offs[i], end)).toString("utf8");
        if (!text.includes("request/context")) continue;
        for (const line of text.split("\n")) {
          if (!line.includes("request/context")) continue;
          try {
            const ev = JSON.parse(line);
            const d = ev && ev.data;
            if (ev && ev.type === "request/context" && d && d.contextWindow) {
              return {
                contextWindow: d.contextWindow,
                provider: d.provider || "",
                model: d.model || "",
                seq: ev.seq,
              };
            }
          } catch { /* 坏行跳过 */ }
        }
      } catch { /* 截断帧/假 magic：跳过 */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 已关 */ } }
  }
}

/* ---------------- 独立交接卡 ---------------- */

const CUT = 600; // 单条消息截断长度

function clip(s, n = CUT) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function filesTouched(events) {
  const files = [];
  const seen = new Set();
  for (const ev of events) {
    if (ev.type !== "tool/call") continue;
    const d = ev.data || {};
    let args = d.arguments;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = null; }
    }
    const fp = args && (args.file_path || args.path || args.filePath);
    if (typeof fp === "string" && fp && !seen.has(fp)) {
      seen.add(fp);
      files.push(fp);
    }
  }
  return files.slice(-15);
}

/* 这些不是真用户输入，是宿主注入的系统消息/通知，做交接卡时要滤掉 */
const NOISE_PREFIX = /^(<system-reminder>|\[model changed|Time sampled while preparing)/;

function userRequests(events, n = 3) {
  const out = [];
  for (const ev of events) {
    if (ev.type !== "user/message") continue;
    const t = textOf(ev.data && (ev.data.message || ev.data));
    if (t && !NOISE_PREFIX.test(t)) out.push(t);
  }
  return out.slice(-n);
}

export function buildStandaloneCard(sid, events, stats) {
  const now = new Date().toISOString();
  const key = sidKey(sid) || sid;
  const pct = stats.window ? ((stats.ctxTokens / stats.window) * 100).toFixed(1) : "?";
  const lines = [
    `# 交接卡 —— 会话 ${key}`,
    `生成时间：${now}（独立模式：直接解析会话日志，无 handoff.py）`,
    `上下文占用：${pct}%（${stats.ctxTokens} / ${stats.window || "?"} tokens）`,
    `模型：${stats.model || "?"}　轮数：${stats.turns}　步数：${stats.steps}`,
    "",
    "## 最近的用户请求",
  ];
  const reqs = userRequests(events, 3);
  if (reqs.length === 0) lines.push("- （尾部窗口内没有用户消息，可能需要更早的日志）");
  for (const r of reqs) lines.push(`- ${clip(r, 300)}`);
  lines.push("", "## 最近的助手回复", `- ${clip(stats.lastAssistant || "（无）")}`);
  const files = filesTouched(events);
  lines.push("", "## 涉及的文件");
  if (files.length === 0) lines.push("- （尾部窗口内没有文件操作）");
  for (const f of files) lines.push(`- ${f}`);
  lines.push(
    "",
    "## 待处理的问题",
    "- （自动生成无法判断，请人工补充）",
    "",
    "## 需要新会话继续的上下文",
    "- 请在此处补充：当前任务目标、已完成步骤、关键文件路径与行号、下一步该做什么。",
    "",
    "---",
    `原始会话 sid：${sid}`,
  );
  return lines.join("\n");
}
