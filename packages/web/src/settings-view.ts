import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import {
  MAX_CHAT_TIMEOUT_MINUTES,
  MIN_CHAT_TIMEOUT_MINUTES,
} from "@homeagent/shared";
import {
  providerSupportsOrdinaryCompletion,
  type DetectedProvider,
} from "@homeagent/llm";
import { flash } from "./view-helpers.ts";
import { disclosure, pageHeader, stickySaveBar } from "./ui/components.ts";

export interface SettingsData {
  defaultProvider: string;
  defaultModel: string;
  dreamPlanningModel?: string;
  dreamExtractionModel?: string;
  dreamMergeModel?: string;
  dailyBudgetUsd: number;
  chatTimeoutMinutes: number;
  dreamHour: number;
  rawRetentionDays: number;
  webPort: number;
  dataDir: string;
}

export interface DataDirectorySettingsData {
  currentPath: string;
  available: boolean;
  lockedByEnvironment: boolean;
  gitAvailable: boolean;
  gitRepository: boolean;
  restartable: boolean;
  migrationError?: string;
  pendingMigration?: {
    destination: string;
    initializeGit: boolean;
    requestedAt: number;
  };
  lastMigration?: {
    source: string;
    destination: string;
    completedAt: number;
    gitInitialized: boolean;
  };
}

export interface SettingsFormValues {
  defaultProvider: string;
  defaultModel: string;
  dreamPlanningModel: string;
  dreamExtractionModel: string;
  dreamMergeModel: string;
  dailyBudgetUsd: string;
  chatTimeoutMinutes: string;
  dreamHour: string;
  rawRetentionDays: string;
  webPort: string;
}

export type SettingsFieldErrors = Partial<Record<keyof SettingsFormValues, string>>;

export function settingsView(
  s: SettingsData,
  providers: DetectedProvider[],
  models: Record<string, string[]>,
  flashMsg?: string,
  submitted?: SettingsFormValues,
  errors: SettingsFieldErrors = {},
  dataDirectory: DataDirectorySettingsData = {
    currentPath: s.dataDir,
    available: false,
    lockedByEnvironment: false,
    gitAvailable: false,
    gitRepository: false,
    restartable: false,
  },
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const values: SettingsFormValues = submitted ?? {
    defaultProvider: s.defaultProvider,
    defaultModel: s.defaultModel,
    dreamPlanningModel: s.dreamPlanningModel ?? "",
    dreamExtractionModel: s.dreamExtractionModel ?? "",
    dreamMergeModel: s.dreamMergeModel ?? "",
    dailyBudgetUsd: String(s.dailyBudgetUsd),
    chatTimeoutMinutes: String(s.chatTimeoutMinutes),
    dreamHour: String(s.dreamHour),
    rawRetentionDays: String(s.rawRetentionDays),
    webPort: String(s.webPort),
  };
  // The global default handles ordinary conversation, so task-only CLIs stay visible but disabled.
  const providerOptions = providers.map((p) => {
    const sel = p.id === values.defaultProvider ? "selected" : "";
    const supportsOrdinaryConversation = providerSupportsOrdinaryCompletion(p.id);
    const disabled = p.available && supportsOrdinaryConversation ? "" : "disabled";
    const suffix = !p.available
      ? `（不可用：${p.detail}）`
      : supportsOrdinaryConversation
        ? `（${p.detail}）`
        : `（仅用于显式任务：${p.detail}）`;
    return html`<option value="${p.id}" ${sel} ${disabled}>${p.name}${suffix}</option>`;
  });
  const initialModels = models[values.defaultProvider] ?? [];
  const modelOpts = [
    html`<option value="" ${values.defaultModel === "" ? "selected" : ""}>（CLI 自身默认）</option>`,
    ...initialModels.map((m) => html`<option value="${m}" ${m === values.defaultModel ? "selected" : ""}>${m}</option>`),
  ];
  if (values.defaultModel && !initialModels.includes(values.defaultModel)) {
    modelOpts.push(html`<option value="${values.defaultModel}" selected>${values.defaultModel}（自定义）</option>`);
  }
  const submittedHour = Number(values.dreamHour);
  const hourIsValid = Number.isInteger(submittedHour) && submittedHour >= 0 && submittedHour <= 23;
  const hourOptions = [
    ...(hourIsValid
      ? []
      : [html`<option value="${values.dreamHour}" selected>${values.dreamHour}（无效值）</option>`]),
    ...Array.from(
      { length: 24 },
      (_, hour) => html`<option value="${hour}" ${String(hour) === values.dreamHour ? "selected" : ""}>${String(hour).padStart(2, "0")}:00</option>`,
    ),
  ];
  const fieldIds: Record<keyof SettingsFormValues, string> = {
    defaultProvider: "default-provider",
    defaultModel: "default-model",
    dreamPlanningModel: "dream-planning-model",
    dreamExtractionModel: "dream-extraction-model",
    dreamMergeModel: "dream-merge-model",
    dailyBudgetUsd: "daily-budget",
    chatTimeoutMinutes: "chat-timeout-minutes",
    dreamHour: "dream-hour",
    rawRetentionDays: "raw-retention-days",
    webPort: "web-port",
  };
  const errorEntries = Object.entries(errors) as Array<[keyof SettingsFormValues, string]>;
  const errorSummary = errorEntries.length > 0
    ? html`<div class="form-error-summary" role="alert" tabindex="-1" autofocus>
        <strong>有 ${errorEntries.length} 项设置需要修改</strong>
        <ul>
          ${errorEntries.map(([field, message]) => html`<li><a href="#${fieldIds[field]}">${message}</a></li>`)}
        </ul>
      </div>`
    : "";
  const errorMessage = (field: keyof SettingsFormValues, id: string) =>
    errors[field] ? html`<p class="field-error" id="${id}">${errors[field]}</p>` : "";
  const describedBy = (field: keyof SettingsFormValues, helpId: string, errorId: string) =>
    errors[field] ? `${helpId} ${errorId}` : helpId;
  const catalogJson = JSON.stringify(models).replaceAll("<", "\\u003c");
  const dataMigrationDisabled = !dataDirectory.available
    || dataDirectory.lockedByEnvironment
    || dataDirectory.pendingMigration !== undefined;
  const settingsScript = raw(`<script>
(function(){
  var CATALOG = ${catalogJson};
  var form = document.querySelector('[data-settings-form]');
  var prov = document.getElementById('default-provider');
  var model = document.getElementById('default-model');
  if (!form || !prov || !model) return;
  var initialModelOptions = model.innerHTML;
  prov.addEventListener('change', function(){
    var list = CATALOG[prov.value] || [];
    var cur = model.value;
    model.innerHTML = '';
    var def = document.createElement('option');
    def.value = ''; def.textContent = '（CLI 自身默认）';
    model.appendChild(def);
    list.forEach(function(m){
      var o = document.createElement('option');
      o.value = m; o.textContent = m;
      if (m === cur) o.selected = true;
      model.appendChild(o);
    });
  });

  var cancel = form.querySelector('[data-settings-cancel]');
  var save = form.querySelector('[data-settings-save]');
  var dirtyHint = form.querySelector('[data-settings-dirty-hint]');
  var initial = new URLSearchParams(new FormData(form)).toString();
  var dirty = false;
  function updateDirtyState(){
    dirty = new URLSearchParams(new FormData(form)).toString() !== initial;
    cancel.disabled = !dirty;
    save.disabled = !dirty;
    if (dirtyHint) dirtyHint.textContent = dirty ? '有未保存更改' : '当前没有未保存更改';
  }
  form.addEventListener('input', updateDirtyState);
  form.addEventListener('change', updateDirtyState);
  form.addEventListener('reset', function(){
    setTimeout(function(){
      model.innerHTML = initialModelOptions;
      updateDirtyState();
    }, 0);
  });
  form.addEventListener('submit', function(){
    dirty = false;
    save.disabled = true;
    save.textContent = '保存中…';
  });
  window.addEventListener('beforeunload', function(event){
    if (!dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
  updateDirtyState();
})();
</script>`);

  return html`${pageHeader({
      title: "设置",
      meta: "配置未指定 Agent 时的执行方式，以及全局运行、数据和服务参数。",
    })}
    <nav class="settings-nav" aria-label="设置分区">
      <a href="#settings-default-agent">默认 Agent</a>
      <a href="#settings-dream-models">提炼模型</a>
      <a href="#settings-runtime">运行策略</a>
      <a href="#settings-data-system">数据与系统</a>
      <a href="#settings-data-dir">数据目录</a>
      <a href="#settings-mcp">本地接入（MCP）</a>
    </nav>
    ${flash(flashMsg)}
    ${errorSummary}
    <form method="post" action="/settings" class="stack settings-form" data-settings-form>
      <fieldset class="settings-section" id="settings-default-agent">
        <legend>默认 Agent</legend>
        <p class="settings-section-description">仅在 Agent 没有单独指定执行配置时使用。</p>
        <div class="grid2">
          <div class="field">
            <label for="default-provider">默认 Provider</label>
            <select name="defaultProvider" id="default-provider"
              aria-describedby="${describedBy("defaultProvider", "default-provider-help", "default-provider-error")}"
              aria-invalid="${errors.defaultProvider ? "true" : "false"}">${providerOptions}</select>
            <p class="field-help" id="default-provider-help">默认 Provider 必须能安全关闭全部工具；任务专用 CLI 请在 Agent 中配置。</p>
            ${errorMessage("defaultProvider", "default-provider-error")}
          </div>
          <div class="field">
            <label for="default-model">默认 Model</label>
            <select name="defaultModel" id="default-model"
              aria-describedby="${describedBy("defaultModel", "default-model-help", "default-model-error")}"
              aria-invalid="${errors.defaultModel ? "true" : "false"}">${modelOpts}</select>
            <p class="field-help" id="default-model-help">随 Provider 变化；Codex 留空时继承本机 config.toml 中保存的模型，其他 CLI 使用自身默认模型。</p>
            ${errorMessage("defaultModel", "default-model-error")}
          </div>
        </div>
      </fieldset>

      <fieldset class="settings-section" id="settings-dream-models">
        <legend>提炼阶段模型</legend>
        <p class="settings-section-description">留空沿用当前空间的模型；有配置时覆盖对应阶段，Provider 保持不变。请使用该 Provider 支持的模型 ID。设置从下一轮提炼生效；任务完成后的即时提炼仍沿用该任务的模型。</p>
        <datalist id="dream-model-options">${[...new Set(Object.values(models).flat())].map(model => html`<option value="${model}"></option>`)}</datalist>
        <div class="grid2">${([
          ["dreamPlanningModel", "规划模型", "资料分类、知识页规划与旧页目录核对。"],
          ["dreamExtractionModel", "分段提取模型", "独立与多页共享的知识分段提取。"],
          ["dreamMergeModel", "合并模型", "短资料直接生成、导读整理、整页合并与旧页局部更新。"],
        ] as const).map(([key, label, help]) => html`<div class="field">
          <label for="${fieldIds[key]}">${label}</label>
          <input id="${fieldIds[key]}" type="text" name="${key}" value="${values[key]}" maxlength="240" list="dream-model-options" placeholder="继承当前模型"
            aria-describedby="${describedBy(key, `${fieldIds[key]}-help`, `${fieldIds[key]}-error`)}" aria-invalid="${errors[key] ? "true" : "false"}" />
          <p class="field-help" id="${fieldIds[key]}-help">${help}</p>${errorMessage(key, `${fieldIds[key]}-error`)}
        </div>`)}</div>
      </fieldset>

      <fieldset class="settings-section" id="settings-runtime">
        <legend>运行策略</legend>
        <p class="settings-section-description">展示调用成本参考，并控制每日提炼任务的执行时间。</p>
        <div class="grid2">
          <div class="field">
            <label for="daily-budget">每日成本参考线</label>
            <div class="input-with-unit">
              <input id="daily-budget" type="number" step="0.01" min="0" name="dailyBudgetUsd" value="${values.dailyBudgetUsd}"
                aria-describedby="${describedBy("dailyBudgetUsd", "daily-budget-help", "daily-budget-error")}"
                aria-invalid="${errors.dailyBudgetUsd ? "true" : "false"}" />
              <span class="input-unit">USD / 天</span>
            </div>
            <p class="field-help" id="daily-budget-help">只用于成本观察，不会暂停或拒绝任何 Provider 调用；未知成本仍会明确记录。</p>
            ${errorMessage("dailyBudgetUsd", "daily-budget-error")}
          </div>
          <div class="field">
            <label for="dream-hour">提炼时刻</label>
            <select id="dream-hour" name="dreamHour"
              aria-describedby="${describedBy("dreamHour", "dream-hour-help", "dream-hour-error")}"
              aria-invalid="${errors.dreamHour ? "true" : "false"}">${hourOptions}</select>
            <p class="field-help" id="dream-hour-help">每天按 Asia/Shanghai 时区执行。</p>
            ${errorMessage("dreamHour", "dream-hour-error")}
          </div>
          <div class="field">
            <label for="chat-timeout-minutes">聊天最长回答时间</label>
            <div class="input-with-unit">
              <input id="chat-timeout-minutes" type="number"
                min="${MIN_CHAT_TIMEOUT_MINUTES}" max="${MAX_CHAT_TIMEOUT_MINUTES}"
                name="chatTimeoutMinutes" value="${values.chatTimeoutMinutes}"
                aria-describedby="${describedBy("chatTimeoutMinutes", "chat-timeout-minutes-help", "chat-timeout-minutes-error")}"
                aria-invalid="${errors.chatTimeoutMinutes ? "true" : "false"}" />
              <span class="input-unit">分钟</span>
            </div>
            <p class="field-help" id="chat-timeout-minutes-help">每条新消息入队时冻结；复杂回答可延长，仍可随时取消。</p>
            ${errorMessage("chatTimeoutMinutes", "chat-timeout-minutes-error")}
          </div>
        </div>
      </fieldset>

      <fieldset class="settings-section" id="settings-data-system">
        <legend>数据与系统</legend>
        <p class="settings-section-description">控制原始消息保留周期和管理后台监听端口。</p>
        <div class="grid2">
          <div class="field">
            <label for="raw-retention-days">原始消息保留</label>
            <div class="input-with-unit">
              <input id="raw-retention-days" type="number" min="0" max="36500" name="rawRetentionDays" value="${values.rawRetentionDays}"
                aria-describedby="${describedBy("rawRetentionDays", "raw-retention-days-help", "raw-retention-days-error")}"
                aria-invalid="${errors.rawRetentionDays ? "true" : "false"}" />
              <span class="input-unit">天</span>
            </div>
            <p class="field-help" id="raw-retention-days-help">0 表示永久保留；只清理已经完成提炼的原始消息。</p>
            ${errorMessage("rawRetentionDays", "raw-retention-days-error")}
          </div>
          <div class="field">
            <div class="field-label-row">
              <label for="web-port">后台端口</label>
              <span class="effect-badge">需重启生效</span>
            </div>
            <input id="web-port" type="number" min="1" max="65535" name="webPort" value="${values.webPort}"
              aria-describedby="${describedBy("webPort", "web-port-help", "web-port-error")}"
              aria-invalid="${errors.webPort ? "true" : "false"}" />
            <p class="field-help" id="web-port-help">保存只更新配置，不会自动重启 HomeAgent 服务。</p>
            ${errorMessage("webPort", "web-port-error")}
          </div>
        </div>
      </fieldset>

      ${stickySaveBar(html`<span class="muted settings-dirty-hint" data-settings-dirty-hint>当前没有未保存更改</span>
        <button type="reset" class="secondary" data-settings-cancel>取消</button>
        <button type="submit" data-settings-save>保存更改</button>`)}
    </form>

    <form method="post" action="/settings/data-directory" class="stack settings-form">
      <fieldset class="settings-section data-directory-section" id="settings-data-dir">
        <legend>数据目录</legend>
        <p class="settings-section-description">把运行数据移出程序或源码目录。迁移通过重启完成，成功后旧目录仍会原样保留，可用于回滚。</p>
        ${dataDirectory.migrationError
          ? html`<div class="form-error-summary" role="alert"><strong>上次迁移未完成</strong><p>${dataDirectory.migrationError}</p></div>`
          : ""}
        ${dataDirectory.pendingMigration
          ? html`<div class="flash" role="status"><strong>迁移已安排</strong><p>重新启动后将复制到 ${dataDirectory.pendingMigration.destination}${dataDirectory.pendingMigration.initializeGit ? "，并初始化 Git 仓库" : ""}。</p></div>`
          : ""}
        ${dataDirectory.lastMigration
          ? html`<p class="field-help">最近一次迁移：${dataDirectory.lastMigration.source} → ${dataDirectory.lastMigration.destination}</p>`
          : ""}
        <div class="field">
          <div class="field-label-row">
            <span>当前目录</span>
            <span class="effect-badge">${dataDirectory.gitRepository ? "Git 仓库" : "未启用 Git"}</span>
          </div>
          <code class="path-value">${dataDirectory.currentPath}</code>
        </div>
        <div class="field">
          <div class="field-label-row">
            <label for="data-directory">新目录</label>
            <span class="effect-badge">需重启生效</span>
          </div>
          <input id="data-directory" name="dataDirectory" type="text" placeholder="/Volumes/Knowledge/homeagent-data"
            autocomplete="off" ${dataMigrationDisabled ? "disabled" : ""} />
          <p class="field-help">必须使用绝对路径；新旧目录不能互相包含。</p>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="initializeGit"
            ${dataMigrationDisabled || !dataDirectory.gitAvailable || dataDirectory.gitRepository ? "disabled" : ""} />
          <span>在新目录初始化 Git 仓库</span>
        </label>
        ${disclosure({
          summary: "查看目录要求与 Git 初始化说明",
          body: html`<p class="field-help">目标可不存在、为空，或仅包含 <code>.git</code>、<code>.obsidian</code>、<code>.gitignore</code>、<code>.gitattributes</code>、<code>AGENTS.md</code> 等受支持的元数据；其他内容及同名冲突会被拒绝。已有 agent 规则会保留，缺失的仓库与 Space 指南在迁移时补齐。</p>
            <p class="field-help mt-2">新仓库只执行 <code>git init</code>；若目标已有 <code>.git</code>，则直接沿用。两种情况都会补充适合 HomeAgent 的 <code>.gitignore</code>，但不会 add、commit、配置远端或推送。运行锁、日志、内置 CLI 和可重建 SQLite 索引默认不纳入版本控制。</p>`,
        })}
        ${!dataDirectory.gitAvailable && !dataDirectory.gitRepository
          ? html`<p class="field-help">当前系统未找到 Git，因此不能勾选初始化；仍可只迁移目录。</p>`
          : ""}
        ${dataDirectory.lockedByEnvironment
          ? html`<p class="field-error">当前目录由 <code>HOMEAGENT_DATA_DIR</code> 环境变量固定。请先移除该变量，再从设置页迁移。</p>`
          : !dataDirectory.available
            ? html`<p class="field-help">当前运行方式不能从页面迁移。可停止服务后设置 <code>HOMEAGENT_DATA_DIR</code> 并手动复制数据。</p>`
            : ""}
        <label class="checkbox-row">
          <input type="checkbox" name="confirmMigration"
            ${dataMigrationDisabled ? "disabled" : ""} />
          <span>我确认迁移采用复制方式，成功后自行核验并决定是否删除旧目录</span>
        </label>
        <div class="actions settings-actions">
          <button type="submit" ${dataMigrationDisabled ? "disabled" : ""}>
            ${dataDirectory.restartable ? "迁移并重启" : "安排迁移"}
          </button>
        </div>
      </fieldset>
    </form>

    <div class="stack settings-form">
      <fieldset class="settings-section" id="settings-mcp">
        <legend>本地 AI 客户端接入（MCP）</legend>
        <p class="settings-section-description">将以下配置加入 Claude Code、Codex 或 Cursor 的 MCP 配置文件，即可让本地编码工具以只读方式检索 HomeAgent 知识空间。也可以在终端运行 <code>homeagent mcp config</code> 打印相同配置。</p>
        <pre class="contentbox mt-2" id="mcp-client-config">${JSON.stringify({
          mcpServers: {
            "homeagent-knowledge": {
              command: "homeagent",
              args: ["mcp"],
            },
          },
        }, null, 2)}</pre>
        <div class="actions settings-actions">
          <button type="button" class="secondary" data-copy-mcp-config>复制 MCP 配置</button>
          <span class="muted" id="mcp-copy-status" role="status"></span>
        </div>
      </fieldset>
    </div>
    <script>
      (function () {
        var btn = document.querySelector('[data-copy-mcp-config]');
        var pre = document.getElementById('mcp-client-config');
        var status = document.getElementById('mcp-copy-status');
        if (!btn || !pre || !status) return;
        btn.addEventListener('click', async function () {
          try {
            await navigator.clipboard.writeText(pre.textContent || '');
            status.textContent = '已复制到剪贴板';
          } catch (_) {
            status.textContent = '请手动选中上方 JSON 复制';
          }
        });
      })();
    </script>
    ${settingsScript}`;
}
