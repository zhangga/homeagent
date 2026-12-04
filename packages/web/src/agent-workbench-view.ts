import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { codexReasoningEffortsForModel, EXECUTION_POLICY_ISSUE_LABELS, NATIVE_SESSION_ISSUE_LABELS } from "@homeagent/llm";
import {
  AGENT_DEFAULT_MODEL_HELP,
  agentDetailUrl,
  agentDefaultModelLabel,
  reasoningEffortsForEditor,
  type AgentFieldErrors,
  type AgentWorkbenchView,
} from "./agent-workbench.ts";
import { agentOverviewView } from "./agent-overview-view.ts";
import { agentActivityPanel } from "./agent-activity-view.ts";

const STATUS_LABELS = {
  awaiting_approval: "待审批",
  queued: "排队中",
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  timed_out: "已超时",
  recorded: "已记录",
} as const;

const PERMISSION_LABELS: Record<string, string> = {
  "read-only": "只读",
  write: "工作区可写",
  full: "完全访问",
};

const REASONING_LABELS: Record<string, string> = {
  none: "无",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
  ultra: "极致（Ultra）",
};

function providerOptionStatus(
  provider: AgentWorkbenchView["providers"][number],
): string {
  if (!provider.available) return `不可用：${provider.detail}`;
  if (
    provider.nativeSessions === false
    && provider.nativeSessionIssue === "windows-elevated-sandbox-required"
  ) {
    return "安全沙箱待设置";
  }
  if (provider.nativeSessions === false) return "原生话题隔离未通过";
  return "CLI 就绪";
}


function errorFor(
  errors: AgentFieldErrors,
  field: keyof AgentFieldErrors,
): HtmlEscapedString | Promise<HtmlEscapedString> | "" {
  const message = errors[field];
  return message
    ? html`<p class="agent-field-error" id="agent-${field}-error">${message}</p>`
    : "";
}

function invalidAttrs(errors: AgentFieldErrors, field: keyof AgentFieldErrors): {
  invalid: string;
  describedBy: string;
} {
  return errors[field]
    ? { invalid: "true", describedBy: `agent-${field}-error` }
    : { invalid: "false", describedBy: "" };
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(timestamp);
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function agentRecentRunsView(view: AgentWorkbenchView) {
  if (!view.inspector || !view.selected) return html``;
  return html`<section class="agent-recent-runs" aria-labelledby="agent-recent-runs-heading">
        <div class="agent-runs-heading">
          <h2 id="agent-recent-runs-heading">
            最近运行
            <span class="agent-count">${view.inspector!.runTotal}</span>
          </h2>
        </div>
        ${view.inspector!.runs.length > 0
          ? html`
            <div class="agent-run-list" aria-label="最近运行">
              ${view.inspector!.runs.map((run) => html`
                <div class="agent-run-item ${run.status}">
                  <a
                    class="agent-run-link"
                    href="${run.href}"
                    aria-label="${STATUS_LABELS[run.status]}：${run.taskName}，${run.space}，${run.provider} / ${run.model}"
                  >
                    <span class="agent-run-icon" aria-hidden="true">
                      ${run.status === "recorded"
                        ? "◆"
                        : run.status === "awaiting_approval"
                        ? "?"
                        : run.status === "succeeded"
                        ? "✓"
                        : run.status === "running" || run.status === "queued"
                          ? "…"
                          : run.status === "timed_out"
                            ? "!"
                            : run.status === "cancelled"
                              ? "–"
                              : "×"}
                    </span>
                    <span class="agent-run-copy">
                      <span class="agent-run-primary">
                        ${run.kind === "chat"
                          ? html`Chat · ${run.topic}`
                          : run.retryable && run.error
                            ? run.error
                            : run.taskName}
                      </span>
                      <span class="agent-run-secondary">
                        <span class="agent-run-status-text">${STATUS_LABELS[run.status]}</span>
                        ${run.kind === "chat" && run.deliveryStatus === "failed"
                          ? " · 投递失败"
                          : run.kind === "chat"
                            && run.status === "succeeded"
                            && run.deliveryStatus === "pending"
                            ? " · 待投递"
                            : ""}
                        ${run.status === "queued"
                          ? html` · 队列第 ${run.queuePosition ?? "—"} 位${
                              run.queueReason ? ` · 等待 ${run.queueReason}` : ""
                            }`
                          : ""}
                        · ${run.retryable && run.error ? html`${run.taskName} · ` : ""}
                        ${run.space} · ${run.provider} / ${run.model}
                      </span>
                    </span>
                    <time class="agent-run-time" datetime="${new Date(run.startedAt).toISOString()}">
                      ${formatTime(run.startedAt)}
                    </time>
                    <span class="agent-run-open" aria-hidden="true">↗</span>
                  </a>
                  ${run.retryable ? html`
                    <form method="post" action="${run.kind === "chat"
                      ? `/chats/runs/${encodeURIComponent(run.id)}/retry`
                      : `/tasks/runs/${encodeURIComponent(run.id)}/retry`}">
                      <button
                        type="submit"
                        class="agent-run-retry"
                        aria-label="${run.kind === "chat" ? "重试 Chat" : "重试任务"}：${run.taskName}"
                      >重试</button>
                    </form>
                  ` : ""}
                </div>
              `)}
            </div>
          `
          : html`<div class="agent-runs-empty">还没有由此 Agent 处理的 Chat 或研究任务</div>`}
        ${view.inspector!.hasMoreRuns ? html`
          <a
            class="agent-load-more"
            href="${agentDetailUrl(view.selected!.id, { edit: view.mode === "edit", runs: Math.min(100, view.inspector!.runLimit + 20) })}"
          >加载更多（${view.inspector!.runs.length} / ${view.inspector!.runTotal}）</a>
        ` : ""}
      </section>`;
}

const paneSizing = raw(`<script>(function () {
  var root = document.querySelector('.agent-workbench');
  if (!root) return;
  function setupResize(handle, variable, storageKey, startValue, min, max, invert) {
    if (!handle) return;
    function setWidth(value) {
      var next = Math.min(max, Math.max(min, value));
      root.style.setProperty(variable, next + 'px');
      handle.setAttribute('aria-valuenow', String(Math.round(next)));
      return next;
    }
    handle.addEventListener('keydown', function (event) {
      if (window.innerWidth < 1180 || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      event.preventDefault();
      var current = parseFloat(getComputedStyle(root).getPropertyValue(variable)) || startValue;
      var direction = event.key === 'ArrowRight' ? 1 : -1;
      var next = setWidth(current + direction * (invert ? -10 : 10));
      try { localStorage.setItem(storageKey, next + 'px'); } catch (_) {}
    });
    handle.addEventListener('pointerdown', function (event) {
      if (window.innerWidth < 1180) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      handle.classList.add('dragging');
      var startX = event.clientX;
      var style = getComputedStyle(root);
      var current = parseFloat(style.getPropertyValue(variable)) || startValue;
      function move(moveEvent) {
        var delta = (moveEvent.clientX - startX) * (invert ? -1 : 1);
        setWidth(current + delta);
      }
      function done() {
        handle.classList.remove('dragging');
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', done);
        try {
          localStorage.setItem(storageKey, root.style.getPropertyValue(variable));
        } catch (_) {}
      }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', done);
    });
  }
  var LIST_WIDTH_KEY = 'homeagent.agents.workbench.v1.list-width';
  var INSPECTOR_WIDTH_KEY = 'homeagent.agents.workbench.v1.inspector-width';
  try {
    var listWidth = localStorage.getItem(LIST_WIDTH_KEY);
    var inspectorWidth = localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (listWidth) root.style.setProperty('--agent-list-width', listWidth);
    if (inspectorWidth) root.style.setProperty('--agent-inspector-width', inspectorWidth);
  } catch (_) {}
  setupResize(document.querySelector('[data-resize="list"]'), '--agent-list-width', LIST_WIDTH_KEY, 244, 200, 360, false);
  setupResize(document.querySelector('[data-resize="inspector"]'), '--agent-inspector-width', INSPECTOR_WIDTH_KEY, 324, 260, 420, true);

})();</script>`);

export function agentWorkbenchView(
  view: AgentWorkbenchView,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const values = view.editor;
  const isEditing = view.mode === "edit" && view.selected;
  const hasEditor = view.mode !== "empty";
  const formAction = isEditing
    ? `/agents/${encodeURIComponent(view.selected!.id)}`
    : "/agents";
  const cancelHref = isEditing
    ? `/agents/${encodeURIComponent(view.selected!.id)}`
    : "/agents";

  const listItems = view.list.map((agent) => html`
    <a
      class="agent-list-item ${agent.selected ? "active" : ""}"
      data-agent-id="${agent.id}"
      data-agent-active="${agent.running || agent.queued}"
      data-agent-idle-label="${agent.readinessLabel}"
      data-agent-idle-state="${agent.readiness}"
      href="/agents/${encodeURIComponent(agent.id)}"
      aria-current="${agent.selected ? "page" : "false"}"
    >
      <div class="agent-list-name-row">
        <span class="agent-status-mark ${agent.running ? "running" : agent.queued ? "queued" : agent.readiness}" aria-hidden="true"></span>
        <span class="agent-list-name">${agent.name}</span>
      </div>
      <div class="agent-list-meta">
        <span data-agent-status>${agent.running ? "任务运行中" : agent.queued ? "任务排队中" : agent.readinessLabel}</span>
        ${isEditing ? html`<span>${agent.providerName}</span><span>${agent.modelLabel}</span>` : ""}
      </div>
    </a>
  `);

  const listPane = html`<aside class="agent-pane agent-list-pane" data-pane="agent-list" aria-label="Agent 列表">
        <div class="agent-pane-header">
          <div>
            ${view.mode === "empty" ? html`<h1 class="agent-pane-title">Agent 助手</h1>` : html`<div class="agent-pane-title">Agent 助手</div>`}
            <span class="agent-count">${view.list.length} 个</span>
          </div>
          <a class="agent-icon-button" href="/agents/new" aria-label="新建 Agent">+</a>
        </div>
        <nav class="agent-list" aria-label="选择 Agent">
          ${listItems.length > 0
            ? listItems
            : html`<div class="agent-empty-list">还没有 Agent</div>`}
        </nav>
        <div
          class="agent-resizer agent-resizer-list"
          data-resize="list"
          role="separator"
          tabindex="0"
          aria-label="调整 Agent 列表宽度"
          aria-orientation="vertical"
          aria-valuemin="200"
          aria-valuemax="360"
          aria-valuenow="244"
        ></div>
      </aside>`;
  const activityQuery = new URLSearchParams();
  if (view.selected) {
    activityQuery.set("agent", view.selected.id);
    activityQuery.set("runs", String(view.inspector?.runLimit ?? 20));
    if (isEditing) activityQuery.set("edit", "1");
  }
  const activity = view.activity ? agentActivityPanel(view.activity,
    view.selected ? `/agents/activity?${activityQuery}` : "/agents/activity") : "";
  if (view.mode === "overview") {
    return html`<div class="agent-workbench has-editor is-overview">
        ${listPane}
        <article class="agent-pane agent-overview-pane"><div class="overview-inner">
          ${agentOverviewView(view)}
          <div id="agent-recent-runs">${agentRecentRunsView(view)}</div>
          ${activity ? html`<details class="overview-activity"><summary>所有助手的运行动态</summary>${activity}</details>` : ""}
        </div></article>
      </div>${paneSizing}`;
  }

  const providerOptions = [...view.providers];
  if (values.provider && !providerOptions.some((provider) => provider.id === values.provider)) {
    providerOptions.push({
      id: values.provider as never,
      name: values.provider,
      bin: values.provider,
      available: false,
      detail: "未检测到此 CLI",
    });
  }
  const selectedProviderModels = view.models[values.provider] ?? [];
  const modelOptions = selectedProviderModels.map((model) => html`
    <option value="${model}" ${model === values.model ? "selected" : ""}>${model}</option>
  `);
  if (isEditing && values.model && !view.errors.model && !selectedProviderModels.includes(values.model)) {
    modelOptions.push(html`<option value="${values.model}" selected>${values.model}（已保存）</option>`);
  }
  const reasoningEfforts = reasoningEffortsForEditor(values, view.defaults);
  const reasoningOptions = reasoningEfforts.map((effort) => html`
    <option value="${effort}" ${effort === values.reasoningEffort ? "selected" : ""}>
      ${REASONING_LABELS[effort] ?? effort}
    </option>
  `);

  const nameAttrs = invalidAttrs(view.errors, "name");
  const instructionAttrs = invalidAttrs(view.errors, "instruction");
  const providerAttrs = invalidAttrs(view.errors, "provider");
  const modelAttrs = invalidAttrs(view.errors, "model");
  const reasoningAttrs = invalidAttrs(view.errors, "reasoningEffort");
  const visibilityAttrs = invalidAttrs(view.errors, "visibility");
  const permissionAttrs = invalidAttrs(view.errors, "permission");
  const executionModeAttrs = invalidAttrs(view.errors, "executionMode");
  const executionModeField = html`
    <div class="agent-property-field" data-codex-mode ${values.provider !== "codex" ? "hidden" : ""}>
      <label class="agent-property-label" for="agent-execution-mode">执行模式 <span class="agent-property-hint">仅 Codex</span></label>
      <div class="agent-property-control">
        <select id="agent-execution-mode" name="executionMode" form="agent-editor-form"
          ${values.provider !== "codex" ? "disabled" : ""} aria-invalid="${executionModeAttrs.invalid}" aria-describedby="${executionModeAttrs.describedBy}">
          ${values.permission === "full" && !values.executionMode ? html`<option value="" selected>旧 full 配置：请选择模式并重新确认</option>` : ""}
          <option value="isolated" ${values.executionMode === "isolated" || (!values.executionMode && values.permission !== "full") ? "selected" : ""}>隔离模式（默认）</option>
          <option value="local-full-access" ${values.executionMode === "local-full-access" ? "selected" : ""}>本机完全访问（无沙箱）</option>
        </select>
        ${errorFor(view.errors, "executionMode")}
        <p class="agent-field-hint">完全访问使用 full，可能访问工作目录外文件和网络；保存草稿不会授权，发布前须单独确认。切回隔离请明确选择 read-only 或 write，不自动降级。</p>
      </div>
    </div>`;
  const workdirAttrs = invalidAttrs(view.errors, "workdir");
  const skillsAttrs = invalidAttrs(view.errors, "skills");

  const selectedProvider = providerOptions.find((provider) => provider.id === values.provider);
  const taskExecutionOpen = Boolean(view.errors.executionMode || view.errors.permission || view.errors.workdir);
  const skillSelector = html`
    <details class="agent-skill-selector" ${view.errors.skills ? "open" : ""}>
      <summary class="agent-skill-summary">
        <div class="agent-skill-summary-copy">
          <h3 id="agent-skills-heading">Skills 自动加载</h3>
          <p>普通聊天和任务会自动获得当前 Provider 兼容的全部本机 Skills，无需逐个固定；下方选择仅用于保留旧 Agent 配置。</p>
        </div>
        <span class="agent-skill-pinned-count" id="agent-skill-pinned-count">
          ${view.skillCatalog.selected.length} 个历史固定项
        </span>
      </summary>
      <div class="agent-skill-panel">
        <input type="hidden" name="skillSelectorPresent" value="1" form="agent-editor-form" />
        <div class="agent-skill-toolbar">
          <label class="agent-visually-hidden" for="agent-skill-search">搜索 Skills</label>
          <input
            id="agent-skill-search"
            type="search"
            placeholder="搜索共享 Skill"
            autocomplete="off"
          />
          <span>${view.skillCatalog.rows.length} 个共享能力（均自动可用）</span>
          <button
            class="agent-skill-refresh"
            type="submit"
            form="agent-skill-refresh-form"
          >刷新目录</button>
        </div>
      <div
        class="agent-skill-chips"
        id="agent-skill-chips"
        aria-label="历史固定的 Skills"
        ${view.skillCatalog.selected.length === 0 ? "hidden" : ""}
      >
          ${view.skillCatalog.selected.map((selection) => html`
            <label class="agent-skill-chip ${selection.status}">
              ${selection.status === "missing" || selection.status === "provider-native" ? html`
                <input
                  type="checkbox"
                  name="skillSourceKeys"
                  value="${selection.sourceKey ?? ""}"
                  form="agent-editor-form"
                  checked
                />
              ` : selection.status === "legacy" ? html`
                <input
                  type="checkbox"
                  name="legacySkillNames"
                  value="${selection.name}"
                  form="agent-editor-form"
                  checked
                />
              ` : ""}
              <span>${selection.name}</span>
              <small>${selection.statusLabel}</small>
              ${selection.status === "selected" ? html`
                <button
                  type="button"
                  aria-label="移除 ${selection.name}"
                  data-remove-skill="${selection.sourceKey ?? ""}"
                >×</button>
              ` : ""}
            </label>
          `)}
      </div>
      <p
        class="agent-skill-empty-selection"
        id="agent-skill-empty-selection"
        ${view.skillCatalog.selected.length > 0 ? "hidden" : ""}
      >无需固定；运行时会从共享目录和 Provider 原生目录中按需选择。</p>
      <div
        class="agent-skill-list"
        id="agent-skills"
        aria-invalid="${skillsAttrs.invalid}"
        aria-describedby="${skillsAttrs.describedBy}"
      >
        ${view.skillCatalog.rows.length > 0
          ? view.skillCatalog.rows.map((row) => html`
              <label
                class="agent-skill-row status-${row.status}"
                data-skill-row
                data-skill-search="${`${row.name} ${row.description} ${row.sourceLabel}`.toLowerCase()}"
                data-skill-name="${row.name}"
                data-skill-providers="${row.providerIds.join(",")}"
                data-skill-base-status="${row.status}"
              >
                <input
                  type="checkbox"
                  name="skillSourceKeys"
                  value="${row.sourceKey}"
                  form="agent-editor-form"
                  ${row.selected ? "checked" : ""}
                  ${row.status === "invalid" ? "disabled" : ""}
                />
                <span class="agent-skill-row-copy">
                  <span class="agent-skill-title-line">
                    <strong>${row.name}</strong>
                    <span class="agent-skill-status">${row.statusLabel}</span>
                  </span>
                  <span class="agent-skill-description">${row.description || "未提供说明"}</span>
                  <span class="agent-skill-meta">
                    <code>${row.sourceLabel}</code>
                    ${row.sourceCount > 1 ? html`<span>${row.sourceCount} 个同内容来源</span>` : ""}
                  </span>
                  ${row.diagnostics.length > 0 ? html`
                    <details>
                      <summary>查看诊断</summary>
                      ${row.diagnostics.map((diagnostic) => html`<p>${diagnostic}</p>`)}
                    </details>
                  ` : ""}
                </span>
              </label>
            `)
          : html`
              <div class="agent-skill-empty">
                <strong>尚未发现共享 Skill</strong>
                <span>请将共享能力安装到 ~/.agents/skills，然后刷新目录。</span>
              </div>
            `}
      </div>
      ${errorFor(view.errors, "skills")}
      ${view.skillCatalog.diagnostics.length > 0 ? html`
        <details class="agent-skill-scan-diagnostics">
          <summary>扫描诊断（${view.skillCatalog.diagnostics.length}）</summary>
          ${view.skillCatalog.diagnostics.map((diagnostic) => html`<p>${diagnostic}</p>`)}
        </details>
      ` : ""}
      </div>
    </details>
  `;

  const createEditor = html`
    <div class="agent-pane-header agent-editor-header">
      <div class="agent-editor-heading">
        <a class="agent-mobile-back" href="/agents?view=list" aria-label="返回 Agent 列表">返回</a>
        <div class="agent-create-name-wrap">
          <label class="agent-visually-hidden" for="agent-name">Agent 名称</label>
          <input
            class="agent-create-name"
            id="agent-name"
            name="name"
            form="agent-editor-form"
            type="text"
            value="${values.name}"
            maxlength="100"
            required
            aria-invalid="${nameAttrs.invalid}"
            aria-describedby="${nameAttrs.describedBy}"
            aria-label="Agent 名称"
            autocomplete="off"
            data-name-mode="${view.automaticName ? "automatic" : "manual"}"
          />
          ${errorFor(view.errors, "name")}
        </div>
        <span class="agent-save-state" id="agent-save-state">未保存</span>
      </div>
      <div class="agent-editor-actions">
        <a class="agent-secondary" href="${cancelHref}">取消</a>
        <button class="agent-primary" type="submit" form="agent-editor-form">
          创建 Agent
        </button>
      </div>
    </div>
    <div class="agent-editor-scroll">
      <div class="agent-form-intro agent-create-intro">
        <div>
          <h1>创建 Agent</h1>
          <p>配置回答人格，以及研究任务使用的本地 CLI。</p>
        </div>
        <div class="agent-create-readiness ${selectedProvider?.available ? "" : "unavailable"}">
          <span class="agent-status-mark ${selectedProvider?.available ? "ready" : "unavailable"}" aria-hidden="true"></span>
          <span data-provider-readiness>
            ${selectedProvider?.name ?? values.provider} · ${selectedProvider?.available ? "CLI 就绪" : "CLI 不可用"}
          </span>
        </div>
      </div>
      ${view.flash ? html`<div class="agent-flash" role="status">${view.flash}</div>` : ""}
      ${view.formError ? html`<div class="agent-form-alert" role="alert">${view.formError}</div>` : ""}
      <form method="post" action="${formAction}" id="agent-editor-form" class="agent-create-form stack">
        <div class="agent-field agent-create-field agent-create-instruction">
          <label class="agent-field-label" for="agent-instruction">
            职责说明
            <small>可选 · 注入回答与研究任务</small>
          </label>
          <div class="agent-field-control">
            <textarea
              id="agent-instruction"
              name="instruction"
              maxlength="20000"
              aria-invalid="${instructionAttrs.invalid}"
              aria-describedby="${instructionAttrs.describedBy}"
              placeholder="描述这个 Agent 的职责、判断原则和表达方式"
            >${values.instruction}</textarea>
            <p class="agent-field-hint"><span id="agent-instruction-count">${values.instruction.length}</span> / 20,000</p>
            ${errorFor(view.errors, "instruction")}
          </div>
        </div>

        <div class="agent-create-core-grid">
          <div class="agent-field agent-create-field">
            <label class="agent-field-label" for="agent-provider">
              本机 AI 工具
              <small>本机可用 CLI</small>
            </label>
            <div class="agent-field-control">
              <select
                id="agent-provider"
                name="provider"
                aria-invalid="${providerAttrs.invalid}"
                aria-describedby="${providerAttrs.describedBy}"
              >
                ${providerOptions.map((provider) => html`
                  <option
                    value="${provider.id}"
                    ${provider.id === values.provider ? "selected" : ""}
                    ${!provider.available && provider.id !== values.provider ? "disabled" : ""}
                  >
                    ${provider.name} · ${providerOptionStatus(provider)}
                  </option>
                `)}
              </select>
              ${errorFor(view.errors, "provider")}
            </div>
          </div>
          <div class="agent-field agent-create-field">
            <label class="agent-field-label" for="agent-model">
              模型
              <small>可继承 HomeAgent 全局模型</small>
            </label>
            <div class="agent-field-control">
              <select
                id="agent-model"
                name="model"
                aria-invalid="${modelAttrs.invalid}"
                aria-describedby="${["agent-model-help", modelAttrs.describedBy].filter(Boolean).join(" ")}"
              >
                <option value="" ${values.model === "" ? "selected" : ""}>${agentDefaultModelLabel(values.provider, view.defaults)}</option>
                ${modelOptions}
              </select>
              <p class="agent-field-hint" id="agent-model-help">${AGENT_DEFAULT_MODEL_HELP}</p>
              ${errorFor(view.errors, "model")}
            </div>
          </div>
          <div class="agent-field agent-create-field">
            <label class="agent-field-label" for="agent-visibility">
              可用范围
              <small>限制可绑定空间</small>
            </label>
            <div class="agent-field-control">
              <select
                id="agent-visibility"
                name="visibility"
                aria-invalid="${visibilityAttrs.invalid}"
                aria-describedby="${visibilityAttrs.describedBy}"
              >
                <option value="Team" ${values.visibility === "Team" ? "selected" : ""}>Team</option>
                <option value="Personal" ${values.visibility === "Personal" ? "selected" : ""}>Personal</option>
              </select>
              ${errorFor(view.errors, "visibility")}
            </div>
          </div>
          <div class="agent-field agent-create-field">
            <label class="agent-field-label" for="agent-reasoning-effort">
              推理强度
              <small>仅 Codex</small>
            </label>
            <div class="agent-field-control">
              <select
                id="agent-reasoning-effort"
                name="reasoningEffort"
                ${values.provider !== "codex" ? "disabled" : ""}
                aria-invalid="${reasoningAttrs.invalid}"
                aria-describedby="${reasoningAttrs.describedBy}"
              >
                <option value="" ${values.reasoningEffort === "" ? "selected" : ""}>继承本机 Codex CLI 推理强度</option>
                ${reasoningOptions}
              </select>
              ${errorFor(view.errors, "reasoningEffort")}
            </div>
          </div>
        </div>

        ${skillSelector}

        <details class="agent-task-execution" ${taskExecutionOpen ? "open" : ""}>
          <summary>
            <span class="agent-task-summary-copy">
              执行上下文
              <small>Permission 同时影响普通聊天和任务；提炼和后台学习不启用 Skills</small>
            </span>
          </summary>
          <div class="agent-task-fields">
            ${executionModeField}
            <div class="agent-field agent-create-field">
              <label class="agent-field-label" for="agent-permission">
                执行权限
                <small>本地 CLI 沙箱</small>
              </label>
              <div class="agent-field-control">
                <select
                  id="agent-permission"
                  name="permission"
                  required aria-invalid="${permissionAttrs.invalid}"
                  aria-describedby="${permissionAttrs.describedBy}"
                >
                  <option value="" disabled>请选择权限</option>
                  ${Object.entries(PERMISSION_LABELS).map(([permission, label]) => html`
                    <option value="${permission}" ${values.permission === permission ? "selected" : ""}>${label}</option>
                  `)}
                </select>
                ${errorFor(view.errors, "permission")}
                <p class="agent-field-hint">隔离模式的群话题仍须通过隔离检查；完全访问须使用 full 并明确确认，不能只修改权限。</p>
              </div>
            </div>
            <div class="agent-field agent-create-field">
              <label class="agent-field-label" for="agent-workdir">
                工作目录
                <small>Chat 和任务使用；可写与完全访问权限必填</small>
              </label>
              <div class="agent-field-control">
                <input
                  id="agent-workdir"
                  name="workdir"
                  type="text"
                  value="${values.workdir}"
                  maxlength="2048"
                  placeholder="~/work/project"
                  aria-invalid="${workdirAttrs.invalid}"
                  aria-describedby="${workdirAttrs.describedBy}"
                  autocomplete="off"
                />
                ${errorFor(view.errors, "workdir")}
              </div>
            </div>
          </div>
        </details>
      </form>
    </div>
  `;

  const editOrEmptyEditor = hasEditor ? html`
    <div class="agent-pane-header agent-editor-header agent-edit-bar">
      <div class="agent-editor-heading">
        <h2 class="agent-pane-title">编辑助手</h2>
        <span class="agent-save-state" id="agent-save-state">未保存</span>
        ${isEditing && view.revision
          ? html`<span class="agent-count">线上 v${view.revision.publishedRevisionNumber ?? "—"}</span>
              ${view.revision.draftRevisionId ? html`<span class="badge general">有未发布草稿</span>` : ""}`
          : ""}
      </div>
      <div class="agent-editor-actions">
        <a class="agent-secondary" href="${cancelHref}">返回概览</a>
        <button type="button" class="agent-secondary agent-inspector-toggle" data-inspector-toggle aria-controls="agent-inspector">模型与执行参数</button>
        ${isEditing ? html`
          <button class="agent-secondary" type="submit" form="agent-editor-form" name="agentAction" value="draft">保存草稿</button>
          <button
            class="agent-primary"
            type="submit"
            form="agent-editor-form"
            name="agentAction"
            value="publish"
          >${values.executionMode === "local-full-access" ? "继续：确认发布" : "发布"}</button>
        ` : html`<button class="agent-primary" type="submit" form="agent-editor-form">创建 Agent</button>`}
      </div>
    </div>
    <div class="agent-editor-scroll agent-editor-context">
      ${view.flash ? html`<div class="agent-flash" role="status">${view.flash}</div>` : ""}
      ${view.formError ? html`<div class="agent-form-alert" role="alert">${view.formError}</div>` : ""}
      <form method="post" action="${formAction}" id="agent-editor-form" class="agent-context-form">
        ${isEditing && view.revision?.headRevisionId
          ? html`<input type="hidden" name="expectedHeadRevisionId" value="${view.revision.headRevisionId}" />`
          : ""}
        <div class="agent-edit-name-wrap">
          <label class="agent-context-label" for="agent-name">助手名称</label>
          <input class="agent-edit-name" id="agent-name" type="text" name="name"
            value="${values.name}" placeholder="例如：研究助手" maxlength="100" required
            aria-invalid="${nameAttrs.invalid}" aria-describedby="${nameAttrs.describedBy}" autocomplete="off" />
          ${errorFor(view.errors, "name")}
        </div>
        <section class="agent-context-section" aria-labelledby="agent-instruction-label">
          <div class="agent-context-heading">
            <label class="agent-context-label" id="agent-instruction-label" for="agent-instruction">职责与工作指令</label>
            <span class="agent-field-hint"><span id="agent-instruction-count">${values.instruction.length}</span> / 20,000</span>
          </div>
          <div class="agent-field-control">
            <textarea
              id="agent-instruction"
              name="instruction"
              maxlength="20000"
              aria-invalid="${instructionAttrs.invalid}"
              aria-describedby="${instructionAttrs.describedBy}"
              placeholder="描述这个 Agent 的职责、判断原则和表达方式"
            >${values.instruction}</textarea>
            ${errorFor(view.errors, "instruction")}
          </div>
        </section>
      </form>
      ${skillSelector}
      <div id="agent-recent-runs">${agentRecentRunsView(view)}</div>
    </div>
  ` : html`
    <div class="agent-empty-editor">
      <div>
        <h1>${view.list.length > 0 ? "选择一个 Agent" : "还没有 Agent"}</h1>
        <p>${view.list.length > 0
          ? "从左侧列表选择要查看或编辑的 Agent。"
          : "创建一个 Agent，为空间配置专属指令和本地 CLI。"}</p>
        ${view.list.length > 0
          ? ""
          : html`<a class="agent-primary btn" href="/agents/new">创建第一个 Agent</a>`}
      </div>
    </div>
  `;

  const editor = view.mode === "create" ? createEditor : editOrEmptyEditor;

  const inspector = view.inspector ? html`
    <div class="agent-pane-header">
      <h2 class="agent-pane-title">Agent 设置</h2>
      <button type="button" class="agent-icon-button agent-inspector-toggle" data-inspector-toggle aria-controls="agent-inspector" aria-label="关闭参数">×</button>
    </div>
    <div class="agent-inspector-content">
      <section class="agent-inspector-section agent-properties-section">
        <h3 class="agent-inspector-label">模型与执行参数</h3>
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-provider">本机 AI 工具</label>
          <div class="agent-property-control">
            <select
              id="agent-provider"
              name="provider"
              form="agent-editor-form"
              aria-invalid="${providerAttrs.invalid}"
              aria-describedby="${providerAttrs.describedBy}"
            >
              ${providerOptions.map((provider) => html`
                <option
                  value="${provider.id}"
                  ${provider.id === values.provider ? "selected" : ""}
                  ${!provider.available && provider.id !== values.provider ? "disabled" : ""}
                >
                  ${provider.name} · ${providerOptionStatus(provider)}
                </option>
              `)}
            </select>
            ${errorFor(view.errors, "provider")}
          </div>
        </div>
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-model">模型</label>
          <div class="agent-property-control">
            <select
              id="agent-model"
              name="model"
              form="agent-editor-form"
              aria-invalid="${modelAttrs.invalid}"
              aria-describedby="${["agent-model-help", modelAttrs.describedBy].filter(Boolean).join(" ")}"
            >
              <option value="" ${values.model === "" ? "selected" : ""}>${agentDefaultModelLabel(values.provider, view.defaults)}</option>
              ${modelOptions}
            </select>
            <p class="agent-field-hint" id="agent-model-help">${AGENT_DEFAULT_MODEL_HELP}</p>
            ${errorFor(view.errors, "model")}
          </div>
        </div>
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-reasoning-effort">
            推理强度
            <span class="agent-property-hint">仅 Codex</span>
          </label>
          <div class="agent-property-control">
            <select
              id="agent-reasoning-effort"
              name="reasoningEffort"
              form="agent-editor-form"
              ${values.provider !== "codex" ? "disabled" : ""}
              aria-invalid="${reasoningAttrs.invalid}"
              aria-describedby="${reasoningAttrs.describedBy}"
            >
              <option value="" ${values.reasoningEffort === "" ? "selected" : ""}>继承本机 Codex CLI 推理强度</option>
              ${reasoningOptions}
            </select>
            ${errorFor(view.errors, "reasoningEffort")}
          </div>
        </div>
        ${executionModeField}
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-permission">执行权限</label>
          <div class="agent-property-control">
            <select
              id="agent-permission"
              name="permission"
              form="agent-editor-form"
              required aria-invalid="${permissionAttrs.invalid}"
              aria-describedby="${permissionAttrs.describedBy}"
            >
              <option value="" disabled>请选择权限</option>
              ${Object.entries(PERMISSION_LABELS).map(([permission, label]) => html`
                <option value="${permission}" ${values.permission === permission ? "selected" : ""}>${label}</option>
              `)}
            </select>
            ${errorFor(view.errors, "permission")}
            <p class="agent-field-hint">隔离模式使用 read-only/write；本机完全访问使用 full，发布前须明确确认。</p>
          </div>
        </div>
      </section>
      <section class="agent-inspector-section agent-properties-section">
        <h3 class="agent-inspector-label">空间与工作目录</h3>
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-visibility">适用空间</label>
          <div class="agent-property-control">
            <select
              id="agent-visibility"
              name="visibility"
              form="agent-editor-form"
              aria-invalid="${visibilityAttrs.invalid}"
              aria-describedby="${visibilityAttrs.describedBy}"
            >
              <option value="Team" ${values.visibility === "Team" ? "selected" : ""}>团队空间</option>
              <option value="Personal" ${values.visibility === "Personal" ? "selected" : ""}>个人空间</option>
            </select>
            ${errorFor(view.errors, "visibility")}
          </div>
        </div>
        <div class="agent-property-field">
          <label class="agent-property-label" for="agent-workdir">工作目录</label>
          <div class="agent-property-control">
            <input
              id="agent-workdir"
              name="workdir"
              type="text"
              form="agent-editor-form"
              value="${values.workdir}"
              maxlength="2048"
              placeholder="~/work/project"
              aria-invalid="${workdirAttrs.invalid}"
              aria-describedby="${workdirAttrs.describedBy}"
              autocomplete="off"
            />
            ${errorFor(view.errors, "workdir")}
          </div>
        </div>
      </section>
      ${view.localExecution ? html`
        <section class="agent-inspector-section">
          <h3 class="agent-inspector-label">本机完全访问 · 未隔离</h3>
          <p class="agent-field-hint">${view.localExecution.confirmed ? `已确认 ${view.localExecution.confirmedScopes} 个 Chat 范围` : "当前发布版本等待本机确认"}；${view.localExecution.pendingScopes} 个范围待确认。</p>
          <p class="agent-field-hint">Task ${view.localExecution.taskExecutionEnabled ? "已允许，仍须逐次审批" : "未启用"}。CLI 已连接不代表实际模型调用或飞书权限已经验证；此处只显示已发布版本。</p>
          ${view.localExecution.confirmationUrl ? html`<p><a href="${view.localExecution.confirmationUrl}">查看完整范围并确认发布</a></p>` : ""}
          ${view.localExecution.activeGrants > 0 ? html`<form method="post" action="/agents/${encodeURIComponent(view.selected!.id)}/local-execution/revoke?edit=1"
            onsubmit="return confirm('撤销此 Agent 全部版本的完全访问确认并请求取消相关调用？已发生的外部效果不能回滚。')">
            <input type="hidden" name="csrfToken" value="${view.localExecution.csrfToken}" />
            <input type="hidden" name="expectedHeadRevisionId" value="${view.revision!.headRevisionId}" />
            <button class="agent-secondary" type="submit">撤销完全访问</button>
          </form>` : ""}
        </section>
      ` : ""}
      <section class="agent-inspector-section" id="agent-provider-status" aria-labelledby="agent-provider-status-title" tabindex="-1">
        <h3 class="agent-inspector-label" id="agent-provider-status-title">连接检测与恢复</h3>
        ${view.readiness ? html`
          <div class="agent-provider-recovery" data-agent-readiness="${view.readiness.snapshot.state}" aria-live="polite">
            <div class="agent-provider-recovery-title">${{
              unknown: "当前配置待检测", checking: "当前配置检测中", ready: "当前配置准备通过", unavailable: "当前配置准备未通过",
            }[view.readiness.snapshot.state]}</div>
            <p class="agent-field-hint">${view.readiness.snapshot.mode === "local-full-access" ? "本机完全访问 · 未隔离" : view.readiness.snapshot.mode === "isolated" ? "隔离模式" : "执行模式未确认"}；实际模型调用未验证。</p>
            ${view.readiness.snapshot.failure ? html`<p class="agent-field-hint">${view.readiness.snapshot.failure.stage === "execution-policy"
              ? EXECUTION_POLICY_ISSUE_LABELS[view.readiness.snapshot.failure.reason]
              : view.readiness.snapshot.failure.stage === "native-session" ? NATIVE_SESSION_ISSUE_LABELS[view.readiness.snapshot.failure.reason] : "冻结 Skill 副本容量超限"}</p>` : ""}
            <p class="agent-field-hint">${view.readiness.snapshot.reason === "configuration-changed" ? "配置、身份或目录已变化，请重新检测。" : view.readiness.snapshot.reason === "expired" ? "上次结果已过期，请重新检测。" : view.readiness.snapshot.reason === "check-failed" && !view.readiness.snapshot.failure ? "准备检查失败，请恢复 CLI 连接或检查执行配置后重试。" : "仅核验当前发布配置，不调用模型，不修改授权，也不设置 Windows 沙箱。"}</p>
            ${view.readiness.snapshot.checkedAt ? html`<p class="agent-field-hint">检查时间 ${formatTime(view.readiness.snapshot.checkedAt)} · 结果最多保留 60 秒，执行前仍重新核验。</p>` : ""}
            <form method="post" action="/agents/${encodeURIComponent(view.selected!.id)}/readiness?edit=1">
              <input type="hidden" name="csrfToken" value="${view.readiness.csrfToken}" />
              <input type="hidden" name="expectedPublishedRevisionId" value="${view.selected!.publishedRevisionId}" />
              <button type="submit" class="agent-secondary" ${view.readiness.snapshot.state === "checking" ? "disabled" : ""}>检测当前发布配置</button>
            </form>
          </div>` : ""}
        ${view.selected?.provider === "codex" ? html`<p class="agent-field-hint">连接、原生命令、执行授权和实际模型调用是独立状态；未请求的隔离能力保持未检测。</p>` : ""}
        ${view.inspector.provider.nativeCommandsLabel ? html`<p class="agent-field-hint">原生命令：${view.inspector.provider.nativeCommandsLabel}。机器诊断不覆盖上方的发布配置检查。</p>` : ""}
        <div class="agent-provider-state">
          <span class="agent-status-mark ${view.inspector.provider.available && !view.inspector.provider.recovery ? "ready" : "unavailable"}" aria-hidden="true"></span>
          <div>
            <div class="agent-provider-name">${view.inspector.provider.name} · ${view.inspector.provider.statusLabel}</div>
            <div class="agent-provider-detail">${view.inspector.provider.detail}</div>
          </div>
        </div>
        ${view.selected?.provider === "codex" && !view.inspector.provider.recovery ? html`<form method="post" action="/agents/${encodeURIComponent(view.selected.id)}/provider/recover?edit=1">
          <button type="submit" class="agent-secondary">${view.selected.executionMode === "local-full-access" ? "重新检测 CLI 连接" : "检测隔离能力"}</button>
        </form>` : ""}
        ${view.inspector.provider.recovery ? html`
          <div
            class="agent-provider-recovery"
            data-provider-recovery="${view.inspector.provider.recovery.kind}"
            data-windows-sandbox-status="${
              view.inspector.provider.recovery.kind === "codex-windows-sandbox"
              && view.inspector.provider.recovery.pending
                ? `/agents/${encodeURIComponent(view.selected!.id)}/provider/windows-sandbox/session`
                : ""
            }"
          >
            <div class="agent-provider-recovery-title">${view.inspector.provider.recovery.title}</div>
            <p class="agent-provider-recovery-copy">${view.inspector.provider.recovery.description}</p>
            ${view.inspector.provider.recovery.command
              ? html`<code class="agent-provider-command">${view.inspector.provider.recovery.command}</code>`
              : ""}
            <div class="agent-provider-recovery-actions">
              <form method="post" action="/agents/${encodeURIComponent(view.selected!.id)}/provider/${
                view.inspector.provider.recovery.kind === "codex-windows-sandbox"
                  ? "windows-sandbox"
                  : "recover"
              }?edit=1">
                ${view.inspector.provider.recovery.pending
                  ? html`<button type="submit" class="agent-primary" disabled>${view.inspector.provider.recovery.actionLabel}</button>`
                  : html`<button type="submit" class="agent-primary">${view.inspector.provider.recovery.actionLabel}</button>`}
              </form>
              ${view.inspector.provider.recovery.kind === "codex-windows-sandbox"
                ? ""
                : html`<a class="agent-provider-recovery-link" href="/settings">打开设置</a>`}
            </div>
          </div>
        ` : ""}
      </section>
      <section class="agent-inspector-section">
        <h3 class="agent-inspector-label">
          已绑定空间
          <span>${view.inspector.bindings.length}</span>
        </h3>
        ${view.inspector.bindings.length > 0
          ? view.inspector.bindings.map((binding) => html`
              <div class="agent-binding">
                <div class="agent-binding-title">${binding.label}</div>
                <div class="agent-binding-meta">${binding.typeLabel} · ${binding.detail}</div>
              </div>
            `)
          : html`<div class="agent-inspector-empty">尚未绑定任何空间</div>`}
      </section>
      ${isEditing && view.revision ? html`
        <section class="agent-inspector-section">
          <h3 class="agent-inspector-label">发布历史 <span>${view.revision.history.length}</span></h3>
          ${view.revision.history.map((revision) => html`
            <div class="agent-binding">
              <div class="agent-binding-title">
                v${revision.number} · ${revision.published ? "线上" : revision.draft ? "草稿" : revision.source}
              </div>
              <div class="agent-binding-meta">
                ${revision.provider} / ${revision.model} · ${PERMISSION_LABELS[revision.permission] ?? revision.permission}
                · ${formatTime(revision.createdAt)}
              </div>
              ${revision.executionMode ? html`<div class="agent-binding-meta">版本模式：${revision.executionMode === "local-full-access" ? "本机完全访问（未隔离）" : revision.executionMode === "isolated" ? "隔离模式" : "旧 full（未确认）"}</div>` : ""}
              ${!revision.published && revision.source !== "draft" ? html`
                <form
                  method="post"
                  action="/agents/${encodeURIComponent(view.selected!.id)}/revisions/${encodeURIComponent(revision.id)}/rollback"
                  onsubmit="return confirm('将此历史版本重新发布为一个新版本？')"
                >
                  ${view.revision?.headRevisionId
                    ? html`<input type="hidden" name="expectedHeadRevisionId" value="${view.revision.headRevisionId}" />`
                    : ""}
                  <button type="submit" class="agent-secondary">回滚到此版本</button>
                </form>
              ` : ""}
            </div>
          `)}
        </section>
      ` : ""}
      ${isEditing ? html`
        <section class="agent-inspector-section">
          <h3 class="agent-inspector-label">删除助手</h3>
          <p class="agent-delete-note">删除前会解除 ${view.inspector.bindings.length} 个空间绑定，绑定将回退到默认 AI。</p>
          <form
            id="agent-delete-form"
            method="post"
            action="/agents/${encodeURIComponent(view.selected!.id)}/delete"
            data-agent-name="${view.selected!.name}"
            data-binding-count="${view.inspector.bindings.length}"
          >
            <button type="submit" class="agent-danger">删除 Agent</button>
          </form>
        </section>
      ` : ""}
    </div>
    <div
      class="agent-resizer agent-resizer-inspector"
      data-resize="inspector"
      role="separator"
      tabindex="0"
      aria-label="调整 Agent 设置面板宽度"
      aria-orientation="vertical"
      aria-valuemin="260"
      aria-valuemax="420"
      aria-valuenow="324"
    ></div>
  ` : html`
    <div class="agent-pane-header">
      <h2 class="agent-pane-title">创建说明</h2>
    </div>
    <div class="agent-inspector-content">
      <section class="agent-inspector-section">
        <h3 class="agent-inspector-label">Provider status</h3>
        <div class="agent-inspector-empty">保存后显示 CLI 状态、空间绑定与最近任务运行。</div>
      </section>
    </div>
  `;

  const modelCatalog = scriptJson(view.models);
  const defaultModelLabels = scriptJson(Object.fromEntries(
    [...new Set([...providerOptions.map(provider => provider.id), ...Object.keys(view.models), values.provider])]
      .map(provider => [provider, agentDefaultModelLabel(provider, view.defaults)]),
  ));
  const generatedNames = scriptJson(view.generatedNames);
  const inheritedCodexModel = view.defaults.provider === "codex" ? view.defaults.model : "";
  const reasoningCatalog = scriptJson(Object.fromEntries(
    [...new Set(["", ...(view.models.codex ?? []), ...(values.model ? [values.model] : [])])]
      .map((model) => [
        model,
        codexReasoningEffortsForModel(model || inheritedCodexModel || undefined),
      ]),
  ));
  const reasoningLabels = scriptJson(REASONING_LABELS);
  const workbenchClasses = [
    "agent-workbench",
    hasEditor ? "has-editor" : "",
    view.mode === "create" ? "is-create" : "",
  ].filter(Boolean).join(" ");

  const script = raw(`<script>
(function () {
  var root = document.querySelector('.agent-workbench');
  if (!root) return;
  var form = document.getElementById('agent-editor-form');
  var saveState = document.getElementById('agent-save-state');
  var instruction = document.getElementById('agent-instruction');
  var instructionCount = document.getElementById('agent-instruction-count');
  var nameInput = document.getElementById('agent-name');
  var provider = document.getElementById('agent-provider');
  var model = document.getElementById('agent-model');
  var reasoning = document.getElementById('agent-reasoning-effort');
  var executionMode = document.getElementById('agent-execution-mode');
  var permission = document.getElementById('agent-permission');
  function syncExecutionMode(changed) {
    if (!executionMode || !provider || !permission) return;
    var codex = provider.value === 'codex';
    executionMode.disabled = !codex;
    executionMode.closest('[data-codex-mode]').hidden = !codex;
    var publish = document.querySelector('button[form="agent-editor-form"][name="agentAction"][value="publish"]');
    if (publish) publish.textContent = codex && executionMode.value === 'local-full-access' ? '继续：确认发布' : '发布';
    if (!codex || !changed) return;
    if (executionMode.value === 'local-full-access') permission.value = 'full';
    else if (permission.value === 'full') permission.value = '';
  }
  if (executionMode) executionMode.addEventListener('change', function () { syncExecutionMode(true); markDirty(); });
  if (provider) provider.addEventListener('change', function () { syncExecutionMode(false); });
  syncExecutionMode(false);
  var providerReadiness = document.querySelector('[data-provider-readiness]');
  var windowsSandboxStatus = document.querySelector(
    '[data-windows-sandbox-status]:not([data-windows-sandbox-status=""])'
  );
  var nameIsAutomatic = !!nameInput && nameInput.dataset.nameMode === 'automatic';
  var initial = form ? new FormData(form) : null;
  var initialText = initial ? new URLSearchParams(Array.from(initial.entries()).map(function (entry) {
    return [entry[0], String(entry[1])];
  })).toString() : '';
  var dirty = false;
  function pollWindowsSandbox() {
    if (!windowsSandboxStatus) return;
    fetch(windowsSandboxStatus.dataset.windowsSandboxStatus, {
      headers: { 'accept': 'application/json' },
      cache: 'no-store'
    }).then(function (response) {
      if (!response.ok) throw new Error('status unavailable');
      return response.json();
    }).then(function (session) {
      if (session.state === 'ready' || session.state === 'failed') {
        var next = new URL(window.location.href);
        next.searchParams.set('edit', '1');
        next.searchParams.set('ok', String(session.message || 'Codex 状态已更新'));
        window.location.replace(next.toString());
        return;
      }
      window.setTimeout(pollWindowsSandbox, 1000);
    }).catch(function () {
      window.setTimeout(pollWindowsSandbox, 1000);
    });
  }
  if (windowsSandboxStatus) window.setTimeout(pollWindowsSandbox, 1000);
  function markDirty() {
    if (!form) return;
    var current = new FormData(form);
    var currentText = new URLSearchParams(Array.from(current.entries()).map(function (entry) {
      return [entry[0], String(entry[1])];
    })).toString();
    dirty = currentText !== initialText;
    if (saveState) saveState.classList.toggle('visible', dirty);
  }
  if (form) {
    Array.from(form.elements).forEach(function (control) {
      control.addEventListener('input', markDirty);
      control.addEventListener('change', markDirty);
    });
    form.addEventListener('submit', function () { dirty = false; });
  }
  if (nameInput) {
    nameInput.addEventListener('input', function () {
      nameIsAutomatic = false;
      nameInput.dataset.nameMode = 'manual';
      markDirty();
    });
  }
  window.addEventListener('beforeunload', function (event) {
    if (!dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
  if (instruction && instructionCount) {
    instruction.addEventListener('input', function () {
      instructionCount.textContent = String(instruction.value.length);
    });
  }

  var MODELS = ${modelCatalog};
  var GENERATED_NAMES = ${generatedNames};
  var REASONING = ${reasoningCatalog};
  var REASONING_LABELS = ${reasoningLabels};
  function syncReasoning() {
    if (!provider || !model || !reasoning) return;
    var previous = reasoning.value;
    reasoning.disabled = provider.value !== 'codex';
    reasoning.replaceChildren();
    var inherited = document.createElement('option');
    inherited.value = '';
    inherited.textContent = '继承本机 Codex CLI 推理强度';
    reasoning.appendChild(inherited);
    if (reasoning.disabled) return;
    (REASONING[model.value] || []).forEach(function (effort) {
      var option = document.createElement('option');
      option.value = effort;
      option.textContent = REASONING_LABELS[effort] || effort;
      option.selected = effort === previous;
      reasoning.appendChild(option);
    });
  }
  if (provider && model) {
    provider.addEventListener('change', function () {
      if (nameInput && nameIsAutomatic && GENERATED_NAMES[provider.value]) {
        nameInput.value = GENERATED_NAMES[provider.value];
      }
      if (providerReadiness) {
        var selectedOption = provider.options[provider.selectedIndex];
        var readinessText = selectedOption ? selectedOption.textContent.trim() : provider.value;
        var ready = readinessText.indexOf('CLI 就绪') !== -1;
        providerReadiness.textContent = readinessText;
        var readinessContainer = providerReadiness.closest('.agent-create-readiness');
        if (readinessContainer) readinessContainer.classList.toggle('unavailable', !ready);
        var readinessMark = readinessContainer
          ? readinessContainer.querySelector('.agent-status-mark')
          : null;
        if (readinessMark) {
          readinessMark.classList.toggle('ready', ready);
          readinessMark.classList.toggle('unavailable', !ready);
        }
      }
      var previous = model.value;
      model.replaceChildren();
      var inherited = document.createElement('option');
      inherited.value = '';
      inherited.textContent = ${defaultModelLabels}[provider.value] || '由 CLI 自身选择默认模型';
      model.appendChild(inherited);
      (MODELS[provider.value] || []).forEach(function (modelId) {
        var option = document.createElement('option');
        option.value = modelId;
        option.textContent = modelId;
        option.selected = modelId === previous;
        model.appendChild(option);
      });
      syncReasoning();
      markDirty();
    });
    model.addEventListener('change', syncReasoning);
    syncReasoning();
  }

  var skillSearch = document.getElementById('agent-skill-search');
  var skillRows = Array.from(document.querySelectorAll('[data-skill-row]'));
  if (skillSearch) {
    skillSearch.addEventListener('input', function () {
      var query = skillSearch.value.trim().toLowerCase();
      skillRows.forEach(function (row) {
        row.hidden = !!query && String(row.dataset.skillSearch || '').indexOf(query) === -1;
      });
    });
  }
  var skillChips = document.getElementById('agent-skill-chips');
  var emptySkillSelection = document.getElementById('agent-skill-empty-selection');
  var skillPinnedCount = document.getElementById('agent-skill-pinned-count');
  function syncSelectedSkillChips() {
    if (!skillChips || !emptySkillSelection) return;
    skillChips.querySelectorAll('.agent-skill-chip.selected').forEach(function (chip) {
      chip.remove();
    });
    var activeCount = 0;
    skillChips.querySelectorAll(
      '.agent-skill-chip.missing, .agent-skill-chip.legacy, .agent-skill-chip.provider-native',
    )
      .forEach(function (chip) {
        var checkbox = chip.querySelector('input[type="checkbox"]');
        chip.hidden = !checkbox || !checkbox.checked;
        if (!chip.hidden) activeCount += 1;
      });
    skillRows.forEach(function (row) {
      var checkbox = row.querySelector('input[name="skillSourceKeys"]');
      if (!checkbox || !checkbox.checked) return;
      activeCount += 1;
      var chip = document.createElement('label');
      chip.className = 'agent-skill-chip selected';
      var name = document.createElement('span');
      name.textContent = row.dataset.skillName || checkbox.value;
      var status = document.createElement('small');
      status.textContent = '历史固定';
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除 ' + name.textContent);
      remove.dataset.removeSkill = checkbox.value;
      remove.textContent = '×';
      chip.append(name, status, remove);
      skillChips.appendChild(chip);
    });
    skillChips.hidden = activeCount === 0;
    emptySkillSelection.hidden = activeCount > 0;
    if (skillPinnedCount) skillPinnedCount.textContent = activeCount + ' 个历史固定项';
  }
  if (skillChips) {
    skillChips.addEventListener('click', function (event) {
      var button = event.target.closest('[data-remove-skill]');
      if (!button) return;
      var sourceKey = button.dataset.removeSkill;
      var checkbox = skillRows
        .map(function (row) { return row.querySelector('input[name="skillSourceKeys"]'); })
        .find(function (input) { return input && input.value === sourceKey; });
      if (checkbox) {
        checkbox.checked = false;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  }
  document.querySelectorAll(
    'input[name="skillSourceKeys"], input[name="legacySkillNames"]',
  ).forEach(function (checkbox) {
    checkbox.addEventListener('change', function () {
      syncSelectedSkillChips();
      markDirty();
    });
  });
  syncSelectedSkillChips();
  function syncSkillCompatibility() {
    if (!provider) return;
    skillRows.forEach(function (row) {
      var base = row.dataset.skillBaseStatus;
      if (base === 'invalid') return;
      var providers = String(row.dataset.skillProviders || '').split(',');
      var compatible = providers.indexOf(provider.value) !== -1;
      row.classList.toggle('status-incompatible', !compatible);
      var status = row.querySelector('.agent-skill-status');
      if (status) {
        status.textContent = compatible
          ? (base === 'shadowed' ? '被更高优先级来源遮蔽' : '可用于当前 Provider')
          : '与当前 Provider 不兼容';
      }
    });
  }
  if (provider) provider.addEventListener('change', syncSkillCompatibility);
  syncSkillCompatibility();

  var inspector = document.getElementById('agent-inspector');
  var overlay = document.querySelector('.agent-inspector-overlay');
  var inspectorTrigger = null;
  function setInspectorOpen(open, trigger) {
    if (!inspector || !overlay) return;
    inspector.classList.toggle('open', open);
    overlay.classList.toggle('open', open);
    document.querySelectorAll('[data-inspector-toggle]').forEach(function (item) {
      item.setAttribute('aria-expanded', String(open));
    });
    document.body.style.overflow = open && window.innerWidth < 1180 ? 'hidden' : '';
    if (open) {
      inspectorTrigger = trigger || document.activeElement;
      var first = inspector.querySelector('button, a, input, select, textarea, [tabindex="0"]');
      if (first) first.focus();
    } else if (inspectorTrigger && typeof inspectorTrigger.focus === 'function') {
      inspectorTrigger.focus();
      inspectorTrigger = null;
    }
  }
  document.querySelectorAll('[data-inspector-toggle]').forEach(function (button) {
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', function () {
      var open = !inspector.classList.contains('open');
      setInspectorOpen(open, button);
    });
  });
  function revealParameter(target) {
    if (inspector && inspector.contains(target) && window.innerWidth < 1180 && !inspector.classList.contains('open')) {
      setInspectorOpen(true, document.querySelector('[data-inspector-toggle]'));
    }
  }
  var firstInvalid = document.querySelector('[aria-invalid="true"]');
  if (firstInvalid && typeof firstInvalid.focus === 'function') {
    revealParameter(firstInvalid);
    firstInvalid.focus();
  } else if (window.location.hash === '#agent-provider-status') {
    var recoverySection = document.getElementById('agent-provider-status');
    if (recoverySection) {
      revealParameter(recoverySection);
      recoverySection.focus({ preventScroll:true });
      recoverySection.scrollIntoView({ block:'start' });
    }
  }
  document.addEventListener('invalid', function (event) {
    if (!form || event.target.form !== form || !inspector || !inspector.contains(event.target)) return;
    var first = Array.from(form.elements).find(function (control) { return control.willValidate && !control.validity.valid; });
    if (event.target === first) revealParameter(first);
  }, true);
  if (overlay) overlay.addEventListener('click', function () { setInspectorOpen(false); });
  document.addEventListener('keydown', function (event) {
    if (!inspector || !inspector.classList.contains('open') || window.innerWidth >= 1180) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setInspectorOpen(false);
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = Array.from(inspector.querySelectorAll(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
    )).filter(function (item) { return item.getClientRects().length > 0; });
    if (!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  var deleteForm = document.getElementById('agent-delete-form');
  if (deleteForm) {
    deleteForm.addEventListener('submit', function (event) {
      var name = deleteForm.dataset.agentName || '该 Agent';
      var count = deleteForm.dataset.bindingCount || '0';
      if (!window.confirm('删除 Agent「' + name + '」？将解除 ' + count + ' 个空间绑定并回退到默认 AI。')) {
        event.preventDefault();
        return;
      }
      dirty = false;
    });
  }
})();
</script>`);

  return html`
    <form id="agent-skill-refresh-form" method="post" action="/agent-skills/refresh" hidden>
      <input type="hidden" name="returnTo" value="${isEditing ? `${cancelHref}?edit=1` : view.mode === "create" ? "/agents/new" : cancelHref}" />
    </form>
    <div class="${workbenchClasses}">
      ${listPane}
      <section class="agent-pane agent-editor-pane" data-pane="agent-editor">
        ${activity}
        ${editor}
      </section>
      ${view.mode === "create" ? "" : html`
        <aside class="agent-pane agent-inspector-pane" id="agent-inspector" data-pane="agent-inspector" aria-label="Agent 设置">
          ${inspector}
        </aside>
        <button class="agent-inspector-overlay" type="button" aria-label="关闭详情"></button>
      `}
    </div>
    ${paneSizing}
    ${script}
  `;
}
