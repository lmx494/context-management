window.__ModuleLoader__.load({
  id: "@lmxzsa/dsh-context-manager",
  factory: function (require) {
    var module = { exports: {} };
    var React = require("react");
    var h = React.createElement;

    /*
     * 纪律（沿用 tg-account 的三条）：
     *  1. fail-open —— 桥不可达只显示占位，不抛错、不挡输入框。
     *  2. 不碰官方 DOM —— 只在自己的胶囊/面板里渲染。
     *  3. 写操作都要用户点击：生成卡、改卡、跳转；轮询全是 GET/只读 POST。
     *
     * 上下文占用数据来自 /tg-account/api/cost（同源，可选）；没装 tg-account
     * 时 ctxRatio 恒为 0，胶囊显示「上下文 --」，交接卡/跳转/审计不受影响。
     */
    var API = "/context-manager/api";
    var hostCtx = null;
    var uiWorkspaceSvc = null;

    function sid8(v) {
      return String(v || "").replace(/^session-/, "").replace(/[^0-9a-zA-Z-]/g, "").slice(0, 8);
    }

    function getService(name) {
      if (name === "uiWorkspace" && uiWorkspaceSvc) return uiWorkspaceSvc;
      try {
        if (hostCtx && typeof hostCtx.get === "function") {
          var s = hostCtx.get(name);
          if (s) return s;
        }
      } catch (e) { /* 继续退属性 */ }
      try {
        return hostCtx ? hostCtx[name] || null : null;
      } catch (e) {
        return null;
      }
    }

    /* 当前会话 id：sessions 快照 current 优先，其次被主视图持有的那个；
       都拿不到退回 URL / "default"（与 tg-account 同一口径）。 */
    function currentSessionId() {
      try {
        var svc = getService("sessions");
        var snap = svc && svc.list && typeof svc.list.getSnapshot === "function" ? svc.list.getSnapshot() : null;
        if (!snap) return "";
        var cur = snap.current;
        if (typeof cur === "string" && cur) return cur;
        if (cur && typeof cur === "object" && typeof cur.id === "string" && cur.id) return cur.id;
        var byId = snap.byId || {};
        var ids = Object.keys(byId);
        for (var i = 0; i < ids.length; i++) {
          var row = byId[ids[i]];
          if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return ids[i];
        }
      } catch (e) { /* 拿不到就退回下面 */ }
      return "";
    }

    function resolveSession(props) {
      try {
        if (props && typeof props.sessionId === "string" && props.sessionId) return props.sessionId;
        var cur = currentSessionId();
        if (cur) return cur;
        var m = String(location.search || "").match(/session=([^&]+)/);
        if (m) return decodeURIComponent(m[1]);
        m = String(location.hash || "").match(/session\/([0-9a-f-]{6,})/i);
        if (m) return m[1];
      } catch (e) { /* ignore */ }
      return "default";
    }

    function fmtPct(r) {
      if (typeof r !== "number" || !isFinite(r)) return "--";
      return Math.round(r * 100) + "%";
    }

    function postJson(url, body) {
      return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "omit",
        body: JSON.stringify(body || {}),
      }).then(function (r) { return r.json(); });
    }

    /* 拉一次 tg-account 的成本（里面有真实 ctxRatio/ctxTokens/window），
       再喂给本插件的 /ctx 换 level。tg-account 不在就返回 null。 */
    function fetchCtx(session) {
      return fetch("/tg-account/api/cost?session=" + encodeURIComponent(session), { credentials: "omit" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (cost) {
          var ctxInfo = cost && typeof cost === "object"
            ? { ctxRatio: cost.ctxRatio, ctxTokens: cost.ctxTokens, window: cost.window }
            : {};
          return postJson(API + "/ctx?session=" + encodeURIComponent(session), { ctxInfo: ctxInfo })
            .then(function (j) {
              return {
                level: (j && j.level) || "ok",
                message: j && j.message,
                ctxRatio: j && j.ctxRatio,
                ctxTokens: j && j.ctxTokens,
                window: j && j.window,
                caps: j && j.caps,
                source: j && j.source,
                model: j && j.model,
              };
            });
        })
        .catch(function () { return null; });
    }

    function getCard(session, noaudit) {
      return fetch(API + "/card?session=" + encodeURIComponent(session) + (noaudit ? "&noaudit=1" : ""), { credentials: "omit" })
        .then(function (r) { return r.json(); })
        .catch(function () { return null; });
    }

    /* ---------------- 一键跳转（抄 tg-account 的经过验证的做法） ---------------- */

    /* 新会话首条消息：交接卡路径一行 + 用户这次输入。不内联卡全文（省 token）。 */
    function buildSwitchPrompt(sid, cardPath, userText) {
      var base = "接续上一个会话（" + sid8(sid) + "）。先读交接卡：" + cardPath;
      var extra = String(userText || "").trim();
      return extra ? base + "\n\n" + extra : base;
    }

    /* 等新会话出现在 sessions 列表里认领（10 次 × 0.5s），认到就 POST /session/new 补审计。
       认不到也算跳转成功——审计是尽力而为，不挡用户。 */
    function claimAndAudit(session, sessions, before, cardPath, userText, done) {
      var tries = 0;
      var timer = setInterval(function () {
        tries += 1;
        var ids = [];
        try {
          var s2 = sessions && sessions.list && sessions.list.getSnapshot();
          ids = Object.keys((s2 && s2.byId) || {});
        } catch (e) { ids = []; }
        var fresh = ids.filter(function (id) { return !before[id]; });
        if (fresh.length >= 1 || tries >= 10) {
          clearInterval(timer);
          if (fresh.length >= 1) {
            postJson(API + "/session/new", {
              session: session,
              newSession: fresh[0],
              cardPath: cardPath,
              userInput: userText || "",
            }).catch(function () { /* 审计写不上不影响跳转 */ });
          }
          done(null);
        }
      }, 500);
    }

    /* 新建会话 + 打开 + 预填输入框。不自动发送，按回车才发。
       uiWorkspace.startSession 内部自己 catch 失败，这里只代表「已发起」。
       注意顺序：必须先拍 sessions 快照再 startSession，否则新会话已经进列表，
       fresh 永远为空，session:new 审计写不上（tg-account 同一坑）。 */
    function switchToNewSession(session, cardPath, userText, done) {
      var ws = getService("uiWorkspace");
      if (!ws || typeof ws.startSession !== "function") {
        done(new Error("界面服务 uiWorkspace 未就绪（插件或前端版本不匹配）"));
        return;
      }
      var sessions = getService("sessions");
      var before = {};
      try {
        var snap = sessions && sessions.list && sessions.list.getSnapshot();
        Object.keys((snap && snap.byId) || {}).forEach(function (id) { before[id] = 1; });
      } catch (e) { before = {}; }
      var prompt = buildSwitchPrompt(session, cardPath, userText);
      try {
        ws.startSession(undefined, { prompt: prompt, clearPreviousDraft: true });
      } catch (e) {
        done(e);
        return;
      }
      claimAndAudit(session, sessions, before, cardPath, userText, done);
    }

    /* ---------------- UI ---------------- */

    var LEVEL_STYLE = {
      ok: { color: "inherit", border: "1px solid rgba(255,255,255,0.18)", background: "rgba(255,255,255,0.07)" },
      warn: { color: "#ffd27d", border: "1px solid rgba(255,210,125,0.5)", background: "rgba(255,180,0,0.12)" },
      critical: { color: "#ffb4ab", border: "1px solid rgba(255,180,171,0.6)", background: "rgba(255,82,82,0.14)" },
    };

    function Panel(props) {
      var d = props.data;
      var session = props.session;
      var card = props.card;
      var cardState = props.cardState;
      var edit = props.edit;
      var setEdit = props.setEdit;
      var msg = props.msg;
      var setMsg = props.setMsg;
      var busy = props.busy;
      var setBusy = props.setBusy;
      var audit = props.audit;
      var reload = props.reload;

      function genCard() {
        setBusy("gen");
        setMsg("");
        postJson(API + "/card", { session: session })
          .then(function () { setBusy(""); reload(); })
          .catch(function (e) { setBusy(""); setMsg("生成失败：" + (e && e.message || e)); });
      }

      function saveEdit() {
        setBusy("save");
        postJson(API + "/card/edit", { session: session, content: edit })
          .then(function (j) { setBusy(""); setMsg(j && j.ok ? "已保存（已留审计）" : "保存失败"); reload(); })
          .catch(function (e) { setBusy(""); setMsg("保存失败：" + (e && e.message || e)); });
      }

      function copyPath() {
        var text = card && card.path;
        if (!text) return;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { setMsg("路径已复制"); }, function () { setMsg("复制失败"); });
          } else {
            setMsg(text);
          }
        } catch (e) { setMsg(text); }
      }

      function jump() {
        if (!card || !card.path) { setMsg("还没有交接卡，先生成"); return; }
        setBusy("jump");
        setMsg("");
        switchToNewSession(session, card.path, "", function (err) {
          setBusy("");
          if (err) setMsg("跳转失败：" + (err.message || err));
          else setMsg("已跳转新会话（交接卡路径已预填，按回车发送）");
        });
      }

      var btn = { background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.16)", color: "inherit", borderRadius: "6px", padding: "3px 10px", fontSize: "11px", cursor: "pointer" };
      return h("div", {
        style: {
          position: "absolute", bottom: "100%", right: 0, marginBottom: "6px", zIndex: 50,
          width: "380px", maxWidth: "90vw", maxHeight: "60vh", overflow: "auto",
          background: "#1e1e1e", color: "#e8e8e8", border: "1px solid rgba(255,255,255,0.14)",
          borderRadius: "10px", padding: "10px 12px", fontSize: "12px", lineHeight: "1.5",
          boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
        },
      },
        h("div", { style: { fontWeight: 600, marginBottom: "4px" } },
          "上下文 " + fmtPct(d && d.ctxRatio) +
          (d && typeof d.ctxRatio === "number" && typeof d.window === "number" && d.window > 0
            ? " · 余 " + fmtPct(Math.max(0, 1 - d.ctxRatio)) +
              "（余 " + Math.max(0, Math.round(((d.window - (d.ctxTokens || 0)) / 1000))) +
              "k / 窗口 " + Math.round(d.window / 1000) + "k）"
            : "") +
          (d && d.ctxTokens && !d.window ? "（" + Math.round(d.ctxTokens / 1000) + "k）" : "")),
        d && d.message ? h("div", { style: { opacity: 0.85, marginBottom: "6px" } }, d.message) : null,
        d && d.source === "none" ? h("div", { style: { opacity: 0.6, fontSize: "11px", marginBottom: "6px" } },
          "找不到会话日志（可能会话未落盘或 sid 不对）：告警等级恒为 ok；交接卡与跳转不受影响。") : null,
        d && d.source === "session-log" ? h("div", { style: { opacity: 0.55, fontSize: "11px", marginBottom: "6px" } },
          "数据源：会话日志（独立模式" + (d.model ? " · " + d.model : "") + "）") : null,
        d && d.caps && d.caps.handoff === "missing" ? h("div", { style: { color: "#ffd27d", fontSize: "11px", marginBottom: "6px" } },
          "未找到 handoff.py：将直接解析会话日志生成交接卡（覆盖最近几轮），审计照常。") : null,

        h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", margin: "6px 0" } },
          h("button", { style: btn, disabled: !!busy, onClick: genCard },
            busy === "gen" || cardState.generating ? "生成中…" : card && card.exists ? "刷新交接卡" : "生成交接卡"),
          card && card.exists ? h("button", { style: btn, onClick: copyPath, title: card.path }, "复制路径") : null,
          card && card.exists ? h("button", { style: btn, disabled: busy === "jump", onClick: jump },
            busy === "jump" ? "跳转中…" : "跳转新会话") : null),

        cardState.generating ? h("div", { style: { opacity: 0.7, fontSize: "11px" } }, "handoff.py 正在解析会话日志…") : null,
        cardState.genNote ? h("div", { style: { color: "#ffd27d", fontSize: "11px" } }, cardState.genNote) : null,
        cardState.genError ? h("div", { style: { color: "#ffb4ab", fontSize: "11px" } }, "生成失败：" + cardState.genError) : null,
        card && card.exists ? h("div", { style: { opacity: 0.65, fontSize: "11px", margin: "2px 0" } },
          "卡片 " + card.chars + " 字 · " + sid8(session) + " · " + (card.path || "")) : null,
        audit && audit.valid === false ? h("div", { style: { color: "#ffb4ab", fontSize: "11px" } },
          "审计链断裂（第 " + (audit.breakAt + 1) + " 条起），卡片可能被篡改") : null,

        card && card.exists ? h("textarea", {
          value: edit,
          onChange: function (e) { setEdit(e.target.value); },
          spellCheck: false,
          style: {
            width: "100%", height: "220px", marginTop: "6px", boxSizing: "border-box",
            background: "#141414", color: "#e8e8e8", border: "1px solid rgba(255,255,255,0.14)",
            borderRadius: "6px", padding: "6px", fontSize: "11px", fontFamily: "monospace", resize: "vertical",
          },
        }) : null,
        card && card.exists ? h("div", { style: { display: "flex", gap: "6px", marginTop: "4px" } },
          h("button", { style: btn, disabled: busy === "save" || edit === card.text, onClick: saveEdit },
            busy === "save" ? "保存中…" : "保存修改（留审计）")) : null,

        msg ? h("div", { style: { marginTop: "6px", fontSize: "11px", opacity: 0.9 } }, msg) : null);
    }

    function CtxPill(props) {
      var session = resolveSession(props);
      var d = React.useState(null);
      var data = d[0];
      var setData = d[1];
      var open = React.useState(false);
      var isOpen = open[0];
      var setOpen = open[1];
      var card = React.useState(null);
      var setCard = card[1];
      var edit = React.useState("");
      var setEdit = edit[1];
      var cardState = React.useState({ generating: false, genError: null, genNote: null });
      var setCardState = cardState[1];
      var msg = React.useState("");
      var setMsg = msg[1];
      var busy = React.useState("");
      var setBusy = busy[1];
      var audit = React.useState(null);
      var setAudit = audit[1];
      var genTimer = React.useRef(0);

      /* 每 5 秒：cost → /ctx → level。只拉状态，不碰卡片（避免刷 viewed 审计） */
      React.useEffect(function () {
        var stop = false;
        function tick() {
          fetchCtx(session).then(function (j) {
            if (!stop && j) setData(j);
          });
        }
        tick();
        var t = setInterval(tick, 5000);
        return function () { stop = true; clearInterval(t); if (genTimer.current) clearTimeout(genTimer.current); };
      }, [session]);

      /* 面板打开时：读卡（留一条 viewed 审计，语义正确）+ 读审计链状态。
         noaudit=true 的调用是生成中的轮询——不然每 2 秒刷一条 viewed 审计。 */
      function reload(noaudit) {
        getCard(session, noaudit).then(function (j) {
          if (!j) return;
          setCard(j.ok ? j : null);
          setCardState({ generating: !!j.generating, genError: j.genError || null, genNote: j.genNote || null });
          if (j.ok && j.text != null) setEdit(j.text);
          if (j.generating && !genTimer.current) {
            genTimer.current = setTimeout(function () {
              genTimer.current = 0;
              reload(true);
            }, 2000);
          }
        });
        fetch(API + "/audit?session=" + encodeURIComponent(session), { credentials: "omit" })
          .then(function (r) { return r.json(); })
          .then(function (j) { if (j && j.ok) setAudit(j); })
          .catch(function () { /* 审计读不到不挡面板 */ });
      }

      React.useEffect(function () {
        if (isOpen) reload();
        else {
          setCard(null);
          setMsg("");
        }
      }, [isOpen]);

      var level = data ? data.level : "ok";
      var st = LEVEL_STYLE[level] || LEVEL_STYLE.ok;
      var label = data && typeof data.ctxRatio === "number" ? "上下文 " + fmtPct(data.ctxRatio) : "上下文 --";
      var suffix = level === "critical" ? "· 该切" : level === "warn" ? "· 注意" : "";

      return h("span", {
        "data-composer-stat": "dsh-context-manager",
        style: { position: "relative", display: "inline-flex" },
      },
        h("button", {
          type: "button",
          onClick: function (e) { e.stopPropagation(); setOpen(!isOpen); },
          title: (data && data.message ? data.message + "\n" : "") +
            (data && typeof data.ctxRatio === "number" && typeof data.window === "number" && data.window > 0
              ? "剩余 " + fmtPct(Math.max(0, 1 - data.ctxRatio)) +
                "（余 " + Math.max(0, Math.round(((data.window - (data.ctxTokens || 0)) / 1000))) +
                "k / 窗口 " + Math.round(data.window / 1000) + "k）"
              : "上下文占用与交接卡（点击打开）"),
          style: Object.assign({
            cursor: "pointer", borderRadius: "999px", padding: "0 9px",
            fontSize: "10px", lineHeight: "18px", whiteSpace: "nowrap", fontFamily: "inherit",
          }, st),
        }, label + suffix),
        isOpen ? h(Panel, {
          data: data, session: session,
          card: card[0], cardState: cardState[0],
          edit: edit[0], setEdit: setEdit, msg: msg[0], setMsg: setMsg,
          busy: busy[0], setBusy: setBusy, audit: audit[0], reload: reload,
        }) : null);
    }

    function apply(ctx) {
      hostCtx = ctx;
      try {
        if (typeof ctx.inject === "function") {
          ctx.inject(["uiWorkspace"], function (scope) {
            try {
              uiWorkspaceSvc = scope && typeof scope.get === "function" ? scope.get("uiWorkspace") : null;
            } catch (e) { uiWorkspaceSvc = null; }
          });
        }
      } catch (e) { /* 服务缺失不影响告警与审计 */ }
      try {
        ctx.slots.inject("conversation.composer.dock", function () {
          ctx.slots.register(
            { name: "conversation.composer.dock", id: "dsh-context-manager", order: 3 },
            function (props) { return h(CtxPill, props || {}); }
          );
        });
      } catch (e) { /* 插槽不可用就不挂 UI，后端 API 仍可用 */ }
    }

    module.exports = {
      inject: ["slots"],
      apply: apply,
      __test: {
        sid8: sid8,
        buildSwitchPrompt: buildSwitchPrompt,
        resolveSession: resolveSession,
      },
    };
    return module.exports;
  },
});
