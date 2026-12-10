/* dsh-brigade client bundle — the right-sidebar panel.
 *
 * Form: classic script + lazy CJS factory (`window.__ModuleLoader__.load`), the
 * same shape DSH's own client plugins bundle to. Execution only registers the
 * factory; module side effects (style injection) run when the module materializes.
 *
 * The panel is a thin view over the host route (`/brigade/panel`) and the one
 * mutating action (`POST /brigade/approve`). Browser code never reads the registry
 * itself, so the UI and `/brigade panel` can never disagree.
 */
window.__ModuleLoader__.load({
  id: "dsh-brigade",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const PACKAGE_ID = "dsh-brigade";
    const TAB_ID = "brigade-panel";
    const TAB_KIND = "brigade";
    const POLL_MS = 3000;

    const required = require("react");
    const React = required && required.createElement ? required : (required.default ?? required);

    const CSS = `
.cw-panel { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; font-size: 12px; height: 100%; overflow: auto; }
.cw-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.cw-title { font-weight: 600; }
.cw-muted { opacity: .62; }
.cw-bar { height: 6px; border-radius: 3px; background: rgba(127,127,127,.22); overflow: hidden; }
.cw-bar > i { display: block; height: 100%; background: currentColor; opacity: .75; }
.cw-row { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; border-bottom: 1px solid rgba(127,127,127,.12); }
.cw-pill { flex: none; min-width: 46px; text-align: center; border-radius: 3px; padding: 0 4px; font-size: 10px; line-height: 16px; background: rgba(127,127,127,.16); }
.cw-pill.ready, .cw-pill.done { background: rgba(64,150,90,.22); }
.cw-pill.doing, .cw-pill.merging { background: rgba(64,120,200,.22); }
.cw-pill.planned { background: rgba(200,150,40,.24); }
.cw-pill.blocked, .cw-pill.abandoned { background: rgba(200,70,70,.20); }
.cw-id { font-family: ui-monospace, Consolas, monospace; }
.cw-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-act { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.cw-btn { font-size: 11px; line-height: 20px; padding: 0 8px; border-radius: 4px; border: 1px solid rgba(127,127,127,.4); background: transparent; color: inherit; cursor: pointer; }
.cw-btn:disabled { opacity: .4; cursor: default; }
.cw-btn.primary { border-color: rgba(64,150,90,.65); }
.cw-err { color: #c44; }
`;

    function injectStyles() {
      const existing = document.querySelector(`style[data-plugin="${PACKAGE_ID}"]`);
      if (existing) existing.remove();
      const tag = document.createElement("style");
      tag.dataset["plugin"] = PACKAGE_ID;
      tag.dataset["pluginCss"] = `${PACKAGE_ID}/client.css`;
      tag.textContent = CSS;
      document.head.append(tag);
      return () => tag.remove();
    }

    function panelUrl() {
      return new URL("./brigade/panel", document.baseURI).toString();
    }

    function approveUrl() {
      return new URL("./brigade/approve", document.baseURI).toString();
    }

    async function loadPanel() {
      const response = await fetch(panelUrl(), { headers: { accept: "application/json" } });
      const body = await response.json();
      if (!body.ok) throw new Error(body.message || `panel failed (${response.status})`);
      return body;
    }

    async function postApprove(payload, token) {
      const response = await fetch(approveUrl(), {
        method: "POST",
        headers: { "content-type": "application/json", "x-brigade-token": token ?? "" },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(body.message || `approve failed (${response.status})`);
      return body;
    }

    function ProgressBar(props) {
      const filled = Math.max(0, Math.min(1, props.done / Math.max(1, props.total)));
      return React.createElement("div", { className: "cw-bar", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": props.total, "aria-valuenow": props.done },
        React.createElement("i", { style: { width: `${Math.round(filled * 100)}%` } }));
    }

    function NodeRow(props) {
      const node = props.node;
      const needsApproval = node.status === "planned" || props.stale;
      return React.createElement("div", { className: "cw-row" },
        React.createElement("span", { className: `cw-pill ${node.status}` }, node.status),
        React.createElement("span", { className: "cw-id" }, node.task_id),
        React.createElement("span", { className: "cw-name", title: node.title }, node.title ?? ""),
        needsApproval
          ? React.createElement("button", {
              className: "cw-btn",
              disabled: props.busy || props.approveDisabled,
              title: props.approveDisabled ? "Panel approval is disabled — run /brigade approve" : props.stale ? "Approval older than 24h — renew it" : "Start this step",
              onClick: () => props.onApprove(node.task_id),
            }, props.stale ? "renew" : "approve")
          : null);
    }

    function brigadeTab() {
      const [state, setState] = React.useState({ loading: true, error: undefined, data: undefined });
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState("");
      const tokenRef = React.useRef("");
      const rootRef = React.useRef("");

      const refresh = React.useCallback(async () => {
        try {
          const data = await loadPanel();
          tokenRef.current = typeof data.token === "string" ? data.token : "";
          rootRef.current = typeof data.root === "string" ? data.root : "";
          setState({ loading: false, error: undefined, data });
        } catch (error) {
          setState({ loading: false, error: error instanceof Error ? error.message : String(error), data: undefined });
        }
      }, []);

      React.useEffect(() => {
        let stopped = false;
        let timer;
        const tick = async () => {
          await refresh();
          if (!stopped) timer = setTimeout(tick, POLL_MS);
        };
        tick();
        return () => {
          stopped = true;
          if (timer !== undefined) clearTimeout(timer);
        };
      }, [refresh]);

      const approve = React.useCallback(async (payload) => {
        setBusy(true);
        setMessage("");
        try {
          const body = await postApprove({ ...payload, root: rootRef.current }, tokenRef.current);
          setState({ loading: false, error: undefined, data: { ok: true, root: body.root, text: body.text, panel: body.panel } });
          setMessage(body.message ?? "approved");
        } catch (error) {
          setMessage(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      }, []);

      if (state.loading) return React.createElement("div", { className: "cw-panel cw-muted" }, "loading brigade…");
      if (state.error || !state.data?.panel) {
        return React.createElement("div", { className: "cw-panel" },
          React.createElement("div", { className: "cw-title" }, "brigade"),
          React.createElement("div", { className: "cw-err" }, state.error ?? "no panel data"),
          React.createElement("div", { className: "cw-muted" }, "Run brigade_plan in a session of the repository first."));
      }

      const snap = state.data.panel;
      const approveEnabled = snap.approval_enabled !== false;
      const staleIds = new Set(snap.approvals.pending.filter((item) => item.stale).map((item) => item.task_id));
      const pending = snap.approvals.pending;

      return React.createElement("div", { className: "cw-panel" },
        React.createElement("div", { className: "cw-head" },
          React.createElement("span", { className: "cw-title" }, "brigade"),
          React.createElement("span", { className: "cw-muted" }, `${snap.progress.done}/${snap.progress.total} · ${snap.tier}`)),
        React.createElement(ProgressBar, { done: snap.progress.done, total: snap.progress.total }),
        pending.length > 0
          ? React.createElement("div", { className: "cw-act" },
              React.createElement("span", { className: "cw-err" }, `${pending.length} step(s) await a human approval`),
              approveEnabled
                ? React.createElement("button", { className: "cw-btn primary", disabled: busy, onClick: () => approve({ all: true }) }, "Approve all")
                : React.createElement("span", { className: "cw-muted" }, "panel approval disabled — run /brigade approve"),
              React.createElement("button", { className: "cw-btn", disabled: busy, onClick: () => { setMessage(""); refresh(); } }, "Refresh"))
          : React.createElement("div", { className: "cw-act" },
              React.createElement("span", { className: "cw-muted" }, "no approval pending"),
              React.createElement("button", { className: "cw-btn", disabled: busy, onClick: () => refresh() }, "Refresh")),
        message !== "" ? React.createElement("div", { className: "cw-muted" }, message) : null,
        React.createElement("div", { className: "cw-muted cw-id" }, snap.next),
        ...snap.nodes.map((node) => React.createElement(NodeRow, {
          key: node.task_id,
          node,
          stale: staleIds.has(node.task_id),
          busy,
          approveDisabled: !approveEnabled,
          onApprove: (id) => approve({ ids: [id] }),
        })),
        snap.truncated ? React.createElement("div", { className: "cw-muted" }, "… more nodes (see /brigade panel)") : null);
    }

    /**
     * Stage 1: the tab type (so users can open it from the right rail's guide).
     * Stage 2: the pane body; `key` must equal stage 1 `id`.
     */
    function registerRightTab(ctx) {
      const registry = ctx.sidebarRightTabs;
      if (registry === undefined || typeof registry.register !== "function") return;
      try {
        ctx.effect(() => registry.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: "extension",
          title: () => "brigade",
          guide: [{
            order: 60,
            title: () => "brigade",
            description: () => "协作树进度与待办审批（点击即可批准）",
          }],
        }), "brigade: right tab type");
      } catch {
        return;
      }
      ctx.slots.inject("sidebar.right.pane.tab", () => {
        const dispose = ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, brigadeTab);
        return dispose;
      });
    }

    function apply(ctx) {
      ctx.effect(() => injectStyles(), "brigade: styles");
      registerRightTab(ctx);
    }

    exports.apply = apply;
    exports.inject = ["slots", "sidebarRightTabs"];
    return module.exports;
  },
});
