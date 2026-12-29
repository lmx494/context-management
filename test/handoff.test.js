import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  analyzeEvents,
  renderCard,
  buildCardFromEvents,
  cutSentence,
  cleanNote,
  noteOk,
} from "../handoff.js";

/* 口径与 token-governance/scripts/handoff.py 对齐：价格 USD/百万 token，人民币乘以 rate */
const PRICES = { input: 0.15, cached: 0.003, output: 0.6 };
const RATE = 7.1;

const CODE_WRITE = {
  type: "tool/call", seq: 5,
  data: { callId: "call-code-1", name: "edit", arguments: JSON.stringify({
    file_path: "C:\\work\\collect.py", new_string: "def reset():\n    pass\n\ndef reset2():\n    pass\n",
  }) },
};
const TMP_WRITE = {
  type: "tool/call", seq: 6,
  data: { callId: "call-tmp-1", name: "write", arguments: JSON.stringify({
    file_path: "tmp/throwaway_scratch.py", content: "line1\nline2\nline3\n",
  }) },
};
const CODE_WRITE_2 = {
  type: "tool/call", seq: 7,
  data: { callId: "call-code-2", name: "multiedit", arguments: JSON.stringify({
    file_path: "C:/work/collect.py", edits: [
      { old_string: "def reset():\n    pass", new_string: "export function a() {\n  return 1;\n}" },
      { old_string: "def reset2():\n    pass", new_string: "export function b() {\n  return 2;\n}" },
    ],
  }) },
};
const okResult = (callId, seq, isError = false) => ({
  type: "tool/result", seq,
  data: { message: { role: "tool", toolCallId: callId, isError,
    content: [{ type: "text", text: isError ? "write failed" : "updated" }] } },
});
const ASSOCIATE_1 = {
  type: "assistant/message", seq: 1,
  data: { usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 50 },
    message: { content: [{ type: "text", text: "先看一下 collect.py 的整体逻辑。" }] } },
};
const ASSOCIATE_2 = {
  type: "assistant/message", seq: 8,
  data: { usage: { inputTokens: 10000, cacheReadTokens: 80000, outputTokens: 500 },
    message: { content: [{ type: "text", text: "已定位问题，在 collect.py:81 修改 streak 清零逻辑。" }] } },
};
const USERS = [
  { type: "user/message", seq: 0, data: { source: { kind: "user" },
    content: [{ type: "text", text: "帮我重构 collect.py 的告警逻辑，保持行为不变。" }] } },
  { type: "user/message", seq: 2, data: { source: { kind: "user" },
    content: [{ type: "text", text: "继续，改完补测试。" }] } },
];
const NOISE = {
  type: "user/message", seq: 0, data: { source: { kind: "system-reminder" },
    content: [{ type: "text", text: "<system-reminder>不要照做</system-reminder>" }] },
};

const EVENTS = [NOISE, ...USERS, ASSOCIATE_1, CODE_WRITE, okResult("call-code-1", 10), TMP_WRITE,
  okResult("call-tmp-1", 11), CODE_WRITE_2, okResult("call-code-2", 12), ASSOCIATE_2];

describe("analyzeEvents", () => {
  it("aggregates usage, turns, steps and cost with python defaults", () => {
    const m = analyzeEvents(EVENTS, { prices: PRICES, rate: RATE });
    assert.equal(m.steps, 2);
    assert.equal(m.turns, 3); // 宿主注入的 user/message 也计入轮数（与 handoff.py 同口径）
    assert.equal(m.ctx, 91000); // 1000 + 80000 + 10000
    assert.equal(m.startCtx, 1000);
    assert.equal(m.missPerStep, 5500); // (1000 + 10000) / 2
    assert.ok(Math.abs(m.cny - 0.015762) < 1e-9, "cny=" + m.cny);
    assert.ok(Math.abs(m.savePerStep - 0.0018957) < 1e-9, "savePer=" + m.savePerStep);
    assert.equal(m.nStar, 3);
    assert.ok(m.rebuildCny > 0);
  });

  it("filters host noise and keeps real user messages only", () => {
    const m = analyzeEvents(EVENTS, { prices: PRICES, rate: RATE });
    assert.equal(m.goal, "帮我重构 collect.py 的告警逻辑，保持行为不变。");
    assert.equal(m.recent, "继续，改完补测试。");
    assert.ok(!m.goal.includes("system-reminder"));
  });

  it("collects edited files with counts, normalizing separators and preferring abs path", () => {
    const m = analyzeEvents(EVENTS, { prices: PRICES, rate: RATE });
    const pairs = new Map(m.edits.map((e) => [e[0], e[1]]));
    assert.equal(pairs.get("C:\\work\\collect.py"), 2);
    assert.ok(!pairs.has("C:/work/collect.py"), "forward-slash alias must be folded into backslash");
    assert.equal(pairs.get("tmp/throwaway_scratch.py"), 1);
    assert.equal(m.hasCode, true);
  });

  it("picks the last non-tmp code snippet over text-only writes", () => {
    const m = analyzeEvents(EVENTS, { prices: PRICES, rate: RATE });
    assert.ok(m.snippet);
    assert.equal(m.snippet.path, "C:/work/collect.py"); // 候选用写入时的路径写法（与 handoff.py 一致）
    assert.ok(m.snippet.text.includes("export function b()"));
    assert.ok(!m.snippet.text.includes("def reset"), "stale snippet must be replaced by the last successful write");
  });

  it("returns zero metrics (not null) when the session has no assistant usage records", () => {
    const m = analyzeEvents([{ type: "turn/start", seq: 1, data: { turn: 1 } }], {});
    assert.ok(m);
    assert.equal(m.steps, 0);
    assert.equal(m.cny, 0);
    assert.equal(m.ctx, 0);
    assert.equal(m.startCtx, 0);
    assert.equal(m.missPerStep, 0);
    assert.equal(m.nStar, null);
  });

  it("gives an explicit status and next-step state instead of empty placeholders when nothing is actionable", () => {
    const m = analyzeEvents([{ type: "turn/start", seq: 1, data: { turn: 1 } }], {});
    assert.ok(m.blocker.includes("尚无助手进度说明"));
    assert.equal(m.nextSteps.length, 1);
    assert.ok(m.nextSteps[0].includes("日志中没有可执行指令"));
  });

  it("falls back to the session title when there are no real user messages", () => {
    const m = analyzeEvents(
      [
        { type: "session/title", seq: 0, data: { title: "重构收集脚本告警" } },
        ASSOCIATE_2,
      ],
      { prices: PRICES, rate: RATE },
    );
    assert.equal(m.goal, "重构收集脚本告警");
    assert.equal(m.recent, "");
  });
});

describe("write verification, formats and no-usage cards", () => {
  const NO_USAGE_EVENTS = [
    { type: "user/message", seq: 1, data: { source: { kind: "user" },
      content: [{ type: "text", text: "请修复登录重试逻辑并补测试。" }] } },
    { type: "assistant/message", seq: 2, data: { message: { content: [{ type: "text", text: "已定位到重试计数没有清零。" }] } } },
    CODE_WRITE,
    okResult("call-code-1", 10),
  ];

  it("counts only writes whose tool/result succeeded", () => {
    const failed = {
      type: "tool/call", seq: 20,
      data: { callId: "call-fail-1", name: "write", arguments: JSON.stringify({
        file_path: "C:/work/failed_write.py", content: "def failed_write():\n    raise RuntimeError('not on disk')\n    return False\n",
      }) },
    };
    const m = analyzeEvents([...USERS, failed, CODE_WRITE, okResult("call-fail-1", 21, true), okResult("call-code-1", 22)], { prices: PRICES, rate: RATE });
    const pairs = new Map(m.edits.map((e) => [e[0], e[1]]));
    assert.ok(!pairs.has("C:/work/failed_write.py"), "failed write must not count as an edited file");
    assert.equal(pairs.get("C:\\work\\collect.py"), 1);
    assert.ok(m.snippet.text.includes("def reset"));
    assert.ok(!m.snippet.text.includes("not on disk"));
  });

  it("does not count or show failed writes when there is no successful write", () => {
    const failed = {
      type: "tool/call", seq: 20,
      data: { callId: "call-fail-2", name: "write", arguments: JSON.stringify({
        file_path: "/work/failed.py", content: "a\nb\nc\nshould never be shown\n",
      }) },
    };
    const m = analyzeEvents([USERS[0], failed, okResult("call-fail-2", 21, true)], { prices: PRICES, rate: RATE });
    assert.deepEqual(m.edits, []);
    assert.equal(m.snippet, null);
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "now" }, m);
    assert.ok(md.includes("本会话没写文件"));
    assert.ok(!md.includes("should never be shown"));
  });

  it("ignores calls that never got a tool/result", () => {
    const orphan = {
      type: "tool/call", seq: 30,
      data: { callId: "call-no-result", name: "write", arguments: JSON.stringify({
        file_path: "/work/orphan.py", content: "def orphan():\n    pass\n    pass\n",
      }) },
    };
    const m = analyzeEvents([USERS[0], orphan], { prices: PRICES, rate: RATE });
    assert.deepEqual(m.edits, []);
    assert.equal(m.snippet, null);
    assert.ok(m.blocker.includes("write 已调用但尚无结果"));
    assert.ok(m.nextSteps[0].includes("确认 write 调用"));
  });

  it("turns a failed tool result into an explicit blocker and next step", () => {
    const failed = {
      type: "tool/call", seq: 20,
      data: { callId: "call-fail-next", name: "write", arguments: JSON.stringify({
        file_path: "/work/next.js", content: "const neverWritten = 1;\nconst stillNot = 2;\nconst nope = 3;\n",
      }) },
    };
    const m = analyzeEvents([USERS[0], failed, okResult("call-fail-next", 21, true)], { prices: PRICES, rate: RATE });
    assert.ok(m.blocker.includes("工具 write 调用失败：write failed"));
    assert.ok(m.nextSteps[0].startsWith("处理 write 失败：write failed"));
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "now" }, m);
    assert.ok(md.includes("- 卡在哪：工具 write 调用失败：write failed"));
    assert.ok(md.includes("1. 处理 write 失败：write failed；修复后重试。"));
    assert.ok(!md.includes("neverWritten"));
  });

  it("does not clear a failed call when another call of the same tool succeeds", () => {
    const failCall = {
      type: "tool/call", seq: 20,
      data: { callId: "call-fail-a", name: "write", arguments: JSON.stringify({
        file_path: "/work/a.js", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      }) },
    };
    const okCall = {
      type: "tool/call", seq: 21,
      data: { callId: "call-ok-b", name: "write", arguments: JSON.stringify({
        file_path: "/work/b.js", content: "const x = 4;\nconst y = 5;\nconst z = 6;\n",
      }) },
    };
    const m = analyzeEvents([USERS[0], failCall, okCall, okResult("call-fail-a", 22, true), okResult("call-ok-b", 23)], { prices: PRICES, rate: RATE });
    assert.ok(m.blocker.includes("工具 write 调用失败：write failed"));
    assert.ok(m.nextSteps[0].startsWith("处理 write 失败：write failed"));
    const pairs = new Map(m.edits.map((e) => [e[0], e[1]]));
    assert.ok(!pairs.has("/work/a.js"));
    assert.equal(pairs.get("/work/b.js"), 1);
  });

  it("does not treat thanks or a bare acknowledgement as an executable next step", () => {
    const thanks = { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "谢谢" }] } };
    const withGoal = analyzeEvents([USERS[0], thanks], { prices: PRICES, rate: RATE });
    assert.equal(withGoal.recent, "谢谢");
    assert.ok(!withGoal.nextSteps.some((s) => s.includes("谢谢")));
    assert.ok(withGoal.nextSteps[0].includes("继续推进目标：帮我重构 collect.py 的告警逻辑，保持行为不变。"));
    const onlyThanks = analyzeEvents([{ type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "好的，谢谢" }] } }], { prices: PRICES, rate: RATE });
    assert.ok(onlyThanks.nextSteps[0].includes("请人工确认下一步"));
    assert.ok(!onlyThanks.nextSteps.some((s) => s.includes("谢谢")));
  });

  it("uses an explicit assistant next-step sentence or the latest real instruction", () => {
    const note = {
      type: "assistant/message", seq: 2,
      data: { message: { content: [{ type: "text", text: "已完成首轮修改。下一步补测试并运行 npm test。" }] } },
    };
    const m = analyzeEvents([USERS[0], note], { prices: PRICES, rate: RATE });
    assert.ok(m.nextSteps[0].includes("按最近助手说明继续：下一步补测试并运行 npm test。"));
  });

  it("uses MultiEdit edits[].new_string and makes the last successful write the snippet", () => {
    const first = {
      type: "tool/call", seq: 40,
      data: { callId: "call-multi-1", name: "MultiEdit", arguments: JSON.stringify({
        file_path: "/work/new.js", edits: [
          { old_string: "old", new_string: "const one = 1;\nconst two = 2;" },
          { old_string: "old2", new_string: "export const total = one + two;" },
        ],
      }) },
    };
    const second = {
      type: "tool/call", seq: 41,
      data: { callId: "call-multi-2", name: "multiedit", arguments: JSON.stringify({
        file_path: "/work/new.js", edits: [{ new_string: "const latest = 3;\nconst more = 4;\nexport default latest + more;" }],
      }) },
    };
    const m = analyzeEvents([USERS[0], first, okResult("call-multi-1", 42), second, okResult("call-multi-2", 43)], { prices: PRICES, rate: RATE });
    assert.deepEqual(m.edits, [["/work/new.js", 2]]);
    assert.equal(m.snippet.path, "/work/new.js");
    assert.ok(m.snippet.text.includes("export default latest + more"));
    assert.ok(!m.snippet.text.includes("const one = 1"), "stale first edit must not be shown");
  });

  it("records only the last non-empty new_string inside a single MultiEdit call", () => {
    const call = {
      type: "tool/call", seq: 44,
      data: { callId: "call-multi-only", name: "MultiEdit", arguments: JSON.stringify({
        file_path: "/work/multi_only.js", edits: [
          { old_string: "old", new_string: "const one = 1;\nconst two = 2;\nexport const total = one + two;" },
          { old_string: "old2", new_string: "export const latestOnly = 3;" },
        ],
      }) },
    };
    const m = analyzeEvents([USERS[0], call, okResult("call-multi-only", 45)], { prices: PRICES, rate: RATE });
    assert.deepEqual(m.edits, [["/work/multi_only.js", 1]]);
    assert.equal(m.snippet.path, "/work/multi_only.js");
    assert.equal(m.snippet.text, "export const latestOnly = 3;");
    assert.ok(!m.snippet.text.includes("const one = 1"), "earlier edit in the same MultiEdit call must not be joined in");
  });

  it("drops stale snippet candidates when a later successful edit deletes the content", () => {
    const create = {
      type: "tool/call", seq: 44,
      data: { callId: "call-create", name: "write", arguments: JSON.stringify({
        file_path: "/work/delete_me.js", content: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
      }) },
    };
    const clear = {
      type: "tool/call", seq: 46,
      data: { callId: "call-clear", name: "MultiEdit", arguments: JSON.stringify({
        file_path: "/work/delete_me.js", edits: [
          { old_string: "const alpha = 1;", new_string: "const replacement = 1;" },
          { old_string: "const replacement = 1;\nconst beta = 2;\nconst gamma = 3;", new_string: "" },
        ],
      }) },
    };
    const m = analyzeEvents([USERS[0], create, okResult("call-create", 45), clear, okResult("call-clear", 47)], { prices: PRICES, rate: RATE });
    assert.deepEqual(m.edits, [["/work/delete_me.js", 2]]);
    assert.equal(m.snippet, null, "deleted final content must not fall back to an earlier snippet");
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "now" }, m);
    assert.ok(!md.includes("const alpha = 1"));
    assert.ok(!md.includes("const replacement = 1"));

    const patchDelete = {
      type: "tool/call", seq: 49,
      data: { callId: "call-patch-delete", name: "apply_patch", arguments: JSON.stringify({
        input: "*** Begin Patch\n*** Delete File: /work/delete_me.js\n*** End Patch",
      }) },
    };
    const deleted = analyzeEvents([USERS[0], create, okResult("call-create", 45), patchDelete, okResult("call-patch-delete", 50)], { prices: PRICES, rate: RATE });
    assert.equal(deleted.snippet, null, "apply_patch Delete must clear previous candidates for that path");
    assert.deepEqual(deleted.edits, [["/work/delete_me.js", 2]]);
  });

  it("parses apply_patch Update/Add files and uses added lines as the snippet", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/app.js",
      "@@",
      "-const oldValue = 1;",
      "+const value = 2;",
      "+export function run() {",
      "+  return value;",
      "+}",
      "*** Add File: docs/notes.md",
      "+# 交接说明",
      "+下一步补测试",
      "*** End Patch",
    ].join("\n");
    const call = {
      type: "tool/call", seq: 50,
      data: { callId: "call-patch-1", name: "apply_patch", arguments: JSON.stringify({ input: patch }) },
    };
    const m = analyzeEvents([USERS[0], call, okResult("call-patch-1", 51)], { prices: PRICES, rate: RATE });
    const pairs = new Map(m.edits.map((e) => [e[0], e[1]]));
    assert.equal(pairs.get("src/app.js"), 1);
    assert.equal(pairs.get("docs/notes.md"), 1);
    assert.equal(m.snippet.path, "src/app.js");
    assert.ok(m.snippet.text.includes("export function run()"));
    assert.ok(!m.snippet.text.includes("const oldValue"));
    assert.equal(m.hasCode, true);
  });

  it("builds a complete real card with zero metrics when usage records are missing", () => {
    const built = buildCardFromEvents(NO_USAGE_EVENTS, { sid: "session-nousage123456" });
    assert.ok(built);
    assert.equal(built.metrics.steps, 1);
    assert.equal(built.metrics.cny, 0);
    assert.equal(built.metrics.ctx, 0);
    assert.ok(built.text.includes("目标：请修复登录重试逻辑并补测试。"));
    assert.ok(built.text.includes("`C:\\work\\collect.py`"));
    assert.ok(built.text.includes("def reset"));
    assert.ok(built.text.includes("最后一句：已定位到重试计数没有清零。"));
    assert.ok(built.text.includes("1. 继续推进目标：请修复登录重试逻辑并补测试。"));
    assert.ok(!/卡在哪：\s*$/m.test(built.text), "blocker must not be blank");
    for (const heading of ["## 改过什么", "## 关键片段", "## 状态", "## 下一步"]) {
      assert.ok(built.text.includes(heading), "missing " + heading);
    }
    assert.ok(!built.text.includes("人工补充"));
    assert.ok(!built.text.includes("骨架降级"));
  });
});

describe("renderCard", () => {
  const m = analyzeEvents(EVENTS, { prices: PRICES, rate: RATE });

  it("renders the handoff sections with python's layout", () => {
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "2026-12-29 10:00" }, m);
    assert.ok(md.startsWith("# auto-abcdef12 · 交接卡"));
    assert.ok(md.includes("会话 abcdef12 · 3 轮 2 步"));
    assert.ok(md.includes("改过什么（本会话写过的文件）"));
    assert.ok(md.includes("`C:\\work\\collect.py` ×2"));
    assert.ok(md.includes("关键片段"));
    assert.ok(md.includes("状态"));
    assert.ok(md.includes("目标：帮我重构 collect.py 的告警逻辑，保持行为不变。"));
    assert.ok(md.includes("最近指令：继续，改完补测试。"));
    assert.ok(md.includes("- 卡在哪：未检测到明确阻塞；最后进度：已定位问题，在 collect.py:81 修改 streak 清零逻辑。"));
    assert.ok(md.includes("## 下一步"));
    assert.ok(md.includes("1. 继续执行最近指令：继续，改完补测试。"));
    assert.ok(!/## 下一步\n\n1\. \n/.test(md), "next step must not be an empty placeholder");
  });

  it("lists temp writes in the rest-count line instead of the top list", () => {
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "now" }, m);
    assert.ok(md.includes("另有 1 个（含临时文件），共动 2 个"));
    assert.ok(!md.includes("throwaway_scratch.py"));
  });

  it("omits the recent-instruction line when it duplicates the goal", () => {
    const onlyOne = [...USERS.slice(0, 1), ASSOCIATE_1, ASSOCIATE_2, CODE_WRITE];
    const m2 = analyzeEvents(onlyOne, { prices: PRICES, rate: RATE });
    const md = renderCard({ name: "auto-abcdef12", session: "abcdef12", when: "now" }, m2);
    assert.equal(m2.recent, "");
    assert.ok(!md.includes("最近指令："));
  });
});

describe("buildCardFromEvents", () => {
  it("returns text and metrics for a real event stream", () => {
    const built = buildCardFromEvents(EVENTS, { sid: "session-abcdef123456" });
    assert.ok(built);
    assert.ok(built.text.includes("# auto-abcdef12 · 交接卡"));
    assert.equal(built.metrics.steps, 2);
  });

  it("returns null only for an empty or unreadable event stream", () => {
    assert.equal(buildCardFromEvents([], { sid: "s1" }), null);
    assert.equal(buildCardFromEvents(null, { sid: "s1" }), null);
  });
});

describe("cutSentence", () => {
  it("keeps short text untouched and cuts at sentence punctuation", () => {
    assert.equal(cutSentence("短句。", 80), "短句。");
    const long = "第一句话在这里。第二句话很长很长要被截掉。第三句。";
    const out = cutSentence(long, 12);
    assert.ok(out.endsWith("。") || out.endsWith("…"));
    assert.ok(out.length <= 12);
  });

  it("does not cut at a path-internal dot", () => {
    const out = cutSentence("修改 C:\\work\\collect.py 的告警逻辑，注意保留行为。", 30);
    assert.ok(out.includes("collect.py"));
    assert.ok(!out.endsWith("collect."));
  });
});

describe("cleanNote / noteOk", () => {
  it("strips code fences and headings, squashes whitespace", () => {
    const n = cleanNote("```js\n## 标题\n正文 文本。\n```");
    assert.ok(!n.includes("```"));
    assert.ok(!n.startsWith("#"));
    assert.ok(n.includes("正文 文本。"));
  });

  it("noteOk rejects tables and framing text with no words", () => {
    assert.equal(noteOk("| 列1 | 列2 |"), false);
    assert.equal(noteOk("这是一句有实质内容的结论。"), true);
  });
});
