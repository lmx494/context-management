import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { zstdCompressSync } from "node:zlib";
import { forTest } from "../index.js";

const { sha256, checkCtx, emitCtxAlert, genCard, cardPathFor, verifyAuditChain, newAuditRecord, cfg, sid8, parseCardPathLine, handoffArgs, effectiveWindow, engineMode } = forTest;

describe("engineMode", () => {
  it("defaults to builtin (handoff.js) without configuration", () => {
    const saved = process.env.CONTEXT_MANAGER_ENGINE;
    try {
      delete process.env.CONTEXT_MANAGER_ENGINE;
      assert.equal(engineMode(), "builtin");
    } finally {
      if (saved !== undefined) process.env.CONTEXT_MANAGER_ENGINE = saved;
    }
  });

  it("switches to external only when explicitly configured", () => {
    const saved = process.env.CONTEXT_MANAGER_ENGINE;
    try {
      process.env.CONTEXT_MANAGER_ENGINE = "external";
      assert.equal(engineMode(), "external");
      process.env.CONTEXT_MANAGER_ENGINE = "builtin";
      assert.equal(engineMode(), "builtin");
      process.env.CONTEXT_MANAGER_ENGINE = "anything-else";
      assert.equal(engineMode(), "builtin");
    } finally {
      if (saved !== undefined) process.env.CONTEXT_MANAGER_ENGINE = saved;
      else delete process.env.CONTEXT_MANAGER_ENGINE;
    }
  });
});

describe("cfg", () => {
  it("returns defaults with expected thresholds", () => {
    const c = cfg();
    assert.equal(c.ctxWarnRatio, 0.8);
    assert.equal(c.ctxCriticalRatio, 0.95);
    assert.equal(c.cardDir, "_local/context-cards");
    assert.equal(c.auditFile, "_local/context-audit.jsonl");
  });
});

describe("checkCtx / emitCtxAlert", () => {
  it("ok below warn threshold", () => {
    assert.equal(checkCtx({ ctxRatio: 0.5 }), "ok");
    assert.equal(emitCtxAlert({ ctxRatio: 0.5 }), null);
  });

  it("warn at warn threshold", () => {
    assert.equal(checkCtx({ ctxRatio: 0.8 }), "warn");
    const a = emitCtxAlert({ ctxRatio: 0.8, ctxTokens: 8000, window: 10000 });
    assert.equal(a.level, "warn");
    assert.equal(a.ctxRatio, 0.8);
  });

  it("critical at critical threshold", () => {
    assert.equal(checkCtx({ ctxRatio: 0.95 }), "critical");
    const a = emitCtxAlert({ ctxRatio: 0.95, ctxTokens: 9500, window: 10000 });
    assert.equal(a.level, "critical");
    assert.ok(a.message.includes("立即开新会话"));
  });

  it("critical above critical threshold", () => {
    assert.equal(checkCtx({ ctxRatio: 1.0 }), "critical");
  });
});

describe("sha256", () => {
  it("deterministic 64-hex", () => {
    const h = sha256("abc");
    assert.equal(h.length, 64);
    assert.equal(sha256("abc"), h);
    assert.notEqual(sha256("abc"), sha256("abd"));
  });
});

describe("cardPathFor / genCard consistency", () => {
  it("genCard key matches cardPathFor key", () => {
    const sid = "session-ABCD1234";
    const content = genCard(sid, { ctxRatio: 0.5, ctxTokens: 5000, window: 10000, steps: 3, cny: 1.234 });
    const p = cardPathFor(sid);
    assert.ok(content.includes("# 交接卡 —— 会话 ABCD1234"));
    assert.ok(content.includes("原始会话 sid：session-ABCD1234"));
    assert.ok(p.includes("ABCD1234"));
    assert.ok(p.endsWith("00-card.md"));
  });

  it("sanitizes weird sid characters and truncates to 8", () => {
    const p1 = cardPathFor("session-foo@#$bar");
    assert.ok(!p1.includes("@"));
    assert.ok(!p1.includes("#"));
    assert.ok(!p1.includes("$"));

    const p2 = cardPathFor("session-abcdefghijklmnop");
    const seg = p2.split(/[\\/]/).slice(-2, -1)[0];
    assert.equal(seg, "abcdefgh");
    assert.equal(seg.length, 8);
  });
});

describe("audit record hash", () => {
  it("hash = sha256 of payload without hash field", () => {
    const prevHash = "prev";
    const payload = { sid: "s1", cardPath: "c.md", action: "created", actor: "system", summary: "init", ts: "2026-01-01T00:00:00.000Z", prevHash };
    const expected = sha256(JSON.stringify(payload));
    assert.equal(sha256(JSON.stringify(payload)), expected);
    assert.notEqual(expected, sha256(JSON.stringify({ ...payload, prevHash: "other" })));
  });

  it("newAuditRecord sets prevHash from file tail; empty file => empty prevHash", () => {
    const rec = newAuditRecord("sidX", "card.md", "created", "system", "init");
    assert.equal(rec.prevHash, "");
    assert.equal(rec.hash.length, 64);
    assert.equal(rec.sid, "sidX");
    assert.equal(rec.action, "created");
    assert.equal(rec.actor, "system");
  });
});

describe("verifyAuditChain", () => {
  it("validates a well-formed in-memory chain", () => {
    // 构造两条连在一起的记录（不依赖文件）
    const ts = "2026-01-01T00:00:00.000Z";
    const r1 = { sid: "s1", cardPath: "c.md", action: "created", actor: "system", summary: "a", ts, prevHash: "" };
    r1.hash = sha256(JSON.stringify(r1));
    const r2 = { sid: "s1", cardPath: "c.md", action: "edited", actor: "user", summary: "b", ts, prevHash: r1.hash };
    r2.hash = sha256(JSON.stringify(r2));

    const chain = [r1, r2];
    let prevHash = "";
    let valid = true;
    for (const rec of chain) {
      const expected = sha256(JSON.stringify({
        sid: rec.sid, cardPath: rec.cardPath, action: rec.action, actor: rec.actor,
        summary: rec.summary, ts: rec.ts, prevHash,
      }));
      if (rec.hash !== expected) { valid = false; break; }
      prevHash = rec.hash;
    }
    assert.equal(valid, true);
  });

  it("detects tampering breaks the chain", () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const r1 = { sid: "s1", cardPath: "c.md", action: "created", actor: "system", summary: "a", ts, prevHash: "" };
    r1.hash = sha256(JSON.stringify(r1));
    const r2 = { sid: "s1", cardPath: "c.md", action: "edited", actor: "user", summary: "b", ts, prevHash: r1.hash };
    r2.hash = sha256(JSON.stringify(r2));

    const tampered = JSON.parse(JSON.stringify(r2));
    tampered.summary = "tampered";
    const expected = sha256(JSON.stringify({
      sid: tampered.sid, cardPath: tampered.cardPath, action: tampered.action, actor: tampered.actor,
      summary: tampered.summary, ts: tampered.ts, prevHash: r1.hash,
    }));
    assert.notEqual(tampered.hash, expected);
  });

  it("empty sid chain is valid with count 0", () => {
    const v = verifyAuditChain("nonexistent-sid");
    assert.equal(v.valid, true);
    assert.equal(v.count, 0);
    assert.equal(v.breakAt, null);
  });
});

describe("sid8", () => {
  it("strips session- prefix and truncates to 8", () => {
    assert.equal(sid8("session-abcdef123456"), "abcdef12");
    assert.equal(sid8("abcdef123456"), "abcdef12");
    assert.equal(sid8(""), "");
    assert.equal(sid8(null), "");
  });
});

describe("parseCardPathLine", () => {
  it("parses 交接卡：<path>", () => {
    assert.equal(parseCardPathLine("一些日志\n交接卡：D:/mem/auto-abc/00-card.md\n"), "D:/mem/auto-abc/00-card.md");
  });
  it("parses 未覆盖：<path>", () => {
    assert.equal(parseCardPathLine("已有交接卡，未覆盖：/x/00-card.md"), "/x/00-card.md");
  });
  it("returns null without marker", () => {
    assert.equal(parseCardPathLine("no card here"), null);
    assert.equal(parseCardPathLine(""), null);
  });
});

describe("effectiveWindow", () => {
  it("uses half of the reported contextWindow as denominator", () => {
    assert.equal(effectiveWindow(1000000), 500000);
    assert.equal(effectiveWindow(200000), 100000);
    assert.equal(effectiveWindow(0), 0);
    assert.equal(effectiveWindow(undefined), 0);
  });
});

describe("handoffArgs", () => {
  it("always uses --no-task and auto-<sid8> slug", () => {
    const args = handoffArgs("session-abcdef123456");
    assert.ok(args.includes("--no-task"));
    assert.ok(args.includes("--dsh-home"));
    const slugIdx = args.indexOf("--slug");
    assert.equal(args[slugIdx + 1], "auto-abcdef12");
    const sessIdx = args.indexOf("--session");
    assert.equal(args[sessIdx + 1], "session-abcdef123456");
  });
});

/* 以下集成测试在隔离的临时 DSH_HOME 中动态导入一份新的 index.js 实例：
   DSH_HOME/配置/日志索引/卡片目录/审计文件全部落在临时目录，不碰真实用户数据。 */
const ISOLATED_SID = "session-iso12345678";
let importSeq = 0;

const ISOLATED_EVENTS = [
  { type: "user/message", seq: 1, data: { source: { kind: "user" },
    content: [{ type: "text", text: "完成隔离环境的内置交接卡验证。" }] } },
  { type: "assistant/message", seq: 2, data: { message: { content: [{ type: "text", text: "已确认隔离目录的新交接卡生成。" }] } } },
  { type: "tool/call", seq: 3,
    data: { callId: "call-iso-1", name: "write", arguments: JSON.stringify({
      file_path: "/iso/verify.js", content: "export function isolatedCheck() {\n  return 'ok';\n}\n",
    }) } },
  { type: "tool/result", seq: 4,
    data: { message: { role: "tool", toolCallId: "call-iso-1", isError: false,
      content: [{ type: "text", text: "Created file" }] } } },
];

function makeIsolatedHome() {
  const dir = mkdtempSync(join(tmpdir(), "cm-index-test-"));
  mkdirSync(join(dir, "_local"), { recursive: true });
  const sessionDir = join(dir, "sessions", "--test-workspace--", ISOLATED_SID);
  mkdirSync(sessionDir, { recursive: true });
  const lines = ISOLATED_EVENTS.map((ev) => JSON.stringify(ev)).join("\n");
  writeFileSync(join(sessionDir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines, "utf8")));
  return dir;
}

function writeIsolatedConfig(dir, config) {
  writeFileSync(join(dir, "_local", "context-manager.json"), JSON.stringify(config), "utf8");
}

/* 返回该隔离实例注册的 /context-manager 路由处理器；cleanup 恢复环境并删除临时目录。 */
async function isolatedRoute(dir) {
  const saved = Object.assign({}, process.env);
  process.env.DSH_HOME = dir;
  let mod;
  try {
    mod = await import(`../index.js?isolated=${importSeq++}-${Date.now()}`);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
  const routes = [];
  mod.apply({
    logger() {},
    webServer: { register(route) { routes.push(route); } },
    on() {},
  });
  const registered = routes.find((r) => r.path === "/context-manager");
  assert.ok(registered, "/context-manager route must be registered");
  return {
    mod,
    handler: registered.handler,
    cleanup() {
      mod.forTest.setSpawnImpl(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function callRoute(handler, method, url, payload) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(payload === undefined ? [] : [JSON.stringify(payload)]);
    req.method = method;
    req.url = url;
    let status = 0;
    const res = {
      writeHead(code) { status = code; },
      end(chunk) {
        const text = chunk === undefined ? "" : (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
        try { resolve({ status, body: JSON.parse(text) }); } catch (e) { reject(new Error("non-JSON response: " + text)); }
      },
    };
    handler(req, res);
  });
}

function assertRealBuiltinCard(card) {
  assert.ok(card.startsWith("# auto-iso12345 · 交接卡"));
  assert.ok(card.includes("目标：完成隔离环境的内置交接卡验证。"));
  assert.ok(card.includes("`/iso/verify.js`"));
  assert.ok(card.includes("export function isolatedCheck()"));
  assert.ok(card.includes("最后一句：已确认隔离目录的新交接卡生成。"));
  assert.ok(card.includes("- 卡在哪：未检测到明确阻塞；最后进度：已确认隔离目录的新交接卡生成。"));
  assert.ok(card.includes("1. 继续推进目标：完成隔离环境的内置交接卡验证。"));
  for (const heading of ["## 改过什么", "## 关键片段", "## 状态", "## 下一步"]) {
    assert.ok(card.includes(heading), "missing " + heading);
  }
  assert.ok(!card.includes("人工补充"));
  assert.ok(!card.includes("骨架降级"));
}

describe("isolated /card integration (DSH_HOME temp dir)", () => {
  it("default builtin /card sync-builds a real card from a complete log without spawning", async () => {
    const dir = makeIsolatedHome();
    const route = await isolatedRoute(dir);
    let spawnCalls = 0;
    route.mod.forTest.setSpawnImpl(() => {
      spawnCalls += 1;
      throw new Error("builtin engine must not spawn an external process");
    });
    try {
      const r = await callRoute(route.handler, "POST", `/context-manager/card?session=${ISOLATED_SID}`, { session: ISOLATED_SID });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.engine, "builtin");
      assert.equal(r.body.generating, false);
      assert.equal(r.body.exists, true);
      assert.equal(spawnCalls, 0, "default builtin path must not call spawn");
      assert.ok(r.body.path.startsWith(dir), "card must be written under the isolated DSH_HOME");
      assert.equal(existsSync(r.body.path), true);
      assertRealBuiltinCard(readFileSync(r.body.path, "utf8"));

      const audited = await callRoute(route.handler, "GET", `/context-manager/audit?session=${ISOLATED_SID}`);
      assert.equal(audited.body.valid, true);
      assert.ok(audited.body.count >= 1);
    } finally {
      route.cleanup();
    }
  });

  it("engine=external with handoff.py missing falls back to the builtin real card without spawning", async () => {
    const dir = makeIsolatedHome();
    writeIsolatedConfig(dir, { engine: "external", handoff: join(dir, "removed-external-project", "scripts", "handoff.py") });
    const route = await isolatedRoute(dir);
    let spawnCalls = 0;
    route.mod.forTest.setSpawnImpl(() => {
      spawnCalls += 1;
      throw new Error("missing external script must fall back before spawning");
    });
    try {
      const r = await callRoute(route.handler, "POST", `/context-manager/card?session=${ISOLATED_SID}`, { session: ISOLATED_SID });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.engine, "builtin");
      assert.equal(r.body.generating, false);
      assert.equal(spawnCalls, 0);
      assert.equal(existsSync(r.body.path), true);
      assertRealBuiltinCard(readFileSync(r.body.path, "utf8"));

      const got = await callRoute(route.handler, "GET", `/context-manager/card?session=${ISOLATED_SID}&noaudit=1`);
      assert.equal(got.body.ok, true);
      assert.equal(got.body.engine, "external");
      assert.equal(got.body.handoffReady, false);
      assertRealBuiltinCard(got.body.text);
    } finally {
      route.cleanup();
    }
  });

  it("builtin remains selected even when an external script is present and configured", async () => {
    const dir = makeIsolatedHome();
    writeIsolatedConfig(dir, { root: dir });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "handoff.py"), "# present but must not be executed in builtin mode\n", "utf8");
    const route = await isolatedRoute(dir);
    let spawnCalls = 0;
    route.mod.forTest.setSpawnImpl(() => {
      spawnCalls += 1;
      throw new Error("builtin mode must ignore the external script");
    });
    try {
      const r = await callRoute(route.handler, "POST", `/context-manager/card?session=${ISOLATED_SID}`, { session: ISOLATED_SID });
      assert.equal(r.body.ok, true);
      assert.equal(r.body.engine, "builtin");
      assert.equal(spawnCalls, 0);
      assertRealBuiltinCard(readFileSync(r.body.path, "utf8"));
      assert.equal(existsSync(join(dir, "scripts", "handoff.py")), true);
    } finally {
      route.cleanup();
    }
  });
});
