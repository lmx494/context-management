/**
 * sessionlog.js — 独立版会话日志读取（不依赖其他插件 / token-governance）
 *
 * DSH 会话日志：<DSH_HOME>/sessions/<workspace>/session-<sid>/session.v4.jsonl.zstd
 * 特点：zstd 多帧拼接（每个事件一帧左右）。尾部读按 magic (0x28B52FFD) 扫帧边界、
 * 逐帧解压（限制窗口）；全量读（内置交接卡引擎）也按帧头逐帧解压：Node 22.15 的
 * zstdDecompressSync 只解第一帧，Node 26 会解完整条拼接流，逐帧切分才能在两者上一致。
 * 解析失败的假阳性或损坏帧直接跳过。
 *
 * 只读尾部：ctxTokens 取最后一条 assistant/message 的 usage，窗口取最后一条
 * request/context 的 contextWindow——都在日志尾部，不需要全量解压。
 *
 * 章节：
 *   findLog             按 sid 定位会话日志（常驻路径表 + 全量兜底）
 *   readTailEvents      尾部读 + 逐帧解压 + 解析 jsonl（上下文告警用）
 *   readAllEvents       逐帧解压整个文件 + 解析 jsonl（内置交接卡引擎用）
 *   sessionStats        ctxTokens / window / turns / steps / model
 *   buildStandaloneCard 从事件流生成交接卡 markdown（委托 handoff.js）
 */

import { readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { buildCardFromEvents } from "./handoff.js";

const LOG_NAME = "session.v4.jsonl.zstd";
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const ZSTD_MAGIC_LE = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;
const ZSTD_SKIPPABLE_MASK = 0xfffffff0;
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

/* 返回从 start 开始的一个 zstd 帧（含可跳过帧）的字节长度；不是合法/完整帧返回 0。
   按 RFC 8878 的帧头 + 3 字节 block header 解析，不靠搜索下一个 magic 切帧，
   避免压缩数据里偶然出现 magic 时把真帧截断。 */
function zstdFrameLength(buf, start) {
  if (start < 0 || start + 4 > buf.length) return 0;
  const magic = buf.readUInt32LE(start);
  if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
    if (start + 8 > buf.length) return 0;
    const end = start + 8 + buf.readUInt32LE(start + 4);
    return end <= buf.length ? end - start : 0;
  }
  if (magic !== ZSTD_MAGIC_LE) return 0;
  let p = start + 4;
  if (p >= buf.length) return 0;
  const desc = buf[p++];
  const fcsFlag = desc >> 6;
  const singleSegment = (desc >> 5) & 1;
  const checksum = (desc >> 2) & 1;
  const dictFlag = desc & 3;
  if (!singleSegment) p += 1; // Window_Descriptor
  p += [0, 1, 2, 4][dictFlag]; // Dictionary_ID
  p += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (p > buf.length) return 0;
  for (;;) {
    if (p + 3 > buf.length) return 0;
    const header = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const lastBlock = header & 1;
    const blockType = (header >> 1) & 3;
    const blockSize = header >> 3;
    if (blockType === 3) return 0; // reserved
    if (blockType === 1) p += 1; // RLE：块体 1 字节，解压后重复 blockSize 次
    else p += blockSize; // Raw / Compressed：块体就是 blockSize 字节
    if (p > buf.length) return 0;
    if (lastBlock) break;
  }
  if (checksum) p += 4;
  return p <= buf.length ? p - start : 0;
}

/* 整文件逐帧解压：按帧头长度切分后分别解压，兼容 Node 22.15（单帧语义）与 Node 26
   （拼接流语义）；可跳过帧跳过，损坏/不完整帧跳过，并向前重新同步。 */
function decodeAllFrames(buf) {
  const chunks = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const magic = buf.readUInt32LE(offset);
    const skippable = (magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC;
    if (!skippable && magic !== ZSTD_MAGIC_LE) {
      offset += 1;
      continue;
    }
    const len = zstdFrameLength(buf, offset);
    if (!len) {
      offset += 1;
      continue;
    }
    if (!skippable) {
      try {
        chunks.push(zstdDecompressSync(buf.subarray(offset, offset + len)));
      } catch { /* 坏帧跳过 */ }
    }
    offset += len;
  }
  return chunks;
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
      const frameLen = zstdFrameLength(buf, offs[i]);
      if (!frameLen) continue;
      try {
        const text = zstdDecompressSync(buf.subarray(offs[i], offs[i] + frameLen)).toString("utf8");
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

/* ---------------- 全量读取（内置交接卡引擎用） ---------------- */

/* 读整个日志并解析全部事件。
   交接卡要回看完整会话（目标、改过的文件、最早用量），不能只读尾部。
   DSH 日志是多帧拼接；Node 22.15 的 zstdDecompressSync 只解第一帧，Node 26 会
   一次解完整条流，所以这里按帧头长度切出每一帧再分别解压，两个版本结果一致。 */
export function readAllEvents(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    const events = [];
    for (const chunk of decodeAllFrames(buf)) {
      const text = chunk.toString("utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev && ev.type) events.push(ev);
        } catch { /* 坏行跳过 */ }
      }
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
        // 只喂单个帧（按帧头长度切），避免某些 zstd 实现把后续全部帧一起解压
        const frameLen = zstdFrameLength(buf, offs[i]);
        if (!frameLen) continue;
        const text = zstdDecompressSync(buf.subarray(offs[i], offs[i] + frameLen)).toString("utf8");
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

/* ---------------- 独立交接卡（调用内置引擎 handoff.js） ----------------

   buildStandaloneCard 保留为对外接口（向后兼容）；内部委托给 handoff.js，
   保证独立模式与外部 handoff.py 的口径、布局一致。 */

export function buildStandaloneCard(sid, events, stats) {
  const built = buildCardFromEvents(events, { sid });
  if (!built) {
    // 仅在事件流为空/不可读时退回轻量骨架；无 usage 由内置引擎输出零指标真卡
    const key = sidKey(sid) || String(sid || "");
    return [
      `# 交接卡 —— 会话 ${key}`,
      `生成时间：${new Date().toISOString()}（内置引擎：会话日志为空/不可读，骨架降级）`,
      stats && stats.window
        ? `上下文占用：${((stats.ctxTokens / stats.window) * 100).toFixed(1)}%（${stats.ctxTokens} / ${stats.window} tokens）`
        : "",
      "",
      "## 状态",
      "",
      "- 目标：（会话日志为空/不可读，请人工补充）",
      "- 卡在哪：",
      "",
      "## 下一步",
      "",
      "1. ",
      "",
      "---",
      `原始会话 sid：${sid}`,
    ].filter((x) => x !== "").join("\n");
  }
  return built.text;
}
