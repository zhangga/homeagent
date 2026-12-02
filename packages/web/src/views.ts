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
  LarkProvisioningSession,
  LarkSetupStatus,
  LarkChatSummary,
} from "@homeagent/shared";
import {
  MAX_CHAT_TIMEOUT_MINUTES,
  MIN_CHAT_TIMEOUT_MINUTES,
} from "@homeagent/shared";
import type {
  SpaceMeta,
  Agent,
  ChatRun,
  Task,
  TaskRun,
  Reminder,
  LearningPlan,
  LearningSession,
  LearningSource,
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
  resolveGroupParticipationLevel,
  MAX_TASK_NOTIFICATION_ATTEMPTS,
  SPACE_ARCHIVE_VERSION,
  TASK_CADENCES,
  learningProgress,
  skillWarningViews,
} from "@homeagent/core";
import {
  codexReasoningEffortsForModel,
  providerSupportsOrdinaryCompletion,
  NATIVE_SESSION_ISSUE_LABELS,
  EXECUTION_POLICY_ISSUE_LABELS,
  type DetectedProvider,
} from "@homeagent/llm";
import type { FeishuRuntimeStatus } from "./integrations.ts";
import type { AgentActivityEntry } from "./agent-activity.ts";
import type {
  FeishuGroupIntegrationView,
  FeishuIntegrationSnapshot,
} from "./feishu-integration-service.ts";
import {
  deriveFeishuConnectionProgress,
  type FeishuConnectionProgress,
} from "./feishu-connection-progress.ts";
import { feishuProgressBrowserScript } from "./feishu-progress-client.ts";
import { chatAnswerModelCaption, chatRunLiveScript } from "./chat-run-live.ts";
import { AGENT_DEFAULT_MODEL_HELP, agentDefaultModelLabel } from "./agent-workbench.ts";
import type { FeishuExternalSharingStatus } from "./external-sharing.ts";
import {
  feishuProvisioningPollScript,
  isFeishuProvisioningActive,
  isFeishuProvisioningFailure,
} from "./feishu-provisioning-view.ts";
import { safeLarkVerificationUrl } from "./verification-url.ts";
import { learningMarkdownHtml } from "./learning-markdown.ts";
import { knowledgeMarkdownHtml } from "./knowledge-markdown.ts";
import { dreamRunsPanel } from "./dream-progress-view.ts";
import type { DreamRunSnapshot } from "@homeagent/core";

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
const GROUP_PARTICIPATION_LABELS = {
  reserved: "稳重",
  balanced: "均衡",
  active: "积极",
} as const;

export interface QualityReviewViewItem {
  review: AnswerFeedbackReview;
  citations: Array<{ citation: Citation; spaces: SpaceId[] }>;
}

export function fmtTime(ms?: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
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

export function flash(msg?: string): HtmlEscapedString | Promise<HtmlEscapedString> | string {
  return msg ? html`<div class="flash" role="status" aria-live="polite">${msg}</div>` : "";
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

/** A friendly label for a space: its display name, else the id. */
function spaceLabel(meta: SpaceMeta): string {
  return meta.name?.trim() || meta.id;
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

// ---- Guided learning ------------------------------------------------------

export const LEARNING_STATUS_LABELS: Record<LearningPlan["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  completed: "已完成",
};

const LEARNING_SESSION_LABELS: Record<LearningSession["status"], string> = {
  prepared: "待推送",
  awaiting_reply: "等待回答",
  completed: "已完成",
  skipped: "已跳过",
};

const LEARNING_STUDIO_STYLE = `
  .learning-studio {
    --paper:#f4efe3; --paper-deep:#e9dfca; --ink:#172b2a; --ink-soft:#52615d;
    --forest:#0f5c4d; --forest-soft:#dcebe3; --amber:#d8832f; --amber-soft:#f7e5c8;
    --coral:#bc5746; --line:rgba(23,43,42,.16);
    color:var(--ink); font-family:"Avenir Next","PingFang SC","Microsoft YaHei",sans-serif;
  }
  .learning-studio * { box-sizing:border-box; }
  .learning-studio .studio-title {
    font-family:"Songti SC","STSong",Georgia,serif; font-size:32px; letter-spacing:-.04em;
    margin:0; color:var(--ink);
  }
  .learning-studio .studio-kicker {
    color:var(--amber); font-size:11px; font-weight:800; letter-spacing:.18em;
    text-transform:uppercase; margin-bottom:7px;
  }
  .learning-studio .studio-subtitle { color:var(--ink-soft); max-width:700px; margin:7px 0 22px; }
  .learning-studio .learning-layout {
    display:grid; grid-template-columns:220px minmax(0,1fr); gap:20px; align-items:start;
  }
  .learning-studio .plan-index { position:sticky; top:18px; }
  .learning-studio .plan-tab {
    display:block; color:var(--ink); padding:13px 14px; margin-bottom:9px;
    border:1px solid var(--line); border-radius:4px 15px 15px 4px; background:rgba(255,255,255,.62);
    box-shadow:0 5px 20px rgba(47,52,43,.05); transition:transform .18s ease, border-color .18s ease;
  }
  .learning-studio .plan-tab:hover { transform:translateX(3px); text-decoration:none; border-color:var(--amber); }
  .learning-studio .plan-tab.active { background:var(--ink); color:#fff8e9; border-color:var(--ink); }
  .learning-studio .plan-tab strong { display:block; font-family:"Songti SC","STSong",Georgia,serif; font-size:15px; }
  .learning-studio .plan-tab small { display:block; opacity:.7; font-size:11px; margin-top:4px; line-height:1.45; }
  .learning-studio .learning-map {
    position:relative; overflow:hidden; border:1px solid var(--line); border-radius:22px 5px 22px 5px;
    background:
      radial-gradient(circle at 86% 6%, rgba(216,131,47,.16), transparent 25%),
      linear-gradient(rgba(255,255,255,.52), rgba(255,255,255,.52)),
      repeating-linear-gradient(0deg, transparent 0 27px, rgba(23,43,42,.035) 28px),
      var(--paper);
    box-shadow:0 18px 45px rgba(54,55,43,.12);
    animation:learning-arrive .45s ease both;
  }
  .learning-studio .learning-map:before {
    content:""; position:absolute; width:150px; height:150px; border:1px solid rgba(15,92,77,.14);
    border-radius:50%; right:-58px; top:92px; box-shadow:0 0 0 22px rgba(15,92,77,.035),0 0 0 44px rgba(15,92,77,.025);
  }
  @keyframes learning-arrive { from { opacity:0; transform:translateY(8px); } to { opacity:1; transform:none; } }
  .learning-studio .map-hero { display:grid; grid-template-columns:1fr auto; gap:24px; padding:28px 28px 24px; position:relative; }
  .learning-studio .map-eyebrow { display:flex; flex-wrap:wrap; gap:7px; margin-bottom:10px; }
  .learning-studio .map-pill {
    display:inline-flex; align-items:center; gap:5px; border:1px solid var(--line); border-radius:999px;
    padding:4px 9px; color:var(--ink-soft); background:rgba(255,255,255,.5); font-size:11px; font-weight:700;
  }
  .learning-studio .map-pill.live { background:var(--forest-soft); color:var(--forest); border-color:rgba(15,92,77,.18); }
  .learning-studio .map-name {
    font-family:"Songti SC","STSong",Georgia,serif; font-size:30px; line-height:1.12; margin:0 0 9px;
    max-width:560px; letter-spacing:-.035em;
  }
  .learning-studio .map-topic { color:var(--ink-soft); margin:0; max-width:570px; }
  .learning-studio .progress-dial {
    --progress:0; width:112px; height:112px; border-radius:50%; display:grid; place-items:center;
    background:conic-gradient(var(--amber) calc(var(--progress) * 3.6deg), rgba(23,43,42,.1) 0);
    position:relative; box-shadow:inset 0 0 0 1px rgba(23,43,42,.08);
  }
  .learning-studio .progress-dial:before { content:""; position:absolute; inset:9px; border-radius:50%; background:var(--paper); }
  .learning-studio .progress-value { position:relative; text-align:center; font-family:"Songti SC","STSong",serif; font-size:25px; line-height:1; }
  .learning-studio .progress-value small { display:block; margin-top:5px; font:700 9px/1 "Avenir Next","PingFang SC",sans-serif; letter-spacing:.12em; color:var(--ink-soft); }
  .learning-studio .map-ribbon {
    display:grid; grid-template-columns:repeat(4,1fr); border-top:1px solid var(--line); border-bottom:1px solid var(--line);
    background:rgba(255,255,255,.35);
  }
  .learning-studio .ribbon-stat { padding:14px 17px; min-width:0; }
  .learning-studio .ribbon-stat + .ribbon-stat { border-left:1px solid var(--line); }
  .learning-studio .ribbon-stat span { display:block; color:var(--ink-soft); font-size:10px; letter-spacing:.08em; }
  .learning-studio .ribbon-stat strong { display:block; margin-top:3px; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .learning-studio .map-body { padding:24px 28px 30px; position:relative; }
  .learning-studio .section-label {
    display:flex; align-items:center; gap:9px; margin:0 0 13px; font:800 11px/1 "Avenir Next","PingFang SC",sans-serif;
    color:var(--forest); letter-spacing:.14em; text-transform:uppercase;
  }
  .learning-studio .section-label:after { content:""; height:1px; flex:1; background:var(--line); }
  .learning-studio .assessment-card {
    padding:20px; border:1px dashed var(--amber); background:var(--amber-soft); border-radius:4px 18px 18px 18px; margin-bottom:22px;
  }
  .learning-studio .assessment-card h3 { margin:0 0 7px; font-family:"Songti SC","STSong",serif; font-size:20px; }
  .learning-studio .question-list { margin:12px 0 0; padding-left:22px; }
  .learning-studio .question-list li { margin:7px 0; }
  .learning-studio .profile-grid { display:grid; grid-template-columns:1.12fr .88fr; gap:12px; margin-bottom:24px; }
  .learning-studio .profile-card {
    padding:17px 18px; border:1px solid var(--line); background:rgba(255,255,255,.52); border-radius:4px 15px 15px 15px;
  }
  .learning-studio .profile-card.level { grid-row:span 2; background:var(--ink); color:#fff8e9; }
  .learning-studio .profile-card h3 { font-family:"Songti SC","STSong",serif; font-size:18px; margin:0 0 8px; }
  .learning-studio .profile-card p { margin:0; font-size:13px; color:inherit; opacity:.82; }
  .learning-studio .profile-level { font-family:"Songti SC","STSong",serif; font-size:36px; margin:7px 0 8px; color:#f3c071; }
  .learning-studio .profile-meta { margin-top:15px; display:flex; gap:8px; flex-wrap:wrap; }
  .learning-studio .profile-meta span { padding:4px 8px; border:1px solid rgba(255,255,255,.2); border-radius:999px; font-size:11px; }
  .learning-studio .chip-cloud { display:flex; flex-wrap:wrap; gap:6px; }
  .learning-studio .knowledge-chip { padding:4px 8px; border-radius:999px; font-size:11px; background:var(--forest-soft); color:var(--forest); }
  .learning-studio .knowledge-chip.gap { background:#f4d9d2; color:#8b3f35; }
  .learning-studio .route-note {
    border-left:4px solid var(--amber); padding:12px 14px; background:rgba(247,229,200,.74); margin-bottom:18px; font-size:13px;
  }
  .learning-studio .route-note strong { display:block; color:#8a511c; margin-bottom:3px; }
  .learning-studio .route-trail { position:relative; margin:0 0 25px; }
  .learning-studio .route-step { display:grid; grid-template-columns:32px 1fr auto; gap:12px; position:relative; padding:0 0 18px; }
  .learning-studio .route-step:not(:last-child):before {
    content:""; position:absolute; left:15px; top:31px; bottom:0; width:1px; background:var(--line);
  }
  .learning-studio .step-marker {
    width:32px; height:32px; border-radius:50%; display:grid; place-items:center; z-index:1;
    border:1px solid var(--line); background:var(--paper); color:var(--ink-soft); font-size:11px; font-weight:800;
  }
  .learning-studio .route-step.active .step-marker { background:var(--amber); color:#fff; border-color:var(--amber); box-shadow:0 0 0 5px rgba(216,131,47,.12); }
  .learning-studio .route-step.completed .step-marker { background:var(--forest); color:#fff; border-color:var(--forest); }
  .learning-studio .step-copy { padding-top:3px; }
  .learning-studio .step-copy strong { display:block; font-family:"Songti SC","STSong",serif; font-size:16px; }
  .learning-studio .step-copy p { margin:3px 0 0; color:var(--ink-soft); font-size:12px; }
  .learning-studio .step-attempts { color:var(--ink-soft); font-size:10px; padding-top:7px; white-space:nowrap; }
  .learning-studio .current-card {
    display:grid; grid-template-columns:1fr auto; gap:16px; border:1px solid rgba(15,92,77,.2);
    background:linear-gradient(135deg,rgba(220,235,227,.84),rgba(255,255,255,.48)); padding:17px 18px; border-radius:4px 18px 18px 18px; margin-bottom:11px;
  }
  .learning-studio .current-card h3 { font-family:"Songti SC","STSong",serif; margin:0 0 4px; font-size:18px; }
  .learning-studio .current-card p { margin:0; color:var(--ink-soft); font-size:12px; }
  .learning-studio .follow-count { align-self:center; color:var(--forest); font-size:11px; font-weight:800; }
  .learning-studio .lesson-sheet {
    overflow:hidden; margin:0 0 25px; border:1px solid rgba(23,43,42,.18); border-radius:4px 19px 19px 19px;
    background:rgba(255,253,247,.8); box-shadow:0 12px 28px rgba(46,54,44,.08);
  }
  .learning-studio .lesson-mast {
    display:flex; align-items:center; justify-content:space-between; gap:14px; padding:12px 20px;
    border-bottom:1px solid var(--line); background:rgba(247,229,200,.48); color:var(--ink-soft); font-size:11px;
  }
  .learning-studio .lesson-mast strong { color:var(--ink); font-size:12px; }
  .learning-studio .lesson-sequence { color:#8a511c; font-weight:800; letter-spacing:.1em; text-transform:uppercase; }
  .learning-studio .lesson-content { padding:24px 26px 18px; color:#253936; font-size:14px; line-height:1.78; }
  .learning-studio .lesson-content > :first-child { margin-top:0; padding-top:0; border-top:0; }
  .learning-studio .lesson-content > :last-child { margin-bottom:0; }
  .learning-studio .lesson-content h1,
  .learning-studio .lesson-content h2,
  .learning-studio .lesson-content h3,
  .learning-studio .lesson-content h4 { font-family:"Songti SC","STSong",Georgia,serif; color:var(--ink); line-height:1.25; }
  .learning-studio .lesson-content h1 { margin:0 0 16px; font-size:25px; }
  .learning-studio .lesson-content h2 { margin:28px 0 10px; padding-top:20px; border-top:1px solid var(--line); font-size:20px; }
  .learning-studio .lesson-content h3 { margin:21px 0 8px; font-size:17px; }
  .learning-studio .lesson-content h4 { margin:18px 0 7px; font-size:15px; }
  .learning-studio .lesson-content p { margin:0 0 13px; }
  .learning-studio .lesson-content ul,
  .learning-studio .lesson-content ol { margin:7px 0 16px; padding-left:24px; }
  .learning-studio .lesson-content li { margin:5px 0; padding-left:3px; }
  .learning-studio .lesson-content blockquote { margin:15px 0; padding:11px 15px; border-left:4px solid var(--amber); background:var(--amber-soft); color:#65451f; }
  .learning-studio .lesson-content blockquote p { margin:0; }
  .learning-studio .lesson-content code,
  .learning-studio .history-copy code { padding:2px 5px; border-radius:4px; background:rgba(23,43,42,.08); font:12px ui-monospace,"SFMono-Regular",Consolas,monospace; }
  .learning-studio .lesson-content pre { margin:14px 0 18px; padding:15px 17px; border-radius:4px 12px 12px 12px; background:#172b2a; color:#eef4eb; overflow:auto; font-size:12px; line-height:1.6; }
  .learning-studio .lesson-content pre code { padding:0; background:transparent; color:inherit; }
  .learning-studio .lesson-content a { color:var(--forest); font-weight:700; text-decoration:underline; text-underline-offset:3px; }
  .learning-studio .lesson-answer {
    display:flex; align-items:center; justify-content:space-between; gap:14px; padding:13px 20px;
    border-top:1px solid var(--line); background:rgba(220,235,227,.5); color:var(--ink-soft); font-size:12px;
  }
  .learning-studio .lesson-answer code { white-space:nowrap; color:var(--forest); }
  .learning-studio .history-stack { display:grid; gap:9px; }
  .learning-studio .history-note { border:1px solid var(--line); background:rgba(255,255,255,.5); padding:13px 15px; border-radius:4px 13px 13px 13px; }
  .learning-studio .history-head { display:flex; justify-content:space-between; gap:10px; font-size:12px; }
  .learning-studio .history-note p { color:var(--ink-soft); font-size:12px; margin:7px 0 0; white-space:pre-wrap; }
  .learning-studio .history-copy { margin-top:8px; color:var(--ink-soft); font-size:12px; line-height:1.62; }
  .learning-studio .history-copy h1,
  .learning-studio .history-copy h2,
  .learning-studio .history-copy h3,
  .learning-studio .history-copy h4 { margin:11px 0 5px; color:var(--ink); font-family:"Songti SC","STSong",serif; font-size:14px; }
  .learning-studio .history-copy p { margin:5px 0 0; white-space:normal; }
  .learning-studio .history-copy ul,
  .learning-studio .history-copy ol { margin:6px 0 0; padding-left:20px; }
  .learning-studio .history-copy blockquote { margin:7px 0; padding-left:10px; border-left:3px solid var(--amber); }
  .learning-studio .history-copy pre { margin:7px 0; padding:10px; font-size:11px; }
  .learning-studio .material-strip { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:22px; }
  .learning-studio .material-card { padding:8px 10px; border:1px solid var(--line); background:rgba(255,255,255,.48); border-radius:3px 11px 11px 11px; font-size:11px; }
  .learning-studio .online-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin-bottom:22px; }
  .learning-studio .online-card {
    display:block; padding:15px 16px; border:1px solid rgba(15,92,77,.19);
    background:linear-gradient(145deg,rgba(220,235,227,.72),rgba(255,255,255,.5));
    border-radius:4px 16px 16px 16px; color:var(--ink); transition:transform .18s ease,box-shadow .18s ease;
  }
  .learning-studio .online-card:hover { transform:translateY(-2px); text-decoration:none; box-shadow:0 9px 22px rgba(15,92,77,.1); }
  .learning-studio .online-meta { display:flex; justify-content:space-between; gap:8px; color:var(--forest); font-size:9px; font-weight:800; letter-spacing:.08em; text-transform:uppercase; }
  .learning-studio .online-card h4 { margin:8px 0 5px; font-family:"Songti SC","STSong",serif; font-size:16px; }
  .learning-studio .online-card p { margin:0; color:var(--ink-soft); font-size:11px; line-height:1.55; }
  .learning-studio .research-query { color:var(--ink-soft); font-size:11px; margin:-5px 0 12px; }
  .learning-studio details.plan-settings { margin-top:22px; border-top:1px solid var(--line); padding-top:16px; }
  .learning-studio details.plan-settings summary { cursor:pointer; color:var(--ink-soft); font-size:12px; font-weight:800; }
  .learning-studio .settings-sheet { margin-top:14px; padding:16px; border:1px solid var(--line); background:rgba(255,255,255,.45); border-radius:4px 14px 14px 14px; }
  .learning-studio .settings-facts { display:grid; grid-template-columns:repeat(3,1fr); gap:9px; margin-bottom:13px; color:var(--ink-soft); font-size:11px; }
  .learning-studio .empty-map { border:1px dashed var(--line); background:var(--paper); padding:34px; border-radius:4px 20px 20px 20px; text-align:center; }
  @media (max-width:850px) {
    .learning-studio .learning-layout { grid-template-columns:1fr; }
    .learning-studio .plan-index { position:static; display:flex; overflow:auto; gap:8px; padding-bottom:4px; }
    .learning-studio .plan-tab { min-width:190px; margin:0; }
  }
  @media (max-width:620px) {
    .learning-studio .map-hero { grid-template-columns:1fr; padding:22px 19px 18px; }
    .learning-studio .progress-dial { width:92px; height:92px; }
    .learning-studio .map-ribbon { grid-template-columns:1fr 1fr; }
    .learning-studio .ribbon-stat:nth-child(3) { border-left:0; border-top:1px solid var(--line); }
    .learning-studio .ribbon-stat:nth-child(4) { border-top:1px solid var(--line); }
    .learning-studio .map-body { padding:20px 18px 24px; }
    .learning-studio .profile-grid { grid-template-columns:1fr; }
    .learning-studio .online-grid { grid-template-columns:1fr; }
    .learning-studio .profile-card.level { grid-row:auto; }
    .learning-studio .settings-facts { grid-template-columns:1fr; }
    .learning-studio .lesson-content { padding:20px 18px 16px; }
    .learning-studio .lesson-mast,
    .learning-studio .lesson-answer { align-items:flex-start; flex-direction:column; padding-left:18px; padding-right:18px; }
    .learning-studio .lesson-answer code { white-space:normal; }
  }
`;

function learnerLevelLabel(plan: LearningPlan): string {
  const level = plan.profile?.level;
  if (level === "advanced") return "进阶";
  if (level === "intermediate") return "中阶";
  if (level === "beginner") return "入门";
  return plan.profile?.status === "assessing" ? "待诊断" : "待观察";
}

function learnerPaceLabel(plan: LearningPlan): string {
  if (plan.profile?.pace === "intensive") return "强化推进";
  if (plan.profile?.pace === "gentle") return "轻量积累";
  return "稳步学习";
}

function learningStepLabel(status: LearningPlan["route"][number]["status"]): string {
  if (status === "active") return "当前";
  if (status === "completed") return "✓";
  if (status === "skipped") return "—";
  return "·";
}

function learningResourceKindLabel(
  kind: NonNullable<LearningPlan["onlineResources"]>[number]["kind"],
): string {
  if (kind === "documentation") return "官方文档";
  if (kind === "course") return "课程";
  if (kind === "paper") return "论文";
  if (kind === "video") return "视频";
  if (kind === "reference") return "参考资料";
  return "文章";
}

function verifiedLearningRecord(session: LearningSession): string {
  const feedback = session.feedback?.trim() ?? "";
  const marker = "## 已验证学习记录";
  const marked = feedback.includes(marker) ? feedback.split(marker).at(-1)?.trim() : undefined;
  if (marked) return marked.slice(0, 600);
  const summary = feedback.match(/## 今日总结\s+([\s\S]*?)(?=\n## |$)/u)?.[1]?.trim();
  return (summary || "已达到本课目标，后续课程可在此基础上继续。").slice(0, 600);
}

function learningFeedback(feedback: string): string {
  const marker = "## 已验证学习记录";
  const markerIndex = feedback.indexOf(marker);
  return (markerIndex >= 0 ? feedback.slice(0, markerIndex) : feedback).trim().slice(0, 2_400);
}

export function learningView(
  plans: LearningPlan[],
  selected: LearningPlan | null,
  sources: Record<string, LearningSource>,
  sessions: LearningSession[] = [],
  flashMsg?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const listItems = plans.map((plan) => {
    const progress = learningProgress(plan);
    const planSource = sources[plan.id];
    const sourceTitle = plan.mode === "topic"
      ? `${planSource?.materials.length ?? 0} 份材料`
      : planSource?.title ?? "来源已不可用";
    return html`<a class="plan-tab ${selected?.id === plan.id ? "active" : ""}" href="/learning/${encodeURIComponent(plan.id)}">
      <strong>${plan.name}</strong>
      <small>${plan.mode === "topic" ? learnerLevelLabel(plan) : "材料阅读"} · ${sourceTitle}<br />${LEARNING_STATUS_LABELS[plan.status]} · ${progress}% · ${plan.hour}:00</small>
    </a>`;
  });
  const source = selected ? sources[selected.id] : undefined;
  const currentSession = selected?.currentSessionId
    ? sessions.find((session) => session.id === selected.currentSessionId)
    : undefined;
  const sessionHistory = sessions.filter(
    (session) => session.status === "completed" || session.status === "skipped",
  ).slice().reverse();
  const verifiedHistory = sessionHistory.filter((session) => session.mastery === "ready");

  const detail = selected
    ? html`<article class="learning-map">
        ${flash(flashMsg)}
        <header class="map-hero">
          <div>
            <div class="map-eyebrow">
              <span class="map-pill live">${LEARNING_STATUS_LABELS[selected.status]}</span>
              <span class="map-pill">${selected.mode === "topic" ? "自适应主题学习" : "材料带读"}</span>
              ${selected.mode === "topic" ? html`<span class="map-pill">路线 v${selected.routeVersion ?? 1}</span>` : ""}
            </div>
            <h2 class="map-name">${selected.name}</h2>
            <p class="map-topic">${selected.mode === "topic"
              ? selected.topic
              : `沿着「${source?.title ?? "来源已不可用"}」逐段阅读、思考和反馈。`}</p>
          </div>
          <div class="progress-dial" style="--progress:${learningProgress(selected)}">
            <div class="progress-value">${learningProgress(selected)}%<small>LEARNING</small></div>
          </div>
        </header>
        <div class="map-ribbon">
          <div class="ribbon-stat"><span>当前判断</span><strong>${selected.mode === "topic" ? learnerLevelLabel(selected) : "原文驱动"}</strong></div>
          <div class="ribbon-stat"><span>每日节奏</span><strong>${selected.mode === "topic" ? `${selected.profile?.dailyMinutes ?? 25} 分钟` : `${selected.dailyCharacters} 字`}</strong></div>
          <div class="ribbon-stat"><span>推送时间</span><strong>每天 ${selected.hour}:00</strong></div>
          <div class="ribbon-stat"><span>当前课程</span><strong>${currentSession ? LEARNING_SESSION_LABELS[currentSession.status] : "等待下一课"}</strong></div>
        </div>
        <div class="map-body">
          ${selected.mode === "topic" && selected.profile?.status === "assessing"
            ? html`<section class="assessment-card">
                <div class="studio-kicker">Before the route</div>
                <h3>先画出你的知识地形</h3>
                <p>当前路线只是草图。完成这些问题后，Agent 会根据你的经验、目标和时间重新设计路径。</p>
                <ol class="question-list">
                  ${(selected.assessmentQuestions ?? []).map((question) => html`<li>${question}</li>`)}
                </ol>
                <p><code>学习回答：1. … 2. … 3. …</code></p>
              </section>`
            : ""}
          ${selected.mode === "topic" && selected.profile?.status === "active"
            ? html`<section>
                <h3 class="section-label">学习者画像</h3>
                <div class="profile-grid">
                  <div class="profile-card level">
                    <div class="studio-kicker">Current reading</div>
                    <div class="profile-level">${learnerLevelLabel(selected)}</div>
                    <h3>当前判断</h3>
                    <p>${selected.profile.levelRationale}</p>
                    <div class="profile-meta">
                      <span>${learnerPaceLabel(selected)}</span>
                      <span>${selected.profile.dailyMinutes} 分钟 / 天</span>
                      <span>画像 v${selected.profile.revision}</span>
                    </div>
                  </div>
                  <div class="profile-card">
                    <h3>知识优势</h3>
                    <div class="chip-cloud">${selected.profile.strengths.length > 0
                      ? selected.profile.strengths.map((item) => html`<span class="knowledge-chip">${item}</span>`)
                      : html`<span class="muted">继续从回答中寻找证据</span>`}</div>
                  </div>
                  <div class="profile-card">
                    <h3>待补齐</h3>
                    <div class="chip-cloud">${selected.profile.gaps.length > 0
                      ? selected.profile.gaps.map((item) => html`<span class="knowledge-chip gap">${item}</span>`)
                      : html`<span class="muted">暂未发现关键缺口</span>`}</div>
                  </div>
                  <div class="profile-card">
                    <h3>学习使命与成功标准</h3>
                    <p>${selected.profile.goals.join("；") || "使命与成功标准继续澄清中"}</p>
                    <div class="chip-cloud" style="margin-top:9px">${selected.profile.preferences.map((item) =>
                      html`<span class="knowledge-chip">${item}</span>`
                    )}</div>
                  </div>
                  <div class="profile-card">
                    <h3>最近证据</h3>
                    <p>${selected.profile.evidence.slice(-3).join("；") || "等待第一份学习回答"}</p>
                  </div>
                </div>
              </section>`
            : ""}
          ${currentSession
            ? html`<section>
                <h3 class="section-label">现在停在哪里</h3>
                <div class="current-card">
                  <div>
                    <h3>${currentSession.sectionTitle}</h3>
                    <p>${LEARNING_SESSION_LABELS[currentSession.status]}${selected.adaptiveFocus ? ` · 下一课重点：${selected.adaptiveFocus}` : ""}</p>
                  </div>
                  <div class="follow-count">${currentSession.followUpCount
                    ? `已友好跟进 ${currentSession.followUpCount} 次`
                    : "可选反馈 · 不阻塞明天课程"}</div>
                </div>
                <article class="lesson-sheet">
                  <header class="lesson-mast">
                    <span class="lesson-sequence">Lesson ${currentSession.sequence}</span>
                    <strong>第 ${currentSession.sequence} 课 · ${currentSession.sectionTitle}</strong>
                  </header>
                  <div class="lesson-content">${learningMarkdownHtml(currentSession.guide)}</div>
                  <footer class="lesson-answer">
                    <span>${currentSession.status === "awaiting_reply"
                      ? "读完可回到本课投递的飞书聊天回复；不回答也会按时继续下一课。"
                      : "课程将在计划时间投递到飞书；你也可以先在这里预览。"}</span>
                    <code>学习回答：[${selected.name}] 你的回答</code>
                    <span>想改变下一课时，另起一行写“下一课要求：你的要求”。</span>
                  </footer>
                </article>
              </section>`
            : selected.adaptiveFocus
              ? html`<div class="route-note"><strong>下一课重点：${selected.adaptiveFocus}</strong>课程会围绕这个缺口继续设计。</div>`
              : ""}
          ${selected.mode === "topic"
            ? html`<section>
                <h3 class="section-label">个性化学习路线</h3>
                ${selected.lastRouteAdjustment
                  ? html`<div class="route-note"><strong>路线已迭代 v${selected.routeVersion ?? 1}</strong>${selected.lastRouteAdjustment}</div>`
                  : ""}
                <div class="route-trail">
                  ${selected.route.map((step, index) => html`<div class="route-step ${step.status}">
                    <div class="step-marker">${learningStepLabel(step.status)}</div>
                    <div class="step-copy"><strong>${index + 1}. ${step.title}</strong><p>${step.objective}</p></div>
                    <div class="step-attempts">${step.attempts > 0 ? `学习 ${step.attempts} 次` : "未开始"}</div>
                  </div>`)}
                </div>
              </section>`
            : ""}
          ${selected.mode === "topic"
            ? html`<section>
                <h3 class="section-label">学习材料</h3>
                <div class="material-strip">${source && source.materials.length > 0
                  ? source.materials.map((material) => html`<div class="material-card">
                      <strong>${material.title}</strong><br />${fmtTime(material.createdAt)}
                    </div>`)
                  : html`<div class="material-card">暂无用户材料 · 扩展知识会标注为模型一般知识</div>`}</div>
              </section>`
            : ""}
          ${selected.mode === "topic"
            ? html`<section>
                <h3 class="section-label">联网推荐资料</h3>
                ${selected.resourceResearchQuery
                  ? html`<p class="research-query">路线 v${selected.resourceResearchVersion} · 检索方向：${selected.resourceResearchQuery}</p>`
                  : ""}
                ${(selected.onlineResources?.length ?? 0) > 0
                  ? html`<div class="online-grid">${selected.onlineResources!.map((resource) =>
                      html`<a
                        class="online-card"
                        href="${resource.url}"
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        <div class="online-meta"><span>${resource.publisher}</span><span>${learningResourceKindLabel(resource.kind)}</span></div>
                        <h4>${resource.title}</h4>
                        <p>${resource.relevance}</p>
                      </a>`
                    )}</div>`
                  : html`<div class="material-card">下一课前会按当前知识缺口自动联网检索；失败时会诚实降级，不会伪造链接。</div>`}
              </section>`
            : ""}
          <section>
            <h3 class="section-label">已验证学习记录</h3>
            ${verifiedHistory.length > 0
              ? html`<div class="history-stack">${verifiedHistory.slice(0, 6).map((session) => html`<div class="history-note">
                  <div class="history-head">
                    <strong>第 ${session.sequence} 课 · ${session.sectionTitle}</strong>
                    <span>已掌握 · ${fmtTime(session.completedAt ?? session.preparedAt)}</span>
                  </div>
                  <div class="history-copy">${learningMarkdownHtml(verifiedLearningRecord(session))}</div>
                </div>`)}</div>`
              : html`<div class="material-card">尚无已验证记录。只有能被回答证据支持的理解才会进入知识空间；仅仅读过或做过不计为掌握。</div>`}
          </section>
          <section>
            <h3 class="section-label">反馈轨迹</h3>
            ${sessionHistory.length > 0
              ? html`<div class="history-stack">${sessionHistory.slice(0, 6).map((session) => html`<div class="history-note">
                  <div class="history-head">
                    <strong>第 ${session.sequence} 课 · ${session.sectionTitle}</strong>
                    <span>${session.mastery === "ready" ? "已掌握" : session.mastery === "review" ? "需复习" : LEARNING_SESSION_LABELS[session.status]} · ${fmtTime(session.completedAt ?? session.deliveredAt ?? session.preparedAt)}</span>
                  </div>
                  ${session.learnerReply ? html`<p><strong>学习回答：</strong>${session.learnerReply}</p>` : ""}
                  ${session.feedback
                    ? html`<div class="history-copy">${learningMarkdownHtml(learningFeedback(session.feedback))}</div>`
                    : ""}
                  ${session.routeAdjustment ? html`<p><strong>路线变化：</strong>${session.routeAdjustment}</p>` : ""}
                  ${session.nextLessonRequest
                    ? html`<p><strong>下一课要求：</strong>${session.nextLessonRequest}</p>`
                    : ""}
                </div>`)}</div>`
              : html`<div class="material-card">还没有课程记录。回答会形成反馈；只有明确填写“下一课要求”才会调整后续课程。</div>`}
          </section>
          <details class="plan-settings">
            <summary>计划设置与管理信息</summary>
            <div class="settings-sheet">
              <div class="settings-facts">
                <span>来源：${source?.title ?? "来源已不可用"}</span>
                <span>空间：${selected.space}</span>
                <span>创建者：${selected.creatorId}</span>
                <span>投递聊天：${selected.chatId}</span>
                <span>类型：${selected.mode === "topic" ? "主题学习" : "材料阅读"}</span>
                <span>状态：${LEARNING_STATUS_LABELS[selected.status]}</span>
              </div>
              <form method="post" action="/learning/${encodeURIComponent(selected.id)}" id="learning-settings" class="grid2">
                <div class="field">
                  <label for="learning-hour">每天几点 <span class="hint">北京时间，0–23</span></label>
                  <input id="learning-hour" type="number" min="0" max="23" name="hour" value="${selected.hour}" required />
                </div>
                ${selected.mode === "reading"
                  ? html`<div class="field">
                      <label for="learning-characters">每课字数 <span class="hint">500–8000 字</span></label>
                      <input id="learning-characters" type="number" min="500" max="8000" name="dailyCharacters" value="${selected.dailyCharacters}" required />
                    </div>`
                  : ""}
              </form>
              <div class="actions">
                <button type="submit" form="learning-settings">保存设置</button>
                ${selected.status !== "completed" ? html`<form method="post" action="/learning/${encodeURIComponent(selected.id)}/${selected.status === "active" ? "pause" : "resume"}">
                  <button type="submit" class="secondary">${selected.status === "active" ? "暂停" : "恢复"}</button>
                </form>` : ""}
                <form method="post" action="/learning/${encodeURIComponent(selected.id)}/delete" onsubmit="return confirm('删除该学习计划？')">
                  <button type="submit" class="danger">删除</button>
                </form>
              </div>
            </div>
          </details>
        </div>
      </article>`
    : html`<div class="empty-map">
        ${flash(flashMsg)}
        <div class="studio-kicker">Start a trail</div>
        <h2>在飞书里创建学习计划</h2>
        <p>发送 <code>/learn topic &lt;主题&gt;</code> 创建带入学诊断的个性化路线；也可回复附件或飞书文档，发送 <code>/learn new &lt;名称&gt;</code> 创建材料阅读计划。</p>
      </div>`;

  return html`<style>${raw(LEARNING_STUDIO_STYLE)}</style>
    <div class="learning-studio">
      <div class="studio-kicker">Adaptive learning atlas</div>
      <h1 class="studio-title">学习地图</h1>
      <p class="studio-subtitle">从诊断开始，用每一次回答更新知识画像、学习节奏和后续路线。这里展示的不是静态课程表，而是一张持续生长的地图。</p>
      ${plans.length > 0
        ? html`<div class="learning-layout"><aside class="plan-index">${listItems}</aside>${detail}</div>`
        : html`${flash(flashMsg)}<div class="empty-map">在飞书中发送 /learn topic &lt;主题&gt;，或回复一份材料后发送 /learn new &lt;名称&gt; 创建计划。</div>`}
    </div>`;
}

// ---- Integrations (mew: Lark bot + Lark groups) ----------------------------
function feishuProvisioningControl(
  setup: LarkSetupStatus,
  provisioning: LarkProvisioningSession,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const url = safeLarkVerificationUrl(provisioning.verificationUrl);
  const active = isFeishuProvisioningActive(provisioning.state);
  if (active) {
    return html`<div class="integration-actions">
      <span class="muted">${provisioning.state === "verifying" ? "正在验证机器人和授权…" : provisioning.message}</span>
      ${url ? html`<a class="btn" href="${url}" target="_blank" rel="noreferrer">打开飞书并确认</a>` : ""}
      ${feishuProvisioningPollScript()}
    </div>`;
  }
  const label = setup.state === "ready" && setup.verified ? "创建并切换机器人" : "一键创建并连接";
  return html`<form method="post" action="/setup/feishu/automatic" class="integration-actions">
    ${isFeishuProvisioningFailure(provisioning.state)
      ? html`<span class="muted">${provisioning.message}</span>`
      : ""}
    <input type="hidden" name="brand" value="feishu" />
    <input type="hidden" name="returnTo" value="/integrations" />
    <button type="submit">${label}</button>
  </form>`;
}

function feishuUserAuthorizationHelp(setup: LarkSetupStatus): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (!setup.appId) return html``;
  return html`<details class="integration-detail" open>
    <summary>文档与周报的用户授权</summary>
    <p class="muted">用户授权与机器人连接分别验证。读取个人文档或运行周报前，在运行 HomeAgent 的电脑上为当前应用授权：</p>
    <pre><code>${`lark-cli --profile ${setup.appId} auth login --domain docs --domain wiki --domain sheets`}</code></pre>
    <p class="muted">显示登录成功后，再运行任务。HomeAgent 固定使用上方应用，其他工具切换默认应用不会改变此绑定。</p>
  </details>`;
}

function externalSharingControl(
  sharing: FeishuExternalSharingStatus,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (sharing.state === "verified") {
    return html`<div class="integration-actions"><span class="badge ok">对外共享已验证</span><span class="muted">${sharing.verifiedGroupName ?? sharing.verifiedChatId ?? "外部群消息已收到"}</span></div>`;
  }
  if (sharing.state === "awaiting_external_message") {
    return html`<div class="integration-actions"><span class="badge degraded">等待外部群消息</span>${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用</a>` : ""}<a class="btn secondary" href="/integrations">重新检查</a></div>`;
  }
  if (sharing.state === "skipped") {
    return html`<div class="integration-actions"><span class="muted">当前仅供企业内部使用</span>
      ${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用</a>` : ""}
      <form method="post" action="/setup/feishu/external-sharing/start">
        <input type="hidden" name="returnTo" value="/integrations" />
        <button type="submit" class="secondary">我已提交，开始验证</button>
      </form>
    </div>`;
  }
  return html`<div class="integration-actions">
    ${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开当前飞书应用</a>` : ""}
    <form method="post" action="/setup/feishu/external-sharing/start">
      <input type="hidden" name="returnTo" value="/integrations" />
      <button type="submit">开始对外共享验证</button>
    </form>
  </div>`;
}

function feishuAvatarControl(
  available: boolean,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="integration-row">
    <div>
      <strong>HomeAgent 品牌头像</strong>
      <div class="muted">下载后请在飞书开放平台手动上传；HomeAgent 不会自动修改当前飞书应用。</div>
    </div>
    ${available
      ? html`<a class="btn secondary"
          href="/brand/homeagent-feishu-avatar.png"
          download="HomeAgent-Feishu-Avatar.png">下载头像 PNG</a>`
      : html`<span class="muted">本地头像资源不可用，请检查安装资源。</span>`}
  </div>`;
}

export function feishuGroupConnectView(input: {
  candidates: LarkChatSummary[];
  botName: string;
  flashMsg?: string;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="integration-shell">
    <div class="integration-page-head">
      <div>
        <h1>请求群管理员确认</h1>
        <p class="subtitle">选择 ${input.botName} 已加入的飞书群，机器人会在群里发出确认提示。群主或管理员确认前不会读取或记录群消息。</p>
      </div>
      <a class="btn secondary" href="/integrations">返回飞书连接</a>
    </div>
    ${flash(input.flashMsg)}
    ${input.candidates.length > 0
      ? html`<form method="post" action="/integrations/groups/connect" class="card stack integration-connect-card">
          <div class="field">
            <label for="connect-feishu-group">飞书群</label>
            <select id="connect-feishu-group" name="chatId" required>
              ${input.candidates.map((chat) =>
                html`<option value="${chat.chatId}">${chat.name || chat.chatId}${chat.external ? " · 外部群" : ""}</option>`
              )}
            </select>
            <div class="hint">发送前会再次确认机器人仍在群内。</div>
          </div>
          <div class="callout">
            <strong>群内确认后才启用</strong>
            <div class="hint">请群主或管理员在群里发送 <strong>@${input.botName} 启用群聊</strong>。启用后，机器人默认只在被 @ 时回复，并使用话题回复。可以在「飞书连接」里调整。</div>
          </div>
          <div class="actions">
            <button type="submit">发送确认提示</button>
            <a class="btn secondary" href="/integrations">取消</a>
          </div>
        </form>`
      : html`<div class="empty">
          <strong>没有需要发起确认的群</strong>
          <p>请先把 ${input.botName} 加入飞书群。待确认和已启用的群不会重复出现。</p>
        </div>`}
  </div>`;
}

export interface IntegrationsViewInput {
  botName: string;
  botOpenId: string;
  setup: LarkSetupStatus;
  provisioning: LarkProvisioningSession;
  restartRequired: boolean;
  runtime?: FeishuRuntimeStatus;
  externalSharing: FeishuExternalSharingStatus;
  groups: SpaceMeta[];
  agents: Agent[];
  brandAvatarAvailable: boolean;
  integration?: FeishuIntegrationSnapshot;
  flashMsg?: string;
}

export function integrationsView(
  input: IntegrationsViewInput,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (input.integration) {
    return integrationsControlCenterView(input, input.integration);
  }
  const {
    botName,
    botOpenId,
    setup,
    provisioning,
    restartRequired,
    runtime,
    externalSharing,
    groups,
    agents,
    flashMsg,
  } = input;
  const teamAgents = agents.filter((agent) => agent.visibility === "Team");
  const shownBotName = setup.botName ?? botName;
  const shownBotOpenId = setup.botOpenId ?? botOpenId;
  const agentName = (id?: string) => teamAgents.find((a) => a.id === id)?.name;
  const runtimeFailed = runtime?.consumers.some((consumer) => consumer.state === "failed") ?? false;
  const runtimeBadge = restartRequired
    ? html`<span class="badge degraded">需要重启</span>`
    : runtimeFailed
      ? html`<span class="badge down">消息监听异常</span>`
      : runtime?.ready
        ? html`<span class="badge ok">消息监听已就绪</span>`
        : html`<span class="badge degraded">等待连接</span>`;
  const runtimeRecovery = restartRequired
    ? html`<a class="btn secondary" href="/health">前往运行状态重启</a>`
    : runtimeFailed
      ? html`<a class="btn secondary" href="/health">前往运行状态恢复</a>`
      : "";

  const groupCards = groups.length
    ? groups.map((g) => {
        const enc = encodeURIComponent(g.id);
        const assigned = agentName(g.agentId) ?? "默认";
        const replyMode = (g.replyInThread ?? true) ? "Topic reply" : "普通回复";
        const legacyRespondAll = g.participationLevel === undefined && g.mentionsOnly === false;
        const participationLevel = legacyRespondAll
          ? "active"
          : resolveGroupParticipationLevel(g);
        const participationMode = legacyRespondAll
          ? "响应全部（旧配置）"
          : `活跃度：${GROUP_PARTICIPATION_LABELS[participationLevel]}`;
        const agentOpts = [
          html`<option value="" ${!g.agentId ? "selected" : ""}>默认（全局）</option>`,
          ...teamAgents.map(
            (a) => html`<option value="${a.id}" ${a.id === g.agentId ? "selected" : ""}>${a.name}</option>`,
          ),
        ];
        return html`<div class="card">
          <div class="row">
            <div>
              <div style="font-weight:600">${spaceLabel(g)}</div>
              <div class="muted">${assigned} · ${replyMode} · ${participationMode}</div>
              <div class="muted">Bot ${g.chatId ?? g.id}</div>
            </div>
          </div>
          <form method="post" action="/integrations/groups/${enc}" class="stack" style="margin-top:12px">
            <div class="grid2">
              <div class="field">
                <label>群名称</label>
                <input type="text" name="name" value="${g.name ?? ""}" placeholder="${g.id}" />
              </div>
              <div class="field">
                <label>指定 Agent</label>
                <select name="agentId">${agentOpts}</select>
              </div>
            </div>
            <div class="toggle-row">
              <div><strong>Topic reply</strong><div class="hint">在话题/分组内回复（飞书 thread）</div></div>
              <label class="switch"><input type="checkbox" name="replyInThread" ${(g.replyInThread ?? true) ? "checked" : ""} /><span class="slider"></span></label>
            </div>
            <div class="field">
              <label>机器人活跃度</label>
              <select name="participationLevel">
                <option value="reserved" ${participationLevel === "reserved" ? "selected" : ""}>稳重 — 只参与明确提问和高价值请求</option>
                <option value="balanced" ${participationLevel === "balanced" ? "selected" : ""}>均衡 — 也参与求建议、问题讨论和重要补充</option>
                <option value="active" ${participationLevel === "active" ? "selected" : ""}>积极 — 更愿意补充观点、提示风险和追问</option>
              </select>
              <div class="hint">活跃度越高，机器人越可能回答未 @ 的群消息；明确 @ 其他成员时仍不插话。敏感权限已在创建时申请，若企业尚未批准，则只能收到 @ 消息。</div>
            </div>
            <div class="actions">
              <button type="submit">保存群设置</button>
              <button type="submit" class="secondary" formaction="/integrations/groups/${enc}/test">发送测试消息</button>
            </div>
          </form>
        </div>`;
      })
    : [html`<div class="empty">还没有群空间。把机器人加入飞书群即可出现在这里。</div>`];

  return html`<h1>飞书连接</h1>
    <p class="subtitle">创建机器人、确认群聊，并管理每个已启用群的回答方式。</p>
    ${flash(flashMsg)}

    <section class="card integration-card">
      <div class="integration-row">
        <div>
          <strong>飞书机器人</strong>
          <div class="muted">接收群消息、发送回答，并建立群知识空间。</div>
        </div>
        ${setup.state === "ready" && setup.verified
          ? html`<div class="connection-pill"><span><span class="dot"></span>${shownBotName || "已连接机器人"}</span><span class="muted">${restartRequired ? "待启用" : "当前"}</span></div>`
          : feishuProvisioningControl(setup, provisioning)}
      </div>
      ${setup.state === "ready" && setup.verified ? html`<div class="integration-row">
        <div>
          <strong>${shownBotName || "已连接机器人"}</strong>
          <div class="muted">${setup.appId ?? ""}${shownBotOpenId ? ` · ${shownBotOpenId}` : ""}</div>
        </div>
        ${feishuProvisioningControl(setup, provisioning)}
      </div>` : ""}
      <div class="integration-row">
        <div>
          <strong>飞书群聊</strong>
          <div class="muted">机器人加入群后等待群主或管理员确认，确认后才建立工作空间。</div>
        </div>
        <div class="integration-actions">${runtimeBadge}${runtimeRecovery}</div>
      </div>
      ${setup.state === "ready" && setup.verified && setup.brand !== "lark" ? html`<div class="integration-row">
        <div>
          <strong>对外共享</strong>
          <div class="muted">允许机器人加入外部群，并接受外部用户私聊。</div>
        </div>
        ${externalSharingControl(externalSharing)}
      </div>` : ""}
      ${feishuAvatarControl(input.brandAvatarAvailable)}
      <div class="integration-detail">
        <div class="muted">首次确认会申请完整权限：消息收发、群消息读取、附件、表情、群信息和两条事件订阅。企业管理员可能需要在这次确认中批准敏感权限；上述权限无需事后进入开放平台补配置。手动连接已有应用时仍需自行确认权限。对外共享由飞书限制在版本发布流程中：创建版本时开启“允许机器人被添加到外部群中使用”和“允许外部用户与机器人单聊”，再提交发布并完成管理员审批。</div>
      </div>
      ${feishuUserAuthorizationHelp(setup)}
    </section>

    <h2>已连接群聊</h2>
    ${groupCards}

    <details class="card">
      <summary style="cursor:pointer;font-weight:600">更多设置</summary>
      <div class="muted" style="margin:10px 0 6px">手动连接已有应用，或重新验证当前 lark-cli 配置。</div>
      <div class="muted" style="margin:0 0 14px">若一键创建未完成，请回到上方重试；只有手动应用缺少配置时，才需要在对应开发者后台补齐权限和事件订阅。</div>
      <form method="post" action="/integrations/bot/setup" class="stack">
        <div class="field">
          <label>应用平台</label>
          <select name="brand"><option value="feishu">飞书</option><option value="lark"${setup.brand === "lark" ? " selected" : ""}>Lark</option></select>
        </div>
        <div class="grid2">
          <div class="field">
            <label>App ID</label>
            <input type="text" name="appId" placeholder="cli_..." required autocomplete="off" />
          </div>
          <div class="field">
            <label>App Secret</label>
            <input type="password" name="appSecret" required autocomplete="new-password" />
          </div>
        </div>
        <div class="actions"><button type="submit" class="secondary">手动连接已有应用</button><button type="submit" class="secondary" formnovalidate formaction="/integrations/bot/verify">只验证现有配置</button></div>
      </form>
    </details>`;
}

function integrationsControlCenterView(
  input: IntegrationsViewInput,
  snapshot: FeishuIntegrationSnapshot,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const progress = deriveFeishuConnectionProgress({
    bot: snapshot.bot,
    activeIdentity: snapshot.activeIdentity,
    runtime: snapshot.runtime,
    capability: snapshot.capability,
    groups: snapshot.groups.map((group) => ({
      ...group.binding,
      state: group.state,
    })),
  });
  const nextSpace = progress.nextAction.spaceId;
  const nextGroup = nextSpace
    ? snapshot.groups.find((group) => group.binding.spaceId === nextSpace)
    : undefined;
  const nextGroupLabel = nextGroup?.space?.name
    || nextGroup?.chat?.name
    || nextGroup?.binding.chatId
    || nextSpace;
  const nextTitle = progress.nextAction.kind === "test_group"
    ? `测试「${nextGroupLabel}」`
    : progress.nextAction.kind === "connect_bot"
      ? "连接飞书 Bot"
      : progress.nextAction.kind === "verify_bot"
        ? "验证飞书 Bot"
        : progress.nextAction.kind === "recover_runtime"
          ? "恢复飞书消息监听"
          : progress.nextAction.kind === "restart_runtime"
            ? "重启并加载新 Bot"
            : progress.nextAction.kind === "wait_for_confirmation"
              ? `等待「${nextGroupLabel}」管理员确认`
              : progress.nextAction.kind === "reconnect_group"
                ? `重新连接「${nextGroupLabel}」`
                : progress.nextAction.kind === "connect_group"
                  ? "连接一个群聊"
                  : progress.nextAction.kind === "none"
                    ? "飞书连接已完成"
                    : "检查飞书连接";
  const nextDescription = progress.nextAction.kind === "test_group"
    ? "管理员已确认启用。发送一条测试消息，成功后该群即完成连接。"
    : progress.nextAction.kind === "connect_bot"
      ? "先创建或连接 Bot，群聊闭环才可以开始。"
      : progress.nextAction.kind === "verify_bot"
        ? "重新验证当前应用身份和权限后再继续群聊连接。"
        : progress.nextAction.kind === "recover_runtime"
          ? "历史连接结果仍然保留；先恢复当前消息消费者。"
          : progress.nextAction.kind === "restart_runtime"
            ? "当前运行中的消费者仍在使用旧身份，重启后再继续。"
            : progress.nextAction.kind === "wait_for_confirmation"
              ? "确认完成后会进入待测试状态，不会自动发送测试消息。"
              : progress.nextAction.kind === "reconnect_group"
                ? "Bot 身份已变化，需要由群管理员重新确认后再测试。"
                : progress.nextAction.kind === "connect_group"
                  ? "选择 Bot 已加入的群，由群管理员确认后再完成测试。"
                  : "当前群聊已经过成功测试；后续运行异常不会抹除这份完成记录。";
  const actionVisible = (
    kind: FeishuConnectionProgress["nextAction"]["kind"],
  ) => progress.nextAction.kind === kind;
  const progressCard = html`<section
    class="card integration-progress"
    data-feishu-progress-root
    data-feishu-next-action="${progress.nextAction.kind}"
    data-next-space="${nextSpace ?? ""}"
    data-feishu-revision="${progress.revision}"
    data-poll-after="${progress.pollAfterMs ?? ""}"
  >
    <div>
      <div class="eyebrow">当前下一步</div>
      <strong data-feishu-title>${nextTitle}</strong>
      <div class="muted" data-feishu-description>${nextDescription}</div>
    </div>
    <div class="integration-actions" data-feishu-actions>
      ${actionVisible("connect_bot")
        ? html`<a class="btn" href="#feishu-bot" data-feishu-action="connect_bot">连接 Bot</a>`
        : html`<a class="btn" href="#feishu-bot" data-feishu-action="connect_bot" hidden>连接 Bot</a>`}
      ${actionVisible("verify_bot")
        ? html`<form method="post" action="/integrations/bot/verify" data-feishu-action="verify_bot"><button type="submit">重新验证</button></form>`
        : html`<form method="post" action="/integrations/bot/verify" data-feishu-action="verify_bot" hidden><button type="submit">重新验证</button></form>`}
      ${actionVisible("restart_runtime")
        ? html`<a class="btn" href="/health" data-feishu-action="restart_runtime">前往重启</a>`
        : html`<a class="btn" href="/health" data-feishu-action="restart_runtime" hidden>前往重启</a>`}
      ${actionVisible("recover_runtime")
        ? html`<a class="btn" href="/health" data-feishu-action="recover_runtime">前往恢复</a>`
        : html`<a class="btn" href="/health" data-feishu-action="recover_runtime" hidden>前往恢复</a>`}
      ${actionVisible("connect_group")
        ? html`<a class="btn" href="/integrations/groups/connect" data-feishu-action="connect_group">选择群聊</a>`
        : html`<a class="btn" href="/integrations/groups/connect" data-feishu-action="connect_group" hidden>选择群聊</a>`}
      <button type="button" data-feishu-action="reconnect_group" data-feishu-scroll-group ${actionVisible("reconnect_group") ? "" : "hidden"}>重新连接</button>
      <button type="button" data-feishu-action="test_group" data-feishu-scroll-group ${actionVisible("test_group") ? "" : "hidden"}>发送测试消息</button>
      <button type="button" class="secondary" data-feishu-action="wait_for_confirmation" data-feishu-scroll-group ${actionVisible("wait_for_confirmation") ? "" : "hidden"}>查看确认状态</button>
      ${actionVisible("none")
        ? html`<span class="badge ok" data-feishu-action="none">已完成</span>`
        : html`<span class="badge ok" data-feishu-action="none" hidden>已完成</span>`}
    </div>
  </section>`;
  const setup = snapshot.bot;
  const runtimeFailed =
    snapshot.runtime?.consumers.some((consumer) => consumer.state === "failed")
    ?? false;
  const runtimeBadge = snapshot.restartRequired
    ? html`<span class="badge degraded" data-feishu-bot-stage>需要重启</span>`
    : runtimeFailed
      ? html`<span class="badge down" data-feishu-bot-stage>消息监听异常</span>`
      : snapshot.runtime?.ready
        ? html`<span class="badge ok" data-feishu-bot-stage>正在运行</span>`
        : html`<span class="badge degraded" data-feishu-bot-stage>未启动</span>`;
  const capabilityBadge = snapshot.capability === "available"
    ? html`<span class="badge ok">完整群消息可用</span>`
    : snapshot.capability === "unavailable"
      ? html`<span class="badge degraded">仅 @ 消息可用</span>`
      : html`<span class="badge degraded">权限状态未知</span>`;
  const runtimeRecovery = snapshot.restartRequired
    ? html`<div class="degraded-note">Bot 配置已变化或刚恢复连接，需要重启服务后消息消费者才会使用当前身份。
        <a class="btn secondary" href="/health">前往运行状态重启</a>
      </div>`
    : runtimeFailed
      ? html`<div class="degraded-note">飞书消息监听异常，请到运行状态查看并恢复消费者。
          <a class="btn secondary" href="/health">前往运行状态恢复</a>
        </div>`
      : "";
  const capabilityRecovery = snapshot.capability === "unavailable"
    ? html`<div class="degraded-note">
        <strong>缺少完整群消息权限</strong>
        <div>当前只能可靠处理 @ Bot 的群消息。请在飞书应用中确认群消息权限和版本发布状态，再重新检查。</div>
        <div class="actions" style="margin-top:10px">
          ${setup.brand !== "lark" && input.externalSharing.consoleUrl
            ? html`<a class="btn secondary" href="${input.externalSharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用并检查权限</a>`
            : ""}
          <form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新检查权限</button></form>
        </div>
      </div>`
    : snapshot.capability === "unknown"
      ? html`<div class="degraded-note">
          <strong>权限检测失败</strong>
          <div>HomeAgent 暂时无法确认完整群消息权限；不会据此开放未 @ 消息的响应方式。</div>
          <div class="actions" style="margin-top:10px">
            <form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新检查权限</button></form>
            <a class="btn secondary" href="/health">前往运行状态</a>
          </div>
        </div>`
      : "";
  const cards = snapshot.groups.length > 0
    ? snapshot.groups.map((group) =>
        integrationGroupCard(
          group,
          snapshot,
          progress.groups.find((item) =>
            item.spaceId === group.binding.spaceId
          )!,
        )
      )
    : [html`<div class="empty integration-empty">
        <strong>还没有发现群聊</strong>
        <p>把 Bot 加入飞书群后，HomeAgent 会登记为待确认，并请群主或管理员在群内启用。</p>
      </div>`];

  return html`<style>${raw(`
    .integration-console { --paper:#fffdf8; --ink:#25231f; --line:#e7e0d4; color:var(--ink); }
    .integration-console .console-head { display:flex; justify-content:space-between; gap:20px; align-items:flex-end; margin-bottom:18px; }
    .integration-console .eyebrow { font:600 11px/1.2 ui-monospace,monospace; letter-spacing:.16em; color:#8a623a; margin-bottom:8px; }
    .integration-console .bot-console { background:var(--paper); border-color:var(--line); box-shadow:0 10px 28px rgba(74,58,35,.05); }
    .integration-console .integration-progress { display:flex; justify-content:space-between; align-items:center; gap:18px; border:2px solid #d5a15f; background:#fff8ed; }
    .integration-console .bot-title { display:flex; align-items:center; gap:12px; }
    .integration-console .bot-mark { width:38px; height:38px; display:grid; place-items:center; border-radius:10px; background:#2f5f52; color:#fff; font-weight:700; }
    .integration-console .console-facts { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
    .integration-console .group-grid { display:grid; gap:12px; }
    .integration-console .group-card { border-color:var(--line); background:#fff; }
    .integration-console .group-head { display:flex; justify-content:space-between; gap:16px; align-items:flex-start; }
    .integration-console .group-summary { display:flex; flex-wrap:wrap; gap:7px; margin-top:7px; color:#756d61; font-size:12px; }
    .integration-console .group-summary span { padding:2px 7px; border:1px solid var(--line); border-radius:999px; background:var(--paper); }
    .integration-console details.policy-details { border-top:1px solid var(--line); margin-top:14px; padding-top:12px; }
    .integration-console details.policy-details summary { cursor:pointer; color:#5f564a; font-weight:600; }
    .integration-console .degraded-note { margin:12px 0 0; padding:9px 11px; background:#fff7df; border:1px solid #ecd9a4; border-radius:8px; color:#75551a; font-size:13px; }
    .integration-console .integration-empty { border:1px dashed var(--line); border-radius:10px; background:var(--paper); }
    @media (max-width:720px) { .integration-console .console-head,.integration-console .group-head { align-items:flex-start; flex-direction:column; } }
  `)}</style>
  <div class="integration-console">
    <div class="console-head">
      <div>
        <div class="eyebrow">FEISHU CONTROL CENTER</div>
        <h1>飞书连接</h1>
        <p class="subtitle">Bot 入群后由群主或管理员确认启用；确认前不读取群消息。</p>
      </div>
      <a class="btn" href="/integrations/groups/connect">请求群确认</a>
    </div>
    ${flash(input.flashMsg)}
    ${progressCard}
    <div class="degraded-note" data-feishu-refresh-warning hidden>
      连接状态暂时无法更新，请手动刷新页面。
    </div>

    <section
      class="card bot-console"
      id="feishu-bot"
      data-feishu-bot
      data-feishu-stage="${progress.bot.stage}"
      data-feishu-health="${progress.bot.health}"
      data-feishu-capability="${progress.bot.capability}"
    >
      <div class="integration-row">
        <div>
          <div class="bot-title">
            <span class="bot-mark">飞</span>
            <div>
              <strong>${setup.botName || input.botName || "飞书 Bot"}</strong>
              <div class="muted">${setup.appId ?? "尚未配置应用"}${setup.botOpenId ? ` · ${setup.botOpenId}` : ""}</div>
            </div>
          </div>
          <div class="console-facts">${runtimeBadge}${capabilityBadge}</div>
        </div>
        <div class="integration-actions">
          ${setup.state === "ready" && setup.verified
            ? html`<form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新验证</button></form>
              <form method="post" action="/integrations/bot/disconnect" onsubmit="return confirm('在 HomeAgent 中停用当前 Bot？凭据和知识不会删除。')">
                <button class="danger" type="submit">停用 Bot</button>
              </form>`
            : feishuProvisioningControl(setup, input.provisioning)}
        </div>
      </div>
      ${runtimeRecovery}
      ${capabilityRecovery}
      ${feishuUserAuthorizationHelp(setup)}
      ${feishuAvatarControl(input.brandAvatarAvailable)}
      ${setup.state === "ready" && setup.verified && setup.brand !== "lark"
        ? html`<div class="integration-row"><div><strong>对外共享</strong><div class="muted">允许加入外部群和接受外部用户私聊。</div></div>${externalSharingControl(input.externalSharing)}</div>`
        : ""}
    </section>

    <div class="console-head">
      <div><h2>群聊连接</h2><p class="subtitle">待确认群不会被收录；断开也不会删除已有知识、任务、提醒或学习计划。</p></div>
      <span class="muted">${snapshot.groups.filter((group) => group.state === "active").length} 个已启用 · ${snapshot.groups.filter((group) => group.state === "pending_confirmation").length} 个待确认</span>
    </div>
    <div class="group-grid">${cards}</div>

    <details class="card">
      <summary style="cursor:pointer;font-weight:600">更多 Bot 设置</summary>
      <div class="muted" style="margin:10px 0 14px">手动连接已有应用或创建并切换机器人。身份变更需要重启服务。</div>
      ${feishuProvisioningControl(setup, input.provisioning)}
      <form method="post" action="/integrations/bot/setup" class="stack" style="margin-top:14px">
        <div class="field">
          <label>应用平台</label>
          <select name="brand">
            <option value="feishu"${setup.brand === "lark" ? "" : " selected"}>飞书</option>
            <option value="lark"${setup.brand === "lark" ? " selected" : ""}>Lark</option>
          </select>
        </div>
        <div class="grid2">
          <div class="field"><label>App ID</label><input type="text" name="appId" placeholder="cli_..." required autocomplete="off" /></div>
          <div class="field"><label>App Secret</label><input type="password" name="appSecret" required autocomplete="new-password" /></div>
        </div>
        <button type="submit" class="secondary">手动连接已有应用</button>
      </form>
    </details>
    <script>${raw(feishuProgressBrowserScript(progress))}</script>
  </div>`;
}

function integrationGroupCard(
  group: FeishuGroupIntegrationView,
  snapshot: FeishuIntegrationSnapshot,
  progress: FeishuConnectionProgress["groups"][number],
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const binding = group.binding;
  const space = group.space;
  const encodedSpace = encodeURIComponent(binding.spaceId);
  const modeLabel = binding.responseMode === "mentions_only"
    ? "仅 @ 回复"
    : binding.responseMode === "all_messages"
      ? "响应所有消息"
      : `智能参与 · ${GROUP_PARTICIPATION_LABELS[binding.participationLevel ?? "balanced"]}`;
  const stateBadge = group.state === "active"
    ? html`<span class="badge ok">已连接</span>`
    : group.state === "pending_confirmation"
      ? html`<span class="badge degraded">等待群管理员确认</span>`
    : group.state === "disconnected"
      ? html`<span class="badge degraded">已断开</span>`
      : html`<span class="badge degraded">需要重连</span>`;
  const canUseFullMessages = snapshot.capability === "available";
  const agentOptions = [
    html`<option value="" ${!space?.agentId ? "selected" : ""}>默认（全局）</option>`,
    ...snapshot.agents.map((agent) =>
      html`<option value="${agent.id}" ${agent.id === space?.agentId ? "selected" : ""}>${agent.name}</option>`
    ),
  ];
  if (group.state !== "active") {
    const displayName = space?.name || group.chat?.name || binding.chatId;
    if (group.state === "pending_confirmation") {
      const prompt = binding.confirmationPrompt;
      const promptLabel = prompt?.status === "sent"
        ? `提示已发送 · ${new Date(prompt.lastAttemptAt).toISOString()}`
        : prompt?.status === "failed"
          ? "提示发送失败，可手动重试"
          : prompt?.status === "attempting"
            ? "提示发送中"
            : "尚未发送提示";
      const botName = snapshot.bot.botName || "HomeAgent";
      return html`<article
        class="card group-card"
        id="feishu-group-${encodedSpace}"
        data-space-id="${binding.spaceId}"
        data-feishu-stage="${progress.stage}"
        data-completed-at="${progress.completedAt ?? ""}"
      >
        <div class="group-head">
          <div><strong>${displayName}</strong><div class="muted">${binding.chatId}</div></div>
          ${stateBadge}
        </div>
        <div class="group-summary"><span>发现于 ${new Date(binding.createdAt).toISOString()}</span><span>${promptLabel}</span></div>
        <div class="group-summary" data-feishu-closure>
          <span data-feishu-group-stage>等待群管理员确认</span>
          <span data-feishu-group-completed hidden></span>
          ${progress.health === "degraded"
            ? html`<span data-feishu-group-health>当前运行异常</span>`
            : progress.health === "limited"
              ? html`<span data-feishu-group-health>当前能力受限</span>`
              : html`<span data-feishu-group-health hidden></span>`}
        </div>
        <div class="degraded-note">请群主或管理员在群内发送“@${botName} 启用群聊”。确认前不会读取、记录或回复普通群消息。</div>
        <div class="actions" style="margin-top:14px">
          <form method="post" action="/integrations/groups/${encodedSpace}/confirmation"><button type="submit">重新发送提示</button></form>
          <form method="post" action="/integrations/groups/${encodedSpace}/ignore" onsubmit="return confirm('忽略该群？之后重新入群也不会自动启用。')"><button type="submit" class="danger">忽略此群</button></form>
          <form method="post" action="/integrations/groups/${encodedSpace}/test" data-feishu-group-test data-feishu-poll-test hidden><button type="submit">测试连接</button></form>
        </div>
      </article>`;
    }
    return html`<article
      class="card group-card"
      id="feishu-group-${encodedSpace}"
      data-space-id="${binding.spaceId}"
      data-feishu-stage="${progress.stage}"
      data-completed-at="${progress.completedAt ?? ""}"
    >
      <div class="group-head">
        <div><strong>${displayName}</strong><div class="muted">${binding.chatId}</div></div>
        ${stateBadge}
      </div>
      <div class="group-summary"><span>${modeLabel}</span>${space ? html`<span>知识空间保留</span>` : ""}</div>
      <div class="group-summary" data-feishu-closure>
        <span data-feishu-group-stage>${progress.stage === "needs_reconnect" ? "需要重新确认" : "已断开"}</span>
        <span data-feishu-group-completed hidden></span>
        ${progress.health === "degraded"
          ? html`<span data-feishu-group-health>当前运行异常</span>`
          : progress.health === "limited"
            ? html`<span data-feishu-group-health>当前能力受限</span>`
            : html`<span data-feishu-group-health hidden></span>`}
      </div>
      <form method="post" action="/integrations/groups/connect" class="actions" style="margin-top:14px">
        <input type="hidden" name="chatId" value="${binding.chatId}" />
        <button type="submit">请求群管理员确认</button>
      </form>
      <form method="post" action="/integrations/groups/${encodedSpace}/test" data-feishu-group-test data-feishu-poll-test hidden><button type="submit">测试连接</button></form>
    </article>`;
  }
  return html`<article
    class="card group-card"
    id="feishu-group-${encodedSpace}"
    data-space-id="${binding.spaceId}"
    data-feishu-stage="${progress.stage}"
    data-completed-at="${progress.completedAt ?? ""}"
  >
    <div class="group-head">
      <div>
        <strong>${space?.name || binding.chatId}</strong>
        <div class="muted">${binding.chatId}</div>
        <div class="group-summary"><span>${modeLabel}</span><span>${binding.replyInThread ? "Topic reply" : "普通回复"}</span><span>${space?.agentId ? "指定 Agent" : "默认 Agent"}</span></div>
      </div>
      ${stateBadge}
    </div>
    <div class="group-summary" data-feishu-closure>
      <span data-feishu-group-stage>${progress.stage === "complete" ? "连接已验证" : "等待测试"}</span>
      ${progress.completedAt
        ? html`<span data-feishu-group-completed>验证于 ${new Date(progress.completedAt).toISOString()}</span>`
        : html`<span data-feishu-group-completed hidden></span>`}
      ${progress.health === "degraded"
        ? html`<span data-feishu-group-health>当前运行异常</span>`
        : progress.health === "limited"
          ? html`<span data-feishu-group-health>当前能力受限</span>`
          : html`<span data-feishu-group-health hidden></span>`}
    </div>
    ${group.degraded
      ? html`<div class="degraded-note">当前应用无法确认完整群消息权限；现有策略保留，但运行时可能只能收到 @ Bot 的消息。</div>`
      : ""}
    <form method="post" action="/integrations/groups/${encodedSpace}" class="stack">
      <div class="field" style="margin-top:14px">
        <label>响应方式</label>
        <select name="responseMode">
          <option value="mentions_only" ${binding.responseMode === "mentions_only" ? "selected" : ""}>仅在 @ Bot 时回复</option>
          <option value="smart" ${binding.responseMode === "smart" ? "selected" : ""} ${canUseFullMessages || binding.responseMode === "smart" ? "" : "disabled"}>智能参与群聊</option>
          <option value="all_messages" ${binding.responseMode === "all_messages" ? "selected" : ""} ${canUseFullMessages || binding.responseMode === "all_messages" ? "" : "disabled"}>响应所有消息</option>
        </select>
      </div>
      <details class="policy-details">
        <summary>更多设置</summary>
        <div class="grid2" style="margin-top:14px">
          <div class="field"><label>群名称</label><input type="text" name="name" value="${space?.name ?? ""}" /></div>
          <div class="field"><label>指定 Agent</label><select name="agentId">${agentOptions}</select></div>
          <div class="field"><label>智能活跃度</label>
            <select name="participationLevel">
              ${(["reserved", "balanced", "active"] as const).map((level) =>
                html`<option value="${level}" ${level === (binding.participationLevel ?? "balanced") ? "selected" : ""}>${GROUP_PARTICIPATION_LABELS[level]}</option>`
              )}
            </select>
          </div>
          <label class="toggle-row compact-toggle"><span><strong>Topic reply</strong><span class="hint">在飞书话题内回复</span></span><span class="switch"><input type="checkbox" name="replyInThread" ${binding.replyInThread ? "checked" : ""} /><span class="slider"></span></span></label>
        </div>
      </details>
      <div class="actions" style="margin-top:14px">
        <button type="submit">保存</button>
        <button type="submit" class="secondary" formaction="/integrations/groups/${encodedSpace}/test" data-feishu-group-test>测试连接</button>
        <button type="submit" class="danger" formaction="/integrations/groups/${encodedSpace}/disconnect" onclick="return confirm('断开该群？已有知识和任务会保留。')">断开</button>
      </div>
    </form>
  </article>`;
}

// ---- Settings --------------------------------------------------------------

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
  var initial = new URLSearchParams(new FormData(form)).toString();
  var dirty = false;
  function updateDirtyState(){
    dirty = new URLSearchParams(new FormData(form)).toString() !== initial;
    cancel.disabled = !dirty;
    save.disabled = !dirty;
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

  return html`<h1>设置</h1>
    <p class="subtitle">配置未指定 Agent 时的执行方式，以及全局运行、数据和服务参数。</p>
    ${flash(flashMsg)}
    ${errorSummary}
    <form method="post" action="/settings" class="stack settings-form" data-settings-form>
      <fieldset class="settings-section">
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

      <fieldset class="settings-section">
        <legend>提炼阶段模型</legend>
        <p class="settings-section-description">留空沿用当前空间的模型；有配置时覆盖对应阶段，Provider 保持不变。请使用该 Provider 支持的模型 ID。设置从下一轮提炼生效；任务完成后的即时提炼仍沿用该任务的模型。</p>
        <datalist id="dream-model-options">${[...new Set(Object.values(models).flat())].map(model => html`<option value="${model}"></option>`)}</datalist>
        <div class="grid2">${([
          ["dreamPlanningModel", "规划模型", "资料分类、知识页规划与旧页目录核对。"],
          ["dreamExtractionModel", "分段提取模型", "独立与多页共享的知识分段提取。"],
          ["dreamMergeModel", "合并模型", "短资料直接生成、导读整理、整页合并与旧页局部更新。"],
        ] as const).map(([key, label, help]) => html`<div class="field">
          <label for="${fieldIds[key]}">${label}</label>
          <input id="${fieldIds[key]}" name="${key}" value="${values[key]}" maxlength="240" list="dream-model-options" placeholder="继承当前模型"
            aria-describedby="${describedBy(key, `${fieldIds[key]}-help`, `${fieldIds[key]}-error`)}" aria-invalid="${errors[key] ? "true" : "false"}" />
          <p class="field-help" id="${fieldIds[key]}-help">${help}</p>${errorMessage(key, `${fieldIds[key]}-error`)}
        </div>`)}</div>
      </fieldset>

      <fieldset class="settings-section">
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

      <fieldset class="settings-section">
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

      <div class="actions settings-actions">
        <button type="reset" class="secondary" data-settings-cancel>取消</button>
        <button type="submit" data-settings-save>保存更改</button>
      </div>
    </form>

    <form method="post" action="/settings/data-directory" class="stack settings-form">
      <fieldset class="settings-section data-directory-section">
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
          <p class="field-help">必须使用绝对路径。目标可不存在、为空，或仅包含 <code>.git</code>、<code>.obsidian</code>、<code>.gitignore</code>、<code>.gitattributes</code>、<code>AGENTS.md</code> 等受支持的元数据；其他内容及同名冲突会被拒绝。已有 agent 规则会保留，缺失的仓库与 Space 指南在迁移时补齐。新旧目录不能互相包含。</p>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="initializeGit"
            ${dataMigrationDisabled || !dataDirectory.gitAvailable || dataDirectory.gitRepository ? "disabled" : ""} />
          <span>在新目录初始化 Git 仓库</span>
        </label>
        <p class="field-help">新仓库只执行 <code>git init</code>；若目标已有 <code>.git</code>，则直接沿用。两种情况都会补充适合 HomeAgent 的 <code>.gitignore</code>，但不会 add、commit、配置远端或推送。运行锁、日志、内置 CLI 和可重建 SQLite 索引默认不纳入版本控制。</p>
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
      <fieldset class="settings-section">
        <legend>本地 AI 客户端接入（MCP）</legend>
        <p class="settings-section-description">将以下配置加入 Claude Code、Codex 或 Cursor 的 MCP 配置文件，即可让本地编码工具以只读方式检索 HomeAgent 知识空间。也可以在终端运行 <code>homeagent mcp config</code> 打印相同配置。</p>
        <pre class="contentbox" id="mcp-client-config" style="margin:8px 0">${JSON.stringify({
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
