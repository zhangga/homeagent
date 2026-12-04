import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type {
  Agent,
  SkillCatalogEntry,
  SkillCatalogSnapshot,
  SkillRootKind,
} from "@homeagent/core";
import { disclosure, emptyState, pageHeader, statusPill, type StatusKind } from "./ui/components.ts";

type InventoryStatus = "available" | "duplicate" | "conflict" | "invalid";

export interface SkillInventoryAgentView {
  id: string;
  name: string;
  provider: string;
}

export interface SkillInventoryRow {
  key: string;
  name: string;
  description: string;
  sourceLabels: string[];
  status: InventoryStatus;
  statusLabel: string;
  usedBy: SkillInventoryAgentView[];
  diagnostics: string[];
}

export interface SkillInventoryView {
  rows: SkillInventoryRow[];
  sourceCount: number;
  agentCount: number;
  issueCount: number;
  diagnostics: string[];
  refreshedAt?: number;
}

const STATUS_LABELS: Record<InventoryStatus, string> = {
  available: "可用",
  duplicate: "同内容多来源",
  conflict: "同名内容冲突",
  invalid: "配置无效",
};

const STATUS_PILL_KINDS: Record<InventoryStatus, StatusKind> = {
  available: "ok",
  duplicate: "info",
  conflict: "warn",
  invalid: "danger",
};

function sourceLabel(rootKind: SkillRootKind, relativeDir: string): string {
  return rootKind === "shared-agents"
    ? `共享 · ${relativeDir}`
    : `${rootKind} · ${relativeDir}`;
}

function agentsUsingEntry(
  entry: SkillCatalogEntry,
  agents: readonly Agent[],
): SkillInventoryAgentView[] {
  const sourceKeys = new Set(entry.sources.map((source) => source.sourceKey));
  return agents
    .filter((agent) => agent.skills.some((binding) =>
      binding.kind === "source" && sourceKeys.has(binding.sourceKey)
    ))
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      provider: agent.provider,
    }));
}

export function buildSkillInventory(
  snapshot: SkillCatalogSnapshot | undefined,
  agents: readonly Agent[],
): SkillInventoryView {
  if (!snapshot) {
    return {
      rows: [],
      sourceCount: 0,
      agentCount: 0,
      issueCount: 0,
      diagnostics: ["暂时无法读取共享 Skill 目录；Agent 仍可按 Provider 默认规则运行。"],
    };
  }
  const sharedEntries = snapshot.entries.flatMap((entry): SkillCatalogEntry[] => {
    const sources = entry.sources.filter((source) => source.rootKind === "shared-agents");
    return sources.length > 0 ? [{ ...entry, sources }] : [];
  });
  const hashesByName = new Map<string, Set<string>>();
  for (const entry of sharedEntries) {
    const key = entry.name.toLowerCase();
    const hashes = hashesByName.get(key) ?? new Set<string>();
    hashes.add(entry.skillFileHash);
    hashesByName.set(key, hashes);
  }
  const rows = sharedEntries.map((entry): SkillInventoryRow => {
    const conflict = (hashesByName.get(entry.name.toLowerCase())?.size ?? 0) > 1;
    const allInvalid = entry.sources.every((source) => source.status !== "available");
    const status: InventoryStatus = allInvalid
      ? "invalid"
      : conflict
        ? "conflict"
        : entry.sources.length > 1
          ? "duplicate"
          : "available";
    return {
      key: entry.key,
      name: entry.name || "未命名 Skill",
      description: entry.description,
      sourceLabels: entry.sources.map((source) =>
        sourceLabel(source.rootKind, source.relativeDir)
      ),
      status,
      statusLabel: STATUS_LABELS[status],
      usedBy: agentsUsingEntry(entry, agents),
      diagnostics: entry.sources.flatMap((source) =>
        source.diagnostics.map((diagnostic) =>
          `${sourceLabel(source.rootKind, source.relativeDir)}：${diagnostic.message}`
        )
      ),
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  const usedAgentIds = new Set(rows.flatMap((row) => row.usedBy.map((agent) => agent.id)));
  return {
    rows,
    sourceCount: snapshot.sources.filter((source) => source.rootKind === "shared-agents").length,
    agentCount: usedAgentIds.size,
    issueCount: rows.filter((row) => row.status === "conflict" || row.status === "invalid").length,
    diagnostics: snapshot.diagnostics
      .filter((diagnostic) => diagnostic.rootKind === "shared-agents")
      .map((diagnostic) => `共享：${diagnostic.message}`),
    refreshedAt: snapshot.refreshedAt,
  };
}

function formatRefreshTime(value?: number): string {
  if (!value) return "尚未完成扫描";
  return new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function renderSkillRow(row: SkillInventoryRow) {
  return html`<article class="skill-row"
    data-skill-inventory-row
    data-skill-status="${row.status}"
    data-skill-search="${[
      row.name,
      row.description,
      ...row.sourceLabels,
      ...row.usedBy.map((agent) => agent.name),
    ].join(" ").toLowerCase()}">
    <div class="skill-name">
      <strong>${row.name}</strong>
      <p>${row.description || "未提供说明"}</p>
    </div>
    <div class="skill-source-list">
      ${row.sourceLabels.map((label) => html`<span>${label}</span>`)}
    </div>
    <div>${statusPill(STATUS_PILL_KINDS[row.status], row.statusLabel)}</div>
    ${row.usedBy.length > 0 ? html`<div class="skill-used">
      <span>已关联</span>
      ${row.usedBy.map((agent) => html`
        <a class="skill-agent-link" href="/agents/${encodeURIComponent(agent.id)}">
          ${agent.name}<small>${agent.provider}</small>
        </a>
      `)}
    </div>` : ""}
    ${row.diagnostics.length > 0 ? html`
      <details class="skill-diagnostics">
        <summary>查看诊断</summary>
        ${row.diagnostics.map((diagnostic) => html`<p>${diagnostic}</p>`)}
      </details>
    ` : ""}
  </article>`;
}

function renderLedger(rows: readonly SkillInventoryRow[]) {
  return html`<div class="skill-ledger">
    <div class="skill-ledger-head" aria-hidden="true">
      <span>技能</span><span>来源</span><span>状态</span>
    </div>
    ${rows.map(renderSkillRow)}
  </div>`;
}

export function skillInventoryView(
  view: SkillInventoryView,
  flash?: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const featuredRows = view.rows.filter((row) =>
    row.usedBy.length > 0 || row.status === "conflict" || row.status === "invalid"
  );
  const otherRows = view.rows.filter((row) =>
    row.usedBy.length === 0 && row.status !== "conflict" && row.status !== "invalid"
  );
  const collapseOther = otherRows.length > 0 && (featuredRows.length > 0 || otherRows.length > 12);

  return html`
    <section class="skill-inventory">
      ${flash ? html`<div class="flash" role="status">${flash}</div>` : ""}
      ${pageHeader({
        title: "共享 Skills",
        meta: `共享技能 ${view.rows.length} · 已被 Agent 使用 ${view.agentCount} · 待处理问题 ${view.issueCount}`,
        primary: html`<form method="post" action="/agent-skills/refresh">
          <input type="hidden" name="returnTo" value="/skills" />
          <button type="submit" class="ui-btn ui-btn--secondary">刷新目录</button>
        </form>`,
      })}

      ${disclosure({
        summary: "说明：Provider 自带能力不重复展示",
        body: html`<p class="muted mt-0">Codex、Claude Code 等 CLI 会按自身规则发现各自的专属 Skills；这里仅展示 <code>~/.agents/skills</code> 中可跨 Provider 分配并可供 Agent 显式固定的共享能力。</p>`,
      })}

      ${view.rows.length > 0 ? html`
        <div class="skill-controls">
          <label class="skill-visually-hidden" for="skill-inventory-search">搜索 Skills</label>
          <input id="skill-inventory-search" type="search"
            placeholder="搜索共享 Skill、说明或 Agent" autocomplete="off" />
          <label class="skill-visually-hidden" for="skill-inventory-status">筛选状态</label>
          <select id="skill-inventory-status">
            <option value="">全部状态</option>
            <option value="available">可用</option>
            <option value="duplicate">同内容多来源</option>
            <option value="conflict">同名内容冲突</option>
            <option value="invalid">配置无效</option>
          </select>
        </div>

        ${featuredRows.length > 0
          ? renderLedger(featuredRows)
          : collapseOther
            ? html`<p class="muted" data-skill-featured-empty>当前没有已固定到 Agent 或存在问题的技能，可直接搜索或展开下方全部可用技能。</p>`
            : renderLedger(otherRows)}

        ${collapseOther ? html`<details class="skill-more-group" data-skill-more>
          <summary>其他 ${otherRows.length} 个可用技能</summary>
          ${renderLedger(otherRows)}
        </details>` : ""}
      ` : emptyState({
        title: "尚未发现共享 Skill",
        body: html`把需要跨 Provider 分配的能力安装到 <code>~/.agents/skills</code>，然后刷新目录。`,
        dataKey: "skills",
      })}

      <p class="muted skill-foot">最近扫描：${formatRefreshTime(view.refreshedAt)}</p>
      ${view.diagnostics.length > 0 ? html`
        <details class="skill-catalog-diagnostics">
          <summary>扫描诊断（${view.diagnostics.length}）</summary>
          ${view.diagnostics.map((diagnostic) => html`<p>${diagnostic}</p>`)}
        </details>
      ` : ""}
    </section>
    <script>
      (function () {
        var search = document.getElementById('skill-inventory-search');
        var status = document.getElementById('skill-inventory-status');
        var more = document.querySelector('[data-skill-more]');
        var rows = Array.from(document.querySelectorAll('[data-skill-inventory-row]'));
        function filterRows() {
          var query = search ? search.value.trim().toLowerCase() : '';
          var selectedStatus = status ? status.value : '';
          if (more && (query || selectedStatus)) more.open = true;
          rows.forEach(function (row) {
            var matchesQuery = !query
              || String(row.dataset.skillSearch || '').indexOf(query) !== -1;
            var matchesStatus = !selectedStatus
              || row.dataset.skillStatus === selectedStatus;
            row.hidden = !matchesQuery || !matchesStatus;
          });
        }
        if (search) search.addEventListener('input', filterRows);
        if (status) status.addEventListener('change', filterRows);
      })();
    </script>
  `;
}
