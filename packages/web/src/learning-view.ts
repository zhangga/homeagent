import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type {
  LearningPlan,
  LearningSession,
  LearningSource,
} from "@homeagent/core";
import { learningProgress } from "@homeagent/core";
import { learningMarkdownHtml } from "./learning-markdown.ts";
import { flash, fmtTime } from "./view-helpers.ts";
import { emptyState, pageHeader } from "./ui/components.ts";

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

const PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * 38;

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

  const selectedProgress = selected ? Math.min(100, Math.max(0, learningProgress(selected))) : 0;
  const ringOffset = (PROGRESS_RING_CIRCUMFERENCE * (1 - selectedProgress / 100)).toFixed(1);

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
          <div class="progress-dial" aria-label="学习进度 ${selectedProgress}%">
            <svg class="progress-ring" viewBox="0 0 88 88" aria-hidden="true">
              <circle class="progress-ring-track" cx="44" cy="44" r="38" />
              <circle class="progress-ring-bar" cx="44" cy="44" r="38" stroke-dasharray="${PROGRESS_RING_CIRCUMFERENCE.toFixed(1)}" stroke-dashoffset="${ringOffset}" />
            </svg>
            <div class="progress-value">${selectedProgress}%<small>进度</small></div>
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
                <div class="assessment-kicker">入学诊断</div>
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
                    <div class="assessment-kicker">当前判断</div>
                    <div class="profile-level">${learnerLevelLabel(selected)}</div>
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
                    <div class="chip-cloud mt-2">${selected.profile.preferences.map((item) =>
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
                    <span class="lesson-sequence">第 ${currentSession.sequence} 课</span>
                    <strong>${currentSession.sectionTitle}</strong>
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
    : html`${flash(flashMsg)}${emptyState({
        title: "在飞书里创建学习计划",
        body: html`发送 <code>/learn topic &lt;主题&gt;</code> 创建带入学诊断的个性化路线；也可回复附件或飞书文档，发送 <code>/learn new &lt;名称&gt;</code> 创建材料阅读计划。`,
      })}`;

  return html`<div class="learning-studio">
      ${pageHeader({
        title: "学习地图",
        meta: "从诊断开始，用每一次回答更新知识画像、学习节奏和后续路线。",
      })}
      ${plans.length > 0
        ? html`<div class="learning-layout"><aside class="plan-index">${listItems}</aside>${detail}</div>`
        : html`${flash(flashMsg)}${emptyState({
            title: "还没有学习计划",
            body: html`在飞书中发送 /learn topic &lt;主题&gt;，或回复一份材料后发送 /learn new &lt;名称&gt; 创建计划。`,
          })}`}
    </div>`;
}
