import { html, raw } from "hono/html";
import type { AgentActivity, AgentActivityEntry } from "./agent-activity.ts";
import { agentActivityLiveScript } from "./agent-activity-live.ts";

const STATUS = {
  awaiting_approval: "待审批", queued: "排队中", running: "运行中", succeeded: "已完成",
  failed: "失败", cancelled: "已取消", timed_out: "已超时",
} as const;

function activityRow(run: AgentActivityEntry) {
  return html`<a class="agent-activity-row" href="${run.href}">
    <span class="agent-activity-state ${run.status}">${STATUS[run.status]}</span>
    <span class="agent-activity-copy"><strong>${run.kind === "chat" ? "Chat" : "任务"} · ${run.title}</strong>
      <small>${run.agentLabel} · ${run.space} · ${run.provider} / ${run.model}</small></span>
  </a>`;
}

export function agentActivityOverview(activity: AgentActivity) {
  return html`${activity.activeRuns.length
    ? html`<div class="agent-activity-runs">${activity.activeRuns.map(activityRow)}</div>`
    : html`<p class="agent-field-hint">新的 Chat 或研究任务开始后会自动显示在这里。</p>`}
    ${activity.defaultRuns.length ? html`<details id="agent-default-history">
      <summary>默认 Agent 最近记录（${activity.defaultRuns.length}）</summary>
      <div class="agent-activity-runs">${activity.defaultRuns.map(activityRow)}</div>
    </details>` : ""}`;
}

export function agentActivityPanel(activity: AgentActivity, url: string) {
  return html`<section id="agent-activity" data-agent-activity-url="${url}" aria-labelledby="agent-activity-title">
    <h2 id="agent-activity-title">运行动态</h2>
    <p id="agent-activity-summary" role="status" aria-atomic="true">${activity.summary}</p>
    <p class="agent-field-hint">所有空间的 Chat 与研究任务，包含默认（全局）Agent。状态自动更新。</p>
    <div id="agent-activity-overview">${agentActivityOverview(activity)}</div>
  </section><script>${raw(agentActivityLiveScript())}</script>`;
}
