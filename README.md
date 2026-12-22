# dsh-context-manager

DSH 本地插件：上下文占用告警 + 真实交接卡生成 / 审核 / 审计 + 一键跳转新会话（交接卡自动带过去）。

输入框旁出现一个「上下文 xx%」胶囊：点击打开面板，可生成交接卡、编辑审核、保存（留审计）、一键跳转新会话。

## 功能

| 模块 | 说明 |
|---|---|
| 上下文告警 | **独立工作**：插件自己读 `<DSH_HOME>/sessions/**/session.v4.jsonl.zstd` 尾部，取最后一条 `assistant/message` 的 `inputTokens+cacheReadTokens` 和 `request/context` 的 `contextWindow` 算 `ctxRatio`（3 秒缓存）。**唯一数据源**，不接受外部插件传入的指标。阈值可配（默认 0.8 / 0.95）。 |
| 真实交接卡 | 点「生成交接卡」三级降级：① `handoff.py`（token-governance，可选，质量最高）；② **独立解析会话日志**（最近约 4MB/1200 帧：最近用户请求、助手回复、涉及文件、轮数步数）；③ 骨架卡。①②都走同一份受审计文件。 |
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
  "memoryRoot": ""     // 交接卡记忆根（一般不用配）
}
```

**handoff.py 路径解析**：环境变量 `CONTEXT_MANAGER_ROOT/HANDOFF/CONFIG/PYTHON/MEMORY_ROOT` > 上面 json 字段。`root` 用来推导 `<root>/scripts/handoff.py`、`<root>/config.yaml`，并把 `<root>/bin` 前置进子进程 PATH（handoff.py 需要 `zstd`）。都没有 → 独立解析会话日志 / 骨架卡降级。不读取任何其他插件的状态文件。

## 路由

全部挂 `/context-manager/api/*`，前端同源调用。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/ctx` | POST | body `{ session? }`。插件自读会话日志算 `ctxRatio/ctxTokens/window`，返回 `level`、`message`、`caps.handoff`、`source`。读不到日志时 `ctxRatio: null`、`source: "none"`。 |
| `/card` | POST | body `{ session }`。handoff.py 在 → 异步生成，返回 `{generating:true}`，前端轮询 GET；缺失 → 同步写独立解析卡或骨架卡返回路径。 |
| `/card` | GET | `?session=&noaudit=1` 读卡（noaudit 只读不写 viewed 审计，供轮询）。返回卡内容 + `generating/genState/genError/handoffReady`。 |
| `/card/edit` | POST | body `{ session, content }`，修改写回 + `edited` 审计。 |
| `/audit` | GET/POST | 列出审计 / POST `{session}` 验证哈希链。 |
| `/session/new` | POST | body `{ session, newSession?, cardPath?, userInput? }`。给了 `newSession` → 新旧两条会话各记一条 `session:new` 审计；不给 → 只返回 `prefill` 兜底文本。 |

## 审计日志

`_local/context-audit.jsonl`，每行一条，`hash = sha256(payload)`，`prevHash` 串链。action 取值：`created` / `refreshed`（重新生成覆盖）/ `edited` / `viewed` / `session:new`。

## 与其他插件的关系

**可以完全独立运行**：不依赖任何其他插件（不装 token-governance 也行），告警（自读会话日志）、交接卡（自解析日志）、审核、审计、跳转（宿主 `uiWorkspace`）全部可用。

装了 token-governance 的 `handoff.py` 只是交接卡质量更高（它有完整的会话分析），优先级高于自解析；路径通过 `root` 或 `handoff`/`config` 显式配置，不自动探测其他插件的状态文件。

## 已知边界

- `uiWorkspace.startSession` 是 DSH 前端内部服务（在 DSH 2.0.x 验证过）；宿主改版可能拿不到，面板会提示「界面服务未就绪」，后端 API 不受影响。
- 跳转只预填不自动发送（防烧钱连环切）。
- 会话日志是 zstd 多帧格式，`sessionlog.js` 按 magic 扫帧边界逐帧解压；DSH 大版本改格式（文件名/帧结构/事件 schema）要跟着改。
- 独立交接卡只覆盖日志尾部（约最近 4MB / 1200 帧 ≈ 最近几轮），早期上下文在卡里明示「尾部窗口内没有」；handoff.py 在时优先用它。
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
