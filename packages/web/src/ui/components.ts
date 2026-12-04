import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";

export type ButtonKind = "primary" | "secondary" | "ghost" | "danger";
export type StatusKind = "ok" | "warn" | "danger" | "info" | "neutral";

export interface TabItem {
  key: string;
  label: string;
  href: string;
  count?: number;
}

export function button(options: {
  label: string;
  kind?: ButtonKind;
  type?: "button" | "submit" | "reset";
  name?: string;
  value?: string;
  disabled?: boolean;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  const kind = options.kind ?? "primary";
  const type = options.type ?? "button";
  return html`<button type="${type}" class="ui-btn ui-btn--${kind}"${
    options.name ? html` name="${options.name}"` : ""
  }${options.value !== undefined ? html` value="${options.value}"` : ""}${
    options.disabled ? " disabled" : ""
  }>${options.label}</button>`;
}

export function linkButton(options: {
  label: string;
  href: string;
  kind?: ButtonKind;
  ariaLabel?: string;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  const kind = options.kind ?? "primary";
  return html`<a class="ui-btn ui-btn--${kind}" href="${options.href}"${
    options.ariaLabel ? html` aria-label="${options.ariaLabel}"` : ""
  }>${options.label}</a>`;
}

export function statusPill(
  kind: StatusKind,
  label: string,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<span class="ui-pill ui-pill--${kind}">${label}</span>`;
}

export function tabs(
  items: readonly TabItem[],
  activeKey: string,
  options: { label?: string; className?: string } = {},
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const cls = options.className ? `ui-tabs ${options.className}` : "ui-tabs";
  return html`<nav class="${cls}" aria-label="${options.label ?? "分区导航"}">${
    items.map((item) => {
      const isActive = item.key === activeKey;
      return html`<a href="${item.href}" class="ui-tab${isActive ? " active" : ""}"${
        isActive ? html` aria-current="page"` : ""
      }><span>${item.label}</span>${
        item.count !== undefined ? html`<span class="ui-tab-count">${item.count}</span>` : ""
      }</a>`;
    })
  }</nav>`;
}

export function pageHeader(options: {
  title: string;
  meta?: string | HtmlEscapedString | Promise<HtmlEscapedString>;
  primary?: HtmlEscapedString | Promise<HtmlEscapedString>;
  secondary?: HtmlEscapedString | Promise<HtmlEscapedString>;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  const hasActions = Boolean(options.primary || options.secondary);
  return html`<header class="ui-page-header">
    <div class="ui-page-header-main">
      <h1>${options.title}</h1>
      ${options.meta ? html`<p class="ui-page-header-meta">${options.meta}</p>` : ""}
    </div>
    ${hasActions ? html`<div class="ui-page-header-actions">${options.secondary ?? ""}${options.primary ?? ""}</div>` : ""}
  </header>`;
}

export function emptyState(options: {
  title: string;
  body?: string | HtmlEscapedString | Promise<HtmlEscapedString>;
  action?: HtmlEscapedString | Promise<HtmlEscapedString>;
  dataKey?: string;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<section class="ui-empty"${
    options.dataKey ? html` data-empty-state="${options.dataKey}"` : ""
  }>
    <h2>${options.title}</h2>
    ${options.body ? html`<p>${options.body}</p>` : ""}
    ${options.action ?? ""}
  </section>`;
}

export function dataList(
  rows: (HtmlEscapedString | Promise<HtmlEscapedString>)[],
): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<ul class="ui-list">${rows}</ul>`;
}

export function listRow(options: {
  href?: string;
  title: string;
  meta?: string | HtmlEscapedString | Promise<HtmlEscapedString>;
  note?: string | HtmlEscapedString | Promise<HtmlEscapedString>;
  status?: HtmlEscapedString | Promise<HtmlEscapedString>;
  actions?: HtmlEscapedString | Promise<HtmlEscapedString>;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  const heading = options.href
    ? html`<a href="${options.href}">${options.title}</a>`
    : html`<span>${options.title}</span>`;
  return html`<li class="ui-list-row">
    <div class="ui-list-main">
      <div class="ui-list-title">${heading}${options.status ?? ""}</div>
      ${options.meta ? html`<div class="ui-list-meta">${options.meta}</div>` : ""}
      ${options.note ? html`<p class="ui-list-note">${options.note}</p>` : ""}
    </div>
    ${options.actions ? html`<div class="ui-list-actions">${options.actions}</div>` : ""}
  </li>`;
}

export function field(options: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  control: HtmlEscapedString | Promise<HtmlEscapedString>;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="field">
    <label for="${options.id}">${options.label}</label>
    ${options.control}
    ${options.hint ? html`<p class="field-help" id="${options.id}-help">${options.hint}</p>` : ""}
    ${options.error ? html`<p class="field-error" id="${options.id}-error">${options.error}</p>` : ""}
  </div>`;
}

export function formSection(options: {
  id?: string;
  title: string;
  description?: string;
  children: HtmlEscapedString | Promise<HtmlEscapedString>;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<section class="ui-form-section"${options.id ? html` id="${options.id}"` : ""}>
    <h2 class="ui-form-section-title">${options.title}</h2>
    ${options.description ? html`<p class="ui-form-section-desc">${options.description}</p>` : ""}
    ${options.children}
  </section>`;
}

export function disclosure(options: {
  summary: string;
  body: HtmlEscapedString | Promise<HtmlEscapedString>;
  open?: boolean;
  className?: string;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  const cls = options.className ? `ui-disclosure ${options.className}` : "ui-disclosure";
  return html`<details class="${cls}"${options.open ? " open" : ""}>
    <summary>${options.summary}</summary>
    <div class="ui-disclosure-body">${options.body}</div>
  </details>`;
}

export function stickySaveBar(
  children: HtmlEscapedString | Promise<HtmlEscapedString>,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="ui-save-bar">${children}</div>`;
}

export function drawer(options: {
  id: string;
  title: string;
  body: HtmlEscapedString | Promise<HtmlEscapedString>;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<dialog class="ui-drawer" id="${options.id}" aria-labelledby="${options.id}-title">
    <div class="ui-drawer-head">
      <h2 id="${options.id}-title">${options.title}</h2>
      <form method="dialog"><button type="submit" class="ui-btn ui-btn--ghost" aria-label="关闭">关闭</button></form>
    </div>
    <div class="ui-drawer-body">${options.body}</div>
  </dialog>`;
}
