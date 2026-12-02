import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type {
  LearningPlan,
  LearningSession,
  LearningSource,
} from "@homeagent/core";
import { learningProgress } from "@homeagent/core";
import { learningMarkdownHtml } from "./learning-markdown.ts";
import { flash, fmtTime } from "./view-helpers.ts";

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
