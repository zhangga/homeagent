# HomeAgent 管理界面优化方案（定稿）

> **已确认的决策（2026-12-04）**
> 1. 强调色：品牌陶土红（加深为 `#A94E36`，满足白底对比度要求）
> 2. 侧栏：浅色
> 3. 导航：由 13 个入口合并为 7 个（数据治理并入设置，技能并入助手）
>
> 本文档用于指导 `packages/web` 的分阶段优化，各阶段可独立交付。

## 目录

1. 目标与约束
2. 现状诊断
3. 设计规范
4. 信息架构
5. 逐页规格
6. 实施手册（P0–P3）
7. 测试与验收清单
8. 风险与注意事项
9. 未决事项

---

## 1. 目标与约束

**目标**：整个管理后台使用同一套视觉语言；首屏聚焦待处理事项，其余信息默认收起；修复已复现的布局与可读性缺陷。

**约束**（遵循仓库 `AGENTS.md`）：
- 不缩小任何现有功能：所有 URL、所有 POST 表单的 `action` 和字段 `name` 保持不变。
- 不改变领域语义：`WorkAction` 的 `held` / `accepted` / `excluded`、审批、冻结配置等逻辑不受界面调整影响。
- 不引入前端框架或构建步骤；沿用 Hono `html` 模板与自动转义。
- 每次行为修复都附带回归测试；交付前运行相关测试与 `bun run typecheck`。
- 用户可见文案默认使用简体中文。

---

## 2. 现状诊断

依据在隔离数据目录中启动 `HOMEAGENT_SEED_DEMO=1 bun run packages/web/src/dev.ts`，逐页审查 17 个页面渲染结果与 `packages/web/src/*.ts` 源码得出以下问题。

### 2.1 视觉语言割裂（6 套）

| 页面 | 配色 | 字体 / 装饰 |
|---|---|---|
| 公共骨架 `layout.ts` | 深海军蓝侧栏 + 蓝 `#205bc4` | 系统无衬线 |
| Agent `agent-workbench-view.ts` | 暖灰 `#f7f7f5` + 黑色按钮 | 166 个硬编码色值 |
| 学习 `learning-view.ts` | 米色 + 橙色 | 宋体 + 英文全大写眉标 |
| 技能 `skill-inventory-view.ts` | 浅绿 | 等宽数字 + 英文眉标 |
| 资料导入（`layout.ts` 内） | 青色 `#0f766e` | 渐变 + 色条 |
| 首次设置 `setup-view.ts` | 奶油渐变 + 墨绿 | 衬线大标题 |

品牌色（`brand-mark.ts`：陶土红 `#C45F43`、金 `#F4C965`）在后台主体中几乎没有出现。

### 2.2 已复现的布局与可读性缺陷

| 编号 | 现象 | 根因（文件） |
|---|---|---|
| B1 | 视口高度低于约 720px 时，侧栏底部的“数据治理 / 调用日志 / 设置”溢出深色背景，变成白底浅字几乎不可见 | `layout.ts`：`html, body { height: 100%; }` + `nav.rail { min-height: 100vh; }`，导航内容超出视口高度时溢出侧栏背景 |
| B2 | 向空间提问页的“提问”按钮折成两行 | `views.ts` `askView`：表单使用 `.actions`（flex），输入框 `width: 100%` 把按钮压窄 |
| B3 | 设置页三个提炼阶段模型输入框没有样式 | `settings-view.ts`：`<input>` 未写 `type`，全局选择器只匹配 `input[type=text]` 等具体类型 |
| B4 | 设置页分区标题压在边框线上，与卡片顶部错位 | `settings-view.ts` / `layout.ts`：原生 `<fieldset>` + `<legend>` 默认跨骑顶边线 |
| B5 | Agent 页在桌面矮视口与移动端/中等宽度下出现双滚动条或多余纵向溢出 | `agent-workbench-view.ts`：`main.agent-page { height: 100vh; overflow: hidden; }` 未扣除 56px `.mobile-bar`（760–900px），且移动端 `.agent-pane` 设了 `min-height: 100vh` |
| B6 | 设置页“本地 AI 客户端接入（MCP）”的 JSON 配置与知识页源码预览几乎看不见（白底浅灰字） | `layout.ts`：`pre { color: #e2e8f0; }` 被 `<pre class="contentbox">` 继承，而 `.contentbox` 仅覆写了白色背景，未设置 `color: var(--fg)` |

### 2.3 不够精简

- 数据治理页平铺 v2–v25 共 24 条归档格式变更记录（`views.ts`）。
- 飞书页约 150 字的权限说明常驻展开；设置页每个字段都带 1–2 行说明。
- 表单字段名中英混用：`Instruction`、`Provider`、`Visibility`、`Permission`、`Workdir`、`Brief`、`Runbook`。
- 技能页 120 条全部平铺，整页约 14,000px 高。
- 研究任务 / 工作事项为空时直接打开新建表单，左栏只剩一张“＋ 新建”卡片。
- 调用日志、提醒、AI 质量的空状态只有一行灰字。
- 状态标签有 5 套写法：`badge`、`tag`、`work-action-state`、`overview-state`、`effect-badge`。

### 2.4 工程成因

- 样式分散在 17 个文件、20 多个 `<style>` 块中，`views.ts` 里还有 34 处行内 `style=""`；每个页面都内联约 25–30KB CSS。
- 缺少共享视图组件；`views.ts`（158KB）和 `app.ts`（161KB）过大。

---

## 3. 设计规范

### 3.1 设计方向：“安静的家用工作台”

1. **大胆只用在一处**：陶土红只用于主按钮、当前导航指示、焦点环和品牌标志。
2. **颜色只表达状态**：状态色不用于装饰；不使用渐变、色条和英文眉标。
3. **少卡片，多列表**：同类条目用带分隔线的列表；卡片只给需要独立操作的对象。
4. **说明默认收起**：每个字段最多一行提示，长说明放进“了解更多”。
5. **每页只有一个主按钮**。
6. **术语统一使用中文**：只保留产品名（Claude Code、Codex、飞书）和标识符的英文。

### 3.2 设计令牌

```css
:root {
  /* 中性色 */
  --bg: #F6F6F4;          /* 页面底色 */
  --surface: #FFFFFF;     /* 列表、表单、卡片 */
  --surface-2: #FAFAF8;   /* 表头、只读值、输入框后缀 */
  --sidebar: #ECEBE7;     /* 浅色侧栏 */
  --line: #E2E1DC;        /* 分隔线、边框 */
  --line-strong: #CFCDC6; /* 输入框边框 */
  --ink: #1F2328;         /* 正文，白底对比度 15:1 */
  --ink-2: #5B616B;       /* 次要文字，白底 6.4:1，侧栏底 5.3:1 */

  /* 品牌强调色（由 #C45F43 加深） */
  --accent: #A94E36;        /* 白底 5.5:1 */
  --accent-hover: #8F412D;
  --accent-soft: #F7E8E2;   /* 当前导航底色；accent 文字在其上 4.6:1 */
  --brand: #C45F43;         /* 只用于品牌标志 */
  --brand-gold: #F4C965;    /* 只用于品牌标志和首次设置页 */

  /* 状态色：文字色 / 浅底色 */
  --ok: #1F7A4D;     --ok-soft: #E5F3EB;
  --warn: #9A6200;   --warn-soft: #FBF0D9;
  --danger: #B42318; --danger-soft: #FDE8E6;
  --info: #2459A6;   --info-soft: #E6EEF9;

  /* 字体 */
  --font: -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif;
  --mono: ui-monospace, "SFMono-Regular", Consolas, monospace; /* 只用于 ID、路径、代码 */
  --fs-xs: 12px; --fs-sm: 13px; --fs-md: 14px; --fs-lg: 16px; --fs-xl: 20px; --fs-2xl: 24px;

  /* 间距、圆角 */
  --sp-1: 4px; --sp-2: 8px; --sp-3: 12px; --sp-4: 16px; --sp-6: 24px; --sp-8: 32px;
  --r-control: 6px; --r-box: 10px; --r-overlay: 12px;
  --shadow-overlay: 0 8px 24px rgba(31, 35, 40, .12); /* 只用于菜单、抽屉 */
}
```

**字体与排版**：
- 字重只用 400 / 600；页面标题 24px / 600，分区标题 16px / 600，正文 14px，行高 1.55。
- 数字统一使用 `font-variant-numeric: tabular-nums`。
- 去掉宋体、Avenir 和等宽数字；不加载网络字体（本地运行，离线可用）。

**控件**：
- 按钮高 36px（移动端 44px），共四种：`primary`（陶土红底白字）、`secondary`（白底 + `--line-strong` 边框）、`ghost`（无边框，`--ink-2` 文字）、`danger`（`--danger` 底）。
- 输入框高 36px，边框 `--line-strong`，聚焦时边框变为 `--accent` 并加 `0 0 0 3px var(--accent-soft)`。
- 焦点环统一为 `outline: 2px solid var(--accent); outline-offset: 2px`。
- 状态标签：高 22px，圆角 999px，12px / 600，“浅底 + 状态文字色”，前面带 6px 圆点。

### 3.3 浅色侧栏规格

| 项 | 规格 |
|---|---|
| 宽度 | 208px；900–1180px 宽时折叠为 64px 图标栏（图标加 `title` 提示）；900px 以下沿用现有抽屉 |
| 定位 | `position: sticky; top: 0; height: 100vh; height: 100dvh; overflow-y: auto; overscroll-behavior: contain` |
| 背景 / 右边线 | `--sidebar` / `1px solid var(--line)` |
| 品牌区 | 品牌标志改用 `light` 变体（陶土红 + 金），文字 `--ink` 16px / 600 |
| 导航项 | 高 36px，圆角 `--r-control`，文字 `--ink-2` 14px，图标 18px |
| 悬停 | 背景 `rgba(31, 35, 40, .05)`，文字 `--ink` |
| 当前项 | 背景 `--accent-soft`，文字 `--accent` 600，左侧 3px `--accent` 指示条 |
| 分组 | 主导航 5 项和系统 2 项之间用 1px `--line` 分隔，不显示分组标题 |
| 底部 | 健康状态：圆点 + “服务正常 / 运行异常”，链接到 `/health`；异常时仍在页面顶部显示提示 |
| 移动端顶栏 | 背景 `--surface`，下边线 `--line`，文字 `--ink` |

### 3.4 页面骨架

```text
┌──────────┬────────────────────────────────────────────────┐
│ ⌂ home   │  首页 / 演示群                     [次级] [主按钮] │ 页头
│ agent    │  演示群                                          │
│          │  群聊 · 待提炼 1 · 提炼失败 0                     │ 一行元信息
│ 首页      │  [知识页] [原始条目] [提炼失败] [规则与治理]        │ 分区标签页
│ 工作      │  ──────────────────────────────────────────────  │
│ 学习      │                                                 │
│ 助手      │  内容区：列表最大宽度 960px，表单最大宽度 720px      │
│ 飞书      │                                                 │
│ ──────    │                                                 │
│ 运行      │                                                 │
│ 设置      │                                                 │
│ ● 服务正常 │                                                 │
└──────────┴────────────────────────────────────────────────┘
```

内容区左对齐，左内边距 32px；Agent 工作台继续使用全宽三栏布局。

### 3.5 组件清单（`packages/web/src/ui/`）

| 文件 / 组件 | 签名（示意） | 替代的现有写法 |
|---|---|---|
| `styles.ts` | 导出唯一的 CSS 字符串（令牌 + 基础样式 + 组件样式） | 17 个文件里的 `<style>` |
| `pageHeader` | `({ crumbs, title, meta?, primary?, secondary? })` | `h1` + `.subtitle` + `.collection-heading` |
| `tabs` | `(items: { key, label, href, count? }[], active)`，服务端渲染的链接 | 平铺按钮行、质量页的两层按钮 |
| `statusPill` | `(kind: "ok" \| "warn" \| "danger" \| "info" \| "neutral", label)` | 5 套状态标签 |
| `dataList` / `listRow` | `listRow({ href?, title, meta?, note?, status?, actions? })` | `home-item`、`work-list`、`collection-list`、`space-catalog` |
| `emptyState` | `({ title, body?, action? })` | `.empty`、`card muted` |
| `field` | `({ id, label, hint?, error?, control })`，自动生成 `aria-describedby` / `aria-invalid` | 各表单各自的写法 |
| `formSection` | `({ title, description?, children })`，`h2` + 分隔线 | `fieldset` + `legend` |
| `stickySaveBar` | 底部固定的保存栏，沿用现有“有改动才启用”逻辑 | `.settings-actions` |
| `drawer` | 原生 `<dialog>` 侧边抽屉；不支持 JS 时退化为页内展开 | `details` 内嵌表单 |
| `disclosure` | “了解更多”折叠区 | 零散的 `details` |
| `button` / `linkButton` | `kind: "primary" \| "secondary" \| "ghost" \| "danger"` | `button.secondary`、黑色按钮 |

---

## 4. 信息架构

### 4.1 导航：13 个入口合并为 7 个

所有 URL 不变。各路由继续向 `layout()` 传入现有的 `active` key；由 `layout` 把 key 映射到导航分区，并自动渲染该分区的标签页。

```ts
// packages/web/src/layout.ts（示意）
const SECTIONS = [
  { key: "home",       label: "首页", href: "/",             members: ["spaces"] },
  { key: "work",       label: "工作", href: "/work",         members: ["work", "tasks", "reminders"] },
  { key: "learning",   label: "学习", href: "/learning",     members: ["learning"] },
  { key: "assistants", label: "助手", href: "/agents",       members: ["agents", "skills"] },
  { key: "feishu",     label: "飞书", href: "/integrations", members: ["integrations"] },
  "divider",
  { key: "ops",        label: "运行", href: "/health",       members: ["health", "quality", "logs"] },
  { key: "settings",   label: "设置", href: "/settings",     members: ["settings", "governance"] },
] as const;

const SECTION_TABS = {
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
```

### 4.2 路由与位置对照

| 原 URL（不变） | 现有 active key | 导航分区 › 标签页 |
|---|---|---|
| `/`、`/spaces/**` | `spaces` | 首页 |
| `/work`、`/work/:id` | `work` | 工作 › 事项 |
| `/tasks`、`/tasks/**` | `tasks` | 工作 › 研究任务 |
| `/reminders` | `reminders` | 工作 › 提醒 |
| `/learning`、`/learning/:id` | `learning` | 学习 |
| `/agents`、`/agents/**`、`/chats/runs/**` | `agents` | 助手 › Agent |
| `/skills` | `skills` | 助手 › 技能 |
| `/integrations`、`/integrations/**` | `integrations` | 飞书 |
| `/health`、`/health/dream-runs` | `health` | 运行 › 状态 |
| `/quality`、`/quality/**` | `quality` | 运行 › 质量 |
| `/logs` | `logs` | 运行 › 调用日志 |
| `/settings` | `settings` | 设置 › 常规 |
| `/governance` | `governance` | 设置 › 数据与备份 |
| `/setup` | （独立布局 `setupLayout`） | 不进入导航 |

实施 P1 时先核对 `app.ts` 中每处 `layout()` 调用传入的 `active` key，补齐遗漏并为每条路由补充选中态测试。

---

## 5. 逐页规格

### 5.1 首页 `/`（`views.ts` `spaceListView`）
- 页头：标题“首页” + 一行概况（服务状态、待提炼总数、待处理数）。今日调用次数和成本仅在已有现成数据接口时显示，不为此新增查询。
- “待我处理”置顶；为空时用 `emptyState`：“没有需要你处理的事项”。
- 知识空间：`dataList`，每行显示名称、群聊 / 私聊、知识页数、待提炼数、上次提炼时间；行尾 `ghost` 按钮“提问”。
- 运行动态最多 3 条 + “查看全部”（`/agents/activity`）。
- 没有空间时保留现有的“建立第一个知识空间”引导，改用 `emptyState` 样式。

### 5.2 知识空间 `/spaces/:space`（`spaceDetailView`）
- 页头：主按钮“向空间提问”，次级按钮“导入资料”（打开 `drawer`），`ghost` 按钮“空间设置”（打开 `drawer`，内容为现有“空间设置与维护”折叠区的全部内容）。
- 元信息一行：群聊 / 个人 · 待提炼 N · 提炼失败 N（有失败时用 `warn` 色）。
- 标签页（链接到现有路由）：知识页 `/spaces/:space` · 原始条目 `/raw` · 提炼失败 `/quarantine` · 规则与治理 `/governance`。
- 搜索框移到知识页列表上方，与列表左对齐。
- 知识地图和知识页使用同一种 `dataList`，类型改成行尾的 `statusPill(neutral)`。

### 5.3 向空间提问 `/spaces/:space/ask`（`askView`）
- 修复 B2；输入框改为可自动增高的 `textarea`（Enter 提交，Shift+Enter 换行），表单字段名 `q` 不变。
- 回答区：来源标签（知识库 / 通用）+ 正文 + 引用列表；反馈按钮改成一行 `ghost` 按钮。
- 删除行内 `style=""`。

### 5.4 工作分区
**列表（`/work`、`/tasks`）**
- 有条目时显示列表，页头主按钮为“新建”；没有条目时显示 `emptyState`（说明 + “新建”按钮），不再直接打开新建表单。
- 工作事项保留现有“需要处理 / 执行与排队 / 其他事项”分组，统一使用 `listRow` + `statusPill`。

**新建 / 编辑表单**
- 去掉左侧只含“＋ 新建”的列表栏；表单单列，最大宽度 720px。
- 研究任务分组：基本信息（名称、研究主题、目标空间）/ 执行计划（周期、星期、时间）/ 通知与提炼（三个开关）/ 高级（最长运行时间，默认收起）。“首次预计运行”放在提交按钮左侧。
- 工作事项字段改中文：`Brief` → 目标与验收标准，`Runbook` → 操作步骤；字段 `name` 属性不变。
- 去掉 `.work-editor` 的横线背景纹理和左侧色条。

**工作事项详情（`/work/:id`）**
- 只统一样式：验收区（接受 / 驳回 + 必填原因）、时间线、指标块改用令牌；指标数字去掉等宽字体。
- 不改变任何状态判断和表单字段。

**提醒（`/reminders`）**：列表 + `emptyState`（说明可在飞书里说“明天上午 9 点提醒我开会”）。

### 5.5 助手分区
**Agent（`agent-workbench-view.ts` / `agent-overview-view.ts`）**
- 保留三栏工作台；把 166 个硬编码色值换成令牌；“编辑配置”按钮从黑色改为 `primary`。
- 修复 B5：760–900px 扣除 `.mobile-bar` 高度，移动端取消多余 `min-height: 100vh`，只保留单一滚动容器。
- 编辑表单分三组：身份（名称、职责说明）/ 模型（Provider、模型、推理强度）/ 执行权限（可用范围、执行权限、工作目录、技能）。
- 字段标签改中文：`Instruction` → 职责说明，`Visibility` → 可用范围，`Permission` → 执行权限，`Workdir` → 工作目录，`Skills` → 技能。
- “完全访问”选中时在字段下方显示 `danger-soft` 提示框，现有风险说明文字保留。

**技能（`skill-inventory-view.ts`）**
- 删除英文眉标、绿色说明框和四个大数字卡片，改成一行统计：“共享技能 N · 已被 Agent 使用 N · 有问题 N”。
- 默认显示“已被使用”和“有问题”的技能；其余放进“其他 N 个可用技能”折叠区。搜索时自动展开并过滤。
- 表格去掉等宽来源标签，来源以次要文字显示。

### 5.6 飞书 `/integrations`（`integrations-view.ts`）
- 三段：机器人（一行：名称 + 状态标签 + 操作）、已连接的群（`dataList`，点击“设置”在 `drawer` 中编辑，表单 `action` 不变）、待确认的群。
- 权限申请说明和品牌头像下载移入 `disclosure`（“连接说明”）。
- 英文“Topic reply”改为“在话题中回复”。

### 5.7 运行分区
- **状态 `/health`**：服务可用性大字保留；组件改成每行一个，带状态圆点；“正常组件”默认收起，异常组件默认展开；提炼任务区沿用现有内容。
- **质量 `/quality`**：两层按钮改为一层标签页（问答反馈 / Agent 知识反馈）+ 筛选分段控件（待处理 / 已解决）。
- **调用日志 `/logs`**：`emptyState`（“调用发生后会记录在这里” + 链接到首页）；有数据时表格加粘性表头。

### 5.8 设置分区
**常规 `/settings`（`settings-view.ts`）**
- 修复 B3（三个输入框补 `type="text"`）、B4（`fieldset` + `legend` 改为 `formSection`）与 B6（MCP 代码块文字可读性）。
- 页内分区导航：默认 Agent / 提炼模型 / 运行策略 / 数据与系统 / 数据目录 / 本地接入（MCP）。所有字段保留在同一个 `<form method="post" action="/settings">` 中，只做显示切换，避免提交时丢失字段；数据目录表单 `/settings/data-directory` 保持独立。
- 每个字段提示压缩到一行；数据目录的长说明保留首段，其余放进 `disclosure`。
- 保存按钮放进 `stickySaveBar`。

**数据与备份 `/governance`（`governanceView`）**
- v2–v25 说明压缩为一句：“接受 homeagent.space v1–v25 归档；恢复时不导入本机分派队列、计划回执门禁和执行准入，已有同名空间不会被覆盖。”完整变更记录放进 `disclosure`（“查看各版本包含的内容”）。
- 空间数据表：删除按钮改成行尾 `ghost` 危险样式，保留现有确认流程。

### 5.9 学习 `/learning`
- 保留“学习地图”的叙事结构和信息内容。
- 去掉宋体、英文眉标和米色底，改用全站令牌；进度、画像中的大数字可保留大字号，颜色限定为 `--ink` 和 `--accent`。

### 5.10 首次设置 `/setup`（`setup-view.ts`）
- 全站唯一保留品牌表现力的页面：保留大标题和左侧步骤导航。
- 墨绿换成陶土红（主按钮、已完成步骤）和金色（当前步骤光晕）；底色改为 `--bg`，只在右侧卡片后加一层品牌色的极淡径向光晕。
- 英文眉标“YOUR MEMORY, AWAKE”“03 · FEISHU”改为中文步骤编号（“第 3 步，共 5 步”）。

---

## 6. 实施手册

### P0 立即修复（约 0.5–1 天，可单独提交）

| 任务 | 文件 | 做法 |
|---|---|---|
| B1 侧栏溢出 | `layout.ts` | 取消 `body { height: 100% }` 限制改用 `min-height: 100%`；桌面端 `nav.rail { position: sticky; top: 0; height: 100vh; height: 100dvh; overflow-y: auto; overscroll-behavior: contain; align-self: flex-start; }`，去掉 `min-height: 100vh`；移动端 `@media (max-width: 900px)` 重置无 JS 态定位，保留抽屉滚动 |
| B2 提问按钮折行 | `layout.ts` | `.actions > input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]) { flex: 1 1 200px; min-width: 0; }`；`.actions > button, .actions > .btn { flex: 0 0 auto; white-space: nowrap; }` |
| B3 模型输入框无样式 | `settings-view.ts`、`layout.ts` | 三个提炼模型 `<input>` 补 `type="text"`；全局输入选择器改为 `input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset])` |
| B4 legend 错位 | `layout.ts` | 给 `.settings-section legend` 设置 `float: left; width: 100%; padding: 0; margin: 0 0 8px;` 及 `.settings-section legend + * { clear: both; }`，使标题位于卡片内部顶部，不压边框线（保留语义化 `<fieldset>`/`<legend>`，彻底替换留待 P2） |
| B5 Agent 页双滚动条 | `agent-workbench-view.ts` | 760–900px 视口扣除 56px `.mobile-bar` 高度；`<= 759px` 将 `.agent-pane` 的 `min-height` 改为 `0`、`main.agent-page` 与 `.agent-workbench` 改为 `min-height: calc(100dvh - 56px)` |
| B6 `.contentbox` 白底浅字 | `layout.ts` | `.contentbox` 补 `color: var(--fg);`，修复 `<pre class="contentbox">` 继承 `pre` 浅色字的问题 |
| 治理页长文案 | `views.ts` | 恢复空间压缩为一句摘要，完整 v2–v25 说明放进 `<details>` |
| 空列表直接进新建表单 | `app.ts`、`views.ts` | `/tasks` 与 `/work` 在空列表且无 `?new=1` 时渲染 `tasksIndexView` / `workIndexView` 的空状态及“新建”按钮；`tasksView` / `workItemsView` 在没有既有条目时隐藏左侧空 `.listcol` |

**回归测试**：每项对应渲染与路由回归断言。

### P1 设计系统与骨架（约 2–3 天）

1. 新建 `packages/web/src/ui/styles.ts`：写入 3.2 节的令牌 + 基础元素样式 + 组件样式。
2. `app.ts` 新增 `GET /assets/admin.css`：返回 `styles.ts` 内容，URL 带内容哈希（`?v=<hash>`），响应头 `Cache-Control: public, max-age=31536000, immutable`。`layout.ts` 与 `setupLayout` 改用 `<link rel="stylesheet">` 引入。
3. 新建 `packages/web/src/ui/components.ts`，实现 3.5 节基础组件（`pageHeader`、`tabs`、`statusPill`、`emptyState`、`button` 等）。
4. 改造 `layout.ts`：浅色侧栏（3.3 节）、`SECTIONS` / `SECTION_TABS`（4.1 节）、侧栏底部健康状态、内容区左对齐。
5. 过渡映射：旧类名（`.card`、`.btn`、`button.secondary`、`.badge.*`、`.tag`、`.flash`、`.muted`、`.empty`、`table`）引用新令牌。
6. `brand-mark.ts` 侧栏改用浅色变体，并确认 `bun run verify:brand` 通过。
7. 测试：每个原 URL 返回 200、对应分区和标签页选中正确；侧栏只有 7 个入口。

### P2 逐页改造（约 4–6 天，每页单独提交）

建议顺序：首页 → 知识空间（含提问、原始条目、提炼失败）→ 工作分区 → 助手分区 → 飞书 → 运行分区 → 设置分区 → 学习 → 首次设置。

每页完成标准：
- 页面只通过 `ui/` 组件和令牌渲染，删除该页 `<style>` 块和行内 `style=""`
- 按第 5 节规格调整结构与中文文案
- 该页所有 POST 表单的 `action` 和字段 `name` 不变（有测试断言）
- 1440×900、1366×650、390×844 三种尺寸截图检查通过
- 相关测试和 `bun run typecheck` 通过

顺带把 `views.ts` 按领域拆分为 `views/spaces.ts`、`views/work.ts`、`views/tasks.ts`、`views/ops.ts` 等（仅移文件，不改行为，单独提交）。P2 结束时新增守护测试：扫描 `packages/web/src/**/*.ts`（排除 `ui/` 与 `*.test.ts`），断言不再包含 `<style` 和硬编码 `#RRGGBB` 色值。

### P3 体验增强（可选，约 2 天）

- `Ctrl+K` 快速跳转（空间 / Agent / 研究任务 / 工作事项，数据来自页面轻量 JSON，不新增接口）。
- 深色模式（`[data-theme=dark]` 令牌，跟随 `prefers-color-scheme`）。
- 列表键盘导航（J / K 切换，Enter 打开）。
- 调用日志前端筛选。

---

## 7. 测试与验收清单

### 自动化
- [ ] 每个原 URL 返回 200，导航分区和标签页选中正确（覆盖 4.2 节全部行）
- [ ] 所有 POST 表单的 `action` 和字段 `name` 与改造前一致
- [ ] B1–B6 与空列表行为各有回归断言
- [ ] P2 完成后：视图文件中没有 `<style` 和硬编码色值
- [ ] `bun test packages/web`、`bun run typecheck`；品牌相关改动运行 `bun run verify:brand`
- [ ] 改动公共骨架后，在 Ubuntu / macOS 上运行完整 `bun test`

### 人工 / 视觉
- [ ] 新增 `scripts/ui-snapshots.ts`：在隔离数据目录中启动 dev server，截取 1440×900、1366×650、390×844 三种尺寸（不加入 CI）
- [ ] 键盘可完成全部操作，焦点环可见
- [ ] 开启 `prefers-reduced-motion` 时无动画
- [ ] 正文、次要文字与按钮对比度满足 WCAG AA

### 量化目标

| 指标 | 现在 | 目标 |
|---|---|---|
| 导航入口 | 13 | 7 |
| 视觉语言 | 6 套 | 1 套 |
| 样式来源 | 17 个文件，20 多个 `<style>` 块 | 1 个样式表 |
| 每页内联 CSS | 约 25–30KB | 0（样式表缓存后只下载一次） |
| 技能页默认高度 | 约 14,000px | 不超过一屏半 |
| 低高度视口（650px）侧栏 | 底部 3 项不可见 | 完整可见 |

### 文档
- [ ] `README.md`：更新导航说明和界面截图
- [ ] 新增 `/assets/admin.css` 路由后在 README 的 Web 部分说明（无需更新 `CONTEXT.md`）

---

## 8. 风险与注意事项

| 风险 | 应对 |
|---|---|
| 现有测试直接断言 HTML 文本 | 文案调整与结构调整分开提交；优先断言用户可见行为而非类名 |
| 设置页拆成多面板时可能丢失未显示字段 | 所有字段保留在同一个表单内，只做显示切换 |
| 抽屉依赖 JS | `<dialog>` 不可用时退化为页内展开，表单仍可提交 |
| 合并导航后找不到原入口 | 标签页沿用原页面名称；原 URL 直接定位到对应标签页 |
| 改色影响品牌校验 | 品牌标志资源本身不改，只切换变体；改动后运行 `verify:brand` |
| 误改工作事项 / 任务审批语义 | 这两处只改样式，评审时核对状态判断与表单字段 |
| Windows 上部分测试不代表可发布 | 按 AGENTS.md 如实说明平台差异，在 Ubuntu / macOS 运行完整套件 |

---

## 9. 未决事项

1. **P3 取舍**：快速跳转、深色模式、键盘导航在 P2 完成后再决定。
2. **首页今日概况数据源**：P2 实施首页时核对是否已有今日调用次数与成本的现成接口；没有则只显示服务状态、待提炼数和待处理数。
