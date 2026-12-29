/**
 * dsh-context-manager — 上下文管理宿主半边
 *
 * 功能：
 * 1. 上下文占用告警：ctxRatio 超过阈值时触发，前端可弹出「推荐开新会话」按钮。
 * 2. 交接卡生成：上下文大时生成一张可读的交接卡（md 文件），内容包含当前会话关键状态。
 * 3. 交接卡可修改：用户可在面板里修改卡片内容，修改后写回并留审计。
 * 4. 交接卡审计：每张卡片的创建/修改/查看都写入 SHA-256 哈希链审计日志，篡改任意一条都会断链。
 * 5. 会话跳转预填：修改完成后可点击跳转，把交接卡路径预填进新会话输入框（不自动发送）。
 * 6. 交接卡引擎：内置 handoff.js 默认生成完整真卡（改过什么/关键片段/状态/下一步）；
 *    token-governance 的 handoff.py 仅作可选增强（engine=external 时启用）。
 *
 * 安全：只读会话日志；只写 _local 目录；所有异常 fail-open，不阻断会话。
 *
 * 章节：
 *   状态文件原子写        writeFileAtomic
 *   配置解析              cfg
 *   哈希链审计            newAuditRecord / appendAudit / verifyAuditChain
 *   交接卡                genCard / saveCard / readCard / cardPathFor
 *   内置交接卡引擎      handoff.js（analyzeEvents / renderCard）+ sessionlog.js readAllEvents
 *   外部引擎(可选)      depPaths / pyCmd / handoffArgs / ensureCard / importHandoffCard
 *   上下文告警            checkCtx / emitCtxAlert
 *   HTTP 路由             apply() 内的 handler（含 /session/new 审计登记）
 */

import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join, dirname, basename, delimiter } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { createLogIndex, readTailEvents, readAllEvents, sessionStats, buildStandaloneCard, findLastRequestContext } from "./sessionlog.js";

export const inject = ["webServer"];

/* 外部引擎的进程启动函数；forTest.setSpawnImpl 可替换它做“内置引擎不 spawn”的断言。 */
let spawnImpl = nodeSpawn;

const DSH_HOME = (process.env.DSH_HOME || join(homedir(), ".dsh")).replace(/\\/g, "/");
const STATE_DIR = join(DSH_HOME, "_local");

function writeFileAtomic(file, text) {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    /* 目录已在或建不了：交给下面的写操作报错 */
  }
  const tmp = file + ".tmp-" + process.pid;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      writeFileSync(file, text, "utf8");
      return true;
    } finally {
      try { unlinkSync(tmp); } catch { /* 没有就没得删 */ }
    }
  }
}

function cfg() {
  const DEF = {
    ctxWarnRatio: 0.8,
    ctxCriticalRatio: 0.95,
    cardDir: "_local/context-cards",
    auditFile: "_local/context-audit.jsonl",
    root: "",
    handoff: "",
    config: "",
    python: "",
    memoryRoot: "",
    engine: "builtin", // builtin（内置 handoff.js，默认）| external（token-governance handoff.py）
  };
  const P = join(STATE_DIR, "context-manager.json");
  try {
    const raw = JSON.parse(readFileSync(P, "utf8"));
    if (raw && typeof raw === "object") return Object.assign({}, DEF, raw);
  } catch {
    /* 没配置就用默认 */
  }
  return DEF;
}

const C = cfg();
// cardDir/auditFile 配置值带 "_local/" 前缀，基准必须是 DSH_HOME 而不是 STATE_DIR，
// 否则会拼出 _local/_local 双层目录（交接卡路径会发给新会话，必须干净）。
const AUDIT_FILE = join(DSH_HOME, C.auditFile);
const CARD_ROOT = join(DSH_HOME, C.cardDir);

/* 交接卡引擎选择：环境变量 > context-manager.json。
   builtin = 本项目的 handoff.js（默认，核心能力不依赖任何外部项目）；
   external = token-governance 的 handoff.py（可选增强，装了且显式配置才用）。 */
function engineMode() {
  const v = String(process.env.CONTEXT_MANAGER_ENGINE || C.engine || "builtin").trim().toLowerCase();
  return v === "external" ? "external" : "builtin";
}

/* ---------------- 哈希链审计 ---------------- */

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readAuditTail(sid) {
  /* 取该 sid 的最后一条审计记录，用来做 prevHash */
  let last = null;
  try {
    if (!existsSync(AUDIT_FILE)) return null;
    const lines = readFileSync(AUDIT_FILE, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let rec;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (rec && rec.sid === sid) { last = rec; break; }
    }
  } catch { /* 读不到就没有 */ }
  return last;
}

function newAuditRecord(sid, cardPath, action, actor, summary) {
  const prev = readAuditTail(sid);
  const prevHash = prev ? prev.hash : "";
  const payload = { sid, cardPath, action, actor, summary, ts: new Date().toISOString(), prevHash };
  const hash = sha256(JSON.stringify(payload));
  return Object.assign({}, payload, { hash });
}

function appendAudit(record) {
  try {
    mkdirSync(dirname(AUDIT_FILE), { recursive: true });
    appendFileSync(AUDIT_FILE, JSON.stringify(record) + "\n", "utf8");
  } catch {
    /* 审计写失败不影响主流程 */
  }
}

function loadAudit(sid) {
  const out = [];
  try {
    if (!existsSync(AUDIT_FILE)) return out;
    const lines = readFileSync(AUDIT_FILE, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && rec.sid === sid) out.push(rec);
      } catch { continue; }
    }
  } catch { /* 读不到就返回空 */ }
  return out;
}

function verifyAuditChain(sid) {
  const list = loadAudit(sid);
  if (list.length === 0) return { valid: true, breakAt: null, count: 0 };
  let prevHash = "";
  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    const expected = sha256(JSON.stringify({
      sid: rec.sid, cardPath: rec.cardPath, action: rec.action, actor: rec.actor,
      summary: rec.summary, ts: rec.ts, prevHash,
    }));
    if (rec.hash !== expected) {
      return { valid: false, breakAt: i, count: list.length };
    }
    prevHash = rec.hash;
  }
  return { valid: true, breakAt: null, count: list.length };
}

/* ---------------- 交接卡 ---------------- */

function cardPathFor(sid) {
  const key = String(sid || "").replace(/^session-/, "").replace(/[^0-9a-zA-Z-]/g, "").slice(0, 8);
  return join(CARD_ROOT, key, "00-card.md");
}

function cardMeta(sid) {
  const p = cardPathFor(sid);
  try {
    const st = statSync(p);
    return { path: p, mtime: st.mtimeMs, chars: readFileSync(p, "utf8").length, exists: true };
  } catch {
    return { path: p, exists: false };
  }
}

function readCard(sid) {
  const p = cardPathFor(sid);
  try {
    const text = readFileSync(p, "utf8");
    return { path: p, chars: text.length, mtime: statSync(p).mtimeMs, text, exists: true };
  } catch {
    return { path: p, exists: false };
  }
}

function genCard(sid, ctxInfo) {
  const key = String(sid || "").replace(/^session-/, "").replace(/[^0-9a-zA-Z-]/g, "").slice(0, 8);
  const now = new Date().toISOString();
  const lines = [
    `# 交接卡 —— 会话 ${key}`,
    `生成时间：${now}`,
    `上下文占用：${((ctxInfo.ctxRatio || 0) * 100).toFixed(1)}% (${ctxInfo.ctxTokens || 0} / ${ctxInfo.window || 0} tokens)`,
    `运行步数：${ctxInfo.steps || 0}`,
    `消费：¥${(ctxInfo.cny || 0).toFixed(3)}`,
    "",
    "## 当前上下文摘要",
    "（由系统自动填充，请在下方补充关键信息）",
    "",
    "### 已完成的关键动作",
    "- ",
    "",
    "### 待处理的问题",
    "- ",
    "",
    "### 需要新会话继续的上下文",
    "- 请在此处填写新会话需要知道的关键信息、文件路径、行号、当前进度等。",
    "",
    "---",
    `原始会话 sid：${sid}`,
    `交接卡路径：${cardPathFor(sid)}`,
  ];
  return lines.join("\n");
}

function saveCard(sid, content, actor) {
  const p = cardPathFor(sid);
  const ok = writeFileAtomic(p, content);
  if (ok) {
    appendAudit(newAuditRecord(sid, p, actor === "user" ? "edited" : "created", actor, `交接卡 ${actor === "user" ? "用户修改" : "自动生成"}`));
  }
  return ok;
}

/* ---------------- 外部交接卡引擎（handoff.py，可选增强） ----------------
 *
 * 仅当显式配置 engine=external 且 handoff.py 存在时才启用 token-governance 的
 * scripts/handoff.py。生成成功后**导入**到本插件的 cardDir，
 * 之后的查看/修改/跳转全部走我们自己的文件 + 哈希链审计——被交接的那份
 * 文件和被审计的是同一份，不存在「审的是 A、交的是 B」。
 *
 * 路径解析优先级：环境变量 > context-manager.json。配置里可以直接给
 * handoff/config，或给 token-governance 的 root（推导 <root>/scripts/handoff.py、
 * <root>/config.yaml）；不再探测任何其他插件的状态文件。
 * 默认 builtin 不 spawn 外部进程；外部脚本缺失或失败时回落到内置 handoff.js
 * （writeBuiltinCard），内置引擎也不可用（日志缺失/不可读）才写骨架卡。 */

function depPaths() {
  const env = (k) => (process.env[k] || "").trim();
  const root = (env("CONTEXT_MANAGER_ROOT") || C.root || "").trim().replace(/\\/g, "/");
  const under = (p) => (root ? join(root, p) : "");
  return {
    root,
    handoff: env("CONTEXT_MANAGER_HANDOFF") || C.handoff || under("scripts/handoff.py"),
    config: env("CONTEXT_MANAGER_CONFIG") || C.config || under("config.yaml"),
    python: env("CONTEXT_MANAGER_PYTHON") || C.python || "",
    memoryRoot: env("CONTEXT_MANAGER_MEMORY_ROOT") || C.memoryRoot || "",
  };
}

/* handoff.py 的解压通道之一是 PATH 上的 zstd 命令；token-governance 的 zstd.exe
 * 通常放在 <root>/bin，不在系统 PATH。把它前置进子进程 PATH，
 * 否则 handoff.py 一律以「解压需要二选一」退出码 1 失败。 */
function childEnv(P) {
  const env = { ...process.env };
  const binDir = P.root ? join(P.root, "bin") : "";
  const exe = process.platform === "win32" ? "zstd.exe" : "zstd";
  if (binDir && existsSync(join(binDir, exe))) {
    const key = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
    env[key] = binDir + delimiter + (env[key] || "");
  }
  return env;
}

let _pyHit = null;
function pyCmd() {
  const forced = depPaths().python;
  if (forced) return forced;
  if (_pyHit) return _pyHit;
  for (const c of ["python", "py", "python3"]) {
    try {
      const r = spawnSync(c, ["-V"], { windowsHide: true });
      if (r.status === 0) {
        _pyHit = c;
        return c;
      }
    } catch {
      /* 试下一个 */
    }
  }
  _pyHit = "python";
  return _pyHit;
}

function sid8(v) {
  return String(v || "")
    .replace(/^session-/, "")
    .replace(/[^0-9a-zA-Z-]/g, "")
    .slice(0, 8);
}

function handoffArgs(sid) {
  const P = depPaths();
  const args = [
    P.handoff,
    "--session", String(sid),
    "--slug", "auto-" + sid8(sid),
    "--dsh-home", DSH_HOME,
    // --no-task：每次点「生成」都取最新一轮，不用 --if-absent 卡旧卡
    "--no-task",
  ];
  // 空路径不能传：argparse 会拿空串覆盖 handoff.py 自己的 default_config()，直接跑挂
  if (P.config) args.push("--config", P.config);
  if (P.memoryRoot) args.push("--memory-root", P.memoryRoot);
  return args;
}

/* handoff.py 成功时 stdout 打「交接卡：<路径>」；--if-absent 命中打「已有交接卡，未覆盖：<路径>」 */
function parseCardPathLine(out) {
  const m = String(out || "").match(/(?:交接卡：|未覆盖：)\s*(.+)/);
  return m ? m[1].trim() : null;
}

const genState = new Map(); // sid -> { state: running|ok|error, at, srcPath, error }
const lastCtx = new Map();  // sid -> 最近一次 /ctx 上报的 ctxInfo，给骨架卡兜底用

/* ---------------- 独立数据源（唯一数据源：自读会话日志） ----------------
 * 会话日志索引常驻；stats 按 sid 缓存 3 秒，前端 5 秒轮询不会重复解压。 */
const logIndex = createLogIndex(join(DSH_HOME, "sessions"));
const statsCache = new Map(); // sid -> { at, stats }
const STATS_TTL = 3000;

/* contextWindow 解析缓存：
 * - sidWindowMemo：sid -> { key, window, at }。request/context 太稀疏，常规尾部
 *   经常读不到；一旦深扫到结果就记住（含"扫过但没有"的负缓存，60s 重试）。
 * - modelWindowMemo：provider/model（退 model 名）-> window。窗口是模型属性，
 *   跨会话共享——A 会话深扫到过，同模型的 B 会话直接命中。 */
const sidWindowMemo = new Map();
const modelWindowMemo = new Map();
const WINDOW_NEG_TTL = 60000;

/* 分母口径：contextWindow 的一半（1M 窗口按 500k 算）。
 * 预留一半余量，提前告警，不等快满了才提示交接。 */
function effectiveWindow(rawWindow) {
  return rawWindow > 0 ? Math.floor(rawWindow / 2) : 0;
}

function rememberWindow(provider, model, window) {
  if (!window) return;
  if (provider && model) modelWindowMemo.set(provider + "/" + model, window);
  if (model && !modelWindowMemo.has(model)) modelWindowMemo.set(model, window);
}

function recallWindow(provider, model) {
  if (provider && model && modelWindowMemo.has(provider + "/" + model)) {
    return modelWindowMemo.get(provider + "/" + model);
  }
  if (model && modelWindowMemo.has(model)) return modelWindowMemo.get(model);
  return 0;
}

function resolveWindow(sid, stats, logPath) {
  const provider = stats.provider || "";
  const model = stats.model || "";
  const key = provider && model ? provider + "/" + model : model || provider || "";
  if (stats.window) {
    const w = effectiveWindow(stats.window);
    rememberWindow(provider, model, w);
    sidWindowMemo.set(sid, { key, window: w, at: Date.now() });
    return w;
  }
  const memo = sidWindowMemo.get(sid);
  if (memo && memo.key === key) {
    if (memo.window) return memo.window;
    if (Date.now() - memo.at < WINDOW_NEG_TTL) return 0;
  }
  const recalled = recallWindow(provider, model);
  if (recalled) {
    sidWindowMemo.set(sid, { key, window: recalled, at: Date.now() });
    return recalled;
  }
  const rc = logPath ? findLastRequestContext(logPath) : null;
  if (rc && rc.contextWindow) {
    const w = effectiveWindow(rc.contextWindow);
    const rp = rc.provider || provider;
    const rm = rc.model || model;
    rememberWindow(rp, rm, w);
    const rk = rp && rm ? rp + "/" + rm : key;
    sidWindowMemo.set(sid, { key: rk || key, window: w, at: Date.now() });
    return w;
  }
  sidWindowMemo.set(sid, { key, window: 0, at: Date.now() });
  return 0;
}

function ownStats(sid) {
  const hit = statsCache.get(sid);
  if (hit && Date.now() - hit.at < STATS_TTL) return hit.stats;
  const found = logIndex.find(sid);
  if (!found) return null;
  // 轮询只要尾部几十帧（最后的 usage/contextWindow 就在里面），别每次解 400 帧
  const stats = sessionStats(readTailEvents(found.path, { tailBytes: 512 * 1024, maxFrames: 80 }));
  statsCache.set(sid, { at: Date.now(), stats });
  return stats;
}

function ctxFromOwnStats(sid) {
  const s = ownStats(sid);
  if (!s) return null;
  const found = logIndex.find(sid);
  const window = resolveWindow(sid, s, found ? found.path : null);
  return {
    // window 未知时给 null 而不是 0：前端显示「--」+ tokens 数，比假「0%」诚实
    ctxRatio: window ? Math.min(1, s.ctxTokens / window) : null,
    ctxTokens: s.ctxTokens,
    window,
    steps: s.steps,
    model: s.model,
    provider: s.provider,
    source: "session-log",
  };
}

function importHandoffCard(sid, srcPath) {
  /* 把 handoff.py 产出的卡读进来，连同来源说明一起落到受审计的 cardDir */
  let text;
  try {
    text = readFileSync(srcPath, "utf8");
  } catch (e) {
    return { ok: false, error: "交接卡源文件读不到：" + String(e).slice(0, 120) };
  }
  const existed = cardMeta(sid).exists;
  const footer =
    "\n\n---\n<!-- context-manager：本卡由 handoff.py 生成后导入受审计副本，" +
    "源文件 " + srcPath + "。审核/修改请走 /card/edit，直接改源文件不留审计。 -->\n";
  const p = cardPathFor(sid);
  const ok = writeFileAtomic(p, text + footer);
  if (ok) {
    appendAudit(newAuditRecord(
      sid, p, existed ? "refreshed" : "created", "system",
      "handoff.py 生成交接卡，源 " + srcPath,
    ));
  }
  return { ok, path: p, srcPath };
}

function writeSkeletonCard(sid, ctxInfo, reason) {
  const existed = cardMeta(sid).exists;
  const content = genCard(sid, ctxInfo || {});
  const p = cardPathFor(sid);
  const ok = writeFileAtomic(p, content);
  if (ok) {
    appendAudit(newAuditRecord(
      sid, p, existed ? "refreshed" : "created", "system",
      "骨架交接卡（" + reason + "）",
    ));
  }
  return { ok, path: p };
}

function writeBuiltinCard(sid) {
  /* 内置引擎交接卡：读整份会话日志，由 handoff.js 做完整分析并渲染。
     这是本项目默认的真卡来源，不依赖 token-governance。 */
  const found = logIndex.find(sid);
  if (!found) return null;
  const events = readAllEvents(found.path);
  if (!events.length) return null;
  const stats = sessionStats(events);
  const w = resolveWindow(sid, stats, found.path);
  if (w) stats.window = w;
  const content = buildStandaloneCard(sid, events, stats);
  if (!content) return null;
  const existed = cardMeta(sid).exists;
  const p = cardPathFor(sid);
  const ok = writeFileAtomic(p, content);
  if (ok) {
    appendAudit(newAuditRecord(
      sid, p, existed ? "refreshed" : "created", "system",
      "内置引擎（handoff.js）解析完整会话日志生成交接卡",
    ));
  }
  return { ok, path: p, stats };
}

/* 保留旧函数名，内部走内置引擎，保证外部调用方与测试不受影响。 */
function writeStandaloneCard(sid) {
  return writeBuiltinCard(sid);
}

function ensureCard(sid) {
  /* 异步生成：spawn handoff.py，完成后导入受审计副本。返回当前状态供前端轮询。 */
  const cur = genState.get(sid);
  if (cur && cur.state === "running") return cur;
  if (cur && cur.state === "error" && Date.now() - (cur.at || 0) < 60000) return cur;

  const P = depPaths();
  const rec = { state: "running", at: Date.now(), srcPath: null, error: null };
  genState.set(sid, rec);

  if (!existsSync(P.handoff)) {
    const own = writeStandaloneCard(sid);
    if (own && own.ok) {
      rec.state = "ok";
      rec.srcPath = cardMeta(sid).path;
      rec.note = "未找到 handoff.py，已回落到内置 handoff.js";
      rec.at = Date.now();
      return rec;
    }
    rec.state = "error";
    rec.at = Date.now();
    rec.error = "未找到 handoff.py：" + P.handoff;
    return rec;
  }
  /* handoff.py 失败时回落到内置 handoff.js（有真实内容的卡），再不行才报错——
    * 否则「生成交接卡」在缺 zstandard/zstd 的机器上永远只弹错误。 */
  const fallback = (why) => {
    const own = writeStandaloneCard(sid);
    if (own && own.ok) {
      rec.state = "ok";
      rec.srcPath = cardMeta(sid).path;
      rec.note = "handoff.py 失败（" + String(why).slice(0, 120) + "），已回落到内置 handoff.js";
      rec.error = null;
    } else {
      rec.state = "error";
      rec.error = String(why).slice(0, 300);
    }
    rec.at = Date.now();
  };
  try {
    const child = spawnImpl(pyCmd(), handoffArgs(sid), { windowsHide: true, env: childEnv(P) });
    let out = "";
    child.stdout.on("data", (b) => {
      out += b.toString("utf8");
      if (out.length > 8000) out = out.slice(0, 8000);
    });
    child.stderr.on("data", (b) => {
      out += "\n[stderr] " + b.toString("utf8");
      if (out.length > 8000) out = out.slice(-8000);
    });
    child.on("error", (e) => {
      rec.state = "error";
      rec.at = Date.now();
      rec.error = String(e).slice(0, 200);
    });
    child.on("close", (code) => {
      const src = parseCardPathLine(out);
      if (code === 0 && src) {
        const r = importHandoffCard(sid, src);
        if (r.ok) {
          rec.state = "ok";
          rec.srcPath = src;
        } else {
          fallback(r.error);
        }
      } else {
        const why = out.match(/Error|错误|Traceback|sys.exit/) ? out.slice(0, 300) : "handoff.py 退出码 " + code + "：" + out.slice(0, 200);
        fallback(why);
      }
      rec.at = Date.now();
    });
  } catch (e) {
    rec.state = "error";
    rec.at = Date.now();
    rec.error = String(e).slice(0, 200);
  }
  return rec;
}

function cardStatus(sid) {
  const g = genState.get(sid);
  const mode = engineMode();
  return {
    generating: !!(g && g.state === "running"),
    genState: g ? g.state : "idle",
    genError: g && g.state === "error" ? g.error : null,
    genNote: g && g.note && Date.now() - (g.at || 0) < 10 * 60 * 1000 ? g.note : null,
    engine: mode,
    handoffReady: mode === "external" ? existsSync(depPaths().handoff) : true,
  };
}

/* ---------------- 上下文告警 ---------------- */

function checkCtx(ctxInfo) {
  const warn = C.ctxWarnRatio || 0.8;
  const critical = C.ctxCriticalRatio || 0.95;
  const ratio = ctxInfo.ctxRatio || 0;
  if (ratio >= critical) return "critical";
  if (ratio >= warn) return "warn";
  return "ok";
}

function emitCtxAlert(ctxInfo) {
  const level = checkCtx(ctxInfo);
  if (level === "ok") return null;
  return {
    level,
    message: level === "critical"
      ? `上下文占用已达 ${(ctxInfo.ctxRatio * 100).toFixed(1)}%，建议立即开新会话并交接。`
      : `上下文占用已达 ${(ctxInfo.ctxRatio * 100).toFixed(1)}%，建议考虑开新会话。`,
    ctxRatio: ctxInfo.ctxRatio,
    ctxTokens: ctxInfo.ctxTokens,
    window: ctxInfo.window,
    ts: new Date().toISOString(),
  };
}

/* ---------------- 路由与事件 ---------------- */

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

export function apply(ctx) {
  const log = (m) => {
    try { ctx.logger ? ctx.logger("[dsh-context-manager] " + m) : console.info("[dsh-context-manager] " + m); } catch { /* 日志不抛 */ }
  };

  const handler = (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const session = url.searchParams.get("session") || "default";

      if (url.pathname.endsWith("/ctx")) {
        // 上下文占用查询：前端轮询此接口，决定是否弹出告警按钮。
        // 唯一数据源是本插件自读会话日志（ctxFromOwnStats），不接受前端传入的
        // 外部指标，避免与别的插件窗口口径打架。
        let body = "";
        req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
        req.on("end", () => {
          try {
            JSON.parse(body || "{}"); // 仍校验请求体是合法 JSON（空体当 {}）
            const ctxInfo = ctxFromOwnStats(session) || {};
            lastCtx.set(session, ctxInfo);
            const alert = emitCtxAlert(ctxInfo);
            sendJson(res, 200, {
              ok: true,
              session,
              // window 未知时 ctxRatio 为 null：前端显示「--」而不是假「0%」
              ctxRatio: typeof ctxInfo.ctxRatio === "number" ? ctxInfo.ctxRatio : null,
              ctxTokens: ctxInfo.ctxTokens || 0,
              window: ctxInfo.window || 0,
              level: alert?.level || "ok",
              message: alert?.message || null,
              caps: {
                engine: cardStatus(session).engine,
                handoff: cardStatus(session).handoffReady ? "ready" : "missing",
              },
              source: ctxInfo.source || "none",
              model: ctxInfo.model || null,
              note: "ctxRatio 由插件自读会话日志计算（最后一条 assistant/message 的 input+cacheRead / request/context 的 contextWindow）",
            });
          } catch {
            sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
          }
        });
        return;
      }

      if (url.pathname.endsWith("/card")) {
        if (req.method === "POST") {
          // 生成/刷新交接卡：body { session }
          // 默认用内置 handoff.js 同步生成真卡；engine=external 且 handoff.py 在时
          // 才异步生成（前端轮询 GET /card 拿结果）；日志不可用时同步写骨架卡。
          let body = "";
          req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
          req.on("end", () => {
            try {
              const v = JSON.parse(body || "{}");
              const sid = v.session || session;
              const ctxInfo = ctxFromOwnStats(sid) || lastCtx.get(sid) || {};
              lastCtx.set(sid, ctxInfo);
              /* external 引擎且 handoff.py 就绪才走外部脚本；否则一律用内置 handoff.js。 */
              if (cardStatus(sid).engine === "external" && cardStatus(sid).handoffReady) {
                const rec = ensureCard(sid);
                sendJson(res, 200, { ok: true, sid, generating: rec.state === "running", state: rec.state, error: rec.error || null });
                return;
              }
              // 默认（内置引擎）：完整解析会话日志生成真卡；再不行才骨架卡（都走审计）
              const own = writeBuiltinCard(sid);
              if (own && own.ok) {
                const meta = cardMeta(sid);
                sendJson(res, 200, { ok: true, sid, path: meta.path, chars: meta.chars, exists: meta.exists, generating: false, engine: "builtin" });
                return;
              }
              const r = writeSkeletonCard(sid, ctxInfo, "会话日志不可用");
              const meta = cardMeta(sid);
              sendJson(res, 200, { ok: r.ok, sid, path: meta.path, chars: meta.chars, exists: meta.exists, generating: false, engine: "builtin" });
            } catch {
              sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
            }
          });
          return;
        }
        // GET：读取交接卡。?noaudit=1 只读不写 viewed 审计（前端轮询生成状态用）。
        const c = readCard(session);
        const st = cardStatus(session);
        if (!c.exists) {
          sendJson(res, 200, { ok: false, error: "未找到交接卡", session, ...st });
          return;
        }
        if (url.searchParams.get("noaudit") !== "1") {
          appendAudit(newAuditRecord(session, c.path, "viewed", "user", "前端读取交接卡"));
        }
        sendJson(res, 200, { ok: true, session, ...c, ...st });
        return;
      }

      if (url.pathname.endsWith("/card/edit")) {
        // 修改交接卡：body { session, content }
        let body = "";
        req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
        req.on("end", () => {
          try {
            const v = JSON.parse(body || "{}");
            const sid = v.session || session;
            const content = String(v.content || "");
            const ok = saveCard(sid, content, "user");
            const meta = cardMeta(sid);
            sendJson(res, 200, { ok, sid, path: meta.path, chars: meta.chars, mtime: meta.mtime });
          } catch {
            sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
          }
        });
        return;
      }

      if (url.pathname.endsWith("/audit")) {
        if (req.method === "POST") {
          // 验证审计链：body { session }
          let body = "";
          req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
          req.on("end", () => {
            try {
              const v = JSON.parse(body || "{}");
              const sid = v.session || session;
              sendJson(res, 200, verifyAuditChain(sid));
            } catch {
              sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
            }
          });
          return;
        }
        // GET：列出审计
        const list = loadAudit(session);
        const verify = verifyAuditChain(session);
        sendJson(res, 200, { ok: true, session, count: list.length, valid: verify.valid, breakAt: verify.breakAt, list });
        return;
      }

      if (url.pathname.endsWith("/session/new")) {
        // 跳转新会话的审计登记：body { session(旧), newSession(新,可选), cardPath?, userInput? }
        // 真正的「新建会话+预填」由前端 uiWorkspace.startSession 完成；
        // 前端在 sessions 快照里认出新 sid 后回调本接口补审计。
        // 不给 newSession 时只返回 prefill 文本，供手动粘贴的兜底路径。
        let body = "";
        req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
        req.on("end", () => {
          try {
            const v = JSON.parse(body || "{}");
            const sid = v.session || session;
            const child = String(v.newSession || "");
            const cardPath = String(v.cardPath || (cardMeta(sid).exists ? cardPathFor(sid) : ""));
            const userInput = String(v.userInput || "");
            if (child) {
              appendAudit(newAuditRecord(sid, cardPath, "session:new", "user",
                "跳转新会话 " + sid8(child) + "，交接卡 " + (cardPath || "无")));
              appendAudit(newAuditRecord(child, cardPath, "session:new", "system",
                "由会话 " + sid8(sid) + " 转接，交接卡 " + (cardPath || "无")));
            }
            sendJson(res, 200, {
              ok: true,
              session: sid,
              newSession: child || null,
              cardPath,
              userInput,
              prefill: cardPath ? (cardPath + (userInput ? "\n\n" + userInput : "")) : userInput,
              ts: new Date().toISOString(),
              note: child
                ? "已登记转接审计；新会话首条消息应为「接续上一个会话…先读交接卡：<path>」。"
                : "未提供 newSession：只返回预填文本，请手动粘贴到新会话输入框。",
            });
          } catch {
            sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
          }
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e).slice(0, 200) });
    }
  };

  try {
    ctx.webServer.register({ kind: "prefix", path: "/context-manager", handler }, "dsh-context-manager: 会话上下文管理 API");
    log("已注册 /context-manager/api/*");
  } catch (e) {
    log("路由注册失败：" + String(e));
  }

  // 会话事件监听：turn/end 时检查上下文占用，若超阈值可由前端轮询 /ctx 触发告警
  try {
    if (typeof ctx.on === "function") {
      ctx.on("session/event", (session, event) => {
        try {
          const data = (event && event.data) || {};
          if (data.reason && data.reason.kind === "completed") {
            // 轮末可在此处自动落一份交接卡（若宿主提供 ctxRatio）
            // 当前为桩：不自动生成，等前端调用 /card 主动生成
          }
        } catch { /* 事件处理失败不影响主流程 */ }
      });
      log("已监听 session/event");
    }
  } catch (e) {
    log("事件监听注册失败：" + String(e));
  }
}

export const forTest = {
  sha256,
  checkCtx,
  emitCtxAlert,
  genCard,
  cardPathFor,
  engineMode,
  verifyAuditChain,
  newAuditRecord,
  cfg,
  sid8,
  parseCardPathLine,
  handoffArgs,
  depPaths,
  effectiveWindow,
  setSpawnImpl(fn) { spawnImpl = typeof fn === "function" ? fn : nodeSpawn; },
};
