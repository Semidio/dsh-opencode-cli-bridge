/**
 * dsh-opencode-bridge Client 半区：插件管理页（Plugins）中的快速自检页面。
 * 只注册 plugins.bundle.config（key = 包名 dsh-opencode-bridge），直接显示在插件管理页的“设置”标签；不注册 settings.section，不进入 Settings 导航。
 */
window.__ModuleLoader__.load({
  id: "dsh-opencode-bridge",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const BUNDLE_CONFIG_KEY = "dsh-opencode-bridge";
    const SELF_CHECK_URL = "/api/opencode-bridge.selfcheck";
    const GROUP_ORDER = ["plugin", "cli", "models", "paths", "runtime", "recent"];

    const DICT = {
      zh: {
        title: "OpenCode Bridge 自检",
        loading: "正在检测环境…",
        loadingShort: "检测中…",
        refresh: "重新检测",
        allOk: "全部通过",
        summaryWarn: "{warn} 项警告",
        summaryFail: "{fail} 项失败，{warn} 项警告",
        requestFailed: "自检请求失败：{msg}",
        statusOk: "正常",
        statusWarn: "警告",
        statusFail: "失败",
        group_plugin: "插件",
        group_cli: "OpenCode CLI",
        group_models: "模型目录",
        group_paths: "运行时与路径",
        group_runtime: "隔离运行时",
        group_recent: "最近运行",
        footer: "快速只读自检：不启动 ACP、不调用模型、不消耗额度。",
      },
      en: {
        title: "OpenCode Bridge self-check",
        loading: "Checking environment…",
        loadingShort: "Checking…",
        refresh: "Re-check",
        allOk: "All checks passed",
        summaryWarn: "{warn} warning(s)",
        summaryFail: "{fail} failed, {warn} warning(s)",
        requestFailed: "Self-check request failed: {msg}",
        statusOk: "OK",
        statusWarn: "Warning",
        statusFail: "Failed",
        group_plugin: "Plugin",
        group_cli: "OpenCode CLI",
        group_models: "Model catalog",
        group_paths: "Runtime & paths",
        group_runtime: "Isolated runtime",
        group_recent: "Recent activity",
        footer: "Fast read-only self-check: does not start ACP or call models.",
      },
    };
    const lang = typeof navigator !== "undefined" && /^zh/i.test(navigator.language || "") ? "zh" : "en";
    const dict = DICT[lang] || DICT.en;
    function t(key, params) {
      let text = dict[key] || DICT.en[key] || key;
      for (const k of Object.keys(params || {})) text = text.replace("{" + k + "}", String(params[k]));
      return text;
    }

    const CSS = [
      ".ocb-sc{display:flex;flex-direction:column;gap:12px;padding:2px 0 8px;color:var(--dsw-alias-label-primary,#e8e8ea);font-size:13px;line-height:1.5;}",
      ".ocb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;}",
      ".ocb-title{font-size:15px;font-weight:600;margin:0;}",
      ".ocb-sub{color:var(--dsw-alias-label-secondary,#a8a8b3);font-size:12px;margin-top:2px;word-break:break-all;}",
      ".ocb-btn{border:1px solid var(--dsw-alias-border-l2,#3a3a44);background:transparent;color:var(--dsw-alias-label-primary,#e8e8ea);border-radius:6px;padding:5px 10px;font:inherit;cursor:pointer;}",
      ".ocb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#2a2a33);}",
      ".ocb-btn:disabled{opacity:.6;cursor:default;}",
      ".ocb-banner{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#3a3a44);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#1c1c22);}",
      ".ocb-banner-title{font-weight:600;}",
      ".ocb-group{border:1px solid var(--dsw-alias-border-l1,#2a2a31);border-radius:8px;overflow:hidden;}",
      ".ocb-group-title{padding:7px 10px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#a8a8b3);background:var(--dsw-alias-bg-layer-2,#1c1c22);}",
      ".ocb-row{display:flex;gap:8px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,#2a2a31);align-items:flex-start;}",
      ".ocb-dot{width:8px;height:8px;border-radius:50%;margin-top:5px;flex:0 0 auto;background:var(--dsw-alias-label-tertiary,#777);}",
      ".ocb-dot.ocb-ok{background:var(--dsw-alias-state-success-primary,#2da44e);}",
      ".ocb-dot.ocb-warn{background:var(--dsw-alias-state-warn-primary,#c69026);}",
      ".ocb-dot.ocb-fail{background:var(--dsw-alias-state-error-primary,#e5534b);}",
      ".ocb-row-body{min-width:0;flex:1;}",
      ".ocb-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;}",
      ".ocb-row-title{font-weight:500;}",
      ".ocb-row-status{font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8b3);}",
      ".ocb-detail{color:var(--dsw-alias-label-secondary,#a8a8b3);font-size:12px;margin-top:2px;word-break:break-word;white-space:pre-wrap;}",
      ".ocb-hint{color:var(--dsw-alias-state-warn-label,#c69026);font-size:12px;margin-top:2px;}",
      ".ocb-list{margin:4px 0 0;padding-left:18px;color:var(--dsw-alias-label-secondary,#a8a8b3);font-size:12px;}",
      ".ocb-list-item{white-space:normal;word-break:break-all;margin:1px 0;}",
      ".ocb-foot{color:var(--dsw-alias-label-tertiary,#8a8a94);font-size:12px;}",
    ].join("");

    function statusText(status) { return status === "ok" ? t("statusOk") : status === "warn" ? t("statusWarn") : t("statusFail"); }
    function formatTime(iso) {
      try { return new Date(iso).toLocaleString(); } catch { return String(iso || ""); }
    }
    function renderRow(check) {
      return h("div", { key: check.id, className: "ocb-row" },
        h("span", { className: "ocb-dot ocb-" + check.status, "aria-hidden": true }),
        h("div", { className: "ocb-row-body" },
          h("div", { className: "ocb-row-head" },
            h("span", { className: "ocb-row-title" }, check.title),
            h("span", { className: "ocb-row-status" }, statusText(check.status))),
          h("div", { className: "ocb-detail" }, check.detail),
          Array.isArray(check.items) && check.items.length > 0
            ? h("ul", { className: "ocb-list" }, check.items.map((item, index) => h("li", { key: index, className: "ocb-list-item" }, item)))
            : null,
          check.hint ? h("div", { className: "ocb-hint" }, check.hint) : null,
        ),
      );
    }

    function SelfCheckPage(props) {
      const view = props && props.view;
      const [state, setState] = useState({ loading: true, error: null, report: null });
      const alive = useRef(true);
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
      const load = useCallback(() => {
        setState((prev) => ({ loading: true, error: null, report: prev.report }));
        fetch(SELF_CHECK_URL, { method: "GET", headers: { accept: "application/json" }, credentials: "same-origin" })
          .then((res) => { if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); })
          .then((data) => {
            if (!data || (data.ok === false && data.error && !Array.isArray(data.checks))) throw new Error(String(data && data.error ? data.error : "invalid response"));
            if (alive.current) setState({ loading: false, error: null, report: data });
          })
          .catch((err) => { if (alive.current) setState((prev) => ({ loading: false, error: String(err && err.message || err), report: prev.report })); });
      }, []);
      useEffect(() => { if (view === "page") load(); }, [view, load]);
      if (view === "summary") return null;

      const report = state.report;
      const counts = report && report.counts ? report.counts : { ok: 0, warn: 0, fail: 0 };
      let overall = "ok";
      let summary = t("loading");
      if (state.error) { overall = "fail"; summary = t("requestFailed", { msg: state.error }); }
      else if (report) {
        if (counts.fail > 0) { overall = "fail"; summary = t("summaryFail", { fail: counts.fail, warn: counts.warn }); }
        else if (counts.warn > 0) { overall = "warn"; summary = t("summaryWarn", { warn: counts.warn }); }
        else summary = t("allOk");
      }
      const groupMap = new Map();
      if (report && Array.isArray(report.checks)) {
        for (const check of report.checks) { const key = check.group || "plugin"; if (!groupMap.has(key)) groupMap.set(key, []); groupMap.get(key).push(check); }
      }
      const groups = GROUP_ORDER.filter((key) => groupMap.has(key)).map((key) => [key, groupMap.get(key)]);
      for (const entry of groupMap.entries()) if (!GROUP_ORDER.includes(entry[0])) groups.push(entry);
      const meta = report ? (report.build + " · providerId " + report.providerId + " · " + formatTime(report.generatedAt)) : "";

      return h("div", { className: "ocb-sc" },
        h("style", null, CSS),
        h("div", { className: "ocb-head" },
          h("div", null, h("div", { className: "ocb-title" }, t("title")), meta ? h("div", { className: "ocb-sub" }, meta) : null),
          h("button", { type: "button", className: "ocb-btn", onClick: load, disabled: state.loading }, state.loading ? t("loadingShort") : t("refresh")),
        ),
        h("div", { className: "ocb-banner" },
          h("span", { className: "ocb-dot ocb-" + overall, "aria-hidden": true }),
          h("span", { className: "ocb-banner-title" }, summary),
        ),
        groups.map(([key, items]) => h("div", { key: key, className: "ocb-group" },
          h("div", { className: "ocb-group-title" }, t("group_" + key)),
          items.map(renderRow),
        )),
        h("div", { className: "ocb-foot" }, t("footer")),
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        const dispose = ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
          name: "plugins.bundle.config",
          key: BUNDLE_CONFIG_KEY,
        }, SelfCheckPage));
        return () => {
          try {
            const fn = typeof dispose === "function" ? dispose : dispose && dispose.dispose;
            if (typeof fn === "function") fn();
          } catch { /* 卸载尽力而为 */ }
        };
      },
    };
  },
});
