import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { SpaceMeta } from "@homeagent/core";

export function fmtTime(ms?: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
}

export function flash(msg?: string): HtmlEscapedString | Promise<HtmlEscapedString> | string {
  return msg ? html`<div class="flash" role="status" aria-live="polite">${msg}</div>` : "";
}

/** A friendly label for a space: its display name, else the id. */
export function spaceLabel(meta: SpaceMeta): string {
  return meta.name?.trim() || meta.id;
}
