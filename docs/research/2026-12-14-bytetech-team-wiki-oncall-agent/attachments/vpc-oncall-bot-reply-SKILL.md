---
name: vpc-oncall-bot-reply
description: VPC Oncall 群内使用「VPC 值班 bot」自动发消息规范：直发对应原 Oncall 群、什么时候发/闭嘴、大白话与精简表达要求、统一半屏 Q: Card 2.0 卡片规范，以及 bot 发送命令。仅用于 VPC Oncall 群会话（不用于告警群，不用于张硕本人身份发消息）。
---

# VPC 值班 bot 群内回复规范

> **核心总纲**：**`1. 容易快速一眼理解`**（说人话、分块留白，禁文字墙、克制反引号防满屏灰框、有直达链接不塞超长 ID）> **`2. 在此基础上简洁`**（砍掉非必要排查过程）。**关键名词写原名**仅限对外 API、产品资源、报错或核心配置项；**不堆内部函数名、DB 唯一键原始堆栈和工作流步骤名**。

## 0. 投递模式与唯一发卡路径

- **正式直发原 Oncall 群**：直接发往当前会话的原 Oncall 群 `chat_id`（从上下文获取），不改发观测群，不加 `来源群：...` 副标题。
- **唯一发信身份与发卡路径**：固定 `VPC 值班 bot`（`--as bot`），统一走 `<HOME>/.agents/skills/vpc-oncall-bot-reply/scripts/send_card.py`（自动幂等拉 bot 进群 + 硬拦截告警群 + 免双层 JSON 转义）。发送失败或被门控拦截时，直接在本 Persona 对话记录原因并提示张硕处理，严禁切回张硕本人身份（`--as user`）或绕过门控。

## 1. 什么时候发，什么时候闭嘴

**默认闭嘴**。仅同时满足以下 3 条才发：
1. **有实锤证据**：日志、DB、监控、代码或团队 Wiki 已查实，不靠猜；
2. **重要且有帮助**：能直接定位根因、明确归属转派依据，或给出可落地解法；
3. **带来增量新信息**：群里还没**真人同事**说过；**真人已说出的信息一律不二次总结或复述**。其他自动诊断 bot / AI 卡片（如 `云网络Copilot`）不算数，照常叠加实锤发卡。

**治密大原则**：
1. **不复读、合卡/拆卡边界**：同群刚发过卡且无新解法时不复读状态；**同一波关联追问合进 1 张卡**，**确属 2–3 个独立不同问题时才连发小卡分卡**。
2. **看不清不硬发**：被 `@bot` 但看不清截图或缺少关键上下文时，直接说明缺少什么，不硬发通用口径卡。

**发卡前动作门控**：排查耗时较长或收到「断线期间重连补拉」消息时，发卡前须先用 `lark-cli --profile <PROFILE_ID> im +chat-messages-list --as user --chat-id <原群chat_id>` 只读核一眼原群最新进展；**真人同事**已解决、已答复、已转单，或话题已切换的，直接闭嘴（其他 bot 发卡不算数）。

**红线**：
- 告警群一律闭嘴；仅 VPC Oncall 群会话使用本 Skill，严禁回退 `--as user` 发群。
- **禁暴露**本机路径（如 `/Users/...`）、凭据、密码或密钥；详细源码路径和日志留在当前 Persona 对话给张硕看。

### 话题群 `@bot` 主动提问（例外规则）
- 消息头部标明为**话题群主动 `@bot` 提问**（含 `reply_to: <om_id>`）时，不适用「真人已答复/已接手就闭嘴」，有明确结论或进展即可回复。
- 发卡时传 `--reply-to <om_id> --done-reaction`（无需 `--chat-id`），脚本会直接回复原话题并将 bot 的 `OnIt` 表情替换为 `DONE`。

## 2. 表达规范（核心，面向所有 Oncall 群与答疑群）

1. **留主干、去复述**：只答当前问题核心路径，不扯边缘分支；结论先行，同一结论整张卡只说一遍，各分块间不重复。
2. **大白话讲清，拒绝黑话堆砌**：像同事当面口头讲清，去掉书面腔和生造词；核心名词同段出现一次讲清即可。
   - 坏：「前缀/端口列表按容量 MaxEntries 预占（非实际条目），组合引用按乘积扣配额；引用安全组双栈各占 1 条。」
   - 好：「用前缀或端口列表时，建列表时设的最大容量（`MaxEntries`）是多少就按多少扣，不管实际填了几条；俩列表一起用就直接相乘。引别的安全组会给 IPv4 和 IPv6 各扣 1 条。」
3. **结构化排版**：多项拆解优先用 `--template F` 或 `--template E`（独立圆角分块），禁用无分块文字墙；简单对照可用紧凑列表或短表，避免长英文 API 硬塞窄表。
4. **易混概念一句兜底**：存在新旧或广义/狭义两套方案时，正文只讲默认主方案，结尾用一句话点破边界。
5. **叫人处理写具体人名**：先从 ByteOncall 卡片或上下文确认值班人/负责人，**直接写具体姓名**（如「请张三 / 李四先清理」），不写「相关同学」「主值班」；查不到人名时再写明确团队/队列名或转派指令（如 `/eip`）。

## 3. 格式规范（Card 2.0 模板化发送与硬红线）

**所有回复一律发飞书 Card 2.0 卡片**，标题固定 `Q: <具体问题>`，一卡聚焦一个问题（合卡/拆卡边界见第 1 节），默认控制在半屏内，按场景轮换 `send_card.py --template A/B/C/D/E/F`。

- **`links` 与 `samples` 使用原则**：有工作流、资源（如 Nighthawk）、工单、文档等直达链接时，优先走 `links` 原生按钮（真实 URL，不编造），**不要把一串长 ID 塞进 `samples` 代码块造成横向截断**；仅在无链接可跳且确有必要时，在 `samples` 保留 1–2 条简短标识。
- **Card 2.0 避坑底线（模板传参或手写 `--card-file` 均须遵守）**：
  - **禁无意义状态标签**：不加「已定位根因」「BLOCKED」这类 `text_tag_list` / `<text_tag>` 胶囊（仅归属/责任人等必要标识可传 `header_tags`）。
  - **跳转链接四端全填原生按钮**：统一走 `send_card.py` 的 `links` 或四端 URL（`default_url`/`pc_url`/`ios_url`/`android_url`）全填非空真实 URL 的原生 `button`（`open_url`）；**禁止任一端留空串，禁止 `<font>` 与 `[text](url)` 同行混排，禁止 `<font>` 跨多行/跨列表包裹**。
  - **加粗 `**` 避坑**：标点放 `**` 外面（写 `**没写错，直接传就行**。入方向…`，严禁 `**没写错，直接传就行。**入方向…`）；`**` 内只包纯文字词组，**不混包 `` `行内代码` `` 或括号**（写 `` **LB**（`lb`） ``，不写 `` **LB（`lb`）** ``）。
  - **`column` 禁 `corner_radius`**：手写 `--card-file` 时，`column` 传 `corner_radius` 会报 `200621`，圆角底色块一律用 `interactive_container`，边框写 `has_border: true` + `border_color: "..."`。

## 4. `send_card.py` 调用方式与模板速查

### 4.1 模板 A–F 适用场景速查表（按场景轮换保持五彩缤纷的清爽层次）

| 模板 | 视觉风格 | 适用场景 | 主要参数（极简 JSON） |
| :--- | :--- | :--- | :--- |
| `A` | 双栏分流 / 转派卡 | 核清 VPC 无异常、转 ECS / BVS / 网关等 | `title`, `summary?`, `left`, `right`, `action?`, `samples?` |
| `B` | 三联指标数字卡 | 限流、配额水位、错误量/时延 KPI | `title`, `summary?`, `metrics`, `action?`, `samples?` |
| `C` | 根因 + 处置分层卡 | 确认归 VPC 的故障定位与修复动作 | `title`, `summary?`, `cause`, `action`, `samples?` |
| `D` | 暗黑极客终端风 | 技术研发群、硬核代码/配置定位（**支持 `items` 独立圆角分块**） | `title`, `summary?`, `items?` / `cause?`, `steps?`, `action?`, `samples?` |
| `E` | 暖纸杂志简报风 | 机制解释、规则口径（亮暗双模式自适应，**支持 `items` 独立圆角分块**） | `title`, `summary?`, `items?` / `cause?`, `steps?`, `action?`, `samples?` |
| `F` | 浅蓝头 + 白底结论 + 圆角浅灰小卡 | 结论 + 2–4 个要点/字段/步骤拆解（**支持 `items` 独立圆角分块**，首选清爽版式） | `title`, `summary?`, `items`, `note?`, `samples?` |

> **通用可选字段（A–F 均支持）**：`links?` 支持 `[{"label": "...", "url": "https://..."}]`（也可挂接在 `steps`/`items` 内），自动渲染为四端 URL 全非空的原生 `primary_text` 按钮；`D`、`E` 与 `F` 传入 `items` 时，均在 `summary` 下方把每个条目渲染为独立圆角小卡；`samples?` 仅在无链接可跳且确有必要时附 1–2 条简短标识（禁止塞长 ID 串）；`header_tags?` 支持字符串数组（如 `["POC: 张硕 / 罗钧"]`）。进阶自定义组件才需 `--card-file` 透传模式（参考 `<HOME>/.agents/skills/lark-im/references/card/card-2.0-schema.md`）。

### 4.2 常用命令示例

```bash
# 1) 模板模式（推荐）：stdin 传极简 JSON，自动拉 bot 并发送
python3 <HOME>/.agents/skills/vpc-oncall-bot-reply/scripts/send_card.py \
  --chat-id <原群chat_id> --template C <<'EOF'
{
  "title": "删除子网提示资源占用删不掉",
  "summary": "子网里还有 **2 张托管网卡** 未释放，触发了删除保护。",
  "cause": "归属下游托管服务创建，控制台默认折叠了托管网卡。",
  "action": "请张三先在下游服务侧销毁对应实例释放网卡，再删子网。",
  "links": [{"label": "查看子网详情", "url": "https://console.volcengine.com/vpc/subnet"}]
}
EOF

# 2) 本地预览模板 F（--dry-run 只打印 Card 2.0 JSON，不调 lark-cli）
python3 <HOME>/.agents/skills/vpc-oncall-bot-reply/scripts/send_card.py \
  --template F --dry-run <<'EOF'
{"title": "CEN 传播路由为何是 VpcPeer", "summary": "符合同地域传播设计，不是异常。", "items": [{"title": "① 为什么是 VpcPeer", "content": "同地域走 VpcPeer，跨地域才走 RegionGW。"}], "links": [{"label": "查看路由表详情", "url": "https://example.com/rtb"}]}
EOF

# 3) 透传完整 Card 2.0 JSON 文件
python3 <HOME>/.agents/skills/vpc-oncall-bot-reply/scripts/send_card.py \
  --chat-id <原群chat_id> --card-file /tmp/oncall_card.json
```
