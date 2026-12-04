/**
 * Server-rendered HTML shell for the management backend. Uses Hono's `html`
 * tagged-template helper (auto-escaped by default) and the single shared
 * stylesheet from `./ui/styles.ts`. The sidebar exposes 7 top-level sections;
 * sub-destinations stay at their original URLs and render as section tabs.
 */
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { brandMark } from "./brand-mark.ts";
import { tabs, type TabItem } from "./ui/components.ts";
import { ADMIN_CSS_HREF } from "./ui/styles.ts";

export interface Crumb {
  label: string;
  href?: string;
}

export interface NavSection {
  key: string;
  label: string;
  href: string;
  icon: string;
  members: readonly string[];
}

export const PRIMARY_SECTIONS: readonly NavSection[] = [
  { key: "home", label: "首页", href: "/", icon: "M3 10l9-7 9 7M5 9v12h5v-7h4v7h5V9", members: ["spaces"] },
  { key: "work", label: "工作", href: "/work", icon: "M3 7h18v13H3zM8 7V4h8v3M3 12q9 5 18 0M10 13h4v3h-4z", members: ["work", "tasks", "reminders"] },
  { key: "learning", label: "学习", href: "/learning", icon: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1zm0 0v14", members: ["learning"] },
  { key: "assistants", label: "助手", href: "/agents", icon: "M12 3v4M5 7h14v13H5zM2 12v4m20-4v4M9 12v1m6-1v1M9 16h6", members: ["agents", "skills"] },
  { key: "feishu", label: "飞书", href: "/integrations", icon: "m10 14 4-4M8 12l-3 3a3.5 3.5 0 0 0 5 5l4-4m2-4 3-3a3.5 3.5 0 0 0-5-5l-4 4", members: ["integrations"] },
];

export const SYSTEM_SECTIONS: readonly NavSection[] = [
  { key: "ops", label: "运行", href: "/health", icon: "M2 12h5l3-8 4 16 3-8h5", members: ["health", "quality", "logs"] },
  { key: "settings", label: "设置", href: "/settings", icon: "M3 6h4m5 0h9M3 12h11m5 0h2M3 18h2m5 0h11M8 4h3v4H8zM15 10h3v4h-3zM6 16h3v4H6z", members: ["settings", "governance"] },
];

export const NAV_SECTIONS: readonly NavSection[] = [
  ...PRIMARY_SECTIONS,
  ...SYSTEM_SECTIONS,
];

export const SECTION_TABS: Readonly<Record<string, readonly TabItem[]>> = {
  work: [
    { key: "work", label: "事项", href: "/work" },
    { key: "tasks", label: "研究任务", href: "/tasks" },
    { key: "reminders", label: "提醒", href: "/reminders" },
  ],
  assistants: [
    { key: "agents", label: "Agent", href: "/agents" },
    { key: "skills", label: "技能", href: "/skills" },
  ],
  ops: [
    { key: "health", label: "状态", href: "/health" },
    { key: "quality", label: "质量", href: "/quality" },
    { key: "logs", label: "调用日志", href: "/logs" },
  ],
  settings: [
    { key: "settings", label: "常规", href: "/settings" },
    { key: "governance", label: "数据与备份", href: "/governance" },
  ],
};

export function resolveNavSection(active?: string): NavSection | undefined {
  if (!active) return undefined;
  return NAV_SECTIONS.find((section) => section.members.includes(active));
}

function renderNavSection(section: NavSection, activeSectionKey?: string) {
  const isActive = section.key === activeSectionKey;
  return html`<a href="${section.href}" title="${section.label}" aria-label="${section.label}"
    class="nav-link${isActive ? " active" : ""}"${isActive ? html` aria-current="true"` : ""}
    ><svg class="ico" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${section.icon}"/></svg><span class="nav-label">${section.label}</span></a>`;
}

/** Page shell with the light left nav rail, section tabs, and breadcrumb trail. */
export function layout(
  title: string,
  crumbs: Crumb[],
  body: HtmlEscapedString | Promise<HtmlEscapedString>,
  active?: string,
  options?: { ready?: boolean },
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const trail = crumbs.map((c, i) => {
    const sep = i > 0 ? " / " : "";
    return c.href
      ? html`${raw(sep)}<a href="${c.href}">${c.label}</a>`
      : html`${raw(sep)}<span>${c.label}</span>`;
  });
  const activeSection = resolveNavSection(active);
  const activeSectionKey = activeSection?.key;
  const sectionTabItems = activeSectionKey ? SECTION_TABS[activeSectionKey] : undefined;
  const sectionTabsHtml = sectionTabItems && active
    ? tabs(sectionTabItems, active, { label: `${activeSection!.label}分区导航`, className: "ui-section-tabs" })
    : "";
  const degraded = options?.ready === false;

  return html`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} · homeagent</title>
    <script>document.documentElement.classList.add("js");</script>
    <link rel="stylesheet" href="${ADMIN_CSS_HREF}" />
  </head>
  <body>
    <header class="mobile-bar">
      <a class="mobile-brand" href="/">${brandMark({
        variant: "full",
        size: 24,
        decorative: true,
      })}homeagent</a>
      <button type="button" class="mobile-nav-toggle" data-nav-toggle
        aria-controls="primary-navigation" aria-expanded="false">导航</button>
    </header>
    <nav class="rail" id="primary-navigation" aria-label="主导航">
      <a class="brand" href="/">${brandMark({
        variant: "full",
        size: 26,
        decorative: true,
      })}<span class="brand-name">homeagent</span></a>
      <button type="button" class="nav-close" data-nav-close>关闭导航</button>
      <div class="nav-list" role="group" aria-label="日常工作">
        ${PRIMARY_SECTIONS.map((section) => renderNavSection(section, activeSectionKey))}
      </div>
      <div class="nav-divider" role="separator"></div>
      <div class="nav-list" role="group" aria-label="系统">
        ${SYSTEM_SECTIONS.map((section) => renderNavSection(section, activeSectionKey))}
      </div>
      <div class="spacer"></div>
      <a class="nav-health${degraded ? " is-degraded" : ""}" href="/health" title="运行状态" data-nav-health>
        <span class="nav-health-dot" aria-hidden="true"></span>
        <span class="nav-health-label" data-nav-health-label>${degraded ? "运行异常" : "服务正常"}</span>
      </a>
    </nav>
    <button type="button" class="nav-scrim" data-nav-scrim hidden aria-label="关闭主导航"></button>
    <div class="content">
      <main class="${active === "agents" ? "agent-page" : ""}">
        ${sectionTabsHtml}
        ${crumbs.length > 1 || crumbs[0]?.href ? html`<div class="crumbs">${trail}</div>` : ""}
        ${active !== "health" ? html`<div id="runtime-health-alert" class="health-alert" hidden>
          运行状态异常，部分能力可能不可用。<a href="/health">查看详情</a>
        </div>` : ""}
        ${body}
      </main>
    </div>
    ${active !== "health" ? html`<script>
      (function () {
        var alertEl = document.getElementById("runtime-health-alert");
        var navHealth = document.querySelector("[data-nav-health]");
        var navHealthLabel = document.querySelector("[data-nav-health-label]");
        function markDegraded() {
          if (alertEl) alertEl.hidden = false;
          if (navHealth) navHealth.classList.add("is-degraded");
          if (navHealthLabel) navHealthLabel.textContent = "运行异常";
        }
        fetch("/readyz", { cache: "no-store" })
          .then(function (response) {
            if (!response.ok) markDegraded();
          })
          .catch(markDegraded);
      })();
    </script>` : ""}
    <script>
      (function () {
        var query = window.matchMedia("(max-width: 900px)");
        var body = document.body;
        var nav = document.getElementById("primary-navigation");
        var content = document.querySelector(".content");
        var toggle = document.querySelector("[data-nav-toggle]");
        var closeButton = document.querySelector("[data-nav-close]");
        var scrim = document.querySelector("[data-nav-scrim]");
        if (!nav || !content || !toggle || !closeButton || !scrim) return;

        function setClosedState(returnFocus) {
          body.classList.remove("nav-open");
          toggle.setAttribute("aria-expanded", "false");
          scrim.hidden = true;
          content.inert = false;
          if (query.matches) {
            nav.inert = true;
            nav.setAttribute("aria-hidden", "true");
          } else {
            nav.inert = false;
            nav.removeAttribute("aria-hidden");
          }
          if (returnFocus) toggle.focus();
        }

        function openNavigation() {
          if (!query.matches) return;
          body.classList.add("nav-open");
          toggle.setAttribute("aria-expanded", "true");
          scrim.hidden = false;
          content.inert = true;
          nav.inert = false;
          nav.removeAttribute("aria-hidden");
          closeButton.focus();
        }

        toggle.addEventListener("click", openNavigation);
        closeButton.addEventListener("click", function () { setClosedState(true); });
        scrim.addEventListener("click", function () { setClosedState(true); });
        document.addEventListener("keydown", function (event) {
          if (event.key === "Escape" && body.classList.contains("nav-open")) {
            setClosedState(true);
          }
        });
        query.addEventListener("change", function () { setClosedState(false); });
        setClosedState(false);
      })();
    </script>
  </body>
</html>`;
}
