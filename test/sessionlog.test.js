import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { sidKey, sessionStats, buildStandaloneCard, findLastRequestContext } from "../sessionlog.js";

const fakeEvents = [
  { type: "turn/start", seq: 1, data: { turn: 2 } },
  { type: "step/end", seq: 2, data: { turn: 2, step: 5 } },
  { type: "user/message", seq: 3, data: { content: [{ type: "text", text: "帮我修一下 collect.py 的告警逻辑" }] } },
  {
    type: "assistant/message", seq: 4,
    data: {
      turn: 2, step: 5,
      usage: { inputTokens: 1000, cacheReadTokens: 80000, outputTokens: 500 },
      message: { role: "assistant", content: [{ type: "text", text: "已定位问题，在 collect.py:81 修改 streak 清零逻辑。" }] },
    },
  },
  { type: "tool/call", seq: 5, data: { name: "edit", arguments: "{\"file_path\":\"C:\\\\test\\\\collect.py\"}" } },
  { type: "request/context", seq: 6, data: { contextWindow: 1000000 } },
  { type: "request/header", seq: 7, data: { header: { config: { provider: "x", model: "deepseek-flash" } } } },
];

describe("sidKey", () => {
  it("normalizes session- prefix and case", () => {
    assert.equal(sidKey("session-ABCDef12"), "abcdef12");
    assert.equal(sidKey("ABCDef12"), "abcdef12");
  });
});

describe("sessionStats", () => {
  it("extracts ctxTokens = input + cacheRead, window, model, last texts", () => {
    const s = sessionStats(fakeEvents);
    assert.equal(s.ctxTokens, 81000);
    assert.equal(s.window, 1000000);
    assert.equal(s.model, "deepseek-flash");
    assert.equal(s.turns, 2);
    assert.equal(s.steps, 5);
    assert.ok(s.lastUser.includes("collect.py"));
    assert.ok(s.lastAssistant.includes("streak"));
  });

  it("empty events give zeros", () => {
    const s = sessionStats([]);
    assert.equal(s.ctxTokens, 0);
    assert.equal(s.window, 0);
  });
});

describe("buildStandaloneCard", () => {
  it("produces markdown with requests, reply, files", () => {
    const stats = sessionStats(fakeEvents);
    const md = buildStandaloneCard("session-abcdef12", fakeEvents, stats);
    assert.ok(md.includes("交接卡 —— 会话 abcdef12"));
    assert.ok(md.includes("8.1%")); // 81000/1000000
    assert.ok(md.includes("collect.py"));
    assert.ok(md.includes("C:\\\\test\\\\collect.py") || md.includes("collect.py"));
  });
});

/* 把事件逐帧 zstd 压缩拼接成 session.v4.jsonl.zstd 形态的文件 */
function writeFakeLog(events) {
  const dir = mkdtempSync(join(tmpdir(), "ctxlog-"));
  const p = join(dir, "session.v4.jsonl.zstd");
  const parts = events.map((ev) => zstdCompressSync(JSON.stringify(ev) + "\n"));
  writeFileSync(p, Buffer.concat(parts));
  return p;
}

describe("findLastRequestContext", () => {
  it("finds the latest request/context behind many unrelated frames", () => {
    const filler = Array.from({ length: 50 }, (_, i) => ({
      type: "tool/result", seq: 100 + i, data: { ok: true } }));
    const events = [
      { type: "request/context", seq: 1, data: { provider: "loomy", model: "m1", contextWindow: 1000000 } },
      ...filler,
      { type: "request/context", seq: 200, data: { provider: "loomy", model: "m2", contextWindow: 200000 } },
      ...filler.map((f, i) => ({ ...f, seq: 300 + i })),
    ];
    const rc = findLastRequestContext(writeFakeLog(events));
    assert.equal(rc.contextWindow, 200000);
    assert.equal(rc.model, "m2");
    assert.equal(rc.seq, 200);
  });

  it("returns null when no request/context exists", () => {
    const p = writeFakeLog([{ type: "turn/start", seq: 1, data: { turn: 1 } }]);
    assert.equal(findLastRequestContext(p), null);
  });
});
