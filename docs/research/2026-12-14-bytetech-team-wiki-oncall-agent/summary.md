# 精要提炼：《从 0 建起团队知识库，让 Agent 替你值班》

- **来源**：ByteTech 文章 [`7719028665857622050`](https://bytetech.info/articles/7719028665857622050#DD3PdnjbNoFN0oxDUzucqUBRngh)（作者：张硕 / 字节 VPC 管控团队）
- **完整原文与附件**：[article.md](./article.md)、[`attachments/`](./attachments/)（含 8 份原始 `AGENTS.md` / `SKILL.md` / `MAINTAIN.md`）

---

## 一、核心结论（30 秒速览）

1. **核心公式**：**`团队 Agent = 常驻 Loop SuperAgent + 团队 LLM Wiki`**。不用造重型“大一统 AI 运维平台”（固化 Prompt + 结构化字段反而扼杀 AI Native 能力，沦为 AI Slop），接受“草台班子”：一个 SuperAgent 接进飞书 + 一份高质量 Git 管理的团队 Wiki，有问题 `@` 它、有结论发卡片。
2. **核心原则**：**`Context over Control`**。人只定义**入口、资料、出口与红线**，把排查路径和编排权交给主 Agent 自主判断并分档派发 Worker。
3. **团队知识库不是技术问题，是工程与组织冷启动问题**：
   - 团队知识零碎且缺高质量文档，**不适合 RAG，更适合编译型 LLM Wiki**。
   - 破局招数：**“只扫目录、不扫正文”**收集每人视角骨架 → 拼成全局目录 → 由**唯一写者 `团队 Wiki Agent`** 通过 `git issue` 查证、追问、整页重写，人工几乎不写 md。
4. **实测成绩（12-03 ~ 12-13，10.7 天，255 次运维任务，158 次查 Wiki）**：
   - 排查定位成功率 **92.4%**（入口规范修复后升至 **97.0%**，其中线上告警 96.5%、Oncall 88.1%）；
   - AI 自主闭环率 **70.8%**，单次仅需按索引直达 **2~3.1 篇** md（全库 327 篇）；
   - 用上 Wiki 后平均排障耗时 **-39.8%**（13.8m → 8.3m），P90 **-46.9%**（35.2m → 18.7m），交互轮次 **-33.6%**，Token **-10.7%**；
   - 20 天沉淀 327 篇 md，**84.1%** 由 Agent 自动查证改写合入，Issue 到入库 P50 **2.6 小时**。

---

## 二、两大模块深度拆解

### 模块 A：值班运维 Agent 架构（`Context over Control`）

| 环节 | 实现方式 | 关键设计巧思 |
| --- | --- | --- |
| **消息接入** | 魔改开源 `lark-twin`（LarkAgentX 协议，WebSocket 长连接监听本人可见的告警群 & Oncall 群） | 一期用个人身份快速跑通，避免拉群/机器人权限摩擦；所有告警共用 1 个常驻会话，每个 Oncall 群独立 1 个会话 |
| **执行底座** | `Persona`（个人 SuperAgent），主会话只做接待/分流/验收，实操全派后台 Worker | 选它的 4 个核心理由：① 多模型分档调度；② 无沙箱、跨会话上下文互通；③ 主对话一句话规则全局即时生效；④ 飞书原生衔接 |
| **模型分档** | 主对话 / `research` / `computer` 用 `gemini-4-neon-medium`；常规排查 `ops` 用 `gemini-4-hydrogen-medium` | 快慢分层、成本与精度分离；同一问题最多派 **3 轮止损**，卡点交人拍板 |
| **输出门控** | [`vpc-oncall-bot-reply-SKILL.md`](./attachments/vpc-oncall-bot-reply-SKILL.md) 统一走 `send_card.py` 发 Card 2.0 | **默认闭嘴**（有实锤 + 有帮助 + 带来真人未说出的增量才发）；发前强查最新群消息防重复；告警群硬拦截禁言；“说人话”优先于堆黑话/代码符号 |

### 模块 B：团队 LLM Wiki 冷启动与持续维护（重点章节 `#DD3PdnjbNoFN0oxDUzucqUBRngh`）

#### 1. 架构选型：最简 L3 Git 仓库 + 6 个一级目录
- 放弃复杂商业/内部知识库平台，直接用 **团队可见的 Git 仓库**（`index.md`、`AGENTS.md`、`SCHEMA.md`、`MAINTAIN.md`、`raw/` + 6 个业务一级目录：`产品/`、`系统/`、`研发/`、`团队/`、`运维/`、`周边/`）。
- **个人 Wiki vs 团队 Wiki 分工**：个人 Wiki 记个人进展/历史结论/偏好（自由写，不先问、建后告知、不要则进 `declined.md`）；团队 Wiki 日常只读，纠错与补充一律提 `git issue`。

#### 2. 冷启动三步法（低摩擦 + 零隐私顾虑）
1. **每人扫目录（不扫正文）**：同事只需给自己的 AI 发 1 次消息跑 [`vpc-team-wiki-init.md`](./attachments/vpc-team-wiki-init.md)，脚本仅扫描元数据（文档标题、群名、Oncall 工单标题、MR 统计、AI 会话首句），15 分钟内产出 `目录.md` + `覆盖表.md`，以 `git issue` 提交。
2. **拼出全局目录骨架**：汇总所有成员视角，补齐个人权限盲区。
3. **唯一写者填正文 + 异步问答**：`团队 Wiki Agent` 轮询 issue，能自己查代码/文档/群聊的直接写完（占比 **76.5%**）；查不到的在 issue 里 `@` 对应人出**选择题**，同事再让自己的 AI 看 issue 回复 1 次即可合码。

#### 3. 持续维护的三个核心问题
- **信息从哪来**：稳定源（代码仓、周报/文档）持续追踪 + 隐性经验（成员 AI 按 Skill 定期上报 / 未来演进为 Personal Agent 间 A2A 互问）。
- **谁来维护**：**单一写者（Single Writer）**——只有常驻的 `团队 Wiki Agent` 拥有 master 写权限，人和其他 AI 一律只能提 `git issue`，避免风格分裂与多人改烂。
- **怎么维护**：全部变更走 `git issue` 生命周期（`backlog` → `in_progress` → `待确认` 异步 `@人` → `done`/`canceled`），一件事一条 issue 追踪到底。

#### 4. 五条核心维护铁律
1. **代码是 SSOT**：Wiki 不抄代码，只写“从哪看起、为什么这样设计、查出了什么”，并记录 `code_paths` + `verified_commit`。
2. **更新时整页重写（编译，不追加）**：绝不在文末打补丁、留 TODO 或修订痕迹（如“原写成…已纠正”），每次读全页+新信息后整体重写，单页迭代十几版仍保持 ~60 行短小精悍。
3. **安全与隐私硬边界**：`pre-commit` 钩子自动拦截凭据/密钥（已拦 119 处），不采集私聊和闲聊群，建立团队信任。
4. **最小化人工介入**：AI 先穷尽代码/文档/群聊；真查不到才在 issue 给选项提问，挂起超 7 天汇总给 Owner 拍板（继续等/催/关闭）。
5. **每周全库巡检**：巡检核心代码仓增量、指定研发群与周报，抽检近一周关闭的 issue 与 Oncall 回放，防止“只存在 raw 里而没进正文”或内容漂移。

---

## 三、藏在 8 份附件里的“高含金量工程秘籍”

原文正文偏重理念和流程，真正可复用的工程精华藏在附件的 Prompt / SOP 里：

1. **三独立 Agent 流水线 + 异构模型分工（[`team-wiki-MAINTAIN.md`](./attachments/team-wiki-MAINTAIN.md)）**：
   - **查证（Codex）**：只读核验、判内外边界、存 `raw/`，不写正文；
   - **写正文（Claude Opus）**：只看通过 Checklist 的查证清单 + 现有正文，整页重写，不提交；
   - **复核（Codex）**：逐句核对依据、检查是否越界写了外部服务内部实现，并执行**“说人话检查”**（生造黑话、压缩腔、修订痕迹、多余否定句一律打回）。
2. **代码缓存失效校验（[`team-wiki-AGENTS.md`](./attachments/team-wiki-AGENTS.md)）**：
   - 把 Wiki 里的代码事实明确定位为**带版本号的缓存**：引用前跑 `git log <verified_commit>..HEAD -- <code_paths>`，没变动直接用，有变动先核代码再修正 Wiki。
3. **防假阳性的三轨 Oncall 频次查法（[`team-wiki-MAINTAIN.md`](./attachments/team-wiki-MAINTAIN.md)）**：
   - 发现飞书中文搜索拆词会导致高达 **94% 假阳性**、且 2000 条截断会误导统计，因此制定了 `lark-cli` + `jq` 本地正则复筛的三轨口径（人工群讨论 / 按 `chat_id` 去重的独立 Oncall 工单群 / 按 `thread_id` 去重的线上告警群），并给出量化收录分档（高频必收 / 稳态实用 / 纯噪音推人修掉 / 孤例从严不收）。
4. **给 AI 写规则后的“无上下文审查”（[`global.md`](./attachments/global.md)）**：
   - 每次写/改 `AGENTS.md`、Skill、全局规则，必须派一个**不带当前聊天记录**的 subagent/后台任务审一遍：命令参数能不能跑通、写得清不清楚、有没有废话。
5. **从会话反向优化 `AGENTS.md`**：
   - 先用粗放提示词跑几天，再让 AI “回顾过去所有会话，分析 Wiki 使用情况并优化 `AGENTS.md`”，用真实轨迹迭代触发时机。
6. **大白话输出 + 卡片细节打磨（[`vpc-oncall-bot-reply-SKILL.md`](./attachments/vpc-oncall-bot-reply-SKILL.md)）**：
   - 把“一眼看懂”排在“简洁”之前；给出具体好/坏句式对照；强制发卡前二次回看原群防止撞车真人答复；把 Card 2.0 易踩的渲染坑（四端 URL、加粗标点位置、禁 `column` `corner_radius`）写死在脚本模板里。

---

## 四、对 HomeAgent 项目的启发与对照

这篇文章的架构与 HomeAgent（`Space` / `Raw journal` / `Knowledge page` / `Dream cycle` / 飞书接入）高度同构，可以直接吸收以下几个已经实战验证的设计点：

| 维度 | 本文 VPC 实践 | 对 HomeAgent 的启发 / 可借鉴点 | 需注意的差异边界 |
| --- | --- | --- | --- |
| **知识更新哲学** | “编译，不追加”整页重写；正文无 TODO/修订痕迹；事实只有一个主场 | Dream cycle 生成/更新 `Knowledge page` 时，优先整页重编译而非末尾追加，保持单页精简与索引直达（2~3 篇定位） | HomeAgent 需维持 `raw/records` 与 `wiki` 的权威分工与证据引用规范 |
| **代码/外部事实新鲜度** | 页面附 `code_paths` + `verified_commit`，引用前做轻量 diff 检查 | 面向研发类 Space 的 Knowledge page 可记录源引用锚点与核验基准，减少过时知识误导 | 需符合 HomeAgent 的单一 Space 与路径校验不变量 |
| **写入治理与准入** | 单一写者 Agent + `git issue` 队列 + 查证/写/复核三段分离 + 频次门槛过滤噪音 | HomeAgent 已有 `held`/`accepted`/`excluded` 准入与 Dream 队列，可借鉴“独立复核（含说人话/依据核对）”和“孤例/噪音过滤标准”来提升入库信噪比 | HomeAgent 不必引入外部 Git Issue，可复用自身 WorkAction / 治理队列机制 |
| **群聊主动回复门控** | 默认闭嘴 + 三条件（实锤/有帮助/真人未说过）+ 长耗时回复前二次读群防撞车 | 极适合优化 HomeAgent 群聊主动参与（`group-participation.ts`）：长链路排查结束后、发送回复前复核群内最新真人消息，避免过时插话或复述真人结论 | HomeAgent 需保持话题绑定与 `delivery.status=sent` 原子提交契约 |
| **隔离与权限模型** | 无沙箱、全员共享上下文、个人身份直连 `lark-twin` 换取极速落地 | 证明了“给足上下文 + 少硬编码流程”在真实排障中的高准确率与低维护成本 | HomeAgent 明确保留 Space 隔离、审批门控与受控 Provider 边界，借鉴 `Context over Control` 时应作用于**已授权 Space 内的检索与推理自由度**，而非取消 Space 或执行审批边界 |
