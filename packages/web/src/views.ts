/**
 * Individual page bodies for the management backend. Each is a pure function of
 * data already loaded by the routes, returning an html fragment for `layout`.
 * Auto-escaping is on by default (hono/html); `raw()` is used only for trusted
 * static markup. Mutating pages render POST forms.
 */
import { html, raw } from "hono/html";
import { randomUUID } from "node:crypto";
import { materialUploadScript } from "./material-import-view.ts";
import { materialProgressScript } from "./material-progress.ts";
import { citedPageList, type CitedPage } from "./material-citations.ts";
import { firstTaskSchedulePreview } from "./task-schedule-preview.ts";
import type { AskFailure } from "./ask-failure.ts";
import { taskRunRefreshScript, taskRunRefreshState } from "./task-run-refresh.ts";
import { belongsToAction, selectWorkAttention, workDecisionLabels, type HomeDecision, type WorkAttention } from "./work-attention.ts";
import type { HtmlEscapedString } from "hono/utils/html";
import type {
  AskResult,
  Citation,
  PageRef,
  RawRecord,
  SpaceId,
  Page,
  SystemHealthSnapshot,
} from "@homeagent/shared";
import type {
  SpaceMeta,
  Agent,
  ChatRun,
  Task,
  TaskRun,
  Reminder,
  KnowledgeGovernanceSnapshot,
  KnowledgePageTrace,
  RawGovernanceDetail,
  RawHistoryPage,
  SpaceIndex,
  QuarantineRecord,
  AnswerFeedbackReview,
  QualitySnapshot,
  QualityRerun,
  RunQueueInfo,
  AggregatedRunUsage,
  WorkItem,
  WorkInput,
  WorkAction,
  WorkContinuationPolicy,
  AgentKnowledgeFeedback,
  AgentKnowledgeFeedbackManualResolutionKind,
} from "@homeagent/core";
import {
  ANSWER_FEEDBACK_KINDS,
  AGENT_PERMISSIONS,
  DEFAULT_TASK_TIMEOUT_MINUTES,
  MAX_TASK_TIMEOUT_MINUTES,
  MIN_TASK_TIMEOUT_MINUTES,
  isKnowledgeContentRef,
  rawSourceText,
  tokenize,
  MAX_TASK_NOTIFICATION_ATTEMPTS,
  SPACE_ARCHIVE_VERSION,
  TASK_CADENCES,
  skillWarningViews,
} from "@homeagent/core";
import {
  codexReasoningEffortsForModel,
  NATIVE_SESSION_ISSUE_LABELS,
  EXECUTION_POLICY_ISSUE_LABELS,
  type DetectedProvider,
} from "@homeagent/llm";
import type { AgentActivityEntry } from "./agent-activity.ts";
import { chatAnswerModelCaption, chatRunLiveScript } from "./chat-run-live.ts";
import { AGENT_DEFAULT_MODEL_HELP, agentDefaultModelLabel } from "./agent-workbench.ts";
import { learningMarkdownHtml } from "./learning-markdown.ts";
import { knowledgeMarkdownHtml } from "./knowledge-markdown.ts";
import { dreamRunsPanel } from "./dream-progress-view.ts";
import type { DreamRunSnapshot } from "@homeagent/core";
import { flash, fmtTime, spaceLabel } from "./view-helpers.ts";
export { flash, fmtTime } from "./view-helpers.ts";
export { LEARNING_STATUS_LABELS, learningView } from "./learning-view.ts";
export {
  feishuGroupConnectView,
  integrationsView,
  type IntegrationsViewInput,
} from "./integrations-view.ts";
export {
  settingsView,
  type DataDirectorySettingsData,
  type SettingsData,
  type SettingsFieldErrors,
  type SettingsFormValues,
} from "./settings-view.ts";

const ANSWER_FEEDBACK_LABELS = {
  helpful: "有帮助",
  unhelpful: "没帮助",
  citation_error: "引用有误",
} as const satisfies Record<(typeof ANSWER_FEEDBACK_KINDS)[number], string>;
const AGENT_KNOWLEDGE_FEEDBACK_LABELS = {
  helpful: "有帮助",
  not_found: "没有找到",
  incorrect: "内容不正确",
  stale: "内容已过时",
  conflicting: "知识有冲突",
  hard_to_reuse: "难以复用",
} as const;
const AGENT_KNOWLEDGE_RESOLUTION_LABELS = {
  helpful_acknowledged: "正向信号已确认",
  knowledge_changed: "知识页已变更",
  knowledge_confirmed: "人工复核后确认有效",
  coverage_recorded: "已记录知识覆盖计划",
  duplicate: "重复反馈",
  not_actionable: "无需处理",
} as const;
const SINGLETON = new Set(["index", "overview", "log", "glossary"]);

export interface QualityReviewViewItem {
  review: AnswerFeedbackReview;
  citations: Array<{ citation: Citation; spaces: SpaceId[] }>;
}

function citationEvidenceView(citation: Citation): HtmlEscapedString | Promise<HtmlEscapedString> | string {
  const evidence = citation.evidence;
  if (!evidence) return "";
  const hasValidTime = typeof evidence.latestSourceAt === "number"
    && Number.isFinite(evidence.latestSourceAt)
    && Math.abs(evidence.latestSourceAt) <= 8_640_000_000_000_000;
  const freshness = {
    recent: "证据较新",
    aging: "证据较久",
    stale: "证据陈旧",
    unknown: "证据时间未知",
  }[evidence.freshness];
  const sourceCount = Number.isInteger(evidence.sourceCount) && evidence.sourceCount >= 0
    ? `${evidence.sourceCount} 条 Raw`
    : "Raw 数量未知";
  return html`<span>（${hasValidTime ? html`最新证据：${fmtTime(evidence.latestSourceAt)}` : "证据时间未知"}
    · ${freshness} · ${sourceCount}${evidence.complete ? "" : " · 证据链不完整"}）</span>`;
}

function runUsageView(usage: AggregatedRunUsage): HtmlEscapedString | Promise<HtmlEscapedString> {
  const tokenParts = [
    usage.inputTokens === undefined ? undefined : `输入 ${usage.inputTokens}`,
    usage.cachedInputTokens === undefined ? undefined : `缓存输入 ${usage.cachedInputTokens}`,
    usage.cacheCreationInputTokens === undefined
      ? undefined
      : `新建缓存 ${usage.cacheCreationInputTokens}`,
    usage.outputTokens === undefined ? undefined : `输出 ${usage.outputTokens}`,
    usage.reasoningTokens === undefined ? undefined : `推理 ${usage.reasoningTokens}`,
  ].filter((part): part is string => Boolean(part));
  const costBasis = usage.costBasis === "reported"
    ? "Provider 报告"
    : usage.costBasis === "estimated"
      ? "估算"
      : usage.costBasis === "mixed"
        ? "混合口径"
        : "不可用";
  return html`<div><strong>用量：</strong>调用 ${usage.calls} 次
    · token 可见 ${usage.knownTokenCalls}/${usage.calls}
    · 成本可见 ${usage.knownCostCalls}/${usage.calls}
    ${tokenParts.length > 0 ? ` · ${tokenParts.join(" / ")}` : ""}
    ${usage.costUsd === undefined ? " · 成本未知" : ` · $${usage.costUsd.toFixed(6)}（${costBasis}）`}
  </div>`;
}

// ---- spaces / knowledge (adapted from the read-only viewer) ----------------

export function spaceListView(
  spaces: { meta: SpaceMeta; pages: number; pending: number }[],
  decisions: HomeDecision[],
  activeRuns: AgentActivityEntry[],
  botName: string,
  pendingGroups: number,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const pending = pendingGroups > 0 ? html`<p class="home-pending">
    <strong>${pendingGroups} 个群等待管理员确认</strong> · <a href="/integrations">查看群连接</a>
  </p>` : "";
  const groupInstruction = html`请群主或管理员在群内发送 <strong>@${botName} 启用群聊</strong>。`;
  const names = new Map<string, string>(spaces.map(({ meta }) => [meta.id, spaceLabel(meta)]));
  const decisionRows = decisions.map(item => html`<li><a class="home-decision" href="${item.href}">
    <span class="work-action-state ${item.kind}">${workDecisionLabels[item.kind].label}</span>
    <span class="home-subject"><strong>${item.title}</strong><small>${names.get(item.space) ?? item.space}</small></span>
    <span class="home-action">${workDecisionLabels[item.kind].link}</span>
  </a></li>`);
  const runRows = activeRuns.filter(run => run.status !== "awaiting_approval").map((run) => html`<li><a class="home-item" href="${run.href}">
    <strong>${run.title || (run.kind === "chat" ? "飞书对话" : "研究任务")}</strong>
    <span>${run.status === "running" ? "运行中" : "排队中"}
      · ${names.get(run.space) ?? run.space}</span></a>
  </li>`);
  const compactList = (rows: ReturnType<typeof html>[]) => html`<ul class="home-list">${rows.slice(0, 3)}</ul>
    ${rows.length > 3 ? html`<details class="home-more"><summary>查看其余 ${rows.length - 3} 项</summary>
      <ul class="home-list">${rows.slice(3)}</ul></details>` : ""}`;
  return html`<style>
    .home-list { list-style:none; margin:0; padding:0; }
    .home-decisions { margin-top:20px; }
    .home-decisions h2 { margin:0 0 6px; }
    .home-decision { display:grid; grid-template-columns:4em minmax(0,1fr) auto; align-items:center; gap:10px;
      padding:12px 0; border-bottom:1px solid var(--border); color:var(--fg); overflow-wrap:anywhere; }
    .home-decision:hover { text-decoration:none; }
    .home-decision:hover .home-action { text-decoration:underline; }
    .home-decision .work-action-state { justify-self:start; margin:0; font:inherit; font-size:12px; }
    .home-subject strong,.home-subject small { display:block; }
    .home-subject small { margin-top:2px; color:var(--muted); font-size:13px; }
    .home-action { color:var(--accent); font-size:14px; }
    .home-item { padding:12px 0; display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 16px;
      justify-content:space-between; border-bottom:1px solid var(--border); overflow-wrap:anywhere; }
    .home-item:hover { text-decoration:none; }
    .home-item:hover strong { text-decoration:underline; }
    .home-item > span { color:var(--muted); font-size:13px; }
    .home-more summary { cursor:pointer; padding:12px 0; }
    .home-pending { overflow-wrap:anywhere; }
    .home-start h3 { margin:16px 0 4px; font-size:15px; }
    .home-start p { margin:4px 0 12px; overflow-wrap:anywhere; }
    @media(max-width:720px) { .home-item { align-items:flex-start; flex-direction:column; } }
  </style>
  <h1>首页</h1>
  ${decisionRows.length ? html`<section class="home-decisions" aria-labelledby="home-decisions">
    <h2 id="home-decisions">待我处理</h2>${compactList(decisionRows)}</section>` : ""}
  ${runRows.length ? html`<section aria-labelledby="home-runs"><h2 id="home-runs">运行动态</h2>
    ${compactList(runRows)}
  </section>` : ""}
  ${spaces.length ? html`<section aria-labelledby="home-spaces"><h2 id="home-spaces">知识空间</h2>
    <ul class="home-list">${spaces.map(({ meta, pages, pending: pendingRaw }) => html`<li>
      <a class="home-item" href="/spaces/${encodeURIComponent(meta.id)}" aria-label="${spaceLabel(meta)}"><strong>${spaceLabel(meta)}</strong>
      <span>${meta.id.startsWith("team/") ? "群聊" : "私聊"} · ${pages} 个知识页 · ${pendingRaw} 条待提炼
        · 上次提炼 ${fmtTime(meta.lastDreamAt)}</span></a>
    </li>`)}</ul>${pending}
  </section>` : html`<section class="home-start" aria-labelledby="home-start"><h2 id="home-start">建立第一个知识空间</h2>
    <h3>个人空间</h3><p>在飞书里私聊 ${botName}，发送第一条消息即可建立个人空间。</p>
    <h3>群聊空间</h3><p>把 ${botName} 加入飞书群。${groupInstruction}确认后，群聊会显示在这里。</p>
    ${pending || html`<a href="/integrations">查看飞书连接</a>`}
  </section>`}`;
}

export function spaceDetailView(
  space: SpaceId,
  pages: PageRef[],
  counts: { raw: number; pending: number; failed: number },
  meta?: SpaceMeta,
  agents: Agent[] = [],
  flashMsg?: string,
  topLevelMapLinks?: string[],
  importResults?: HtmlEscapedString,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const topLevelMapSlugs = new Set(topLevelMapLinks ?? []);
  const maps = pages.filter((page) =>
    page.type === "map" && (topLevelMapSlugs.size === 0 || topLevelMapSlugs.has(page.slug))
  );
  const content = pages.filter((page) => page.type !== "map" && !SINGLETON.has(page.slug));
  const enc = encodeURIComponent(space);
  const isTeam = space.startsWith("team/");
  const typeLabels: Record<PageRef["type"], string> = {
    index: "索引", overview: "概览", log: "日志", glossary: "术语", map: "知识地图",
    entity: "实体", concept: "概念", source: "来源", analysis: "分析",
  };
  const catalogRow = (page: PageRef) => html`<li>
    <div><a href="/spaces/${enc}/pages/${encodeURIComponent(page.slug)}">${page.title}</a>
      ${page.summary ? html`<p>${page.summary}</p>` : ""}</div>
    <span class="space-page-kind">${page.type === "map" ? page.slug : typeLabels[page.type]}</span>
  </li>`;
  const personalAgentSettings = !isTeam
    ? html`<form method="post" action="/spaces/${enc}/agent" class="space-agent-picker">
          <label for="space-agent">个人空间 Agent</label>
          <select name="agentId" id="space-agent">
            <option value="" ${!meta?.agentId ? "selected" : ""}>使用全局默认设置</option>
            ${agents
              .filter((agent) => agent.visibility === "Personal")
              .map((agent) => html`<option value="${agent.id}" ${agent.id === meta?.agentId ? "selected" : ""}>${agent.name}</option>`)}
          </select>
          <button type="submit">保存 Agent</button>
        </form>`
    : "";

  return html`<style>
    .space-detail { overflow-wrap:anywhere; }
    .space-status, .space-controls, .space-related, .space-agent-picker { display:flex; gap:8px 16px; align-items:center; flex-wrap:wrap; }
    .space-status { color:var(--muted); font-size:13px; margin:4px 0 16px; }
    .space-status .has-failures { color:var(--warn); font-weight:600; }
    .space-controls { gap:8px; align-items:flex-start; }
    .space-controls .btn { display:inline-flex; align-items:center; min-height:42px; }
    .space-controls > details[open] { flex:1 0 100%; min-width:0; }
    .space-controls summary, .space-maintenance > summary, .space-file-help > summary { cursor:pointer; }
    .space-controls > details > summary::after { content:"▾"; margin-left:10px; }
    .space-controls > details[open] > summary::after { content:"▴"; }
    .space-controls > details > summary::-webkit-details-marker { display:none; }
    .space-upload { margin:10px 0 0; }
    .space-file-help { margin:8px 0 0; color:var(--muted); font-size:13px; }
    .space-file-help p { margin:6px 0; }
    .space-catalog { padding:0; margin:0; list-style:none; border:1px solid var(--border); background:var(--card); border-radius:10px; }
    .space-catalog li { display:flex; align-items:baseline; justify-content:space-between; gap:12px; padding:12px 16px; }
    .space-catalog li + li { border-top:1px solid var(--border); }
    .space-catalog a { font-weight:600; }
    .space-catalog p { color:var(--muted); font-size:13px; margin:2px 0 0; }
    .space-page-kind { min-width:4em; max-width:35%; text-align:end; color:var(--muted); font-size:12px; }
    .space-maintenance { margin:24px 0 0; padding-top:14px; border-top:1px solid var(--border); }
    .space-maintenance > summary { font-weight:600; padding:6px 0; }
    .space-related, .space-agent-picker { margin:12px 0; }
    .space-agent-picker select { width:auto; max-width:100%; }
  </style><article class="space-detail">
    <h1>${meta ? spaceLabel(meta) : space}</h1>
    <div class="space-status">
      <span>${isTeam ? "群聊空间" : "个人空间"}</span>
      <span>待提炼 ${counts.pending} 条</span>
      <a href="/spaces/${enc}/quarantine" class="${counts.failed ? "has-failures" : "muted"}">提炼失败（${counts.failed}）</a>
    </div>
    ${flash(flashMsg)}
    ${importResults ?? ""}
    ${spaceSearchForm(space)}
    <div class="space-controls">
      <a class="btn" href="/spaces/${enc}/ask">向空间提问</a>
      <details>
        <summary class="btn secondary">导入本地资料</summary>
        <form method="post" action="/spaces/${enc}/materials" enctype="multipart/form-data" class="card space-upload">
          <input type="hidden" name="materialBatch" value="${randomUUID()}" />
          <div class="field">
            <label for="local-material-${enc}">资料文件</label>
            <input class="material-file-input" id="local-material-${enc}" name="material" type="file"
              multiple required />
            <p class="field-help">每次最多 20 份，单个文件不超过 20 MiB。原文件保存在当前空间，可从原始条目下载。</p>
            <details class="space-file-help"><summary>支持哪些文件？</summary>
              <p>可以保存任意格式的文件。支持提取文本、Word（DOCX）、Excel（XLSX）、PowerPoint（PPTX）和 ZIP 中的正文。macOS 支持提取 PDF 文本层，macOS 和 Windows 支持识别图片中的文字。长文会分段提炼。</p>
              <p>ZIP 内的 UTF-8 文本（TXT、Markdown、CSV、JSON、JSONL、LOG）会按原路径展开。无法解析的文件会在原始条目中说明。</p>
            </details>
          </div>
          <div class="material-import-actions">
            <label class="checkbox-row">
              <input type="checkbox" name="distillNow" />
              <span>导入后立即提炼 <small>未勾选时由夜间提炼兜底</small></span>
            </label>
            <button type="submit">导入资料</button>
            <a href="/health#dream-runs">查看提炼任务</a>
            <a data-material-recent="/spaces/${enc}" hidden>上次导入回执</a>
          </div>
        </form>
        <p role="status" data-material-status></p>
        <div data-material-results></div>
        ${materialUploadScript}
        ${materialProgressScript}
      </details>
      <a class="btn secondary" href="/spaces/${enc}/raw">原始条目（${counts.raw}）</a>
    </div>
    ${maps.length > 0
      ? html`<h2>知识地图（${maps.length}）</h2>
        <ul class="space-catalog">${maps.map(catalogRow)}</ul>`
      : ""}
    <h2>知识页（${content.length}）</h2>
    ${content.length
      ? html`<ul class="space-catalog">${content.map(catalogRow)}</ul>`
      : html`<p class="card muted">${counts.pending
          ? "已有资料待提炼，生成的知识页会显示在这里。"
          : "还没有知识页。可以导入资料，也可以在飞书中让机器人收录消息。"} </p>`}
    <details class="space-maintenance">
      <summary>空间设置与维护</summary>
      <p class="muted">空间标识：${space}${meta?.chatId ? ` · 绑定群：${meta.chatId}` : ""}</p>
      <div class="space-related">
        <a href="/spaces/${enc}/governance">空间规则与治理记录</a>
        ${isTeam ? html`<a href="/integrations">群设置</a>` : ""}
      </div>
      ${personalAgentSettings}
      <p class="muted">上次提炼：${fmtTime(meta?.lastDreamAt)} · 上次 Wiki 维护：${fmtTime(meta?.lastMaintenanceAt)}
        ${meta?.lastMaintenanceIssueCount === undefined
          ? ""
          : `（${meta.lastMaintenanceIssueCount} 项问题${meta.lastMaintenanceTruncated ? "，报告已截断" : ""}）`}</p>
      <div class="space-related">
        <form method="post" action="/spaces/${enc}/dream"><button type="submit" class="secondary">手动触发提炼</button></form>
        <form method="post" action="/spaces/${enc}/maintenance"><button type="submit" class="secondary">运行 Wiki 维护检查</button></form>
      </div>
    </details>
  </article>`;
}

export function spaceGovernanceView(
  space: SpaceId,
  snapshot: KnowledgeGovernanceSnapshot,
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const enc = encodeURIComponent(space);
  const actionLabels: Record<string, string> = {
    rules_updated: "更新空间规则",
    rule_reset: "恢复默认规则",
    raw_redistilled: "重新提炼原始记录",
    page_deleted: "删除知识页",
    page_regenerated: "重新生成知识页",
    correction_submitted: "提交人工纠错",
  };
  const rows = [...snapshot.audit].reverse().map((record) => html`<tr>
    <td class="muted">${fmtTime(record.createdAt)}</td>
    <td>${actionLabels[record.action] ?? record.action}</td>
    <td><span class="tag">${record.status === "succeeded" ? "成功" : "失败"}</span></td>
    <td>${record.target}</td>
    <td>${record.actor}</td>
    <td class="muted">${record.summary}</td>
  </tr>`);
  return html`<h1>空间规则与治理记录</h1>
    <p class="subtitle">${space} · 规则会在下一次提炼时立即生效。</p>
    ${flash(flashMsg)}
    <form method="post" action="/spaces/${enc}/governance/rules">
      <div class="card">
        <h2>空间意图 purpose.md</h2>
        <textarea name="purpose" rows="12">${snapshot.purpose}</textarea>
        <div class="actions" style="margin-top:10px">
          <button type="submit">保存空间规则</button>
        </div>
      </div>
      <div class="card">
        <h2>页类型规则 schema.md</h2>
        <textarea name="schema" rows="14">${snapshot.schema}</textarea>
      </div>
    </form>
    <div class="card">
      <strong>恢复默认值</strong>
      <div class="muted">只重置所选文件，不会覆盖另一项规则。</div>
      <div class="actions" style="margin-top:10px">
        <form method="post" action="/spaces/${enc}/governance/rules/reset" class="inline-form">
          <input type="hidden" name="target" value="purpose" />
          <button type="submit">恢复默认 purpose</button>
        </form>
        <form method="post" action="/spaces/${enc}/governance/rules/reset" class="inline-form">
          <input type="hidden" name="target" value="schema" />
          <button type="submit">恢复默认 schema</button>
        </form>
      </div>
    </div>
    <h2>治理审计（${snapshot.audit.length}）</h2>
    ${rows.length > 0
      ? html`<table>
          <tr><th>时间</th><th>操作</th><th>结果</th><th>目标</th><th>操作人</th><th>摘要</th></tr>
          ${rows}
        </table>`
      : html`<div class="empty">还没有人工治理操作。</div>`}`;
}

export function quarantineView(
  space: SpaceId,
  records: QuarantineRecord[],
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const enc = encodeURIComponent(space);
  const rows = records.map((record) => html`<tr>
    <td class="muted">${fmtTime(record.createdAt)}</td>
    <td><strong>${record.slug}</strong><div class="muted">${record.id}</div></td>
    <td>${record.rawIds.length} 条原始来源</td>
    <td><div class="contentbox">${record.error.slice(0, 500)}</div></td>
    <td>
      <form method="post" action="/spaces/${enc}/quarantine/${encodeURIComponent(record.id)}/retry" class="inline-form">
        <button type="submit">重试</button>
      </form>
    </td>
  </tr>`);
  return html`<h1>提炼失败恢复</h1>
    <p class="subtitle">只重新处理隔离记录关联的原始来源，不会带上本空间其他待提炼内容。</p>
    ${flash(flashMsg)}
    ${records.length > 0
      ? html`<div class="card">
          <div class="row">
            <div><strong>${records.length} 条失败记录</strong><div class="muted">恢复成功后旧记录会自动删除；再次失败会保留最新错误。</div></div>
            <form method="post" action="/spaces/${enc}/quarantine/retry-all" class="inline-form">
              <button type="submit">全部重试</button>
            </form>
          </div>
        </div>
        <table>
          <tr><th>失败时间</th><th>目标知识页</th><th>来源</th><th>错误</th><th>操作</th></tr>
          ${rows}
        </table>`
      : html`<div class="empty">当前没有待恢复的提炼失败。</div>`}`;
}

export function pageView(
  space: SpaceId,
  page: Page,
  flashMsg?: string,
  trace?: KnowledgePageTrace,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const enc = encodeURIComponent(space);
  const aliases = page.aliases.length ? html`<div class="muted">别名：${page.aliases.join("、")}</div>` : "";
  const links = page.links.length
    ? html`<div class="muted">链接：${page.links.map(
        (l) => html`<a href="/spaces/${enc}/pages/${encodeURIComponent(l)}">${l}</a> `,
      )}</div>`
    : "";
  const tags = page.tags.map((t) => html`<span class="tag">${t}</span>`);
  const sourceLinks = page.sources.length
    ? page.sources.map((sourceId) => html`<a href="/spaces/${enc}/raw/${encodeURIComponent(sourceId)}">${sourceId}</a> `)
    : "—";
  const freshnessLabel = trace
    ? {
        recent: "证据较新",
        aging: "证据较久",
        stale: "证据陈旧",
        unknown: "证据时间未知",
      }[trace.freshness]
    : "证据时间未知";
  const evidenceRows = trace?.sources.map((source) => html`<tr>
    <td><a href="/spaces/${enc}/raw/${encodeURIComponent(source.id)}">${source.id}</a></td>
    <td><span class="tag">${source.source}</span></td>
    <td>${fmtTime(source.createdAt)}</td>
    <td>${source.author ?? "—"}</td>
    <td>${source.admission === "ready" ? "已准入" : source.admission}</td>
  </tr>`) ?? [];
  const evidence = trace && isKnowledgeContentRef(page)
    ? html`<details class="card knowledge-details"><summary>证据链与时效性</summary>
        <div><strong>${freshnessLabel}</strong> · 最新证据：${fmtTime(trace.latestEvidenceAt)} ·
          ${trace.sourceCount} 条 Raw · 证据链${trace.complete ? "完整" : "不完整"}</div>
        <p class="muted">时效等级依据最新 Raw 的记录时间计算，只表示证据新旧，不代表事实自动失效。</p>
        ${evidenceRows.length > 0
          ? html`<div class="knowledge-scroll"><table>
              <tr><th>Raw</th><th>来源</th><th>记录时间</th><th>作者</th><th>准入</th></tr>
              ${evidenceRows}
            </table></div>`
          : html`<div class="empty">没有可读取的 Raw 证据。</div>`}
        ${trace.missingSourceIds.length > 0
          ? html`<p class="muted">缺失来源：${trace.missingSourceIds.join("、")}</p>`
          : ""}
        ${trace.truncated ? html`<p class="muted">证据链较长，此处只显示前 100 条。</p>` : ""}
      </details>`
    : "";
  const governance = page.type === "map"
    ? html`<details class="card knowledge-details"><summary>导航页说明</summary>
      <p class="muted">这是系统自动生成的导航页，会随知识页变化增量更新；请在其链接的知识页上进行纠错或治理。</p></details>`
    : html`<details class="card knowledge-details"><summary>人工治理</summary>
        <div class="actions">
          <form method="post" action="/spaces/${enc}/pages/regenerate" class="inline-form">
            <input type="hidden" name="slug" value="${page.slug}" />
            <button type="submit">重新生成知识页</button>
          </form>
          <form method="post" action="/spaces/${enc}/pages/delete" class="inline-form">
            <input type="hidden" name="slug" value="${page.slug}" />
            <button type="submit" class="danger" onclick="return confirm('确定删除这张知识页？原始来源会保留。')">删除知识页</button>
          </form>
        </div>
        <form method="post" action="/spaces/${enc}/pages/correct" style="margin-top:18px">
          <input type="hidden" name="slug" value="${page.slug}" />
          <div class="field">
            <label>人工纠错 <span class="hint">纠错会保存为 manual 原始来源，再重新生成当前页。</span></label>
            <textarea name="correction" required placeholder="说明哪一项事实有误，以及正确内容是什么。"></textarea>
          </div>
          <button type="submit">提交人工纠错</button>
        </form>
      </details>`;
  return html`<style>
    .knowledge-reading { max-width:78ch; line-height:1.75; overflow-wrap:anywhere; }
    .knowledge-reading > :first-child { margin-top:0; }
    .knowledge-reading > :last-child { margin-bottom:0; }
    .knowledge-reading blockquote { margin-left:0; padding-left:1em; border-left:3px solid var(--border); }
    .knowledge-reading pre, .knowledge-scroll { max-width:100%; overflow-x:auto; }
    .knowledge-reading pre { padding:12px; background:var(--bg); }
    .knowledge-body { overflow-x:auto; }
    .knowledge-details { overflow-wrap:anywhere; }
    .knowledge-details > summary { cursor:pointer; font-weight:600; }
    .knowledge-details[open] > summary { margin-bottom:12px; }
  </style>
    <h1>${page.title}</h1>
    ${flash(flashMsg)}
    ${page.summary ? html`<p class="subtitle">${page.summary}</p>` : ""}
    <p class="muted">更新于 ${fmtTime(page.updatedAt)}
      ${isKnowledgeContentRef(page) ? html` · <a href="#knowledge-sources">${page.sources.length} 条原始来源</a>
        ${trace ? html` · ${freshnessLabel}${trace.complete ? "" : " · 证据链不完整"}` : ""}` : ""}</p>
    <article class="card knowledge-reading knowledge-body" aria-label="正文">${knowledgeMarkdownHtml(space, page)}</article>
    ${isKnowledgeContentRef(page) || page.sources.length ? html`<section id="knowledge-sources" aria-label="原始来源">
      <h2>原始来源</h2><p class="muted">${page.sources.length ? sourceLinks : "此页尚无原始来源。"}</p>
      ${evidence}</section>` : ""}
    <details class="card knowledge-details"><summary>页面信息</summary>
      <div class="muted">类型：${page.type} · slug：${page.slug}</div>
      ${aliases}${links}
      ${tags.length ? html`<div style="margin-top:8px">${tags}</div>` : ""}
    </details>
    <details class="card knowledge-details"><summary>查看 Markdown 原文</summary>
      <pre class="contentbox">${page.content}</pre></details>
    ${governance}`;
}

function rawStatusLabel(raw: RawRecord): string {
  if (raw.admission === "held") return "待动作验收";
  if (raw.admission === "excluded") return "已排除";
  return raw.ingested ? "已提炼" : "待提炼";
}

const rawSourceLabels: Record<RawRecord["source"], string> = {
  message: "消息", doc: "文档", manual: "手动录入", task: "任务", learning: "学习",
};

function rawListPreview(record: RawRecord) {
  const source = rawSourceText(record);
  const isChatSnapshot = record.source === "manual" && source.content !== record.content;
  const label = isChatSnapshot ? "群消息快照" : rawSourceLabels[record.source];
  let content = source.content;
  let title = source.documentTitle;
  if (record.source === "task" && record.workActionId && content.startsWith("# 任务研究：继续：")) {
    const action = /\n## 本次动作\n([^\n]+)/u.exec(content);
    if (action) {
      title = content.slice("# 任务研究：继续：".length, content.indexOf("\n"));
      content = action[1]!;
    }
  }
  if (record.source === "manual" && content.startsWith("# 本地资料：")) {
    const header = /^# 本地资料：([^\n]+)\n\nSHA-256：[a-f\d]{64}\n\n(?:来源压缩包：[^\n]+\n包内路径：[^\n]+\n)?(?:正文分段：(\d+\/\d+)\n\n)?/u.exec(content);
    if (header) {
      title = header[2] ? `${header[1]}（${header[2]}）` : header[1];
      content = content.slice(header[0].length);
    }
  }
  const lines = content.trimStart().slice(0, 1200).trim().split(/\r?\n/u);
  const first = (lines[0] ?? "").replace(/^#{1,6}\s+/u, "").trim();
  const characters = [...(title || first || record.attachments?.[0]?.name || label)];
  const shownTitle = characters.slice(0, 64).join("");
  if (!title || first === title) lines.shift();
  const summary = [...(characters.length > 64 ? [characters.slice(64).join("")] : []), ...lines].join(" ").replace(/\s+/gu, " ").trim();
  const excerpt = [...summary.slice(0, 500)];
  return {
    title: characters.length > 64 ? `${shownTitle}…` : shownTitle,
    summary: excerpt.length > 140 ? excerpt.slice(0, 140).join("") + "…" : summary,
    source: label,
    body: content,
  };
}

export const SPACE_SEARCH_QUERY_LIMIT = 500;
const SPACE_SEARCH_RESULT_LIMIT = 20;

function spaceSearchForm(space: SpaceId, query = "") {
  return html`<style>
    .space-search-form { display:flex; gap:8px; margin:12px 0 16px; }
    .space-search-form input { flex:1; min-width:0; min-height:44px; }
    .space-search-form button { flex:none; }
    .space-search-hit { overflow-wrap:anywhere; }
    .space-search-hit p { margin:4px 0; }
  </style><form method="post" action="/spaces/${encodeURIComponent(space)}/search" role="search" class="space-search-form">
    <input type="text" name="q" aria-label="本空间关键词" placeholder="输入关键词，查知识页或原始资料"
      maxlength="${SPACE_SEARCH_QUERY_LIMIT}" value="${query}" required />
    <button type="submit">搜本空间</button></form>`;
}

/** FTS ranks tokenized copies. Show a contiguous passage from the readable source. */
function searchExcerpt(content: string, query: string, fallback = "") {
  const lower = content.toLowerCase();
  let matchAt = lower.indexOf(query.toLowerCase());
  if (matchAt < 0) {
    for (const term of new Set(tokenize(query))) {
      matchAt = lower.indexOf(term);
      if (matchAt >= 0) break;
    }
  }
  const body = matchAt < 0 && fallback ? fallback : content;
  let start = Math.max(0, matchAt - 45);
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(body.charAt(start))) start--;
  let end = start + 180;
  if (/[\uD800-\uDBFF]/u.test(body.charAt(end - 1))) end++;
  return (start ? "…" : "") + body.slice(start, end).replace(/\s+/gu, " ").trim() + (end < body.length ? "…" : "");
}

export function spaceSearchView(space: SpaceId, index: SpaceIndex, query: string, invalid = false) {
  const form = spaceSearchForm(space, query.slice(0, SPACE_SEARCH_QUERY_LIMIT));
  if (invalid) return html`<h1>搜本空间</h1>${form}<p role="alert">关键词最多 ${SPACE_SEARCH_QUERY_LIMIT} 个字符，请缩短后再搜。</p>`;
  if (!query) return html`<h1>搜本空间</h1>${form}<p class="muted">请输入要查找的关键词。</p>`;
  const limit = SPACE_SEARCH_RESULT_LIMIT;
  const pages = index.search(query, limit + 1, { contentOnly: true });
  const records = index.searchRaw(query, limit + 1);
  const base = `/spaces/${encodeURIComponent(space)}`;
  const section = (label: string, rows: ReturnType<typeof html>[], total: number) => html`
    <section><h2>${label}（${total > limit ? `${limit}+` : total}）</h2>
      ${rows.length ? html`<ul class="collection-list">${rows}</ul>` : html`<p class="muted">没有匹配的${label}。</p>`}
      ${total > limit ? html`<p class="muted">显示最相关的 ${limit} 条，可细化关键词。</p>` : ""}
    </section>`;
  if (!pages.length && !records.length) return html`<h1>搜本空间</h1>${form}
    <p class="empty">本空间没有匹配的知识页或原始资料。可以试试文件名、主题或原文中的关键词。</p>`;
  const pageRows = pages.slice(0, limit).map(hit => {
    const page = index.getPage(hit.slug)!;
    return html`<li><div class="space-search-hit"><a href="${base}/pages/${encodeURIComponent(hit.slug)}">${hit.title}</a>
      <p>${searchExcerpt(page.content, query, page.summary)}</p></div></li>`;
  });
  const rawRows = records.slice(0, limit).map(record => {
    const preview = rawListPreview(record);
    const source = record.source === "manual" && record.content.startsWith("# 本地资料：") ? "本地文件" : preview.source;
    const excerpt = searchExcerpt(preview.body, query, preview.summary);
    return html`<li><div class="space-search-hit"><a href="${base}/raw/${encodeURIComponent(record.id)}">${preview.title}</a>
      <span class="collection-meta">${source} · ${rawStatusLabel(record)} · ${fmtTime(record.createdAt)}</span>
      ${excerpt && excerpt !== preview.title ? html`<p>${excerpt}</p>` : ""}</div></li>`;
  });
  return html`<h1>搜本空间</h1>${form}${section("知识页", pageRows, pages.length)}${section("原始资料", rawRows, records.length)}`;
}

export function rawListView(space: SpaceId, name: string, page: RawHistoryPage, paged: boolean): HtmlEscapedString | Promise<HtmlEscapedString> {
  const path = `/spaces/${encodeURIComponent(space)}/raw`;
  const pageLink = (direction: "before" | "after", edge: RawRecord) =>
    `${path}?${new URLSearchParams({ [direction]: String(edge.createdAt), id: edge.id })}`;
  return html`<style>
    .raw-history { table-layout:fixed; width:100%; margin-top:14px; }
    .raw-history .raw-source { width:7em; }
    .raw-history .raw-state { width:7em; }
    .raw-history .raw-time { width:12em; }
    .raw-history td { vertical-align:top; }
    .raw-history .raw-main { position:relative; }
    .raw-history .raw-title { font-weight:600; overflow-wrap:anywhere; }
    .raw-history .raw-title::after { content:""; position:absolute; inset:0; }
    .raw-history .raw-summary { color:var(--muted); font-size:13px; line-height:1.5; margin:3px 0 0; overflow-wrap:anywhere; }
    .raw-history .raw-time, .raw-history .raw-source { color:var(--muted); }
    .raw-history .raw-status { display:inline-block; background:var(--bg); border-radius:5px; padding:2px 7px; font-size:12px; }
    .raw-history .raw-pending, .raw-history .raw-held { background:var(--warn-soft); color:var(--warn); }
    .raw-history .raw-ingested { background:var(--ok-soft); color:#166534; }
    .raw-history-pages { display:flex; flex-wrap:wrap; align-items:center; gap:16px; margin-top:16px; }
    .raw-history-pages a { display:inline-flex; align-items:center; min-height:44px; }
    @media (max-width:700px) {
      .raw-space-name { display:none; }
      .raw-history, .raw-history tbody { display:block; }
      .raw-history thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
      .raw-history tbody tr { display:grid; grid-template-columns:minmax(0,1fr) auto; grid-template-areas:"source state" "main main" "time time"; align-items:center; gap:4px 12px; padding:12px 14px; border-bottom:1px solid var(--border); }
      .raw-history tbody tr:last-child { border-bottom:0; }
      .raw-history td { display:block; border:0; padding:0; min-width:0; }
      .raw-history .raw-main { grid-area:main; min-height:44px; }
      .raw-history .raw-source, .raw-history .raw-state, .raw-history .raw-time { width:auto; font-size:12px; }
      .raw-history .raw-source { grid-area:source; }
      .raw-history .raw-state { grid-area:state; justify-self:end; }
      .raw-history .raw-time { grid-area:time; margin-top:4px; }
      .raw-history .raw-title { display:flex; align-items:center; min-height:32px; color:#19365b; font-size:17px; line-height:1.45; }
      .raw-history .raw-summary { margin:0; font-size:14px; }
    }
  </style><h1>原始条目<span class="raw-space-name"> · ${name}</span></h1>
    ${page.records.length ? html`<table class="raw-history">
      <thead><tr><th scope="col">内容</th><th scope="col" class="raw-source">来源</th><th scope="col" class="raw-state">状态</th><th scope="col" class="raw-time">记录时间</th></tr></thead>
      <tbody>${page.records.map(record => {
        const preview = rawListPreview(record);
        const state = record.admission === "ready" ? (record.ingested ? "ingested" : "pending") : record.admission;
        return html`<tr><td class="raw-main"><a class="raw-title" href="${path}/${encodeURIComponent(record.id)}">${preview.title}</a>
          ${preview.summary ? html`<p class="raw-summary">${preview.summary}</p>` : ""}</td>
          <td class="raw-source">${preview.source}</td><td class="raw-state"><span class="raw-status raw-${state}">${rawStatusLabel(record)}</span></td>
          <td class="raw-time">${fmtTime(record.createdAt)}</td></tr>`;
      })}</tbody></table>` : html`<p class="card muted">${paged ? "这个位置没有更多原始条目。" : "暂无原始条目。"}</p>`}
    ${paged || page.hasOlder ? html`<nav class="raw-history-pages" aria-label="原始条目分页">
      ${paged ? html`<a href="${path}">返回最新</a>` : ""}
      ${page.hasNewer ? html`<a rel="prev" href="${pageLink("after", page.records[0]!)}">较新条目</a>` : ""}
      ${page.hasOlder ? html`<a rel="next" href="${pageLink("before", page.records[page.records.length - 1]!)}">较早条目</a>` : ""}
    </nav>` : ""}`;
}

export function rawGovernanceDetailView(
  space: SpaceId,
  detail: RawGovernanceDetail,
  flashMsg?: string,
  materialProgress?: HtmlEscapedString,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const enc = encodeURIComponent(space);
  const rawId = encodeURIComponent(detail.raw.id);
  const attachments = detail.raw.attachments ?? [];
  const pageRows = detail.pages.map((page) => html`<li>
    <a href="/spaces/${enc}/pages/${encodeURIComponent(page.slug)}">${page.title}</a>
    <span class="muted">${page.slug}</span>
  </li>`);
  const attachmentRows = attachments.map((attachment, index) => html`<li>
    ${attachment.sourceDigest
      ? html`<a href="/spaces/${enc}/raw/${rawId}/attachments/${index}">下载原文件：${attachment.name ?? attachment.ref}</a>`
      : attachment.name ?? attachment.ref}
    <span class="muted">${attachment.kind} · ${attachment.ref}</span>
  </li>`);
  const agentResponse = detail.raw.source !== "message"
    ? ""
    : detail.raw.agentResponse !== undefined
    ? html`<h2>Agent 回复</h2>
      <div class="contentbox">${detail.raw.agentResponse}</div>
      ${detail.raw.agentRespondedAt === undefined
        ? ""
        : html`<div class="muted" style="margin-top:8px">
          回复时间：${fmtTime(detail.raw.agentRespondedAt)}
        </div>`}`
    : html`<h2>Agent 回复</h2>
      <div class="empty">${detail.raw.agentHandled === false
        ? "这条消息未触发 Agent 回复。"
        : "这条记录没有保存 Agent 回复；旧记录的历史回复无法从本地补回。"}</div>`;
  const redistillControl = detail.raw.admission === "ready"
    ? html`<form method="post" action="/spaces/${enc}/raw/${rawId}/redistill" style="margin-top:12px">
        <button type="submit">重新提炼这条记录</button>
      </form>`
    : "";
  const relatedPages = html`${materialProgress ?? ""}${materialProgress ? materialProgressScript : ""}<h2>关联知识页（${detail.pages.length}）</h2>
    ${pageRows.length ? html`<ul>${pageRows}</ul>` : html`<div class="empty">当前没有知识页引用这条原始记录。</div>`}`;
  const imported = detail.raw.id.startsWith("local-import-");
  return html`<h1>原始记录详情</h1>
    <p class="subtitle">${detail.raw.id}</p>
    ${flash(flashMsg)}
    <div class="card">
      <div>来源：<span class="tag">${detail.raw.source}</span> · 状态：${rawStatusLabel(detail.raw)}</div>
      <div class="muted" style="margin-top:8px">
        时间：${fmtTime(detail.raw.createdAt)} · 作者：${detail.raw.author ?? "—"} ·
        chat：${detail.raw.chatId ?? "—"} · message：${detail.raw.messageId ?? "—"}
      </div>
      ${redistillControl}
    </div>
    ${imported ? relatedPages : ""}
    <h2>完整内容</h2>
    <div class="contentbox">${detail.raw.content}</div>
    ${agentResponse}
    <h2>附件（${attachments.length}）</h2>
    ${attachmentRows.length > 0
      ? html`<ul>${attachmentRows}</ul>`
      : html`<div class="empty">没有附件。</div>`}
    ${imported ? "" : relatedPages}`;
}

export function askView(
  space: SpaceId,
  question: string | null,
  result: AskResult | null,
  flashMsg?: string,
  feedbackRecorded = false,
  display: { note?: string; historyUrl?: string; failure?: AskFailure } = {},
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const enc = encodeURIComponent(space);
  let answer: HtmlEscapedString | Promise<HtmlEscapedString> | string = "";
  if (result) {
    const badge = result.source === "knowledge"
      ? html`<span class="badge knowledge">知识库</span>`
      : html`<span class="badge general">通用</span>`;
    const cites = result.citations.length
      ? html`<div class="muted" style="margin-top:8px">引用：${result.citations.map(
            (c) => html`<a href="/spaces/${encodeURIComponent(c.space ?? space)}/pages/${encodeURIComponent(c.slug)}">${c.title}</a>
            ${citationEvidenceView(c)} `,
        )}</div>`
      : "";
    const feedback = result.traceId
      ? feedbackRecorded
        ? html`<div class="muted" style="margin-top:12px">本回答的反馈已记录。</div>`
        : html`<div style="margin-top:12px">
          <div class="muted">这个回答有帮助吗？反馈只用于本机质量改进。</div>
          <div class="actions" style="margin-top:8px">
            ${ANSWER_FEEDBACK_KINDS.map((kind) => html`
              <form method="post" action="/spaces/${enc}/ask/feedback">
                <input type="hidden" name="traceId" value="${result.traceId}" />
                <input type="hidden" name="kind" value="${kind}" />
                <button type="submit" class="secondary">${ANSWER_FEEDBACK_LABELS[kind]}</button>
              </form>
            `)}
          </div>
        </div>`
      : "";
    answer = html`<div class="card">
      <style>
        .ask-answer { margin-top:10px; line-height:1.75; overflow-wrap:anywhere; }
        .ask-answer > :first-child { margin-top:0; }
        .ask-answer > :last-child { margin-bottom:0; }
        .ask-answer pre { background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:12px; overflow:auto; font-size:13px; }
        .ask-answer code { font-family:ui-monospace, monospace; font-size:13px; }
        .ask-answer blockquote { margin:10px 0; padding:6px 12px; border-left:3px solid var(--border); color:var(--muted); }
      </style>
      <div>${badge}</div>
      <div class="ask-answer">${learningMarkdownHtml(result.answer)}</div>
      ${cites}
      ${feedback}
    </div>`;
  }
  return html`<h1>向空间提问</h1>
    ${flash(flashMsg)}
    ${display.failure ? html`<div class="card" role="alert">${display.failure.message}
      ${display.failure.settingsLink ? html`<a href="/settings" target="_blank" rel="noopener">打开设置</a>` : ""}</div>` : ""}
    <form method="post" action="/spaces/${enc}/ask" class="actions" data-ask-form>
      <input type="hidden" name="submissionId" value="${randomUUID()}" />
      <input type="text" name="q" aria-label="问题" placeholder="问一个问题…" value="${question ?? ""}" />
      <button type="submit">${display.failure ? "重试这个问题" : result ? "重新提问" : "提问"}</button>
    </form>
    <span role="status" data-ask-status></span>
    <script>{
      const form = document.querySelector('[data-ask-form]');
      const button = form.querySelector('button[type=submit]');
      const status = document.querySelector('[data-ask-status]');
      form.addEventListener('submit', event => {
        if (button.disabled) { event.preventDefault(); return; }
        button.disabled = true;
        form.setAttribute('aria-busy', 'true');
        status.textContent = '正在回答…';
      });
      window.addEventListener('pageshow', () => {
        button.disabled = false;
        form.removeAttribute('aria-busy');
        status.textContent = '';
      });
    }</script>
    ${display.note ? html`<p role="status">${display.note}</p>` : ""}
    ${display.historyUrl ? html`<script data-result-url="${display.historyUrl}">
      history.replaceState(null, "", document.currentScript.dataset.resultUrl);
    </script>` : ""}
    ${answer}`;
}

export function qualityView(
  reviewItems: QualityReviewViewItem[],
  snapshot: QualitySnapshot,
  status: "open" | "resolved",
  evaluationCaseCount: number,
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const cards = reviewItems.map(({ review, citations: citationTargets }) => {
    const { trace, feedback, evaluationCase } = review;
    const citations = citationTargets.length > 0
      ? citationTargets.map(({ citation, spaces }) => {
          if (spaces.length === 0) {
            return html`${citation.title} <span class="muted">${citation.slug}</span>`;
          }
          if (spaces.length === 1) {
            const space = spaces[0]!;
            return html`
              <a href="/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(citation.slug)}">${citation.title}</a>
              <span class="muted">${citation.slug}</span>
            `;
          }
          return html`
            <span class="muted">同名引用，候选空间：</span>
            ${spaces.map((space) => html`
              <a href="/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(citation.slug)}">${citation.title}（${space}）</a>
            `)}
            <span class="muted">${citation.slug}</span>
          `;
        })
      : html`<span class="muted">无引用</span>`;
    return html`<div class="card">
      <div class="row">
        <div>
          <span class="badge degraded">${ANSWER_FEEDBACK_LABELS[feedback.kind]}</span>
          ${status === "resolved" ? html`<span class="badge ok">已解决</span>` : ""}
          <span class="muted">${trace.spaces.join("、")} · ${fmtTime(feedback.createdAt)}</span>
        </div>
        <span class="muted">${trace.latencyMs} ms</span>
      </div>
      <h2 style="margin:16px 0 8px">${trace.question}</h2>
      <div class="contentbox">${trace.answer ?? trace.error ?? "没有保存回答正文"}</div>
      <div style="margin-top:10px"><strong>引用：</strong> ${citations}</div>
      ${feedback.note
        ? html`<div class="muted" style="margin-top:8px">反馈说明：${feedback.note}</div>`
        : ""}
      ${feedback.resolutionNote
        ? html`<div class="muted" style="margin-top:8px">处理说明：${feedback.resolutionNote}</div>`
        : ""}
      ${feedback.evaluationCaseId
        ? html`<div class="card" style="margin-top:14px;background:var(--accent-soft)">
            <strong>已加入待校准评测集</strong>
            ${evaluationCase?.curatorNote
              ? html`<div class="muted" style="margin-top:6px">校准说明：${evaluationCase.curatorNote}</div>`
              : html`<div class="muted" style="margin-top:6px">该候选已超出本机保留窗口。</div>`}
          </div>`
        : status === "open"
          ? html`<form method="post" action="/quality/${encodeURIComponent(trace.id)}/promote" style="margin-top:14px">
            <div class="field">
              <label>校准说明 <span class="hint">记录正确方向，后续人工确认后再进入固定评测集。</span></label>
              <textarea name="curatorNote" required placeholder="例如：补充值班范围后重跑"></textarea>
            </div>
            <button type="submit" class="secondary">加入待校准评测集</button>
          </form>`
          : ""}
      ${status === "open"
        ? html`<form method="post" action="/quality/${encodeURIComponent(trace.id)}/resolve" style="margin-top:14px">
            <div class="field">
              <label>处理说明 <span class="hint">修正文档或确认无需处理后再标记解决。</span></label>
              <textarea name="resolutionNote" required placeholder="例如：发布策略页已改为重试两次"></textarea>
            </div>
            <button type="submit">标记已解决</button>
          </form>`
        : ""}
    </div>`;
  });
  const negative = snapshot.feedback.unhelpful + snapshot.feedback.citationError;
  return html`<h1>AI 质量反馈</h1>
    <p class="subtitle">检查没帮助和引用有误的回答；问题、回答和评测候选只保存在本机。</p>
    ${flash(flashMsg)}
    <div class="actions" style="margin-bottom:14px">
      <a class="btn" href="/quality">问答反馈</a>
      <a class="btn secondary" href="/quality/agent-feedback">Agent 知识反馈</a>
    </div>
    <div class="actions" style="margin-bottom:14px">
      <a class="btn ${status === "open" ? "" : "secondary"}" href="/quality">待处理</a>
      <a class="btn ${status === "resolved" ? "" : "secondary"}" href="/quality?status=resolved">已解决</a>
    </div>
    <div class="card">
      <div class="row">
        <div><strong>${reviewItems.length} 条${status === "open" ? "待处理" : "已解决"}</strong><div class="muted">${status === "open" ? "当前打开的负面反馈" : "保留的问题处理历史"}</div></div>
        <div class="muted">全部反馈 ${snapshot.feedback.total} · 负面 ${negative} · <a href="/quality/evaluation-cases.json">${evaluationCaseCount} 条待校准评测案例</a></div>
      </div>
    </div>
    ${cards.length > 0
      ? cards
      : html`<div class="empty">当前没有${status === "open" ? "待处理" : "已解决"}的负面反馈。</div>`}`;
}

function agentFeedbackResolutionOptions(
  feedback: AgentKnowledgeFeedback,
): Array<{ kind: AgentKnowledgeFeedbackManualResolutionKind; label: string }> {
  if (feedback.target.kind === "search") {
    return [
      { kind: "coverage_recorded", label: "已记录知识覆盖计划" },
      { kind: "duplicate", label: "重复反馈" },
      { kind: "not_actionable", label: "无需处理" },
    ];
  }
  return [
    { kind: "knowledge_changed", label: "知识页已修正（系统验证 revision 已变化）" },
    { kind: "knowledge_confirmed", label: "人工复核后确认当前知识有效" },
    { kind: "duplicate", label: "重复反馈" },
    { kind: "not_actionable", label: "无需处理" },
  ];
}

export function agentKnowledgeFeedbackView(
  feedbackRecords: AgentKnowledgeFeedback[],
  status: "open" | "resolved",
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const cards = feedbackRecords.map((feedback) => {
    const target = feedback.target.kind === "page"
      ? html`<div>
          <strong>知识页：</strong>
          <a href="/spaces/${encodeURIComponent(feedback.space)}/pages/${encodeURIComponent(feedback.target.slug)}">${feedback.target.slug}</a>
          <div class="muted">Agent 消费 revision：<code>${feedback.target.revision}</code></div>
          ${feedback.currentRevisionAtSubmission
            ? html`<div class="muted">提交时 revision：<code>${feedback.currentRevisionAtSubmission}</code></div>`
            : ""}
        </div>`
      : html`<div><strong>未命中搜索：</strong><code>${feedback.target.query}</code></div>`;
    const resolution = feedback.resolution
      ? html`<div class="contentbox" style="margin-top:12px">
          <strong>${AGENT_KNOWLEDGE_RESOLUTION_LABELS[feedback.resolution.kind]}</strong>
          <div>${feedback.resolution.note}</div>
          <div class="muted">${feedback.resolution.actor} · ${fmtTime(feedback.resolution.resolvedAt)}</div>
          ${feedback.resolution.currentRevision
            ? html`<div class="muted">处置后 revision：<code>${feedback.resolution.currentRevision}</code></div>`
            : ""}
        </div>`
      : "";
    const resolutionForm = status === "open"
      ? html`<form method="post" action="/quality/agent-feedback/${encodeURIComponent(feedback.space)}/${encodeURIComponent(feedback.id)}/resolve" style="margin-top:14px">
          <div class="field">
            <label>处置结果 <span class="hint">关闭只记录治理结论，不会自动写入 Raw/Wiki 或触发 Dream cycle。</span></label>
            <select name="kind" required>
              ${agentFeedbackResolutionOptions(feedback).map((option) =>
                html`<option value="${option.kind}">${option.label}</option>`
              )}
            </select>
          </div>
          <div class="field">
            <label>处理说明</label>
            <textarea name="note" required placeholder="说明核验过程、修正内容或不处理原因。"></textarea>
          </div>
          <button type="submit">验证并关闭</button>
        </form>`
      : "";
    return html`<div class="card">
      <div class="row">
        <div>
          <span class="badge ${feedback.kind === "helpful" ? "ok" : "degraded"}">${AGENT_KNOWLEDGE_FEEDBACK_LABELS[feedback.kind]}</span>
          ${status === "resolved" ? html`<span class="badge ok">已解决</span>` : ""}
          <span class="muted">${feedback.space} · ${fmtTime(feedback.createdAt)}</span>
        </div>
        <span class="muted">${feedback.consumer}</span>
      </div>
      <div style="margin-top:14px">${target}</div>
      ${feedback.note
        ? html`<div class="contentbox" style="margin-top:12px">${feedback.note}</div>`
        : ""}
      ${resolution}
      ${resolutionForm}
    </div>`;
  });
  return html`<h1>Agent 知识反馈</h1>
    <p class="subtitle">集中处理本机其他 Agent 在复用 Wiki 时提交的问题；反馈本身不是 Raw，也不会直接改写知识。</p>
    ${flash(flashMsg)}
    <div class="actions" style="margin-bottom:14px">
      <a class="btn secondary" href="/quality">问答反馈</a>
      <a class="btn" href="/quality/agent-feedback">Agent 知识反馈</a>
    </div>
    <div class="actions" style="margin-bottom:14px">
      <a class="btn ${status === "open" ? "" : "secondary"}" href="/quality/agent-feedback">待处理</a>
      <a class="btn ${status === "resolved" ? "" : "secondary"}" href="/quality/agent-feedback?status=resolved">已解决</a>
    </div>
    <div class="card">
      <strong>${feedbackRecords.length} 条${status === "open" ? "待处理" : "已解决"}</strong>
      <div class="muted">页面反馈绑定 Agent 消费时的 revision；“知识页已变更”会在关闭前重新验证。</div>
    </div>
    ${cards.length > 0
      ? cards
      : html`<div class="empty">当前没有${status === "open" ? "待处理" : "已解决"}的 Agent 知识反馈。</div>`}`;
}

export function logsView(logs: { day: string; lines: string[] }[]): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (logs.length === 0) return html`<h1>LLM 调用日志</h1><div class="empty">暂无调用记录。</div>`;
  const blocks = logs.map(
    (l) => html`<h2>${l.day}</h2><pre>${raw(escapePre(l.lines.join("\n")))}</pre>`,
  );
  return html`<h1>LLM 调用日志</h1>${blocks}`;
}

function escapePre(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---- runtime health -------------------------------------------------------

const HEALTH_COMPONENT_NAMES: Record<string, string> = {
  knowledge: "知识存储", providers: "本机 CLI", feishu: "飞书事件监听",
  dreamCycles: "知识提炼", maintenanceCycles: "知识库维护", tasks: "任务执行", reminders: "提醒", learning: "学习计划",
  aiQuality: "AI 质量反馈", aiRuntime: "AI 运行指标", dreamScheduler: "知识提炼调度器",
  maintenanceScheduler: "知识库维护调度器", workContinuationScheduler: "工作续跑调度器",
  taskScheduler: "任务调度器", reminderScheduler: "提醒调度器", learningScheduler: "学习调度器",
  service: "后台服务", agentExecution: "Agent 执行配置", healthReporter: "运行状态检查",
};

function healthTime(value: unknown): string {
  if (typeof value !== "number") return "未记录";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "未记录";
}

function healthComponentRow([key, component]: [string, SystemHealthSnapshot["components"][string]], serviceRestartable: boolean) {
  const { status, details } = component;
  const label = Object.hasOwn(HEALTH_COMPONENT_NAMES, key) ? HEALTH_COMPONENT_NAMES[key] : key;
  const id = `health-component-${encodeURIComponent(key)}`;
  const heading = html`<span class="health-component-heading"><strong>${label}</strong>
    <span class="badge ${status}">${{ ok: "正常", degraded: "降级", down: "不可用" }[status]}</span></span>
    <span class="health-reason">${component.summary}</span>`;
  if (!details) {
    return html`<div class="health-component" id="${id}" data-health-component="${key}" data-health-status="${status}">${heading}</div>`;
  }
  const service = key === "service";
  const hasExecution = typeof details.running === "boolean";
  const previousTime = details.lastStatus === "error" ? details.lastFailureAt : details.lastSuccessAt;
  const diagnostic = html`<pre aria-label="原始诊断数据">${JSON.stringify(details, null, 2)}</pre>`;
  return html`<details class="health-component" id="${id}" data-health-component="${key}" data-health-status="${status}">
    <summary>${heading}<span class="health-detail-label"><span class="health-show">查看详情</span><span class="health-hide">收起详情</span></span></summary>
    <div class="health-component-body">
      ${hasExecution ? html`<p>当前：${details.running ? "运行中" : "空闲"}
        · 上次完成：${details.lastStatus === "error" ? "失败" : details.lastStatus === "ok" ? "成功" : "暂无记录"}
        ${typeof previousTime === "number" ? healthTime(previousTime) : ""}
        ${details.running && details.lastStatus === "error" ? "；本轮结果待定，就绪检查将在完成后更新。" : ""}</p>` : ""}
      ${service ? html`<div class="health-service-controls">
        <span>PID：${String(details.pid ?? "—")} · 启动时间：${healthTime(details.startedAt)}</span>
        ${serviceRestartable && details.managed === true ? html`<form method="post" action="/service/restart" class="inline-form"
          onsubmit="return confirm('安全重启 homeagent 后台服务？')"><button type="submit" class="secondary">安全重启</button></form>` : ""}
      </div>` : ""}
      ${hasExecution || service
        ? html`<details class="health-raw"><summary>原始诊断数据</summary>${diagnostic}</details>`
        : diagnostic}
    </div>
  </details>`;
}

export function healthView(
  snapshot: SystemHealthSnapshot,
  flashMsg?: string,
  serviceRestartable = false,
  dreamRuns: DreamRunSnapshot[] = [],
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const entries = Object.entries(snapshot.components);
  const issues = entries.filter(([, c]) => c.status !== "ok")
    .sort(([, a], [, b]) => Number(b.status === "down") - Number(a.status === "down"));
  const healthy = entries.filter(([, c]) => c.status === "ok");
  const overallLabel = { ok: "正常", degraded: "降级", down: "异常" }[snapshot.status];
  return html`<article class="health-page">
    <style>
      .health-page { min-width:0; overflow-wrap:anywhere; }
      #health-overview { border-left:4px solid var(--ok); }
      #health-overview[data-ready="false"] { border-left-color:var(--danger); }
      #health-overview h2 { margin:0 0 6px; font-size:21px; }
      .health-facts, .health-service-controls { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 18px; color:var(--muted); font-size:14px; }
      .health-facts .badge { margin-left:4px; }
      #health-issues h2 { margin:18px 0 6px; font-size:18px; }
      .health-component { padding:12px 0; border-bottom:1px solid var(--border); scroll-margin-top:16px; }
      .health-component-heading { display:flex; align-items:baseline; flex-wrap:wrap; gap:6px 10px; }
      .health-reason { display:block; margin-top:3px; line-height:1.55; }
      details.health-component > summary { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; column-gap:12px; }
      details.health-component > summary::-webkit-details-marker { display:none; }
      details.health-component .health-reason { grid-column:1; }
      .health-page summary { cursor:pointer; }
      .health-detail-label { grid-column:2; grid-row:1; font-size:13px; color:var(--accent); }
      .health-detail-label::after { content:" ▾"; }
      .health-detail-label .health-hide, .health-component[open] > summary .health-show { display:none; }
      .health-component[open] > summary .health-hide { display:inline; }
      .health-component[open] .health-detail-label::after { content:" ▴"; }
      .health-component-body { margin-top:10px; }
      .health-component-body p { margin:0 0 8px; }
      .health-component-body pre { padding:12px; margin:6px 0 0; border-radius:6px; background:var(--card);
        max-width:100%; white-space:pre-wrap; overflow-wrap:anywhere; font-size:13px; }
      .health-raw { margin-top:8px; }
      .health-raw > summary { width:fit-content; color:var(--muted); font-size:13px; }
      #health-healthy { margin:14px 0; }
      #health-healthy > summary { padding:10px 0; font-weight:600; }
      @media(max-width:640px) { details.health-component .health-reason { grid-column:1 / -1; } }
    </style>
    <h1>运行状态</h1>
    ${flash(flashMsg)}
    <section class="card" id="health-overview" data-ready="${String(snapshot.ready)}" data-status="${snapshot.status}" aria-labelledby="health-readiness">
      <h2 id="health-readiness">${snapshot.ready ? "服务可用" : "服务未就绪"}</h2>
      <div class="health-facts"><span>总体健康 <span class="badge ${snapshot.status}">${overallLabel}</span></span>
        <span>检查时间：${healthTime(snapshot.checkedAt)}</span><a href="/health">刷新状态</a></div>
    </section>
    ${issues.length ? html`<section id="health-issues" aria-labelledby="health-issues-title">
      <h2 id="health-issues-title">异常组件（${issues.length}）</h2>
      ${issues.map(entry => healthComponentRow(entry, serviceRestartable))}
    </section>` : !snapshot.ready || snapshot.status !== "ok" || !entries.length
      ? html`<p class="muted" id="health-issues">${entries.length ? "本次检查未报告具体异常组件。" : "本次检查未返回组件状态。"}</p>` : ""}
    ${healthy.length ? html`<details id="health-healthy"><summary>正常组件（${healthy.length}）</summary>
      ${healthy.map(entry => healthComponentRow(entry, serviceRestartable))}
    </details>` : ""}
    ${dreamRunsPanel(dreamRuns)}
  </article>`;
}

// ---- data governance -----------------------------------------------------

export interface GovernanceSpaceSummary {
  meta: SpaceMeta;
  pages: number;
  raw: number;
  pending: number;
  tasks: number;
  learning: number;
}

export function governanceView(
  spaces: GovernanceSpaceSummary[],
  retentionDays: number,
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const rows = spaces.length === 0
    ? html`<tr><td colspan="7" class="empty">暂无空间</td></tr>`
    : spaces.map(({ meta, pages, raw: rawCount, pending, tasks, learning }) => html`<tr>
        <td><strong>${meta.name || meta.id}</strong><div class="muted">${meta.id}</div></td>
        <td>${pages}</td>
        <td>${rawCount}</td>
        <td>${pending}</td>
        <td>${tasks}</td>
        <td>${learning}</td>
        <td>
          <div class="actions">
            <a class="btn secondary" href="/spaces/${encodeURIComponent(meta.id)}/export">导出</a>
            <form method="post" action="/spaces/${encodeURIComponent(meta.id)}/delete" class="inline-form"
              onsubmit="return confirm('永久删除该空间的知识、原始记录、治理审计、任务、提醒和学习计划？请先导出备份。后续新消息可能重新创建空空间。')">
              <button type="submit" class="danger">删除</button>
            </form>
          </div>
        </td>
      </tr>`);
  return html`<h1>数据治理</h1>
    <p class="subtitle">导出版本化 JSON 备份、恢复空间，或永久删除空间数据。</p>
    ${flash(flashMsg)}
    <div class="card">
      <h2 style="margin-top:0">原始消息保留</h2>
      <p class="muted">当前策略：${retentionDays === 0 ? "永久保留" : `已提炼的消息正文保留 ${retentionDays} 天`}。待提炼消息和文档不会被删除。</p>
      <form method="post" action="/governance/prune" class="actions"
        onsubmit="return confirm('按当前保留周期立即清理已提炼的过期消息？')">
        <button type="submit" class="secondary">立即清理</button>
      </form>
    </div>
    <div class="card">
      <h2 style="margin-top:0">恢复空间</h2>
      <p class="muted">接受 homeagent.space v1–v${SPACE_ARCHIVE_VERSION} 归档。v2 包含阅读计划，v3 包含主题路线与多来源材料，v4 包含知识人工治理审计，v5 包含任务运行历史，v6 包含运行时限与通知状态，v7 包含精确 Skill 绑定，v8 包含 Chat Run 历史，v9 包含运行队列，v10 包含冻结执行计划，v11 包含 Agent 发布历史与任务审批审计，v12 包含审批期限与通知审计，v13 包含运行用量、失败分类与自动重试审计，v14 包含 Chat 评测 Trace 与已结束重评审计，v15 包含工作上下文、续作动作/checkpoint/策略及其证据关联，v16 包含 WorkAction Raw 的待验收、已准入与已排除状态，v17 包含系统生成的分层知识地图，v18 包含本地 Agent 知识消费反馈及处置记录，v19 包含按 SHA-256 校验的完整原文件，v20 保留 Agent 执行模式意图但不包含本机完全访问确认，v21 保留多事项及默认焦点，v22 增加不可变计划版本、步骤身份及动作关联，v23 保留遇阻修订来源，v24 保留工作委派，v25 标记未随归档保存的待投递回答附件。恢复时不导入本机分派队列、计划回执门禁和执行准入。已有同名空间不会被覆盖。</p>
      <form method="post" action="/governance/restore" enctype="multipart/form-data" class="actions">
        <input type="file" name="archive" accept="application/json,.json" required />
        <button type="submit">上传并恢复</button>
      </form>
    </div>
    <h2>空间数据</h2>
    <table>
      <thead><tr><th>空间</th><th>知识页</th><th>原始记录</th><th>待提炼</th><th>任务</th><th>学习计划</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

// ---- Agents (mew two-pane: list + editor) ----------------------------------

/** Agents page: list column + right editor. `selected` is the agent being edited (or null = new). */
export function agentsView(
  agents: Agent[],
  selected: Agent | null,
  providers: DetectedProvider[],
  models: Record<string, string[]>,
  defaults: { provider: string; model: string },
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const listItems = agents.map((a) => {
    const active = selected && a.id === selected.id;
    return html`<a class="item ${active ? "active" : ""}" href="/agents/${encodeURIComponent(a.id)}">
      <div class="name"><span class="dot"></span>${a.name}</div>
      <div class="sub">${a.provider} / ${a.model || "默认模型"}</div>
    </a>`;
  });
  const newActive = selected === null ? "active" : "";

  const editing = selected;
  const formAction = editing ? `/agents/${encodeURIComponent(editing.id)}` : "/agents";
  const submitLabel = editing ? "保存" : "创建";
  const nameVal = editing?.name ?? "";
  const instrVal = editing?.instruction ?? "";
  const modelVal = editing?.model ?? "";
  const reasoningEffortVal = editing?.reasoningEffort ?? "";
  const providerVal = editing?.provider ?? providers.find((p) => p.available)?.id ?? "claude";
  const visVal = editing?.visibility ?? "Team";
  const workdirVal = editing?.workdir ?? "";
  const permVal = editing?.permission ?? "read-only";
  const skillsVal = (editing?.skills ?? []).join(", ");
  const permLabels: Record<string, string> = { "read-only": "只读", write: "可写", full: "完全访问" };
  const reasoningEffortLabels: Record<string, string> = {
    none: "无（None）",
    low: "低（Low）",
    medium: "中（Medium）",
    high: "高（High）",
    xhigh: "超高（Extra High）",
    max: "最大（Max）",
    ultra: "极致（Ultra）",
  };

  // Provider dropdown: only local CLIs, selectable when detected as runnable,
  // else greyed with the reason. (The internal API is used by the claude CLI
  // itself, not exposed as a homeagent provider.)
  const availableList = providers.filter((p) => p.available).map((p) => p.name).join("、");
  const providerOptions = providers.map((p) => {
    const sel = p.id === providerVal ? "selected" : "";
    const disabled = p.available ? "" : "disabled";
    const suffix = p.available ? `（${p.detail}）` : `（不可用：${p.detail}）`;
    return html`<option value="${p.id}" ${sel} ${disabled}>${p.name}${suffix}</option>`;
  });

  // Model options for the initially-selected provider (server-rendered); the
  // client script below repopulates them whenever Provider changes (mew shows a
  // different model list per provider).
  const initialModels = models[providerVal] ?? [];
  const modelOpts = [
    html`<option value="" ${modelVal === "" ? "selected" : ""}>${agentDefaultModelLabel(providerVal, defaults)}</option>`,
    ...initialModels.map((m) => html`<option value="${m}" ${m === modelVal ? "selected" : ""}>${m}</option>`),
  ];
  if (modelVal && !initialModels.includes(modelVal)) {
    modelOpts.push(html`<option value="${modelVal}" selected>${modelVal}（自定义）</option>`);
  }
  const inheritedCodexModel = defaults.provider === "codex" ? defaults.model : "";
  const reasoningModels = [...new Set(["", ...(models.codex ?? []), ...(modelVal ? [modelVal] : [])])];
  const reasoningCatalog = Object.fromEntries(
    reasoningModels.map((model) => [
      model,
      codexReasoningEffortsForModel(model || inheritedCodexModel || undefined),
    ]),
  );
  const initialReasoningEfforts = providerVal === "codex"
    ? codexReasoningEffortsForModel(modelVal || inheritedCodexModel || undefined)
    : [];

  // A tiny client script: on provider change, rebuild the Model <select> from
  // the embedded catalog. No framework — plain DOM.
  const catalogJson = JSON.stringify(models).replaceAll("<", "\\u003c");
  const defaultModelLabels = JSON.stringify(Object.fromEntries(
    [...new Set([...providers.map(provider => provider.id), ...Object.keys(models), providerVal])]
      .map(provider => [provider, agentDefaultModelLabel(provider, defaults)]),
  )).replace(/</gu, "\\u003c");
  const reasoningCatalogJson = JSON.stringify(reasoningCatalog);
  const reasoningLabelsJson = JSON.stringify(reasoningEffortLabels);
  const modelScript = raw(`<script>
(function(){
  var CATALOG = ${catalogJson};
  var REASONING = ${reasoningCatalogJson};
  var REASONING_LABELS = ${reasoningLabelsJson};
  var prov = document.getElementById('agent-provider');
  var model = document.getElementById('agent-model');
  var reasoning = document.getElementById('agent-reasoning-effort');
  if (!prov || !model || !reasoning) return;
  function syncReasoning(){
    var current = reasoning.value;
    reasoning.disabled = prov.value !== 'codex';
    reasoning.innerHTML = '';
    var inherited = document.createElement('option');
    inherited.value = ''; inherited.textContent = '继承本机 Codex CLI 推理强度';
    reasoning.appendChild(inherited);
    if (reasoning.disabled) return;
    var list = model.value === '' ? (REASONING[''] || []) : (REASONING[model.value] || []);
    list.forEach(function(effort){
      var option = document.createElement('option');
      option.value = effort; option.textContent = REASONING_LABELS[effort] || effort;
      if (effort === current) option.selected = true;
      reasoning.appendChild(option);
    });
  }
  prov.addEventListener('change', function(){
    var list = CATALOG[prov.value] || [];
    var cur = model.value;
    model.innerHTML = '';
    var def = document.createElement('option');
    def.value = ''; def.textContent = ${defaultModelLabels}[prov.value] || '由 CLI 自身选择默认模型';
    model.appendChild(def);
    list.forEach(function(m){
      var o = document.createElement('option');
      o.value = m; o.textContent = m;
      if (m === cur) o.selected = true;
      model.appendChild(o);
    });
    syncReasoning();
  });
  model.addEventListener('change', syncReasoning);
  syncReasoning();
})();
</script>`);

  const deleteForm = editing
    ? html`<form method="post" action="/agents/${encodeURIComponent(editing.id)}/delete" class="inline-form"
        onsubmit="return confirm('删除该 Agent？已指定它的群将回退到默认。')">
        <button type="submit" class="danger">删除</button>
      </form>`
    : "";

  return html`<h1>Agents</h1>
    <p class="subtitle">配置回答与任务执行使用的智能体。Permission / Workdir 同时作用于普通聊天和任务；提炼与后台学习保持 no-tools。</p>
    <div class="split">
      <div class="listcol">
        <a class="item ${newActive}" href="/agents"><div class="name">＋ 新建 Agent</div>
          <div class="sub">创建一个新的回答智能体</div></a>
        ${listItems}
      </div>
      <div>
        ${flash(flashMsg)}
        <form method="post" action="${formAction}" class="stack card">
          <div class="field">
            <label>名称</label>
            <input type="text" name="name" value="${nameVal}" placeholder="例如：知识助手" required />
          </div>
          <div class="field">
            <label>Instruction <span class="hint">（人格 / 额外系统提示，会注入到回答中）</span></label>
            <textarea name="instruction" placeholder="描述这个 agent 的语气、角色与回答风格…">${instrVal}</textarea>
          </div>
          <div class="grid2">
            <div class="field">
              <label>Provider <span class="hint">本机已检测：${availableList || "无（未装 CLI）"}</span></label>
              <select name="provider" id="agent-provider">
                ${providerOptions}
              </select>
            </div>
            <div class="field">
              <label>Model <span class="hint">随 Provider 变化</span></label>
              <select name="model" id="agent-model" aria-describedby="agent-model-help">
                ${modelOpts}
              </select>
              <p class="field-help" id="agent-model-help">${AGENT_DEFAULT_MODEL_HELP}</p>
            </div>
            <div class="field">
              <label>推理强度 <span class="hint">仅 Codex；档位随模型变化，级别越高通常越慢</span></label>
              <select name="reasoningEffort" id="agent-reasoning-effort" ${providerVal === "codex" ? "" : "disabled"}>
                <option value="" ${reasoningEffortVal === "" ? "selected" : ""}>继承本机 Codex CLI 推理强度</option>
                ${initialReasoningEfforts.map(
                  (effort) => html`<option value="${effort}" ${effort === reasoningEffortVal ? "selected" : ""}>${reasoningEffortLabels[effort] ?? effort}</option>`,
                )}
              </select>
            </div>
            <div class="field">
              <label>Visibility <span class="hint">限制 Agent 可绑定的空间类型</span></label>
              <select name="visibility">
                ${["Team", "Personal"].map(
                  (v) => html`<option value="${v}" ${v === visVal ? "selected" : ""}>${v}</option>`,
                )}
              </select>
            </div>
            <div class="field">
              <label>Permission <span class="hint">仅影响任务运行</span></label>
              <select name="permission">
                ${AGENT_PERMISSIONS.map(
                  (p) => html`<option value="${p}" ${p === permVal ? "selected" : ""}>${permLabels[p] ?? p}</option>`,
                )}
              </select>
            </div>
          </div>
          <h2 style="font-size:14px;margin:18px 0 4px">执行上下文 <span class="hint" style="font-weight:400">（Permission / Skills 仅影响任务；普通 Codex 只读使用 Workdir）</span></h2>
          <p class="muted">只读模式禁止写入；可写模式以 Workdir 为工作根目录并启用 Provider 的工作区写入沙箱；完全访问会绕过 Provider 沙箱，必须谨慎使用。可写和完全访问都要求配置有效 Workdir。</p>
          <div class="grid2">
            <div class="field">
              <label>Workdir <span class="hint">普通 Codex 的只读上下文，也是任务工作目录</span></label>
              <input type="text" name="workdir" value="${workdirVal}" placeholder="~/work/项目目录" />
            </div>
            <div class="field">
              <label>Skills <span class="hint">逗号分隔；任务开始前强制加载</span></label>
              <input type="text" name="skills" value="${skillsVal}" placeholder="例如：code-review, web-search" />
            </div>
          </div>
          <div class="actions">
            <button type="submit">${submitLabel}</button>
            ${deleteForm}
          </div>
        </form>
      </div>
    </div>
    ${modelScript}`;
}

// ---- Work context ----------------------------------------------------------

const WORK_PHASE_LABELS: Record<WorkItem["phase"], string> = {
  planned: "已规划",
  active: "推进中",
  blocked: "受阻",
  completed: "已完成",
};

function workAcceptanceView(
  action: WorkAction,
  acceptance: NonNullable<WorkAction["acceptances"]>[number],
  space: SpaceId,
  taskRunBelongs?: (runId: string, actionId?: string) => boolean,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const reportId = `acceptance-${action.id}-${acceptance.taskRunId}`;
  const decisionLabel = acceptance.status === "accepted"
    ? "已接受"
    : acceptance.status === "rejected"
      ? "已驳回"
      : "待验收";
  const checkLabel = { passed: "通过", failed: "未通过", not_run: "未执行" } as const;
  const evidenceLink = (evidence: typeof acceptance.report.evidence[number]) => {
    const href = evidence.kind === "task_run"
      ? `/tasks/runs/${encodeURIComponent(evidence.id)}`
      : evidence.kind === "raw"
        ? `/spaces/${encodeURIComponent(space)}/raw/${encodeURIComponent(evidence.id)}`
        : `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(evidence.id)}`;
    return html`<a href="${href}">${evidence.kind} · ${evidence.id}</a>`;
  };
  const failedChecks = acceptance.report.checks.filter(check => check.status === "failed").length;
  const evidence = acceptance.report.evidence.filter(entry =>
    entry.kind !== "task_run" || taskRunBelongs?.(entry.id, action.id) !== false);
  return html`<section id="${reportId}" class="work-acceptance ${acceptance.status}" aria-labelledby="${reportId}-heading">
    <div class="work-acceptance-head"><h3 id="${reportId}-heading">工作动作验收 · ${decisionLabel}</h3></div>
    <p class="work-next-action">${action.instruction}</p>
    <div class="work-report-result"><strong>结果 · ${acceptance.report.outcome === "completed" ? "已完成" : acceptance.report.outcome === "blocked" ? "受阻" : "待核验"}</strong><p>${acceptance.report.result}</p>
      ${acceptance.report.blockers.length > 0 ? html`<div><strong>阻塞</strong><ul>${acceptance.report.blockers.map((blocker) => html`<li>${blocker}</li>`)}</ul></div>` : ""}
    </div>
    <details class="work-report-audit"${failedChecks > 0 ? html` open` : ""}>
    <summary>执行检查 ${acceptance.report.checks.length} 项${failedChecks ? `（${failedChecks} 项未通过）` : ""} · 证据 ${evidence.length} 项</summary>
    <dl class="work-report-meta">
      <div><dt>权限快照</dt><dd><code>${acceptance.permission}</code></dd></div>
      <div><dt>对应运行</dt><dd><a href="/tasks/runs/${encodeURIComponent(acceptance.taskRunId)}">${acceptance.taskRunId}</a></dd></div>
    </dl>
    <div class="work-report-grid">
      <div><strong>执行检查</strong><ul>${acceptance.report.checks.map((check) =>
        html`<li><span class="work-check ${check.status}">${checkLabel[check.status]}</span>
          ${check.name}${check.detail ? html` · ${check.detail}` : ""}</li>`)}</ul></div>
      <div><strong>证据</strong><ul>${evidence.map((entry) =>
        html`<li>${evidenceLink(entry)}${entry.description ? html` · ${entry.description}` : ""}</li>`)}</ul></div>
    </div></details>
    ${acceptance.status === "pending" ? html`
      <p class="work-acceptance-note">接受后会保存这一步的成果，事项可以继续。驳回时请写明需要补充的内容。</p>
      <div class="work-acceptance-actions">
        <form method="post" action="/work/actions/${encodeURIComponent(action.id)}/accept">
          <input type="hidden" name="runId" value="${acceptance.taskRunId}" />
          <button type="submit">接受结果</button>
        </form>
        <form method="post" action="/work/actions/${encodeURIComponent(action.id)}/reject" class="work-reject-form">
          <input type="hidden" name="runId" value="${acceptance.taskRunId}" />
          <label for="reject-${action.id}">驳回原因 <span class="hint">必填</span></label>
          <textarea id="reject-${action.id}" name="reason" rows="2" required maxlength="2000"
            placeholder="说明缺少的结果、检查或证据"></textarea>
          <button type="submit" class="danger">驳回结果</button>
        </form>
      </div>` : html`
      <div class="work-decision">
        ${acceptance.decidedBy ? html`决定人：${acceptance.decidedBy}` : ""}
        ${acceptance.decidedAt ? html` · ${fmtTime(acceptance.decidedAt)}` : ""}
        ${acceptance.mode ? html` · ${acceptance.mode === "automatic" ? "自动验收" : "人工验收"}` : ""}
        ${acceptance.reason ? html`<p>${acceptance.reason}</p>` : ""}
      </div>`}
  </section>`;
}

function collectionIndex(
  title: string, createHref: string, createLabel: string, flashMsg: string | undefined,
  rows: (HtmlEscapedString | Promise<HtmlEscapedString>)[],
) {
  return html`<div class="collection-heading"><h1>${title}</h1><a class="btn" href="${createHref}">${createLabel}</a></div>
    ${flash(flashMsg)}<ul class="collection-list">${rows}</ul>`;
}

export function workIndexView(
  items: WorkItem[], spaces: SpaceMeta[], flashMsg?: string,
  attentionByItem: ReadonlyMap<string, WorkAttention> = new Map(),
) {
  const names = new Map(spaces.map((space) => [space.id, spaceLabel(space)]));
  const groups = [
    { id: "needs-action", title: "需要处理", rows: [] as ReturnType<typeof html>[] },
    { id: "in-flight", title: "执行与排队", rows: [] as ReturnType<typeof html>[] },
    { id: "other", title: "其他事项", rows: [] as ReturnType<typeof html>[] },
  ] as const;
  const states = {
    awaiting_acceptance: { ...workDecisionLabels.awaiting_acceptance, group: groups[0] },
    awaiting_approval: { ...workDecisionLabels.awaiting_approval, group: groups[0] },
    blocked: { ...workDecisionLabels.blocked, group: groups[0] },
    running: { label: "执行中", link: "查看进度", group: groups[1] },
    queued: { label: "排队中", link: "查看排队进度", group: groups[1] },
    normal: { label: "", link: "", group: groups[2] },
    completed: { label: "已完成", link: "", group: groups[2] },
  } satisfies Record<WorkAttention["kind"], { label: string; link: string; group: typeof groups[number] }>;
  for (const item of items) {
    const attention = attentionByItem.get(item.id);
    const kind = attention?.kind ?? (item.phase === "completed" || item.phase === "blocked" ? item.phase : "normal");
    const { label, link, group } = states[kind];
    const phase = WORK_PHASE_LABELS[item.phase];
    const paused = !item.active && item.phase !== "completed";
    const next = item.nextActions[0];
    const note = attention?.description || next;
    const notePrefix = note && note === next && (kind === "normal" || !attention?.description) ? "下一步 · " : "";
    const titleId = `work-title-${item.id}`;
    group.rows.push(html`<li data-work-item="${item.id}" data-work-state="${kind}">
      <a class="work-list-main" href="/work/${encodeURIComponent(item.id)}" aria-labelledby="${titleId}">
        <div class="work-list-title">
          <span class="work-action-state ${kind}">${label || phase}</span>
          <span class="work-list-name" id="${titleId}">${item.title}</span>
        </div>
        <div class="collection-meta">${names.get(item.space) ?? item.space}${label && label !== phase && item.phase !== "active" ? ` · ${phase}` : ""}${paused ? " · 后续执行已暂停" : ""}</div>
        ${note ? html`<p class="work-list-note">${notePrefix}${note}</p>` : ""}
      </a>
      ${attention?.href && link ? html`<a class="work-list-action" href="${attention.href}" aria-describedby="${titleId}">${link}</a>` : ""}
    </li>`);
  }
  return html`<div class="collection-heading work-list-heading"><h1>工作事项</h1>
    <a class="btn" href="/work?new=1">新建工作项</a></div>${flash(flashMsg)}
    ${groups.filter(group => group.rows.length).map(group => html`<section class="work-list-section">
      ${group.id !== "other" || group.rows.length !== items.length
        ? html`<h2>${group.title} <span>${group.rows.length}</span></h2>` : ""}
      <ul class="work-list">${group.rows}</ul>
    </section>`)}
    <script>window.addEventListener('pageshow', function(event) {
      if (event.persisted) window.location.reload();
    });</script>`;
}

/** Work context page: a compact operational journal with traceable evidence. */
export interface EditorSubmission {
  values: Record<string, unknown>;
  message: string;
  field?: string;
  planConflict?: boolean;
}

function draftValue(draft: EditorSubmission | undefined, name: string, saved: string | number = ""): string {
  const value = draft?.values[name];
  return typeof value === "string" ? value : String(saved);
}

function editorError(draft: EditorSubmission | undefined, prefix: string) {
  if (!draft) return "";
  return html`<div class="form-error-summary" role="alert" tabindex="-1" autofocus>
    ${draft.field ? html`<a href="#${prefix}-${draft.field}">${draft.message}</a>` : draft.message}
  </div>`;
}

function invalidField(draft: EditorSubmission | undefined, field: string) {
  return draft?.field === field ? html` aria-invalid="true" aria-describedby="editor-field-error"` : "";
}

function fieldHint(draft: EditorSubmission | undefined, field: string) {
  return draft?.field === field ? html`<p class="field-error" id="editor-field-error">${draft.message}</p>` : "";
}

export function workItemsView(
  items: WorkItem[],
  selected: WorkItem | null,
  spaces: SpaceMeta[],
  actions: WorkAction[] = [],
  continuationPolicy?: WorkContinuationPolicy,
  flashMsg?: string,
  coordination?: { currentIds: string[]; inputs: WorkInput[]; chatRuns: ChatRun[]; attention?: WorkAttention;
    taskRunBelongs?: (runId: string, actionId?: string) => boolean; unrelatedChatRunIds?: ReadonlySet<string>;
    plan?: ReturnType<import("@homeagent/core").KnowledgeEngine["getWorkPlanView"]> },
  draft?: EditorSubmission,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const listItems = items.map((item) => html`
    <a class="item ${selected?.id === item.id ? "active" : ""}"
      href="/work/${encodeURIComponent(item.id)}">
      <div class="name">${item.active ? html`<span class="dot"></span>` : ""}${item.title}</div>
      <div class="sub">${item.parentWorkItemId ? "子事项 · " : ""}${WORK_PHASE_LABELS[item.phase]} · ${item.space}</div>
    </a>`);
  const newActive = selected ? "" : "active";
  const formAction = selected ? `/work/${encodeURIComponent(selected.id)}` : "/work";
  const spaceValue = selected?.space ?? draftValue(draft, "space", spaces[0]?.id);
  const spaceField = selected
    ? html`<div class="field"><label for="work-space">空间</label>
        <input type="text" id="work-space" value="${selected.space}" disabled />
      </div>`
    : html`<div class="field"><label for="work-space">空间</label><select id="work-space" name="space" required${invalidField(draft, "space")}>
        ${!spaces.some(space => space.id === spaceValue) ? html`<option value="" selected>请选择有效空间</option>` : ""}
        ${spaces.map((space) => html`<option value="${space.id}" ${space.id === spaceValue ? "selected" : ""}>
          ${space.name ?? space.id} · ${space.id}
        </option>`)}
      </select>${fieldHint(draft, "space")}</div>`;
  const phase = draftValue(draft, "phase", selected?.phase ?? "active");
  const activation = selected && !coordination?.currentIds.includes(selected.id)
    ? html`<form method="post" action="/work/${encodeURIComponent(selected.id)}/activate" class="inline-form">
        <button type="submit" class="secondary">设为当前工作项</button>
      </form>`
    : "";
  const taskRunIds = selected?.taskRunIds.filter(id => coordination?.taskRunBelongs?.(id) !== false) ?? [];
  const chatRunIds = selected?.chatRunIds.filter(id => !coordination?.unrelatedChatRunIds?.has(id)) ?? [];
  const refs = selected
    ? html`<details class="card work-fold"><summary>关联证据</summary>
        <p class="muted">由输入来源自动串联，不需要手工维护。</p>
        <div class="work-metrics">
          <div class="work-metric"><strong>${selected.rawIds.length}</strong><span>原始输入</span></div>
          <div class="work-metric"><strong>${selected.pageSlugs.length}</strong><span>知识页</span></div>
          <div class="work-metric"><strong>${chatRunIds.length}</strong><span>Chat Runs</span></div>
          <div class="work-metric"><strong>${taskRunIds.length}</strong><span>Task Runs</span></div>
        </div>
        ${selected.rawIds.length > 0 ? html`<div class="work-ref-group"><strong>Raw</strong>${selected.rawIds.map((id) =>
          html`<a href="/spaces/${encodeURIComponent(selected.space)}/raw/${encodeURIComponent(id)}">${id}</a>`)}</div>` : ""}
        ${selected.pageSlugs.length > 0 ? html`<div class="work-ref-group"><strong>Wiki</strong>${selected.pageSlugs.map((slug) =>
          html`<a href="/spaces/${encodeURIComponent(selected.space)}/pages/${encodeURIComponent(slug)}">${slug}</a>`)}</div>` : ""}
        ${chatRunIds.length > 0 ? html`<div class="work-ref-group"><strong>Chat Runs</strong>${chatRunIds.map((id) =>
          html`<a href="/chats/runs/${encodeURIComponent(id)}">${id}</a>`)}</div>` : ""}
        ${taskRunIds.length > 0 ? html`<div class="work-ref-group"><strong>Task Runs</strong>${taskRunIds.map((id) =>
          html`<a href="/tasks/runs/${encodeURIComponent(id)}">${id}</a>`)}</div>` : ""}
      </details>`
    : "";
  const actionStatus: Record<WorkAction["status"], string> = {
    queued: "等待执行",
    awaiting_approval: "等待审批",
    running: "执行中",
    awaiting_acceptance: "待验收",
    succeeded: "已完成",
    blocked: "受阻",
    cancelled: "已取消",
  };
  const activeAction = actions.find((action) =>
    ["queued", "awaiting_approval", "running", "awaiting_acceptance"].includes(action.status));
  const latestAction = actions[0];
  const attention = selected
    ? coordination?.attention ?? selectWorkAttention(selected, actions, () => undefined, coordination?.chatRuns)
    : undefined;
  const closedReport = latestAction?.acceptances?.at(-1);
  const targetBelongs = (action: WorkAction) => {
    const id = action.taskRunIds.at(-1);
    return id === undefined || coordination?.taskRunBelongs?.(id, action.id) !== false;
  };
  const blockedAction = latestAction?.status === "blocked" ? latestAction : undefined;
  const retryAction = latestAction
    && ["blocked", "cancelled"].includes(latestAction.status)
    && latestAction.instruction === selected?.nextActions[0]
    ? latestAction
    : undefined;
  const canContinue = selected
    && selected.active
    && selected.phase === "active"
    && selected.blockers.length === 0
    && selected.nextActions.length > 0
    && !activeAction
    && coordination?.plan?.dependenciesReady !== false
    && !retryAction;
  const controlsInPrimary = attention?.kind === "normal" || attention?.kind === "blocked"
    || Boolean(activeAction && attention?.action?.id === activeAction.id && attention.kind !== "awaiting_acceptance");
  const controls = selected
    ? html`
        <div class="work-control-row">
          ${canContinue ? html`<form method="post" action="/work/${encodeURIComponent(selected.id)}/continue">
              <button type="submit">继续一次</button>
            </form>` : ""}
          ${activeAction && targetBelongs(activeAction) && ["queued", "awaiting_approval", "running"].includes(activeAction.status)
            ? html`<form method="post" action="/work/actions/${encodeURIComponent(activeAction.id)}/cancel">
              <input type="hidden" name="runId" value="${activeAction.taskRunIds.at(-1) ?? ""}" />
              <input type="hidden" name="attempt" value="${activeAction.attempt}" />
              <button type="submit" class="secondary">取消当前动作</button>
            </form>` : ""}
          ${retryAction && targetBelongs(retryAction) ? html`<form method="post" action="/work/actions/${encodeURIComponent(retryAction.id)}/retry">
              <input type="hidden" name="runId" value="${retryAction.taskRunIds.at(-1) ?? ""}" />
              <input type="hidden" name="attempt" value="${retryAction.attempt}" />
              <button type="submit">重试此动作</button>
            </form>` : ""}
          ${blockedAction && targetBelongs(blockedAction) ? html`
            <form method="post" action="/work/actions/${encodeURIComponent(blockedAction.id)}/abandon">
              <input type="hidden" name="runId" value="${blockedAction.taskRunIds.at(-1) ?? ""}" />
              <input type="hidden" name="attempt" value="${blockedAction.attempt}" />
              <button type="submit" class="secondary">放弃受阻动作</button>
            </form>` : ""}
        </div>`
    : "";
  const history = selected && actions.length
    ? html`<details class="card work-fold"><summary>动作历史（${actions.length}）</summary>
        ${latestAction && closedReport && closedReport.status !== "pending"
          && coordination?.taskRunBelongs?.(closedReport.taskRunId, latestAction.id) !== false
          ? workAcceptanceView(latestAction, closedReport, selected.space, coordination?.taskRunBelongs) : ""}
        <div class="work-action-timeline">
          ${actions.map((action) => html`<article class="work-action-row">
            <span class="work-action-pin ${action.status}" aria-hidden="true"></span>
            <div>
              <div class="work-action-title"><strong>${action.instruction}</strong>
                <span>${actionStatus[action.status]} · 第 ${action.attempt} 次</span></div>
              ${action.checkpoint ? html`<p>${action.checkpoint.summary}</p>` : ""}
              ${action.error ? html`<p class="work-action-error">${action.error}</p>` : ""}
              ${action.acceptances?.at(-1)?.status !== "pending"
                && action.acceptances?.at(-1)?.decidedBy
                ? html`<p>验收：${action.acceptances.at(-1)!.status === "accepted" ? "已接受" : "已驳回"}
                    · ${action.acceptances.at(-1)!.decidedBy}
                    · ${fmtTime(action.acceptances.at(-1)!.decidedAt)}</p>` : ""}
              <div class="work-run-links">${action.taskRunIds.filter(id => coordination?.taskRunBelongs?.(id, action.id) !== false).map((runId) =>
                html`<a href="/tasks/runs/${encodeURIComponent(runId)}">${runId}</a>`)}</div>
            </div>
          </article>`)}
        </div></details>`
    : "";

  const progress = selected ? html`<details class="card work-fold"><summary>执行设置与最近输入</summary>
          <p>${selected.active ? "允许后续执行" : "后续执行已暂停"} · ${coordination?.currentIds.includes(selected.id) ? "当前默认事项" : "独立事项"}</p>
          ${!controlsInPrimary && (canContinue || retryAction || blockedAction || (activeAction && activeAction.status !== "awaiting_acceptance"))
            ? html`<div>事项动作：${activeAction?.instruction ?? retryAction?.instruction ?? blockedAction?.instruction ?? selected.nextActions[0]}${controls}</div>` : ""}
          <div class="work-control-row">${activation}
          ${selected.phase !== "completed" ? html`<form method="post" action="/work/${encodeURIComponent(selected.id)}/activity">
            <input type="hidden" name="active" value="${selected.active ? "false" : "true"}" />
            <button type="submit" class="secondary">${selected.active ? "暂停后续执行" : "继续后续执行"}</button>
          </form>` : ""}
          <form method="post" action="/work/${encodeURIComponent(selected.id)}/continuation" class="work-auto-form">
            <label><input type="checkbox" name="autoContinue" ${continuationPolicy?.autoContinue ? "checked" : ""} />
              自动续跑 <span class="hint">每轮最多一个动作</span></label>
            <button type="submit" class="secondary">保存</button>
          </form></div>
          ${(coordination?.chatRuns ?? []).filter(run => !coordination?.unrelatedChatRunIds?.has(run.id)).map(run => html`<p><a href="/chats/runs/${encodeURIComponent(run.id)}">${run.input.slice(0, 100)}</a> · ${{ queued: "排队中", running: "执行中", succeeded: "本轮已完成", failed: "执行失败", cancelled: "已取消", timed_out: "执行超时" }[run.status]}</p>`)}
          <h3>待处理输入</h3>
          ${(coordination?.inputs ?? []).length ? coordination!.inputs.map(input => html`<p>${input.message.text.slice(0, 300)}<br /><span class="muted">${{
            received: "已接收", preparing: "正在准备", waiting: "等待事项继续", planned: "已有执行计划", dispatched: "已派发",
            settled: "已处理", interrupted: "处理曾中断，请查看运行或重新发送要求", cancelled: "已取消",
          }[input.state]}</span></p>`) : html`<p class="muted">暂无待处理输入。</p>`}
        </details>` : "";
  const plan = coordination?.plan ? html`<details class="card work-fold"><summary>计划版本 ${coordination.plan.current.revision} · 剩余 ${coordination.plan.remaining.length} 步</summary>
          <p>${coordination.plan.current.reason} · 剩余 ${coordination.plan.remaining.length} 步 · 已验收 ${selected?.completedActionIds?.length ?? 0} 步</p>
          ${coordination.plan.parent ? html`<p>父目标：<a href="/work/${encodeURIComponent(coordination.plan.parent.id)}">${coordination.plan.parent.title}</a></p>` : ""}
          ${coordination.plan.children.length ? html`<h3>独立子事项</h3><ul>${coordination.plan.children.map(child => html`<li>
            <a href="/work/${encodeURIComponent(child.workItemId)}">${child.title}</a> · ${child.accepted ? "已验收" : child.actionStatus ? actionStatus[child.actionStatus] : child.item ? WORK_PHASE_LABELS[child.item.phase] : "等待创建"}
            ${child.item?.summary ? html`<p class="muted">${child.item.summary}</p>` : ""}</li>`)}</ul><p class="muted">独立子事项可以并行；依赖成果全部验收后才进行汇总。</p>` : ""}
          ${coordination.plan.recovery ? html`<p>遇阻处理：${{ queued: "等待重规划", running: "正在重规划", decided: "修订已保存，等待继续",
            applied: "剩余计划已修订", waiting: "等待补充资料", failed: "重规划中断，请补充要求或手动重试", obsolete: "已被新要求替代" }[coordination.plan.recovery.status]}</p>
            ${coordination.plan.recovery.decision?.kind === "wait" ? html`<p>${coordination.plan.recovery.decision.question}</p>` : ""}` : ""}
          ${coordination.plan.notices.filter(notice => notice.kind === "completion").map(notice => html`<p>完成通知：${{
            watching: "等待最终验收", pending: "等待发送", sent: "已发送到原话题", failed: "发送未完成，将自动重试", cancelled: "已被新计划替代",
          }[notice.status]}</p>`)}
          <ol>${coordination.plan.remaining.map(step => html`<li>${step.instruction}${step.doneWhen ? html`<p class="muted">完成标准：${step.doneWhen}</p>` : ""}
            ${step.worker ? html`<p>执行 Agent：${coordination.plan!.current.workers?.find(worker => worker.revision.id === step.worker!.revisionId)?.agent.name} · 版本 ${coordination.plan!.current.workers?.find(worker => worker.revision.id === step.worker!.revisionId)?.revision.number}</p>` : ""}
            ${step.dependsOn?.length ? html`<p>依赖：${step.dependsOn.map(id => {
              const dependency = coordination.plan!.dependencies.find(entry => entry.id === id);
              return html`<a href="/work/${encodeURIComponent(id)}">${dependency?.title ?? id}（${dependency?.accepted ? "已验收" : "等待验收"}）</a> `;
            })}</p>` : ""}</li>`)}</ol>
          <details><summary>最近的计划修订</summary>${coordination.plan.history.map(plan => html`<p>版本 ${plan.revision} · ${plan.reason} · ${plan.steps.length} 步</p>`)}</details>
        </details>` : "";
  const stepSeparator = selected?.planRef ? "\n\n" : "\n";
  const editor = html`<section class="card work-editor">
          ${editorError(draft, "work")}
          ${draft?.planConflict && selected ? html`<details open><summary>当前已保存的事项 · 计划版本 ${selected.planRef?.revision}</summary>
            <dl>${Object.entries({ 标题: selected.title, 阶段: WORK_PHASE_LABELS[selected.phase], 目标与范围: selected.brief,
              当前进展: selected.summary, 阻塞项: selected.blockers.join("\n"), 下一步: selected.nextActions.join(stepSeparator),
              Runbook: selected.runbook }).map(([label, value]) => html`<dt>${label}</dt><dd style="white-space:pre-wrap">${value || "（空）"}</dd>`)}
            </dl></details>` : ""}
          <form method="post" action="${formAction}" class="stack">
            ${selected?.planRef ? html`<input type="hidden" name="planRevision" value="${draftValue(draft, "planRevision", selected.planRef.revision)}" /><input type="hidden" name="planProgress" value="${draftValue(draft, "planProgress", coordination?.plan?.progressToken)}" />` : ""}
            ${draft?.planConflict ? html`<input type="hidden" name="reviewedPlanProgress" value="${coordination?.plan?.progressToken}" />` : ""}
            <div class="field"><label for="work-title">标题</label>
              <input type="text" id="work-title" name="title" value="${draftValue(draft, "title", selected?.title)}" placeholder="例如：完成知识治理灰度" required maxlength="200"${invalidField(draft, "title")} />
              ${fieldHint(draft, "title")}
            </div>
            <div class="grid2">
              ${spaceField}
              <div class="field"><label for="work-phase">阶段</label><select id="work-phase" name="phase"${invalidField(draft, "phase")}>
                ${draft?.field === "phase" ? html`<option selected value="">请选择有效阶段</option>` : ""}
                ${Object.entries(WORK_PHASE_LABELS).map(([value, label]) =>
                  html`<option value="${value}" ${phase === value ? "selected" : ""}>${label}</option>`) }
              </select>${fieldHint(draft, "phase")}</div>
            </div>
            <div class="field"><label for="work-brief">Brief <span class="hint">目标、范围与验收标准</span></label>
              <textarea id="work-brief" name="brief" placeholder="为什么做、做到什么程度算完成">${draftValue(draft, "brief", selected?.brief)}</textarea>
            </div>
            <div class="field"><label for="work-summary">当前进展</label>
              <textarea id="work-summary" name="summary" placeholder="现在已经确认了什么">${draftValue(draft, "summary", selected?.summary)}</textarea>
            </div>
            <div class="grid2">
              <div class="field"><label for="work-blockers">阻塞项 <span class="hint">每行一项</span></label>
                <textarea id="work-blockers" name="blockers" placeholder="暂无">${draftValue(draft, "blockers", selected?.blockers.join("\n"))}</textarea>
              </div>
              <div class="field"><label for="work-nextActions">下一步 <span class="hint">${selected?.planRef ? "每段一步，空行分隔" : "每行一项"}</span></label>
                <textarea id="work-nextActions" name="nextActions" placeholder="下一件可执行的事"${invalidField(draft, "nextActions")}>${draftValue(draft, "nextActions", selected?.nextActions.join(stepSeparator))}</textarea>
                ${fieldHint(draft, "nextActions")}
              </div>
            </div>
            <div class="field"><label for="work-runbook">Runbook <span class="hint">已验证的操作步骤</span></label>
              <textarea id="work-runbook" name="runbook" style="min-height:150px" placeholder="1. …">${draftValue(draft, "runbook", selected?.runbook)}</textarea>
            </div>
            <div class="actions">${draft?.planConflict ? html`<button type="submit" name="reviewedPlanRevision" value="${selected?.planRef?.revision}">保存核对后的草稿</button>`
              : html`<button type="submit">${selected ? "保存上下文" : "创建并设为当前"}</button>`}</div>
          </form>
        </section>`;
  const chooser = html`<div class="listcol">
    <a class="item ${newActive}" href="/work?new=1"><div class="name">＋ 新建工作项</div>
      <div class="sub">开始一条新的工作线</div></a>${listItems}
  </div>`;
  if (draft && selected) return html`<h1>编辑工作事项</h1>${editor}`;
  if (!selected || !attention) return html`<h1>建立工作项</h1>${flash(flashMsg)}
    <div class="split">${chooser}<div>${editor}</div></div>`;

  const heading = {
    awaiting_acceptance: "等待验收", awaiting_approval: "执行前需要审批", running: "正在执行",
    queued: "正在排队", blocked: "受阻原因", completed: "事项已完成",
    normal: selected.active ? "下一步" : "后续执行已暂停",
  }[attention.kind];
  const runLink = attention.runId && (attention.kind === "awaiting_approval" || attention.kind === "queued" || attention.kind === "running")
    ? attention.href : undefined;
  const projectedBlocker = attention.action?.error && attention.description === attention.action.error
    ? selected.actionBlockers?.[attention.action.id] : undefined;
  const blockers = [...new Set([attention.description, ...selected.blockers.filter(reason => reason !== projectedBlocker)]
    .filter((value): value is string => Boolean(value)))];
  const currentReport = attention.kind === "awaiting_acceptance" && attention.action && attention.acceptance
    ? workAcceptanceView(attention.action, attention.acceptance, selected.space, coordination?.taskRunBelongs) : undefined;
  const note = attention.description ?? attention.action?.instruction
    ?? (attention.kind === "completed" ? selected.summary : selected.nextActions[0]) ?? "";
  return html`<article class="work-detail">
    <style>
      .work-detail { overflow-wrap:anywhere; }
      .work-detail .work-primary { margin-bottom:18px; }
      .work-detail .work-primary h2 { margin:0 0 10px; font-size:18px; }
      .work-detail .work-primary p { white-space:pre-wrap; }
      .work-detail .work-primary > .work-acceptance { margin:0; }
      .work-detail .work-primary[data-work-attention="blocked"] { border-left:3px solid var(--danger); }
      .work-detail .work-blockers { margin:8px 0; padding-left:20px; }
      .work-detail .work-fold > summary { font-weight:650; }
      .work-detail summary { cursor:pointer; }
      .work-detail .work-fold[open] > summary { margin-bottom:14px; }
      .work-detail .work-fold > .work-editor { border:0; padding:0; margin:0; }
      .work-detail .work-acceptance-actions > form { min-width:0; }
      .work-detail .work-reject-form textarea { min-height:60px; }
      .work-detail .work-acceptance, #work-next-action, #work-blockers { scroll-margin-top:72px; }
      .work-detail .work-report-audit { margin-top:14px; }
      .work-detail .work-report-result { margin-top:12px; }
      .work-detail .work-control-row:empty { display:none; }
    </style>
    <h1>${selected.title}</h1>
    <p class="subtitle">${spaces.find(space => space.id === selected.space)?.name ?? selected.space}
      · ${WORK_PHASE_LABELS[selected.phase]}${coordination?.currentIds.includes(selected.id) ? " · 当前工作项" : ""}</p>
    ${flash(flashMsg)}
    <div id="work-next-action" class="work-primary ${currentReport ? "" : "card"}" data-work-attention="${attention.kind}">
      ${currentReport ?? html`
        <h2>${heading}</h2>
        ${attention.kind === "blocked"
          ? html`${blockers.length ? html`<ul class="work-blockers">${blockers.map(reason => html`<li>${reason}</li>`)}</ul>`
              : html`<p>当前记录没有给出具体的受阻原因。</p>`}
            ${!blockedAction && (selected.phase === "blocked" || selected.blockers.length)
              ? html`<a href="#work-blockers">更新阻塞项</a>` : ""}`
          : note ? html`<p>${note}</p>` : html`<p class="muted">${attention.kind === "normal" ? "尚未填写下一步。" : "暂无更多进度说明。"}</p>`}
        ${runLink ? html`<a class="btn" href="${runLink}">${attention.kind === "awaiting_approval" ? "前往审批" : "查看执行进度"}</a>` : ""}
        ${attention.kind === "queued" && !attention.runId ? html`<p class="muted">正在等待本次运行记录。</p>` : ""}
        ${controlsInPrimary ? controls : ""}`}
    </div>
    ${plan}
    ${history}
    ${progress}
    ${refs}
    <details class="card work-fold"><summary>编辑事项与计划</summary>${editor}</details>
    <details class="card work-fold"><summary>切换事项</summary>${chooser}</details>
  </article>`;
}

// ---- Tasks (research task execution) ---------------------------------------

const CADENCE_LABELS: Record<string, string> = {
  hourly: "每小时",
  daily: "每天",
  weekly: "每周",
};
const WEEKDAY_LABELS: Record<number, string> = {
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  7: "周日",
};

export function taskCadenceLabel(task: Task): string {
  if (task.cadence === "hourly") return CADENCE_LABELS.hourly!;
  if (task.cadence === "weekly") {
    return `每${WEEKDAY_LABELS[task.dayOfWeek] ?? "周一"} ${task.hour}:00`;
  }
  return `每天 ${task.hour}:00`;
}

export function tasksIndexView(
  tasks: Task[], latest: ReadonlyMap<string, Pick<TaskRun, "id" | "status">>,
  spaces: SpaceMeta[], flashMsg?: string,
) {
  const names = new Map(spaces.map((space) => [space.id, spaceLabel(space)]));
  return collectionIndex("研究任务", "/tasks?new=1", "新建任务", flashMsg, tasks.map((task) => {
    const run = latest.get(task.id);
    return html`<li><div><a href="/tasks/${encodeURIComponent(task.id)}">${task.name}</a>
      <span class="collection-meta">${names.get(task.space) ?? task.space} · ${taskCadenceLabel(task)}${task.enabled ? "" : " · 已停用"}</span></div>
      ${run ? html`<a href="/tasks/runs/${encodeURIComponent(run.id)}">${taskRunStatus(run.status)} 查看运行</a>`
        : html`<span class="collection-meta">${task.lastStatus === "ok" ? "上次成功" : task.lastStatus === "error" ? "上次失败" : "未运行"}</span>`}
    </li>`;
  }));
}

export function tasksView(
  tasks: Task[],
  selected: Task | null,
  spaces: SpaceMeta[],
  flashMsg?: string,
  draft?: EditorSubmission,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const spaceNames = new Map(spaces.map((space) => [space.id, spaceLabel(space)]));
  const listItems = tasks.map((t) => {
    const active = selected && t.id === selected.id;
    return html`<a class="item ${active ? "active" : ""}" href="/tasks/${encodeURIComponent(t.id)}">
      <div class="name"><span class="dot" style="${t.enabled ? "" : "background:#cbd5e1"}"></span>${t.name}</div>
      <div class="sub">${taskCadenceLabel(t)} · ${spaceNames.get(t.space) ?? t.space}</div>
    </a>`;
  });
  const newActive = selected === null ? "active" : "";

  const editing = selected;
  const formAction = editing ? `/tasks/${encodeURIComponent(editing.id)}` : "/tasks";
  const submitLabel = editing ? "保存" : "创建";
  const nameVal = draftValue(draft, "name", editing?.name);
  const topicVal = draftValue(draft, "topic", editing?.topic);
  const spaceVal = draftValue(draft, "space", editing?.space ?? spaces[0]?.id);
  const cadenceVal = draftValue(draft, "cadence", editing?.cadence ?? "daily");
  const hourVal = draftValue(draft, "hour", editing?.hour ?? 8);
  const dayOfWeekVal = Number(draftValue(draft, "dayOfWeek", editing?.dayOfWeek ?? 1));
  const timeoutMinutes = draftValue(draft, "timeoutMinutes", editing?.timeoutMinutes ?? DEFAULT_TASK_TIMEOUT_MINUTES);
  function toggle(name: "enabled" | "notify" | "distillOnRun", label: string, hint: string) {
    const checked = draft ? ["on", "true", "1"].includes(draftValue(draft, name)) : editing?.[name] ?? true;
    return html`<label class="toggle-row task-switch-row" for="task-${name}">
      <span><strong id="task-${name}-label">${label}</strong><span class="hint" id="task-${name}-hint">${hint}</span></span>
      <span class="switch"><input id="task-${name}" type="checkbox" name="${name}" aria-labelledby="task-${name}-label"
        aria-describedby="task-${name}-hint" ${checked ? "checked" : ""} /><span class="slider"></span></span>
    </label>`;
  }

  const spaceOptions = spaces.length
    ? spaces.map((s) => html`<option${!editing && s.chatId ? html` data-chat-bound` : ""} value="${s.id}" ${s.id === spaceVal ? "selected" : ""}>${s.name?.trim() || s.id}</option>`)
    : [html`<option value="">还没有知识空间</option>`];

  return html`<h1>${editing ? "编辑任务设置" : "新建研究任务"}</h1>
    ${editing ? html`<p class="subtitle"><a href="${formAction}">返回任务详情</a></p>` : ""}
    <div class="split">
      <div class="listcol">
        <a class="item ${newActive}" href="/tasks?new=1"><div class="name">＋ 新建任务</div>
          <div class="sub">创建一个研究任务</div></a>
        ${listItems}
      </div>
      <div>
        ${flash(flashMsg)}
        <form method="post" action="${formAction}" class="stack card">
          ${editorError(draft, "task")}
          <div class="field">
            <label for="task-name">名称</label>
            <input type="text" id="task-name" name="name" value="${nameVal}" placeholder="例如：每日 AI 进展" required />
          </div>
          <div class="field">
            <label for="task-topic-input">研究主题 <span class="hint">交给空间 Agent 的调研提示</span></label>
            <textarea id="task-topic-input" name="topic" placeholder="例如：总结大模型 Agent 领域本周的重要进展与观点">${topicVal}</textarea>
          </div>
          <div class="grid2">
            <div class="field">
              <label for="task-space">目标空间 <span class="hint">结果写入这里，用其 Agent</span></label>
              <select id="task-space" name="space"${invalidField(draft, "space")}>
                ${draft && spaces.length > 0 && !spaces.some(space => space.id === spaceVal) ? html`<option value="" selected>请选择有效空间</option>` : ""}${spaceOptions}</select>
              ${fieldHint(draft, "space")}
              ${spaces.length ? "" : html`<a href="/">查看首次连接指引</a>`}
            </div>
            <div class="field">
              <label for="task-cadence">周期</label>
              <select id="task-cadence" name="cadence">
                ${TASK_CADENCES.map(
                  (c) => html`<option value="${c}" ${c === cadenceVal ? "selected" : ""}>${CADENCE_LABELS[c] ?? c}</option>`,
                )}
              </select>
            </div>
            <div class="field">
              <label for="task-weekday">星期 <span class="hint">仅每周周期使用</span></label>
              <select id="task-weekday" name="dayOfWeek">
                ${Object.entries(WEEKDAY_LABELS).map(([day, label]) =>
                  html`<option value="${day}" ${Number(day) === dayOfWeekVal ? "selected" : ""}>${label}</option>`
                )}
              </select>
            </div>
            <div class="field">
              <label for="task-hour">执行时间 <span class="hint">0-23，每天/每周周期使用</span></label>
              <input id="task-hour" type="number" min="0" max="23" name="hour" value="${hourVal}" />
            </div>
            <div class="field">
              <label for="task-timeout">最长运行时间 <span class="hint">分钟，超时会终止 CLI 进程</span></label>
              <input id="task-timeout" type="number" min="${MIN_TASK_TIMEOUT_MINUTES}" max="${MAX_TASK_TIMEOUT_MINUTES}" name="timeoutMinutes" value="${timeoutMinutes}" />
            </div>
          </div>
          ${toggle("enabled", "启用", "关闭后调度器不会自动运行")}
          ${toggle("notify", "推送飞书", "完成后把摘要发到空间绑定的群/私聊")}
          ${toggle("distillOnRun", "完成后立即提炼", "运行结束就把结果提炼成知识页（关闭则等夜间提炼）")}
          ${editing ? "" : firstTaskSchedulePreview}
          <div class="actions">
            <button type="submit">${submitLabel}</button>
            ${editing ? html`<a href="${formAction}">取消编辑</a>` : ""}
          </div>
        </form>
        ${editing ? html`<form method="post" action="${formAction}/delete" onsubmit="return confirm('删除该任务？')">
          <button type="submit" class="danger">删除</button>
        </form>` : ""}
      </div>
    </div>`;
}

export function taskRunStatus(status: TaskRun["status"]): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (status === "awaiting_approval") return html`<span class="badge general">待审批</span>`;
  if (status === "queued") return html`<span class="badge general">排队中</span>`;
  if (status === "running") return html`<span class="badge general">运行中</span>`;
  if (status === "succeeded") return html`<span class="badge knowledge">成功</span>`;
  if (status === "cancelled") return html`<span class="badge general">已取消</span>`;
  if (status === "timed_out") return html`<span class="badge general">已超时</span>`;
  return html`<span class="badge general">失败</span>`;
}

export function taskRunTrigger(trigger: TaskRun["trigger"]): string {
  return {
    manual: "后台手动",
    scheduled: "定时调度",
    chat: "飞书命令",
    retry: "失败重试",
  }[trigger];
}

export function taskRunDuration(run: TaskRun): string {
  if (!run.finishedAt) {
    if (run.status === "awaiting_approval") return "等待审批";
    return run.status === "queued" ? "排队中" : "运行中";
  }
  const milliseconds = Math.max(0, run.finishedAt - (run.runStartedAt ?? run.startedAt));
  if (milliseconds < 1000) return `${milliseconds} ms`;
  return `${(milliseconds / 1000).toFixed(1)} 秒`;
}

function taskRunTimeout(run: TaskRun): string {
  if (!run.timeoutMs) return "—";
  if (run.timeoutMs < 60_000) return `${run.timeoutMs} ms`;
  return `${run.timeoutMs / 60_000} 分钟`;
}

function taskRunText(text: string, previewLength: number, fullLabel: string) {
  const characters = Array.from(text);
  if (characters.length <= previewLength) return html`<div class="task-run-text">${text}</div>`;
  return html`<div class="task-run-text">${characters.slice(0, previewLength).join("")}…</div>
    <details><summary>${fullLabel}</summary><div class="task-run-text">${text}</div></details>`;
}

export function taskRunView(
  run: TaskRun,
  task: Task | undefined,
  flashMsg?: string,
  queue?: RunQueueInfo,
  workContext?: { action: WorkAction; item: WorkItem },
  localAuthorization?: string,
  citedPages?: CitedPage[],
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const workAcceptance = workContext?.action.acceptances?.find(
    (acceptance) => acceptance.taskRunId === run.id,
  );
  const waitingAutomaticRetry = run.status === "failed" && run.retry?.status === "waiting";
  const retryForm = ["failed", "cancelled", "timed_out"].includes(run.status) && task
    ? html`<form method="post" action="/tasks/runs/${encodeURIComponent(run.id)}/retry" class="inline-form">
        <button type="submit" class="${waitingAutomaticRetry || run.retry?.claimedByRunId ? "secondary" : ""}">重新运行</button>
      </form>`
    : "";
  const cancelForm = waitingAutomaticRetry
    || ["awaiting_approval", "queued", "running"].includes(run.status)
    ? html`<form method="post" action="/tasks/runs/${encodeURIComponent(run.id)}/cancel" class="inline-form"
        onsubmit="return confirm('${waitingAutomaticRetry ? "取消这次自动重试？" : "取消这次运行？"}')">
        <button type="submit" class="${run.status === "awaiting_approval" ? "secondary" : "danger"}">${waitingAutomaticRetry
          ? "取消自动重试"
          : run.status === "awaiting_approval"
            ? "撤销申请"
            : "取消运行"}</button>
      </form>`
    : "";
  const approval = run.approval;
  const approvalActions = run.status === "awaiting_approval" && approval?.status === "pending"
    ? html`<form method="post" action="/tasks/runs/${encodeURIComponent(run.id)}/approve" class="inline-form">
        <button type="submit">批准并执行</button>
      </form>
      <form method="post" action="/tasks/runs/${encodeURIComponent(run.id)}/reject" class="inline-form"
        onsubmit="return confirm('拒绝这次高权限执行申请？')">
        <button type="submit" class="danger">拒绝</button>
      </form>`
    : "";
  const plan = run.executionPlan;
  const execution = plan?.execution;
  const notification = run.notification;
  const notificationLabel = notification?.status === "sent"
    ? "已发送"
    : notification?.status === "failed"
      ? "通知失败"
      : notification
        ? "待发送"
        : "未请求";
  const notificationRetry = notification?.status === "failed"
    ? html`<form method="post" action="/tasks/runs/${encodeURIComponent(run.id)}/notification/retry" class="inline-form">
        <button type="submit" class="secondary">重试通知</button>
      </form>`
    : "";
  const skillEvidence = run.skillEvidence;
  const skillWarnings = skillEvidence
    ? skillWarningViews({ skipped: skillEvidence.skipped })
    : [];
  const failurePhase = run.failure?.phase === "provider"
    ? "Provider"
    : run.failure?.phase === "admission"
      ? "执行准入"
      : run.failure?.phase === "capture"
        ? "知识写入"
        : undefined;
  const automaticRetry = run.retry
    ? html`<div class="contentbox">
        <strong>自动重试</strong>
        <div>尝试次数：${run.retry.attempt} / ${run.retry.maxAttempts}</div>
        ${run.retry.status === "waiting"
          ? html`<div>状态：等待自动重试${run.retry.nextAttemptAt
              ? html` · 计划时间 ${fmtTime(run.retry.nextAttemptAt)}`
              : ""}</div>`
          : run.retry.status === "claimed"
            ? html`<div>状态：已认领${run.retry.claimedByRunId
                ? html` · <a href="/tasks/runs/${encodeURIComponent(run.retry.claimedByRunId)}">查看重试运行</a>`
                : ""}</div>`
            : html`<div>状态：自动重试已结束</div>`}
      </div>`
    : "";
  const actionForApproval = run.status === "awaiting_approval" && workContext && belongsToAction(workContext.item, workContext.action, run)
    ? workContext.action : undefined;
  const approvalScope = html`${actionForApproval
      ? html`<div><strong>本次动作</strong>${taskRunText(actionForApproval.instruction, 180, "查看完整动作指令")}</div>
        <details><summary>查看完整冻结任务主题</summary><div class="task-run-text">${run.topic}</div></details>`
      : html`<div><strong>冻结任务主题</strong>${taskRunText(run.topic, 100, "查看完整主题")}</div>`}
    <div><strong>执行权限：</strong><code>${execution?.permission ?? "未记录"}</code>
      ${execution?.executionMode === "local-full-access" ? " · 本机完全访问，未隔离" : ""}</div>
    <div><strong>工作目录：</strong>${taskRunText(execution?.workdir ?? plan?.workdir ?? "未记录", 100, "查看完整工作目录")}</div>
    ${approval?.expiresAt ? html`<div><strong>审批截止：</strong>${fmtTime(approval.expiresAt)}</div>` : ""}
    ${localAuthorization ? html`<div><strong>当前本机授权：</strong>${localAuthorization}</div>` : ""}`;
  const output = html`<div class="task-run-text">${run.output || run.summary || "本次运行没有保存输出正文。"}</div>
    ${run.outputTruncated ? html`<div class="muted">输出过长，运行记录仅保留前 100,000 个字符。</div>` : ""}`;
  const rawHref = run.rawId ? `/spaces/${encodeURIComponent(run.space)}/raw/${encodeURIComponent(run.rawId)}` : undefined;
  const pagesWritten = run.pagesWritten === undefined ? "" : html`<div class="muted">本批次提炼共写入知识页：${run.pagesWritten}</div>`;
  const queuePosition = queue
    ? html`<div><strong>队列位置：</strong>第 ${queue.position} 位 · 已等待 ${Math.round(queue.waitedMs / 1000)} 秒</div>`
    : "";
  const workLink = workContext ? `/work/${encodeURIComponent(workContext.item.id)}` : undefined;
  const active = ["awaiting_approval", "queued", "running"].includes(run.status);
  const followChanges = active || waitingAutomaticRetry || notification?.status === "pending"
    || (notification?.status === "failed" && notification.attempts < MAX_TASK_NOTIFICATION_ATTEMPTS);
  function primaryContent() {
    switch (run.status) {
      case "succeeded":
        return html`<h2>运行输出</h2>${output}
          ${rawHref ? html`<a href="${rawHref}">查看原始记录</a>` : ""}
          ${citedPages ? html`<h3>引用本次报告的知识页</h3>${citedPageList(`/spaces/${encodeURIComponent(run.space)}`, citedPages, "目前没有知识页引用本次报告。")}` : ""}
          ${pagesWritten}
          ${workAcceptance ? html`<a href="#task-run-acceptance">查看工作动作验收</a>` : ""}`;
      case "awaiting_approval":
        return html`<h2>高权限执行审批</h2>${approvalScope}
          <div class="actions task-run-actions">${approvalActions}${cancelForm}</div>`;
      case "queued":
        return html`<h2>等待执行</h2>${queuePosition}
          <div>进入队列：${fmtTime(run.queuedAt)}</div><div class="actions">${cancelForm}</div>`;
      case "running":
        return html`<h2>正在执行任务</h2><div>开始时间：${fmtTime(run.runStartedAt)}</div>
          <div>运行上限：${taskRunTimeout(run)}</div><div class="actions">${cancelForm}</div>`;
      case "failed":
      case "cancelled":
      case "timed_out": {
        const heading = run.status === "failed" ? "失败原因" : run.status === "timed_out" ? "运行超时"
          : approval?.status === "expired" ? "审批已过期" : approval?.status === "rejected" ? "审批已拒绝" : "运行已取消";
        return html`<h2>${heading}</h2>
          ${taskRunText(run.error || approval?.reason || run.failure?.kind || "运行记录未提供更多原因。", 240, "查看完整原因")}
          ${automaticRetry}
          ${workLink ? html`<a href="${workLink}">返回工作事项管理此动作</a>` : ""}
          ${retryForm ? html`<p class="muted">${!plan || plan.archiveVersion !== undefined
            ? "这条历史记录没有可执行的冻结计划。要使用当前配置，请从任务页新建一次运行。"
            : "重新运行会按本次冻结的任务主题和执行配置启动新一轮。"}${execution && execution.permission !== "read-only" ? "可写或完全访问需要为新运行重新审批。" : ""}</p>` : ""}
          <div class="actions task-run-actions">${cancelForm}${retryForm}</div>`;
      }
    }
  }
  return html`<article class="task-run-detail" data-task-run-snapshot="${JSON.stringify(taskRunRefreshState(run))}">
    <style>
      .task-run-detail { min-width:0; overflow-wrap:anywhere; }
      .task-run-detail .card { display:grid; gap:10px; min-width:0; }
      .task-run-detail h2 { margin:0; }
      .task-run-detail .task-run-text { white-space:pre-wrap; line-height:1.7; }
      .task-run-detail p.muted { margin:0; }
      .task-run-detail summary { cursor:pointer; }
      .task-run-detail .task-run-facts { display:grid; gap:10px; margin-top:14px; }
      .task-run-detail .task-run-actions { flex-wrap:wrap; }
      .task-run-detail .task-run-result { border-left:3px solid var(--accent); }
      .task-run-detail [data-task-run-status="succeeded"] { border-left-color:var(--ok); }
      .task-run-detail [data-task-run-status="failed"], .task-run-detail [data-task-run-status="timed_out"] { border-left-color:var(--danger); }
      .task-run-detail [data-task-run-status="awaiting_approval"] { border-left-color:var(--warn); }
    </style>
    <h1>${run.taskName}</h1>
    <p class="subtitle">运行详情 · ${taskRunStatus(run.status)} · ${workContext
      ? html`<a href="${workLink}">${workContext.item.title}</a>`
      : html`<a href="/tasks/${encodeURIComponent(run.taskId)}">返回研究任务</a>`}</p>
    ${flash(flashMsg)}
    <section class="card task-run-result" data-task-run-status="${run.status}">${primaryContent()}</section>
    ${workContext && workAcceptance
      ? html`<div id="task-run-acceptance">${workAcceptanceView(workContext.action, workAcceptance, workContext.item.space)}</div>`
      : ""}
    ${notification ? html`<div class="card"><strong>飞书通知</strong>
      <div>${notificationLabel} · 已尝试 ${notification.attempts} 次</div>
      ${notification?.nextAttemptAt && notification.status !== "sent" && notification.attempts < MAX_TASK_NOTIFICATION_ATTEMPTS
        ? html`<div><strong>下次自动重试：</strong>${fmtTime(notification.nextAttemptAt)}</div>` : ""}
      ${notification?.status === "failed" && notification.attempts >= MAX_TASK_NOTIFICATION_ATTEMPTS
        ? html`<div class="muted">自动重试已停止，可手动重试通知。</div>` : ""}
      ${notification?.error ? html`<div><strong>通知错误：</strong>${notification.error}</div>` : ""}
      ${notificationRetry}
    </div>` : ""}
    <details class="card" data-task-run-details><summary>运行记录与冻结配置</summary>
      <div class="task-run-facts">
      <div><strong>运行编号：</strong>${run.id}</div>
      <div><strong>所属空间：</strong>${run.space}</div>
      ${!notification ? html`<div><strong>飞书通知：</strong>${notificationLabel}</div>` : ""}
      ${run.status !== "awaiting_approval" ? approvalScope : ""}
      <div>AI 工具与模型：${plan?.provider ?? run.provider ?? "未记录"} / ${plan?.model || run.model || "默认"}</div>
      ${plan?.reasoningEffort ? html`<div>推理强度：${plan.reasoningEffort}</div>` : ""}
      ${plan?.agentRevisionId ? html`<div>助手发布版本：<code>${plan.agentRevisionId}</code></div>` : ""}
      ${plan ? html`<details><summary>冻结的助手指令</summary><div class="task-run-text">${plan.instruction || "—"}</div></details>` : ""}
      ${approval ? html`<div><strong>高权限执行审批：</strong>${{pending:"待审批",approved:"已批准",rejected:"已拒绝",expired:"审批已过期",legacy:"历史记录"}[approval.status]}</div>
        <div>申请时间：${fmtTime(approval.requestedAt)}</div>
        ${approval.decidedAt ? html`<div>决定时间：${fmtTime(approval.decidedAt)}</div>` : ""}
        ${approval.decidedBy ? html`<div>决定人：${approval.decidedBy}</div>` : ""}
        ${approval.reason ? html`<div>原因：${approval.reason}</div>` : ""}` : ""}
      <div><strong>触发方式：</strong>${taskRunTrigger(run.trigger)}</div>
      <div><strong>排队时间：</strong>${fmtTime(run.queuedAt)}</div>
      <div><strong>开始时间：</strong>${fmtTime(run.runStartedAt)}</div>
      ${run.status !== "queued" ? queuePosition : ""}
      <div><strong>完成时间：</strong>${fmtTime(run.finishedAt)} · ${taskRunDuration(run)}</div>
      <div><strong>运行上限：</strong>${taskRunTimeout(run)}</div>
      ${run.usage ? runUsageView(run.usage) : ""}
      ${run.failure
        ? html`<div><strong>失败分类：</strong>${failurePhase ?? run.failure.phase} · ${run.failure.kind}
            · ${run.failure.retryable ? "可自动重试" : "不可自动重试"}</div>`
        : ""}
      ${run.status !== "failed" && run.status !== "cancelled" && run.status !== "timed_out" ? automaticRetry : ""}
      ${run.retryOf
        ? html`<div><strong>重试来源：</strong><a href="/tasks/runs/${encodeURIComponent(run.retryOf)}">${run.retryOf}</a></div>`
        : ""}
      ${skillEvidence
        ? html`<div>
            <strong>Skill 解析：</strong>
            请求 ${skillEvidence.requested.length} ·
            已加载 ${skillEvidence.resolved.length} ·
            跳过 ${skillEvidence.skipped.length}
            ${skillEvidence.resolved.length > 0
              ? html`<ul>${skillEvidence.resolved.map((skill) =>
                  html`<li><code>${skill.name}</code> · ${skill.sourceKey} ·
                    sha256 ${skill.skillFileHash.slice(0, 12)}</li>`
                )}</ul>`
              : ""}
            ${skillWarnings.length > 0
              ? html`<ul>${skillWarnings.map((warning) =>
                  html`<li><code>${warning.name}</code>：${warning.message}</li>`
                )}</ul>`
              : ""}
          </div>`
        : ""}
      ${rawHref ? html`<div>原始记录编号：<a href="${rawHref}">${run.rawId}</a></div>` : ""}
      ${run.status !== "succeeded" ? pagesWritten : ""}
      ${run.status !== "succeeded" && (run.output || run.summary) ? html`<div><strong>运行输出</strong>${output}</div>` : ""}
      ${run.error && (active || run.status === "succeeded") ? html`<div><strong>错误：</strong>${run.error}</div>` : ""}
      </div>
    </details>
    ${followChanges ? html`<script>${raw(taskRunRefreshScript())}</script>` : ""}
  </article>`;
}

const CHAT_RUN_ERROR_LABELS: Record<NonNullable<ChatRun["error"]>["kind"], string> = {
  interrupted: "进程中断",
  cancelled: "已取消",
  timeout: "请求超时",
  authentication: "鉴权失败",
  provider_unavailable: "Provider 不可用",
  process_exit: "Provider 进程退出",
  unknown: "未知错误",
};

function executionEvidenceView(run: ChatRun): HtmlEscapedString | Promise<HtmlEscapedString> {
  const evidence = run.executionEvidence;
  if (!evidence) return html`<div><strong>执行证据：</strong>未记录执行证据（旧运行或非采集路径），不能据此推断没有调用工具。</div>`;
  return html`<details id="chat-run-evidence"><summary>执行证据 · ${evidence.calls.length} 次 Provider 调用记录</summary>
    ${evidence.preparationFailure ? html`<p><strong>运行准备失败：</strong>
      ${evidence.preparationFailure.stage === "native-session" ? html`${NATIVE_SESSION_ISSUE_LABELS[evidence.preparationFailure.reason]}
        · ${evidence.preparationFailure.reason}${evidence.preparationFailure.exitCode === undefined ? "" : ` · 退出码 ${evidence.preparationFailure.exitCode}`}`
        : evidence.preparationFailure.stage === "execution-policy" ? html`${EXECUTION_POLICY_ISSUE_LABELS[evidence.preparationFailure.reason]}`
        : html`冻结 Skill 目录超过准备预算 · 请求 ${evidence.preparationFailure.requestedSkills} 个，已准备 ${evidence.preparationFailure.stagedSkills} 个；已停止并清理副本，没有使用删减目录。`}
    </p>` : ""}
    <p class="muted">记录运行模式、进程状态和 Codex 已完成工具事件的脱敏元数据，不保存命令、输出正文或凭据；退出成功不证明业务任务已完成。未识别的命令或缺失身份保持未知。</p>
    ${evidence.calls.length === 0 ? html`<p>未收到可采集的工具输出。可能在预检阶段被拒绝、调用被中断，或 Provider 不支持；这不是“没有权限”的证据。</p>` : ""}
    ${evidence.truncated || evidence.calls.some(call => call.truncated) ? html`<p>已截断：证据达到记录上限，不能视为完整执行历史。</p>` : ""}
    ${evidence.calls.map((call, index) => html`<div><strong>调用 ${index + 1} · ${call.source}</strong>
      ${call.execution ? html`<p>${call.execution.executionMode === "local-full-access" ? "本机完全访问 · 未隔离" : "隔离模式"}
        · 沙箱检查：${({ passed: "隔离已通过", failed: "隔离失败", "not-applicable": "不适用（未启用沙箱）", "not-checked": "未检查" })[call.execution.sandboxCheck]}
        · ${call.execution.effectiveSandbox}
        · ${call.execution.process === "started" ? "进程已启动" : "进程未启动"}
        · ${call.execution.model === "verified" ? "模型调用已验证" : "模型调用未验证"}</p>` : html`<p>未记录模式及进程证据（历史记录），不补造隔离或调用结论。</p>`}
      ${call.events.length === 0 ? html`<p>没有可识别的已完成工具事件。</p>` : html`<ul>${call.events.map(event => html`<li>
        ${event.kind} · ${event.status}${event.exitCode !== undefined ? ` · 退出码 ${event.exitCode}` : ""}
        ${event.lark ? html`<div>飞书操作：${event.lark.operation} · 显式身份：${event.lark.requestedIdentity}
          · CLI 报告身份：${event.lark.reportedIdentity ?? "未知"}
          · CLI 报告成功：${event.lark.ok === undefined ? "未知" : event.lark.ok ? "是" : "否"}
          · 返回条数：${event.lark.count ?? "未知"} · 还有分页：${event.lark.hasMore === undefined ? "未知" : event.lark.hasMore ? "是" : "否"}</div>` : ""}
      </li>`)}</ul>`}
    </div>`)}
  </details>`;
}

function chatRunText(text: string, disclosureId: string, fullLabel: string) {
  if (Array.from(text).length <= 110 && text.split(/\r\n|\r|\n/u, 4).length <= 3) {
    return html`<div class="chat-run-text">${text}</div>`;
  }
  const compact = text.trim().replace(/\s+/gu, " ");
  const preview = Array.from(compact).slice(0, 90).join("");
  return html`<details id="${disclosureId}">
    <summary><span class="chat-run-preview">${preview}${preview.length < compact.length ? "…" : ""} </span><span class="chat-run-full-label">${fullLabel}</span></summary>
    <div class="chat-run-text">${text}</div></details>`;
}

export function chatRunView(
  run: ChatRun,
  flashMsg?: string,
  queue?: RunQueueInfo,
  reruns: QualityRerun[] = [],
  localAuthorization?: string,
  deliveryActive = false,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const retryable =
    ["failed", "cancelled", "timed_out"].includes(run.status)
    || (
      run.status === "succeeded"
      && run.delivery.status !== "sent"
      && !run.delivery.attachmentUnavailable
      && Boolean(run.output)
      && !deliveryActive
    );
  const cancellable = run.status === "queued" || run.status === "running";
  const evaluable = run.status === "succeeded"
    && run.traceId !== undefined
    && run.executionPlan !== undefined;
  const cancelling = cancellable && run.cancelRequestedAt !== undefined;
  const statusLabel = cancelling ? "正在取消" : {
    queued: "排队中", running: "运行中", succeeded: "已完成", failed: "执行失败", cancelled: "已取消", timed_out: "已超时",
  }[run.status];
  const deliveryLabel = run.delivery.status === "sent" ? "已发送" : deliveryActive ? "发送中"
    : run.delivery.status === "failed" ? "发送失败" : run.status === "succeeded" && run.delivery.attempts > 0 ? "结果待确认"
    : cancellable || run.status === "succeeded" ? "待发送" : "未发送";
  const milliseconds = run.finishedAt !== undefined
    ? Math.max(0, run.finishedAt - (run.runStartedAt ?? run.startedAt))
    : undefined;
  const duration = milliseconds === undefined
    ? cancellable ? statusLabel : "耗时未记录"
    : milliseconds < 1000
      ? `${milliseconds} ms`
      : `${(milliseconds / 1000).toFixed(1)} 秒`;
  const skillEvidence = run.skillEvidence;
  const skillWarnings = skillEvidence ? skillWarningViews({ skipped: skillEvidence.skipped }) : [];
  const runPath = `/chats/runs/${encodeURIComponent(run.id)}`;
  const caption = run.output?.match(chatAnswerModelCaption)?.[0] ?? "";
  const answer = run.output?.slice(caption.length);
  const emptyAnswer = {
    queued: "正在等待执行。", running: "正在生成回答。", succeeded: "本次运行没有保存回答正文。",
    failed: "本次运行未能生成回答。", cancelled: "没有生成回答。", timed_out: "未在时限内生成回答。",
  }[run.status];
  return html`<article id="live-run" data-run-id="${run.id}" data-terminal="${cancellable ? "0" : "1"}"
    data-run-status="${run.status}" data-delivery-status="${run.delivery.status}" data-delivery-attempts="${run.delivery.attempts}"
    data-cancel-requested="${run.cancelRequestedAt !== undefined ? "1" : "0"}" data-delivery-active="${deliveryActive ? "1" : "0"}">
    <style>
      #live-run { min-width:0; overflow-wrap:anywhere; }
      #live-run h2 { font-size:16px; margin:0 0 6px; }
      #live-run summary { cursor:pointer; font-weight:600; }
      #chat-run-overview { display:grid; gap:16px; }
      .chat-run-states { display:flex; flex-wrap:wrap; align-items:baseline; gap:6px 18px; font-size:14px; }
      .chat-run-states .badge { margin-left:5px; }
      .chat-run-text, #live-run-answer { white-space:pre-wrap; line-height:1.7; }
      .chat-run-response { border-top:1px solid var(--border); padding-top:14px; }
      #chat-run-overview details > summary { font-weight:400; }
      #chat-run-overview .chat-run-full-label { color:var(--accent); font-size:13px; }
      #chat-run-overview details[open] .chat-run-preview { display:none; }
      #chat-run-overview details[open] .chat-run-text { margin-top:5px; }
      #chat-run-actions:empty { display:none; }
      .chat-run-facts { display:grid; gap:10px; margin-top:14px; }
      #live-run-events { list-style:none; margin:16px 0 0 5px; padding:0 0 0 20px; border-left:2px solid var(--border); }
      #live-run-events li { position:relative; padding:0 0 16px; overflow-wrap:anywhere; }
      #live-run-events li::before { content:""; position:absolute; left:-25px; top:7px; width:8px; height:8px; background:var(--border); border-radius:50%; }
      #live-run-events .run-note { white-space:pre-wrap; line-height:1.75; }
      #live-run-events .run-note::before { background:var(--accent); }
      #live-run-events .run-tool, #live-run-events .run-status { color:var(--muted); font-size:13px; }
      #live-run-events .run-tool-failed { color:var(--danger); }
    </style>
    <h1>对话详情</h1>
    ${flash(flashMsg)}
    <section class="card" id="chat-run-overview" aria-label="对话与飞书投递">
      <div class="chat-run-states">
        <span>运行状态 <strong id="chat-run-status">${statusLabel}</strong></span>
        <span>飞书投递 <strong id="chat-run-delivery" class="badge ${run.delivery.status === "failed" && !deliveryActive ? "down" : run.delivery.status === "sent" ? "ok" : ""}">${deliveryLabel}</strong></span>
      </div>
      <section id="chat-run-question"><h2>原问题</h2>
        ${chatRunText(run.input, "chat-run-full-question", "完整问题")}
        ${run.inputTruncated ? html`<div class="muted">输入过长，重试只会使用已保留的前 100,000 个字符。</div>` : ""}
      </section>
      ${queue ? html`<div>队列位置：第 ${queue.position} 位 · 已等待 ${Math.round(queue.waitedMs / 1000)} 秒</div>` : ""}
      ${run.error ? html`<div><strong>${CHAT_RUN_ERROR_LABELS[run.error.kind]}</strong>
        ${chatRunText(run.error.message, "chat-run-full-error", "完整原因")}</div>` : ""}
      ${run.delivery.error ? html`<div><strong>${deliveryActive ? "上次投递错误" : "投递错误"}</strong>
        ${chatRunText(run.delivery.error, "chat-run-full-delivery-error", "完整投递错误")}</div>` : ""}
      ${run.delivery.attachmentUnavailable ? html`<p>这份空间归档保留了回答正文，原附件未随归档保存。需要附件时，请在原会话重新请求生成并发送。</p>` : ""}
      <div id="chat-run-actions" class="actions">${cancellable && !cancelling ? html`<form method="post" action="${runPath}/cancel" class="inline-form"
        onsubmit="return confirm('取消这次对话运行？')"><button type="submit" class="secondary">取消运行</button></form>` : ""}${retryable
        ? html`<form method="post" action="${runPath}/retry" class="inline-form">
          <button type="submit">${run.status === "succeeded" ? "重试投递" : "重试文本回答"}</button></form>
          ${run.status === "succeeded" ? html`<span class="muted">使用已有回答重新发送。</span>` : ""}` : ""}</div>
      <section class="chat-run-response"><h2>回答</h2>
        <div id="live-run-answer">${answer || (cancelling ? "正在等待运行停止。" : emptyAnswer)}</div>
        ${run.outputTruncated ? html`<div class="muted">输出过长，运行记录仅保留前 100,000 个字符。</div>` : ""}
      </section>
    </section>
    <details class="card" id="chat-run-process">
      <summary>实时执行轨迹 <span id="live-run-summary" class="muted" role="status">正在加载…</span></summary>
      <ol id="live-run-events"><li class="muted">正在加载事件…</li></ol>
    </details>
    <details class="card" id="chat-run-details"><summary>运行记录、模型参数与执行证据</summary>
      <div class="chat-run-facts">
      <div><strong>运行编号：</strong>${run.id}</div>
      <div><strong>空间：</strong>${run.space}</div>
      <div><strong>排队时间：</strong>${fmtTime(run.queuedAt)}</div>
      <div><strong>开始时间：</strong>${fmtTime(run.runStartedAt)}</div>
      <div><strong>完成时间：</strong>${fmtTime(run.finishedAt)} · ${duration}</div>
      <div><strong>执行快照：</strong>${run.provider ?? "未记录"} / ${run.model || "CLI 默认模型"}
        ${run.reasoningEffort ? ` · reasoning ${run.reasoningEffort}` : ""}</div>
      ${caption ? html`<div class="chat-run-text">${caption.trimEnd().replace(/^> /gmu, "")}</div>` : ""}
      <div><strong>冻结权限：</strong>${run.executionPlan?.execution?.permission ?? run.execution?.permission ?? "未记录"}</div>
      ${localAuthorization ? html`<div><strong>当前本机授权：</strong>${localAuthorization}</div>` : ""}
      ${executionEvidenceView(run)}
      <div><strong>投递次数：</strong>${run.delivery.attempts}</div>
      ${run.usage ? runUsageView(run.usage) : ""}
      ${run.delivery.lastAttemptAt
        ? html`<div><strong>最近投递：</strong>${fmtTime(run.delivery.lastAttemptAt)}</div>`
        : ""}
      ${run.retryOf
        ? html`<div><strong>重试来源：</strong><a href="/chats/runs/${encodeURIComponent(run.retryOf)}">${run.retryOf}</a></div>`
        : ""}
      ${run.rawId
        ? html`<div><strong>原始记录：</strong><a href="/spaces/${encodeURIComponent(run.space)}/raw/${encodeURIComponent(run.rawId)}">${run.rawId}</a></div>`
        : ""}
      ${skillEvidence
        ? html`<div><strong>Skill 解析：</strong>
            请求 ${skillEvidence.requested.length} ·
            已加载 ${skillEvidence.resolved.length} ·
            跳过 ${skillEvidence.skipped.length}
            ${skillEvidence.resolved.length > 0
              ? html`<ul>${skillEvidence.resolved.map((skill) =>
                  html`<li><code>${skill.name}</code> · ${skill.sourceKey} ·
                    sha256 ${skill.skillFileHash.slice(0, 12)}</li>`
                )}</ul>`
              : ""}
            ${skillWarnings.length > 0
              ? html`<ul>${skillWarnings.map((warning) =>
                  html`<li><code>${warning.name}</code>：${warning.message}</li>`
                )}</ul>`
              : ""}
          </div>`
        : ""}
      ${reruns.length > 0
        ? html`<div><strong>重新评测：</strong><ul>${reruns.map((rerun) => html`<li>
            ${fmtTime(rerun.createdAt)} · ${rerun.status === "completed" ? "已完成" : rerun.status === "failed" ? "失败" : "运行中"}
            ${rerun.candidateTraceId ? ` · candidate ${rerun.candidateTraceId}` : ""}
            ${rerun.error ? ` · ${rerun.error}` : ""}
          </li>`)}</ul></div>`
        : ""}
      ${evaluable ? html`<form method="post" action="${runPath}/evaluate" class="inline-form">
        <button type="submit" class="secondary">按冻结快照重新评测</button></form>` : ""}
      </div>
    </details>
    <script>${raw(chatRunLiveScript())}</script>
  </article>`;
}

// ---- Reminders ------------------------------------------------------------

function reminderHistoryTime(reminder: Reminder): number | undefined {
  return reminder.status === "completed" ? reminder.completedAt : reminder.cancelledAt;
}

function reminderTime(at: number | undefined, kind: "next" | "completed" | "cancelled" | "previous") {
  const date = new Date(at ?? NaN);
  const iso = date.toJSON();
  if (!iso) return html`<span data-reminder-time="${kind}">${at === undefined ? "未记录" : "时间无效"}</span>`;
  return html`<time data-reminder-time="${kind}" datetime="${iso}">${date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</time>`;
}

function reminderInterval(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} 天`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  return `${ms / 1_000} 秒`;
}

function reminderRow(reminder: Reminder) {
  const pending = reminder.status === "scheduled";
  const path = `/reminders/${encodeURIComponent(reminder.id)}`;
  const historyTime = reminderHistoryTime(reminder);
  const repeatRule = reminder.untilConfirmed && reminder.repeatEveryMs !== undefined
    ? `每 ${reminderInterval(reminder.repeatEveryMs)}，直到确认` : undefined;
  return html`<li data-reminder-id="${reminder.id}" data-reminder-status="${reminder.status}">
    <div class="reminder-main">
      <h3 class="reminder-title">${reminder.title}</h3>
      <div class="reminder-timing">
        ${reminder.status === "scheduled"
          ? html`<span>下次提醒 ${reminderTime(reminder.nextTriggerAt, "next")}</span>`
          : html`<span>${reminder.status === "completed" ? "已完成" : "已取消"} · ${historyTime === undefined ? "处理时间" : ""}${reminderTime(historyTime, reminder.status)}</span>`}
        ${pending && repeatRule ? html`<span class="muted">${repeatRule}</span>` : ""}
      </div>
    </div>
    ${pending ? html`<div class="actions reminder-actions">
      <form method="post" action="${path}/complete" class="inline-form">
        <button type="submit" class="secondary">标记完成</button>
      </form>
      <form method="post" action="${path}/cancel" class="inline-form" onsubmit="return confirm('取消该提醒？')">
        <button type="submit" class="secondary reminder-cancel">取消提醒</button>
      </form>
    </div>` : ""}
    <details class="reminder-meta"><summary>${reminder.title.length > 72 || reminder.title.includes("\n") ? "查看全文与详情" : "提醒详情"}</summary>
      <dl>
        <dt>空间</dt><dd>${reminder.space}</dd>
        <dt>创建者</dt><dd>${reminder.creatorId}</dd>
        <dt>提醒编号</dt><dd>${reminder.id}</dd>
        ${pending ? "" : html`<dt>处理前的提醒时间</dt><dd>${reminderTime(reminder.nextTriggerAt, "previous")}</dd>`}
        ${!pending && repeatRule ? html`<dt>原重复规则</dt><dd>${repeatRule}</dd>` : ""}
      </dl>
    </details>
  </li>`;
}

export function remindersView(
  reminders: Reminder[],
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const upcoming = reminders.filter(reminder => reminder.status === "scheduled")
    .sort((left, right) => left.nextTriggerAt - right.nextTriggerAt || left.createdAt - right.createdAt);
  const history = reminders.filter(reminder => reminder.status !== "scheduled")
    .sort((left, right) => (reminderHistoryTime(right) ?? -Infinity) - (reminderHistoryTime(left) ?? -Infinity));
  return html`<article class="reminders-page">
    <style>
      .reminders-page { min-width:0; overflow-wrap:anywhere; }
      .reminders-heading { display:flex; align-items:baseline; flex-wrap:wrap; justify-content:space-between; gap:0 12px; }
      .reminders-heading h2 { margin:0 0 8px; }
      .reminder-list { padding:0; margin:0; list-style:none; border-top:1px solid var(--border); }
      .reminder-list li { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:4px 18px;
        align-items:start; padding:14px 0; border-bottom:1px solid var(--border); }
      .reminder-title { margin:0; white-space:pre-wrap; font-size:16px; line-height:1.5; }
      .reminder-list li:has(> .reminder-meta:not([open])) .reminder-title {
        display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
      .reminder-timing { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 14px; font-size:14px; margin-top:4px; }
      .reminder-timing time { font-variant-numeric:tabular-nums; }
      .reminder-actions { align-self:center; flex-wrap:wrap; }
      .reminder-actions button { min-height:40px; }
      .reminder-actions .reminder-cancel { color:var(--muted); background:transparent; border-color:transparent; }
      .reminder-meta { grid-column:1 / -1; color:var(--muted); font-size:13px; }
      .reminders-page summary { cursor:pointer; }
      .reminder-meta summary { width:fit-content; padding:3px 0; }
      .reminder-meta dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:4px 16px; margin:6px 0; }
      .reminder-meta dd { margin:0; color:var(--fg); }
      #reminders-history { margin-top:24px; }
      #reminders-history > summary { font-weight:600; padding:8px 0; }
      @media(max-width:640px) {
        .reminder-list li { grid-template-columns:minmax(0,1fr); gap:6px; }
        .reminder-actions button { min-height:44px; }
      }
    </style>
    <h1>提醒</h1>
    <p class="subtitle">在飞书里对机器人说“明天上午 9 点提醒我开会”即可创建提醒。</p>
    ${flash(flashMsg)}
    <section id="reminders-upcoming" aria-labelledby="reminders-upcoming-title">
      <div class="reminders-heading"><h2 id="reminders-upcoming-title">待提醒（${upcoming.length}）</h2><span class="muted">北京时间</span></div>
      ${upcoming.length ? html`<ul class="reminder-list">${upcoming.map(reminderRow)}</ul>`
        : html`<p class="card muted">${history.length ? "当前没有待提醒。" : "还没有提醒。"}</p>`}
    </section>
    ${history.length ? html`<details id="reminders-history"><summary>处理历史（${history.length}）</summary>
      <ul class="reminder-list">${history.map(reminderRow)}</ul>
    </details>` : ""}
  </article>`;
}
