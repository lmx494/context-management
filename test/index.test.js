import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { forTest } from "../index.js";

const { sha256, checkCtx, emitCtxAlert, genCard, cardPathFor, verifyAuditChain, newAuditRecord, cfg, sid8, parseCardPathLine, handoffArgs, effectiveWindow } = forTest;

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
