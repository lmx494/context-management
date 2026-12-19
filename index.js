/**
 * dsh-context-manager — 上下文管理宿主半边
 *
 * 功能：
 * 1. 上下文占用告警：ctxRatio 超过阈值时触发，前端可弹出「推荐开新会话」按钮。
 * 2. 交接卡生成：上下文大时生成一张可读的交接卡（md 文件），内容包含当前会话关键状态。
 * 3. 交接卡可修改：用户可在面板里修改卡片内容，修改后写回并留审计。
 * 4. 交接卡审计：每张卡片的创建/修改/查看都写入 SHA-256 哈希链审计日志，篡改任意一条都会断链。
 * 5. 会话跳转预填：修改完成后可点击跳转，把交接卡路径预填进新会话输入框（不自动发送）。
 *
 * 安全：只读会话日志；只写 _local 目录；所有异常 fail-open，不阻断会话。
 *
 * 章节：
 *   状态文件原子写        writeFileAtomic
 *   配置解析              cfg
 *   哈希链审计            newAuditRecord / appendAudit / verifyAuditChain
 *   交接卡                genCard / saveCard / readCard / cardPathFor
 *   真实交接卡(handoff.py) depPaths / pyCmd / handoffArgs / ensureCard / importHandoffCard
 *   上下文告警            checkCtx / emitCtxAlert
 *   HTTP 路由             apply() 内的 handler（含 /session/new 审计登记）
 */

import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join, dirname, basename, delimiter } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createLogIndex, readTailEvents, sessionStats, buildStandaloneCard, findLastRequestContext } from "./sessionlog.js";

export const inject = ["webServer"];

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
    handoff: "",
    config: "",
    python: "",
    memoryRoot: "",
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

/* ---------------- 真实交接卡（handoff.py，可选依赖） ----------------
 *
 * 复用 token-governance 的 scripts/handoff.py：它从 DSH 会话日志里解析出
 * 「做到哪 + 下一步 + 数字」的真卡。生成成功后**导入**到本插件的 cardDir，
 * 之后的查看/修改/跳转全部走我们自己的文件 + 哈希链审计——被交接的那份
 * 文件和被审计的是同一份，不存在「审的是 A、交的是 B」。
 *
 * 路径解析优先级：环境变量 > context-manager.json > _local/tg-account.json
 * 里记的 token-governance root（<root>/scripts/handoff.py、<root>/config.yaml）。
 * handoff.py 缺失时降级为骨架卡（genCard），功能不中断。 */

function depPaths() {
  const env = (k) => (process.env[k] || "").trim();
  let tgRoot = "";
  try {
    const tg = JSON.parse(readFileSync(join(STATE_DIR, "tg-account.json"), "utf8"));
    if (tg && typeof tg.root === "string" && tg.root.trim()) tgRoot = tg.root.trim().replace(/\\/g, "/");
  } catch {
    /* 没装 tg-account 或没配 root：走自己 context-manager.json 里的显式路径 */
  }
  const under = (p) => (tgRoot ? join(tgRoot, p) : "");
  return {
    root: tgRoot,
    handoff: env("CONTEXT_MANAGER_HANDOFF") || C.handoff || under("scripts/handoff.py"),
    config: env("CONTEXT_MANAGER_CONFIG") || C.config || under("config.yaml"),
    python: env("CONTEXT_MANAGER_PYTHON") || C.python || "",
    memoryRoot: env("CONTEXT_MANAGER_MEMORY_ROOT") || C.memoryRoot || "",
  };
}

/* handoff.py 的解压通道之一是 PATH 上的 zstd 命令；tg-account 的 zstd.exe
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

/* ---------------- 独立数据源（不装 tg-account 也能跑） ----------------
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
    rememberWindow(provider, model, stats.window);
    sidWindowMemo.set(sid, { key, window: stats.window, at: Date.now() });
    return stats.window;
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
    const rp = rc.provider || provider;
    const rm = rc.model || model;
    rememberWindow(rp, rm, rc.contextWindow);
    const rk = rp && rm ? rp + "/" + rm : key;
    sidWindowMemo.set(sid, { key: rk || key, window: rc.contextWindow, at: Date.now() });
    return rc.contextWindow;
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

function writeStandaloneCard(sid) {
  /* 独立模式交接卡：自己解析会话日志尾部生成，比骨架卡有内容。
     尾部窗口有限（约最近几轮），覆盖不到的部分在卡里明示。 */
  const found = logIndex.find(sid);
  if (!found) return null;
  const events = readTailEvents(found.path, { tailBytes: 4 * 1024 * 1024, maxFrames: 1200 });
  if (!events.length) return null;
  const stats = sessionStats(events);
  // 交接卡的百分比也吃 window 解析（尾部 4MB 大概率够不到稀疏的 request/context）
  const w = resolveWindow(sid, stats, found.path);
  if (w && !stats.window) stats.window = w;
  const existed = cardMeta(sid).exists;
  const content = buildStandaloneCard(sid, events, stats);
  const p = cardPathFor(sid);
  const ok = writeFileAtomic(p, content);
  if (ok) {
    appendAudit(newAuditRecord(
      sid, p, existed ? "refreshed" : "created", "system",
      "独立解析会话日志生成交接卡（无 handoff.py）",
    ));
  }
  return { ok, path: p, stats };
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
    rec.state = "error";
    rec.at = Date.now();
    rec.error = "未找到 handoff.py：" + P.handoff;
    return rec;
  }
  /* handoff.py 失败时降级到独立解析（有真实内容的卡），再不行才报错——
   * 否则「生成交接卡」在缺 zstandard/zstd 的机器上永远只弹错误。 */
  const fallback = (why) => {
    const own = writeStandaloneCard(sid);
    if (own && own.ok) {
      rec.state = "ok";
      rec.srcPath = cardMeta(sid).path;
      rec.note = "handoff.py 失败（" + String(why).slice(0, 120) + "），已降级为会话日志解析";
      rec.error = null;
    } else {
      rec.state = "error";
      rec.error = String(why).slice(0, 300);
    }
    rec.at = Date.now();
  };
  try {
    const child = spawn(pyCmd(), handoffArgs(sid), { windowsHide: true, env: childEnv(P) });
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
  return {
    generating: !!(g && g.state === "running"),
    genState: g ? g.state : "idle",
    genError: g && g.state === "error" ? g.error : null,
    genNote: g && g.note && Date.now() - (g.at || 0) < 10 * 60 * 1000 ? g.note : null,
    handoffReady: existsSync(depPaths().handoff),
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
        // 上下文占用查询：前端轮询此接口，决定是否弹出告警按钮
        // 注意：本插件不直接读取会话 token 用量；需前端结合 /tg-account/api/cost 的 ctxRatio 填充。
        // 这里演示：前端若传 ctxRatio，按配置阈值返回告警级别；否则返回占位结构。
        let body = "";
        req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
        req.on("end", () => {
          try {
            const v = JSON.parse(body || "{}");
            let ctxInfo = v.ctxInfo || {};
            // 前端没给（或没装 tg-account）→ 自己从会话日志算
            if (!(typeof ctxInfo.ctxRatio === "number" && ctxInfo.ctxRatio > 0)) {
              const own = ctxFromOwnStats(session);
              if (own) ctxInfo = Object.assign({}, ctxInfo, own);
            }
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
              caps: { handoff: cardStatus(session).handoffReady ? "ready" : "missing" },
              source: ctxInfo.source || (ctxInfo.ctxRatio > 0 ? "client" : "none"),
              model: ctxInfo.model || null,
              note: "ctxRatio 优先用前端传入（如 /tg-account/api/cost），否则插件自读会话日志",
            });
          } catch {
            sendJson(res, 400, { ok: false, error: "请求体不是合法的 JSON" });
          }
        });
        return;
      }

      if (url.pathname.endsWith("/card")) {
        if (req.method === "POST") {
          // 生成/刷新交接卡：body { session, ctxInfo? }
          // handoff.py 在时异步生成真卡（前端轮询 GET /card 拿结果）；缺失时同步写骨架卡。
          let body = "";
          req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
          req.on("end", () => {
            try {
              const v = JSON.parse(body || "{}");
              const sid = v.session || session;
              const ctxInfo = v.ctxInfo || lastCtx.get(sid) || {};
              lastCtx.set(sid, ctxInfo);
              if (cardStatus(sid).handoffReady) {
                const rec = ensureCard(sid);
                sendJson(res, 200, { ok: true, sid, generating: rec.state === "running", state: rec.state, error: rec.error || null });
                return;
              }
              // 降级链：先独立解析会话日志（有真实内容），再不行才骨架卡（都走审计）
              const own = writeStandaloneCard(sid);
              if (own && own.ok) {
                const meta = cardMeta(sid);
                sendJson(res, 200, { ok: true, sid, path: meta.path, chars: meta.chars, exists: meta.exists, generating: false, degraded: "session-log" });
                return;
              }
              const r = writeSkeletonCard(sid, ctxInfo, "会话日志不可用");
              const meta = cardMeta(sid);
              sendJson(res, 200, { ok: r.ok, sid, path: meta.path, chars: meta.chars, exists: meta.exists, generating: false, degraded: true });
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
        // 真正的「新建会话+预填」由前端 uiWorkspace.startSession 完成（同 tg-account）；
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
  verifyAuditChain,
  newAuditRecord,
  cfg,
  sid8,
  parseCardPathLine,
  handoffArgs,
  depPaths,
};
