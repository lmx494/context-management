# dsh-context-manager

DSH 本地插件：上下文占用告警 + 真实交接卡生成 / 审核 / 审计 + 一键跳转新会话（交接卡自动带过去）。

输入框旁出现一个「上下文 xx%」胶囊：点击打开面板，可生成交接卡、编辑审核、保存（留审计）、一键跳转新会话。

## 功能

| 模块 | 说明 |
|---|---|
| 上下文告警 | **独立工作**：插件自己读 `<DSH_HOME>/sessions/**/session.v4.jsonl.zstd` 尾部，取最后一条 `assistant/message` 的 `inputTokens+cacheReadTokens` 和 `request/context` 的 `contextWindow` 算 `ctxRatio`（3 秒缓存）。**唯一数据源**，不接受外部插件传入的指标。阈值可配（默认 0.8 / 0.95）。 |
| 真实交接卡 | 点「生成交接卡」默认由**本项目内置引擎**生成：`handoff.js` 读整份会话日志，分析出 轮数/步数/费用/上下文、改过的文件与关键代码片段、目标/最近指令/最后一句，按固定布局渲染成一张可接手的卡（卡片 ≤3k token，口径与 token-governance 的 handoff.py 一致）。改过文件只统计有成功 `tool/result`（非 error）的写入，支持普通 write/edit、MultiEdit 的 `edits[].new_string` 与 apply_patch 的 Update/Add/Delete；失败或未返回结果的调用不计入也不展示片段。MultiEdit 最终状态取该调用最后一个编辑，空串删除或 apply_patch Delete/清空写入会移除该路径此前候选，不会回退展示旧代码。无 usage 记录时指标为零，但仍生成含目标/改过文件/关键片段/状态/下一步的真卡；只有事件流为空/不可读才退骨架卡。状态与下一步从日志推导：按 callId 记录失败（同工具其他调用成功不会清除），优先最近失败/尚未返回的工具调用，其次助手明确说出的下一步，再回退到识别为指令/待办的真实用户文本与目标；寒暄/确认词（如「谢谢」）不当作动作，无法识别时输出明确的「未检测到可执行动作」，不留空的待填占位。外部 `handoff.py` 只是可选增强（`engine: "external"` 时才用）。所有模式写同一份受审计文件。 |
| 交接卡审核 | 面板里 textarea 直接改卡内容，「保存修改」写回并留 `edited` 审计；「复制路径」供手动使用。 |
| 审计 | 每次创建/刷新/修改/查看/跳转都写 `_local/context-audit.jsonl` 的 SHA-256 哈希链；`/audit` 可验证，篡改任意一条都会断链。**被交接的文件和被审计的是同一份**（导入 cardDir 后所有操作都在这份上）。 |
| 一键跳转 | 「跳转新会话」调宿主 `uiWorkspace.startSession(undefined, {prompt, clearPreviousDraft:true})` 新建会话并把「接续上一个会话（sid8）。先读交接卡：<路径>」预填进输入框。**只预填不自动发送**，新会话里按一次回车才发。跳转成功后前端在 sessions 快照里认出新 sid，POST `/session/new` 给新旧两个会话各补一条 `session:new` 审计。 |

## 安装

把整个目录放入 DSH home 的 `local-plugins/`，profile `package.json` 加：

```jsonc
{
  "dependencies": {
    "@lmxzsa/dsh-context-manager": "link:<你放插件的目录>"
  },
  "dsh": {
    "profile": {
      "bundles": ["@lmxzsa/dsh-context-manager"]
    }
  }
}
```

重启 DSH。插件自带 `cordis.patch.yml` + `dsh.client`（web/immediately），不需要改 `cordis.yml`。

**运行要求**：Node.js >= 22.15.0。内置引擎用 `node:zlib` 的 `zstdDecompressSync`/`zstdCompressSync` 读取会话日志，这两个 API 从 22.15.0 才提供；无需安装任何 npm 依赖或外部 zstd 程序。

配置文件 `_local/context-manager.json`（可选，首次运行后按默认值）：

```json
{
  "ctxWarnRatio": 0.8,
  "ctxCriticalRatio": 0.95,
  "cardDir": "_local/context-cards",
  "auditFile": "_local/context-audit.jsonl",
  "root": "",          // token-governance 根目录；留空则需直接配下面两项
  "handoff": "",       // handoff.py 路径；留空则用 <root>/scripts/handoff.py
  "config": "",        // token-governance config.yaml；留空则用 <root>/config.yaml
  "python": "",        // python 可执行文件；留空自动探测 python/py/python3
  "memoryRoot": "",    // 交接卡记忆根（一般不用配）
  "engine": "builtin"  // 交接卡引擎：builtin=内置 handoff.js（默认，自包含）；external=外部 token-governance 的 handoff.py（可选增强）
}
```

**引擎选择**：`engineMode()` 取 环境变量 `CONTEXT_MANAGER_ENGINE` > 上面 json 的 `engine` > 默认 `"builtin"`；除显式 `"external"` 外一律走内置引擎。`/ctx` 的 `caps.engine` 返回当前模式，面板会显示「交接卡引擎：内置 handoff.js」。

**内置引擎**：`handoff.js` + `sessionlog.js` 的 `readAllEvents`（按帧头长度逐帧解压整条多帧日志、解析后按 seq 排序），只用 Node 内置模块，不 spawn 任何外部进程，不读任何其他插件的状态文件。

**外部引擎（可选，仅 `engine: "external"` 时启用）**：环境变量 `CONTEXT_MANAGER_ROOT/HANDOFF/CONFIG/PYTHON/MEMORY_ROOT` > 上面 json 字段。`root` 用来推导 `<root>/scripts/handoff.py`、`<root>/config.yaml`，并把 `<root>/bin` 前置进子进程 PATH（handoff.py 需要 `zstd`）。外部脚本缺失时不 spawn，直接回落到内置引擎（`writeBuiltinCard`）；脚本执行失败也回落到内置引擎，功能不中断。

## 路由

全部挂 `/context-manager/api/*`，前端同源调用。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/ctx` | POST | body `{ session? }`。插件自读会话日志算 `ctxRatio/ctxTokens/window`，返回 `level`、`message`、`caps.engine`（`builtin`/`external`）、`caps.handoff`、`source`。读不到日志时 `ctxRatio: null`、`source: "none"`。 |
| `/card` | POST | body `{ session }`。默认内置引擎：同步用 `handoff.js` 读整份日志生成真卡返回 `{path,chars,engine:"builtin"}`，不 spawn 外部进程；仅 `engine: "external"` 且 handoff.py 就绪时异步生成，返回 `{generating:true}`，前端轮询 GET；external 但脚本缺失时回落到内置同步生成；日志完全不可用才写骨架卡。 |
| `/card` | GET | `?session=&noaudit=1` 读卡（noaudit 只读不写 viewed 审计，供轮询）。返回卡内容 + `generating/genState/genError/handoffReady`。 |
| `/card/edit` | POST | body `{ session, content }`，修改写回 + `edited` 审计。 |
| `/audit` | GET/POST | 列出审计 / POST `{session}` 验证哈希链。 |
| `/session/new` | POST | body `{ session, newSession?, cardPath?, userInput? }`。给了 `newSession` → 新旧两条会话各记一条 `session:new` 审计；不给 → 只返回 `prefill` 兜底文本。 |

## 审计日志

`_local/context-audit.jsonl`，每行一条，`hash = sha256(payload)`，`prevHash` 串链。action 取值：`created` / `refreshed`（重新生成覆盖）/ `edited` / `viewed` / `session:new`。

## 与其他插件的关系

**核心能力完全自包含**：不依赖任何其他项目或插件（不装 token-governance 也行）。告警（自读会话日志）、交接卡分析与渲染（内置 `handoff.js`，默认引擎）、审核、审计、跳转（宿主 `uiWorkspace`）全部在本项目内实现，不 spawn 外部程序，不读其他插件的状态文件。

token-governance 的 `handoff.py` 已从「默认依赖」降级为「可选增强」：只有把 `engine` 设为 `"external"`（或设环境变量 `CONTEXT_MANAGER_ENGINE=external`）并通过 `root` 或 `handoff`/`config` 显式配置路径时才会调用；它缺失或不可用就回落到内置引擎。内置引擎的口径、截断规则与渲染布局与 handoff.py 对齐，便于二者互为对照。

## 已知边界

- `uiWorkspace.startSession` 是 DSH 前端内部服务（在 DSH 2.0.x 验证过）；宿主改版可能拿不到，面板会提示「界面服务未就绪」，后端 API 不受影响。
- 跳转只预填不自动发送（防烧钱连环切）。
- 会话日志是 zstd 多帧格式：尾部读用 magic 找候选帧、限窗口逐帧解压；内置交接卡引擎的 `readAllEvents` 按帧头长度切出每个完整帧分别解压，兼容 Node 22.15（`zstdDecompressSync` 只解第一帧）与 Node 26（整缓冲会一次解完拼接流）。这样在最低支持版本上也能读全事件，且不会因整缓冲语义不同而重复或漏事件。DSH 大版本改格式（文件名/帧结构/事件 schema）要跟着改。
- 内置交接卡覆盖**整份会话**（目标取首条真人输入、改过的文件回看全部日志、费用按全部 usage 累计）；无 usage 记录时照常输出完整结构，只是费用/上下文等指标显示为零；只有会话日志为空/不可读才写轻量骨架卡。外部 handoff.py 仅在显式 external 模式启用。
- `ctxRatio` 分母取日志里 `request/context` 的 `contextWindow` 的**一半**（1M 窗口按 500k 算，预留一半余量、提前告警）。该事件很稀疏（长会话相邻两条可隔几千 seq），常规尾部读不到时插件会从尾部向前深扫（上限 8000 帧/64MB），结果按会话 + provider/model 双层缓存；仍找不到时显示 tokens 不计算百分比（`--`，不显示假 0%）。
- 所有异常 fail-open：审计写失败、卡片读写失败、日志解压失败都不阻断主会话。

## License

MIT

## DSH Plugin 收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

安装：

```bash
dsh plugin --profile web add @lmxzsa/dsh-context-manager
```
