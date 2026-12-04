import { describe, expect, test } from "bun:test";
import { html } from "hono/html";
import {
  button,
  dataList,
  disclosure,
  drawer,
  emptyState,
  field,
  formSection,
  linkButton,
  listRow,
  pageHeader,
  statusPill,
  stickySaveBar,
  tabs,
} from "./components.ts";

describe("ui components", () => {
  test("tabs mark the active item with aria-current and escape labels", async () => {
    const out = String(await tabs(
      [
        { key: "work", label: "事项", href: "/work", count: 3 },
        { key: "tasks", label: "<任务>", href: "/tasks" },
      ],
      "work",
      { label: "工作分区导航" },
    ));
    expect(out).toContain('aria-label="工作分区导航"');
    expect(out).toContain('<a href="/work" class="ui-tab active" aria-current="page">');
    expect(out).toContain('<span class="ui-tab-count">3</span>');
    expect(out).toContain("&lt;任务&gt;");
    expect(out).not.toContain('href="/tasks" class="ui-tab active"');
  });

  test("pageHeader, buttons, pills, list rows, and emptyState escape user strings", async () => {
    const header = String(await pageHeader({
      title: "演示<空间>",
      meta: "群聊 · 待提炼 2",
      secondary: linkButton({ label: "导入", href: "/import", kind: "secondary" }),
      primary: button({ label: "提问", type: "submit", kind: "primary" }),
    }));
    expect(header).toContain("<h1>演示&lt;空间&gt;</h1>");
    expect(header).toContain("ui-btn--secondary");
    expect(header).toContain("ui-btn--primary");

    const list = String(await dataList([
      listRow({
        href: "/work/1",
        title: "核对清单",
        meta: "研发群",
        note: "等待确认",
        status: statusPill("warn", "待验收"),
        actions: linkButton({ label: "查看", href: "/work/1", kind: "ghost" }),
      }),
    ]));
    expect(list).toContain("ui-pill--warn");
    expect(list).toContain("ui-btn--ghost");
    expect(list).toContain('href="/work/1"');

    const empty = String(await emptyState({
      title: "暂无条目",
      body: "开始第一条记录。",
      action: linkButton({ label: "新建", href: "/work?new=1" }),
      dataKey: "work",
    }));
    expect(empty).toContain('data-empty-state="work"');
    expect(empty).toContain("暂无条目");
  });

  test("form primitives, disclosure, save bar, and drawer render accessible markup", async () => {
    const section = String(await formSection({
      id: "general",
      title: "基础信息",
      description: "控制默认参数。",
      children: html`${field({
        id: "name",
        label: "名称",
        hint: "最多 50 字",
        error: "请输入名称",
        control: html`<input id="name" type="text" name="name" />`,
      })}${disclosure({
        summary: "了解更多",
        body: html`<p>详细说明</p>`,
      })}${stickySaveBar(button({ label: "保存更改", type: "submit" }))}`,
    }));
    expect(section).toContain('id="general"');
    expect(section).toContain('id="name-help"');
    expect(section).toContain('id="name-error"');
    expect(section).toContain("ui-disclosure");
    expect(section).toContain("ui-save-bar");

    const panel = String(await drawer({
      id: "space-settings",
      title: "空间设置",
      body: html`<p>表单内容</p>`,
    }));
    expect(panel).toContain('<dialog class="ui-drawer" id="space-settings" aria-labelledby="space-settings-title">');
    expect(panel).toContain('method="dialog"');
  });
});
