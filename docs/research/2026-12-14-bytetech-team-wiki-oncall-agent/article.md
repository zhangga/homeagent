# 从 0 建起团队知识库，让 Agent 替你值班

- **原文链接**：<https://bytetech.info/articles/7719028665857622050#DD3PdnjbNoFN0oxDUzucqUBRngh>
- **源飞书文档**：<https://bytedance.larkoffice.com/wiki/DnLYwsCt4ihr5dkjOfXcxaZjnZg>（Docx Token: `B12xdJl9motOoSxxltzcH9fQnSd`，Revision: `4270`）
- **作者**：张硕（Data-基础设施-网络-云网络-VPC产品-VPC管控）
- **标签**：RAG/记忆系统、Agentic AI
- **摘要**：团队知识库、团队 Agent，谁都想要，谁都在问，真跑起来的没几个。我觉得我探出了一条路，你可以试试。
- **保存日期**：2026-12-14
- **说明**：正文来自源飞书文档完整内容；原文档中 7 处内嵌 HTML 图卡（ISV block）已完整还原为结构化文本/表格，8 份原文附件已完整保存在 [`attachments/`](./attachments/) 目录。

> 💡 如果你不关心值班运维 Agent，只想看团队知识库，可以直接跳到[第二章节](#我们的团队-wiki-是怎么做的)。

---

## 一、AI 接入 Oncall / 告警

### 效果预览

最近我给团队（VPC）上线了一个值班 bot，能在 Oncall 期间自动回复群里的消息，也会每天定时总结当天的告警。

跟常规的运维 Agent 相比可以说是断档领先，用过的都说好，主要提升在两点：

- **准确率高**：目前观察下来基本 100% 正确；
- **说人话**：表述简洁准确，一眼就能看懂。

但它也有一个很大的问题：处理速度很慢，通常要 6min 左右，目前算是用时间换效果。

- *[配图 1：oncall 自动回复问题]*
- *[配图 2：定时总结当天告警信息]*

### Agent 值班处理流程

整条链路可以用下面这张图概括：接飞书消息、AI 分析处理、输出。

> **【内嵌图卡 1：一条消息怎么处理的全过程】**
> - **IN 飞书消息（告警 · Oncall 群）** → `lark-twin` 个人身份 + 自定义插件
> - **Persona 单会话 · 4 步**（告警 → 常驻会话；每个 Oncall 群 → 独立会话）：
>   1. `01 启动加载`
>   2. `02 收到消息`
>   3. `03 派 Worker 并行查`
>   4. `04 判断与沉淀`
> - **OUT · A（Oncall 群）**：AI 决定回不回，调 Skill 发卡片
> - **OUT · B（告警）**：定时发汇总卡片

> 先说明一点：Agent 处理全程用的都是我的个人身份，比如拉取飞书消息，调用 bytedcli 等，也运行在本地。这是一期为了快速上线，后续考虑调整成规范方案。

#### 1. 接收指定飞书消息

首先是 AI 怎么接到消息，这里用的是 `lark-twin`。

> [`lark-twin`](https://github.com/deadwood1998/lark-twin) 是一个第三方开源项目（协议层来自 [LarkAgentX](https://github.com/cv-cat/LarkAgentX)），能直接用本人飞书账号收发消息，不用另建机器人。原理是模拟飞书网页版：扫码登录拿到 Cookie，伪装成网页版连上飞书的消息 WebSocket 收消息，走网页版的 HTTP 接口发消息。估计不少人在飞书群里见过 `/ai xxx` 这种 AI 召唤术，底层用的就是 LarkAgentX。
>
> *[配图说明：飞书群内输入 `/agent 总结群里最近的2000条消息`，Agent 返回当日 10:47–20:37 的核心讨论主线总结与“回复话题”按钮。]*

我在 `lark-twin` 的基础上魔改了一下：让它监听所有 Oncall 群和告警群的消息，再把消息送进 Persona 内部的 Agent 去处理。

`lark-twin` 基于长连接实现，收消息更快；理论上用 `lark-cli` 轮询也能做到。

#### 2. AI 分析处理

AI 运维的核心其实就是 Agent Loop。

我们用一个或多个 `SuperAgent` 来处理所有问题，它们都运行在 Persona 里（Persona 下一节再介绍）：

- 所有告警对应同一个 `Agent`；
- 每个 Oncall 群各自对应一个 `Agent`。

*[配图说明：左侧为 VPC 值班群会话记录；告警消息统一进入“1 个告警 SuperAgent”推进排查进度；各 Oncall 群分别路由到“一群 Oncall SuperAgent”的独立会话。]*

每个 Agent 的会话里，一条消息都会走同样的 4 步：

1. 启动加载：规则、记忆索引、Skill 目录先装进上下文；
2. 收到消息；
3. 分活干完：Persona 在后台调度 Worker，并行去查日志、指标、DB、代码和 Wiki，查完再验收；
4. 判断要不要发消息、发到哪，值得记的顺手沉淀下来。

整体工作逻辑上，**我们以 `Context over Control` 为原则**：给足上下文，不写死流程，让一个主 Agent 自己判断该怎么干。

模型配置如下（`SuperAgent` 可以自己把活派给不同档位的 Worker Agent）：

| 角色/预设 | 模型 | 干什么用 |
| --- | --- | --- |
| 主对话 / 默认 Agent | `gemini-4-neon-medium` | 入口接待、分流、验收、默认编程 Agent |
| `ops` | `gemini-4-hydrogen-medium` | 常规值班排查、跑脚本、汇总、看板更新（快） |
| `research` | `gemini-4-neon-medium` | 复杂疑难根因调查排查 |
| `computer` | `gemini-4-neon-medium` | 操作浏览器或控制台（需授权） |

给 Agent 的 Context 如下：

> 内容比较多，但整体上就是提供了一些上下文，让 AI 自行获取信息，最重要的信息源是团队 Wiki，后文会介绍。

| 阶段 | 我们给的东西 | 备注 | 原文附件 |
| --- | --- | --- | --- |
| **启动加载** | 全局规则（`global.md`） | agy 全局的 `AGENTS.md` | [`global.md`](./attachments/global.md) |
| **启动加载** | 「关于我」 | Persona 的 `AGENTS.md` | [`about-me.md`](./attachments/about-me.md) |
| **启动加载** | 长期记忆（`MEMORY.md`） | Persona 自带的，自主学习 | — |
| **分析执行** | 团队 & 个人 Wiki | — | [`team-wiki-AGENTS.md`](./attachments/team-wiki-AGENTS.md) |
| **分析执行** | 排查 Skill（按需读正文） | 例如日志 / 指标 / DB / Trace / 限流 / Compass / 静态分析 | — |
| **决定回复** | 发消息 Skill（按需读正文） | — | [`vpc-oncall-bot-reply-SKILL.md`](./attachments/vpc-oncall-bot-reply-SKILL.md) |
| **事后沉淀** | 长期记忆 | Persona 自带的，自主学习 | — |
| **事后沉淀** | 个人 Wiki | 记录在我的个人 Wiki 下，另有 Agent 定期上报团队 Wiki | [`personal-wiki-AGENTS.md`](./attachments/personal-wiki-AGENTS.md) |

Agent 自己搜索、分析得出结论后，再自己判断要不要发出来。以下是部分 Oncall 消息卡片截图内容概要：

- *[卡片示例 1]* **资源账号使用 Shuttle 需要授权什么角色**：明确 Shuttle 不要求给资源账号授予特定 IAM 角色，分 InnerTOP 逐 Action 授权、OpenTOP 账号+区域开白、跨账号 AssumeRole 三类场景说明。
- *[卡片示例 2]* **DescribeSecurityGroups 账号限流为何在低均值下触发**：澄清是秒级瞬时突发超过 150 QPS 触发账号专属限流（30 秒均值看板拉平了整点尖峰），列出 3 个告警秒真实入流、突发来源与优化建议，附“查看 Oncall 工单”按钮。
- *[卡片示例 3]* **实例 `i-yf19dh79c07fzxck7km2` 删除失败归属判定**：核实请求未到达 VPC 控制面、近 2 小时相关请求均 200 且无解绑/删网卡记录，结论为不归 VPC，指引转查 ECS 删实例链路或网关日志。

> 💭 BTW，聊点别的。
>
> 我觉得每个关注过值班运维的同学，大概都尝试过做一个 AI 平台，把运维内容可视化、结构化地管起来：比如一个大盘能看到所有告警和 Oncall，能跟踪某个异常的全链路，再加上很多结构化字段、时间轴之类的设计。我也做过不止一个，最近的一个 AI 运维大盘长这样：*[配图：AI 运维大盘界面，“是不是还挺好看的 :D”]*
>
> 但我最近觉得这是条弯路，走不通。要么全是 AI Slop，要么我要投入极大的时间精力，而且 Token 消耗量很恐怖。
>
> 我分析认为，运维平台天然需要「固化的 Prompt」和「结构化的字段」，这两点都跟 AI Native 相悖。我跟 SuperAgent 沟通时，始终有种「法无定形」的草台班子感：对 AI 的要求越随意，产出效果越好；约束加得越多，执行结果越差。所以大一统的运维平台其实是在扼杀 AI 的能力。硬要走也能走，就是 ROI 很低，corner case 永远处理不完。
>
> 放弃吧，接受草台班子吧，用一个 SuperAgent 打通飞书就够了：有问题要处理就 @ Agent，需要它通知你就让它发卡片消息。

#### 3. 使用 Persona 运行 Agent

> 💡 [Persona](https://github.com/nwverse/persona) 是 bytedcli 之父的又一个作品，是一个开源的个人 SuperAgent，能统一调度 Claude Code、Codex、agy 等本地 Agent 干活，并把飞书、知识库等上下文串起来（原飞书文档：`Persona：一个 SuperAgent，搞定你的所有事`，Doc ID: `GMCWdKXc3odnFIx6cCfcnHysnxe`）。

我是先用上了 Persona，后来才拿它来做运维值班 Agent 的。

我觉得做值班 Agent，最要做对的是 `SuperAgent` 和 `Context over Control` 这两点，而 Persona 恰好都做得很好。其实别的工具应该也能做到，比如 T3 Code、Orca，甚至你自己做的 ADE。

具体来说，Persona 帮我做好了这几点：

> **【内嵌图卡 2：为什么选 Persona】**
> - **原则**：`Context over Control`——人只定入口、资料、出口，怎么查让 AI 自己判断。纯 subagent 能力有限，这种自主性要靠 SuperAgent 才撑得起来。
> - **01 SuperAgent 调度**：主 Agent 按活派给不同模型（Neon / gpt-6.2-sol / Hydrogen）。比如 gpt 最近被吐槽降智，但让主 Agent 把 `gpt-6.2-sol` 当排查子 Agent 用，效果挺好。调度、唤醒、容错、验收这套底座很重，Persona 已经做好，不用自己造。
> - **02 无沙箱，上下文互通**：不设沙箱，会话互相看得到；告警和 Oncall 消息持续进同一个会话，上下文不断。配合 Persona 的收件箱机制，接自定义插件很方便。
> - **03 全局即时可调**：不用进沙箱改配置或 system prompt，在主对话说一句，规则全局生效。背后靠的同样是 SuperAgent 和会话间打通。
> - **04 飞书打通**：群消息接入、卡片交互，和飞书生态衔接得比较顺。

这里想额外强调一下 **`Context over Control`** 的重要性：要习惯放权给 AI。

随着模型和 harness 越来越强，一个常驻的 Personal Agent 已经能处理好大多数事了。我现在跑的只是 `Neon`，还不是 `Opus 5.5` 甚至 `Fable 5.2`，效果就已经很好了，以后模型进步只会更强。

经常有同学问：“AI 犯错怎么办？”那我请问了：人就不犯错吗？现实就是 AI 犯错的概率比人低。如果 AI 比人犯错多，先反思是不是模型不够强，或者上下文给少了。

---

## 二、我们的团队 Wiki 是怎么做的

### 使用 LLM Wiki 作为知识库

上面的运维 Agent 用过的都说好，一方面是 SOTA 模型能力强，另一方面还是上下文给得足够全：Agent 能知道我们团队内发生过的所有事情，靠的就是团队知识库。

坦率地讲，我一开始没想做运维 Agent，而是先做完了团队知识库，想找个实际落地的场景，不然不知道知识库做得好不好。试着接入告警和 Oncall 后，结果特别好用，也从侧面证明了我们的团队知识库做得不错。

VPC 团队知识库采用的是 LLM Wiki 的架构，同样用了 `raw/`、`SCHEMA.md`、`index.md` 这套设计。

> 💡 关于 LLM Wiki，我之前写过一篇《[用 LLM Wiki 接管你的研发流程上下文](https://bytetech.info/articles/7674974346502225946#QyYJdNhsLowN1JxLVcWcsES8nrd)》，安利阅读。
>
> 我个人认为，团队知识库这个场景信息更零散，每个团队的高质量文档也少，不适合 RAG，更适合 Wiki。

团队 Wiki 在内容上分了 6 个一级目录：

| 一级目录 | 回答什么问题 | 举例 |
| --- | --- | --- |
| **产品** | 对客产品怎么设计、怎么演进、有哪些常见问题 | VPC、安全组、ENI |
| **系统** | 有哪些组件、请求怎么走 | 南向组件、workflow、限流 |
| **研发** | 从需求到交付的全流程 | 需求、灰度、开服 |
| **团队** | 谁负责什么、去哪找人 | 成员、责任田、新人 |
| **运维** | 告警怎么分流、根因怎么查、怎么止损 | Oncall、告警、根因 |
| **周边** | 外部团队的边界，出事找谁 | ECS、EIP、MetaMySQL |

> **【内嵌图卡 3：`vpc-team-wiki` 目录快照（2026-12-08）】**
> - 根文件：`index.md`、`AGENTS.md`、`CLAUDE.md`、`SCHEMA.md`、`MAINTAIN.md`
> - 目录文件数：
>   - `产品/`（`index.md`，206 篇）
>   - `运维/`（`index.md`，48 篇）
>   - `系统/`（`index.md`，42 篇）
>   - `研发/`（`index.md`，12 篇）
>   - `周边/`（`index.md`，63 篇）
>   - `团队/`（`index.md`，9 篇）
>   - `raw/`（`index.md`，2,437 份原始资料）
>   - `scripts/`（3 个脚本）

我觉得光看团队 Wiki 的目录，基本就能判断信息全不全（质量另说），我们的信息还挺全的 :D

### 冷启动：从零建设团队知识库

技术选型方面，我们选的是 LLM Wiki，因为它很适合把零散分布的知识「编译」到一起。

> 但其实我认为知识库的形式不重要，只要信息本身在，AI 什么格式都能应付。某种程度上讲，如果有个 Agent 能自由地用每个团队成员的 `bytedcli` 去查信息，也算是做出了团队知识库。

建设团队知识库不是一个技术问题，技术选型用什么都无所谓，它主要是一个工程问题：

- 团队的知识太零碎了，大量靠口口相传，压根没有文档，每个人只看得到其中一小块；
- 要避开每个人的敏感信息，不能让 AI 采集到你水群、摸鱼的内容；
- 业务和代码一直在变，人工维护很快就会和现状脱节。

经过几个月的各种曲折试错，我找到了一种冷启动团队 Wiki 的办法：

1. 先让每个人找自己的 AI 生成一份「我眼中的团队目录」，只要目录不要正文，也就不会带出个人敏感信息；
2. 把所有人的目录汇总到一起，拼出一份完整的团队目录；
3. 有了骨架，再由 `团队 Wiki Agent` 统一往里填内容。

> **【内嵌图卡 4：团队 Wiki 从 0 搭起来】**
> - `01 每人扫目录`：成员 A / B / ... / N 各自用自己的 AI 扫出个人视角下的 `产品/`、`系统/`、`运维/` 等主题目录
> - `02 拼全局目录`：汇总为统一的全局目录骨架（产品 / 系统 / 运维 / 周边 / 研发 / 团队）
> - `03 AI 填正文`：团队 Wiki Agent 依据代码、飞书、文档逐项查证并填充正文

这里面有一些实现细节。

首先，我们的团队 Wiki 是用 `git` 管理的。前期我调研过一些知识库维护工具，试用下来都觉得很复杂：市面上的工具大多为了覆盖各种场景，做得包罗万象，思维负担很重。我其实只想要一个信息汇总库，所以图简单，直接做成了一个团队范围内可见的 L3 `git` 代码库。

其次是维护：我起了一个 `SuperAgent` 当这个 Wiki 的 owner（下文统一叫 `团队 Wiki Agent`），通过 loop 盯着代码仓的内容。下一节会细讲，总之这个代码仓的维护者是 AI，而不是人。

那人干嘛呢？人的职责很轻：不用产出文档，只负责在自己的环境里触发一次 AI，由 AI 按 Skill 从本人视角整理目录。这一步没法由我统一代劳，因为每个人能看到的信息和访问权限都绑在本人账号上。

初始化团队 Wiki 时，我找每个同事的完整流程如下：

| 阶段 | 执行内容 | 相关内容与附件 |
| --- | --- | --- |
| 1 | 我私聊同事，让他找自己的 AI 执行 Skill，上报「他眼中的团队目录」 | [`vpc-team-wiki-SKILL.md`](./attachments/vpc-team-wiki-SKILL.md)、[`vpc-team-wiki-init.md`](./attachments/vpc-team-wiki-init.md) |
| 2 | 同事的 AI 按 Skill 开始干活，调研完后通过提 `git` issue 的方式上报 | 提交《本人视角目录与七路信源覆盖表》issue，含 `目录.md` 与 `覆盖表.md` |
| 3 | `团队 Wiki Agent` 定时轮询仓库里所有 issue，发现新的目录提案就开始分析：信息能查到的（以我个人的身份）直接更新；查不到的就在 issue 里追问，请对方补充材料。全程用 issue 跟踪 | 维护逻辑见 [`team-wiki-MAINTAIN.md`](./attachments/team-wiki-MAINTAIN.md)：每小时取一次未关闭 issue，先评论「已接收」并改为 `in_progress`；上报只当信息源、先过 `SCHEMA.md` 分类 Checklist；查证/写正文/复核分别由独立 Agent 做；查不到的在原 issue 里 `@` 相关成员挂 `待确认` 标签，问题说人话、给选项 |
| 4 | 我再私聊同事，让他找自己的 AI 去看 issue，回答 Agent 提的问题 | 同事将 issue 链接发给自己的 AI，由 AI 协助补充回复 |
| 5 | `团队 Wiki Agent` 根据回答再调整，直到完成合码 | 完成查证、重写、复核并推送 master 后关闭 issue |

对团队里每个人来说，只是给 AI 发了 2 次消息，过程中再给 AI 授权一些信息。因为上传的只有目录，基本不存在泄露敏感信息的问题。

### 持续更新团队知识库

> *（注：用户提供的 URL 锚点 `#DD3PdnjbNoFN0oxDUzucqUBRngh` 正指向本节）*

先说一个观察：我原本以为代码频繁改动，知识也会跟着频繁变，知识库得经常更新才跟得上。实际用了几周发现，团队日常真正常用的那些核心知识其实很少变，所以这方面不用太焦虑。

长期维护团队知识库，我首先从三个角度回答：

> **【内嵌图卡 5：团队 Wiki 持续更新与长期维护】**
> - **01 信息从哪来**
>   - 代码仓和文档是相对稳定的信源，持续跟踪它们的变更，作为 Wiki 更新的依据。
>   - 代码里读不出的个人经验，由每个人的 AI 按 Skill 定期上报。
>   - 理想形态是每人都有一个 Personal Agent，Wiki 缺什么直接问它，不必打扰本人。这一步推得比预想慢，大部分同事还没有，现阶段先用 Skill 上报加私聊兜底。
> - **02 谁来维护**
>   - 由 **团队 Wiki Agent** 维护，这是一个常驻的 SuperAgent，基于 SOTA 模型，通过 Loop 持续观察并更新。
>   - **写权限只给它一个**，人和其他 AI 都不直接改 Wiki，修改统一以 issue 提交。
> - **03 怎么维护**
>   - 变更统一走 `git issue`：新信息或错误内容，不论来自人还是 AI，都以 issue 的形式提出。
>   - **团队 Wiki Agent** 逐条判断是否需要修改，并完成修改。
>   - 上下文不足时，它在 issue 内 `@` 指定的人提问，答复后再改（`Open 谁都能提` → `等回复 @张三 补充` → `Closed Agent 改完`）。

维护的细节很多，我也一直在微调。这里列几条重要的原则：

> **【内嵌图卡 6：团队 Wiki 维护原则】**
> - **01 代码是 SSOT**：一切以代码为准，Wiki 不抄代码，只写从哪看起、查出了什么。页面留着代码路径，AI 顺着就能找到源码，看得更全（示例标注：路径 / 3.19 MB）。
> - **02 更新时整页重写**：每次更新都把整页重写，不在末尾追加补充说明。改得再多，页面照样简短、最新，不留过时待办绕晕 AI（示例标注：单页迭代 v1…v17 仍保持 59 行）。
> - **03 安全和隐私**：自动拦下真实密码和密钥，排查要用的账号照常保留（示例标注：拦截 119 处）。不收私聊和闲聊群，大家不怕被监控，才愿意一起建。
> - **04 最小化人工介入**：查代码、翻文档、看群聊能解决的，AI 直接写进 Wiki（示例标注：AI 自主查完 76.5%）。真查不到的，才在 Issue 里出选择题，等同事有空再回。
> - **05 每周定期全库巡检**：工具、指标和配置变了，往往没人主动说。每周把 Wiki 过一遍，缺的补上、矛盾的改对，免得 AI 踩坑（示例标注：清任务 / 补缺口 / 理矛盾）。

### 如何使用

上手团队 Wiki 很简单，只需要在 AI 会读的根目录 `AGENTS.md` 里加一句：「团队 Wiki 放在 xxx 目录，涉及工作相关的问题时可以选择性去看」，AI 就会自己用起来。

当然，这么粗放的说明，AI 的使用效果可能不太好，它可能不知道什么时候该用、什么时候不该用。没关系，用几天之后，你可以接着跟自己的 AI 说：「回顾一下过去的所有 AI 会话，分析一下团队 Wiki 使用情况如何，帮我优化一下 AGENTS.md 之类的表述」，AI 就会帮你针对性地调整好。

我现在根目录的 `AGENTS.md` 是这么写的，供你参考：

```markdown
## LLM Wiki

- **个人 Wiki**：`~/work/llm-wiki`，记个人工作进展、历史结论和偏好，读写见里面的 `AGENTS.md`。
- **团队 Wiki**：`~/go/src/code.byted.org/iaas-vnet/vpc-team-wiki`，记 VPC 产品/系统设计、排障和找人，先看 `index.md`（排障看 `运维/index.md`），读法见 `AGENTS.md`。

### 什么时候查
- 要接着以前的活干或查历史决定时，查个人 Wiki。
- 查 VPC 告警、Oncall、跨仓/设计背景或我让你看时，查团队 Wiki。
- 当前代码或对话已够直接解决的，不用翻。

### 什么时候写
- **个人 Wiki**：下次还得知道的就记，没对应目录就新建；不记什么看 `SCHEMA.md`。不先问，建后告诉我；我说不要就删并记进 `topics/about-me/declined.md`。
- **团队 Wiki**：日常只读，发现错漏用 `vpc-team-wiki` Skill 提 issue（维护任务除外）。
```

实际上我告诉 AI 有团队 Wiki 的地方不止这一处，值班 Agent 的人设、相关 Skill 里也都有，这里就不一一列了。

#### 使用效果如何呢？

看上一章应该就有感觉：用在 Oncall 等自动化分析场景，已经很好用了。我让 AI 帮忙整理了最近 10 天（12-03 ~ 12-13）的使用情况，整体数据也很好：

> **【内嵌图卡 7：团队 Wiki 实战收益（12-03 ~ 12-13 · 10.7 天 · 255 次运维任务 · 158 次查阅 Wiki）】**
>
> **01 AI 自动排查定位成功率（基于团队 Wiki）**
> - **92.4%** 整体自动排查定位成功率（146/158）
>   - 线上告警：**96.5%**（82/85）
>   - Oncall 答疑：**88.1%**（52/59）
>   - 日常自助排障：**85.7%**（12/14）
> - 12-09 入口规范修复后，成功率升至 **97.0%**（98/101）
>
> **02 单次排查读取文件数**
> - 平均读取 **3.1 个** md 文件，P50 **2 个**
> - 全库 327 个 md 文件，靠分层目录与索引直达目标，不用全库盲搜
>
> **03 排障提效与开销节省（用上团队 Wiki vs 未用上）**
> - **AI 自主闭环 70.8%**：直接靠团队 Wiki 拿到内部上下文，无需向同事人工确认
> - **平均耗时**：8.3m vs 13.8m（**-39.8%**）
> - **P90 耗时**：18.7m vs 35.2m（**-46.9%**）
> - **端到端开销**：平均交互轮次 **-33.6%**、工具调用 **-20.4%**、Token **-10.7%**
>
> **04 AI 自动维护与更新时效**
> - 20 天沉淀 **327 个** md 文件
> - **84.1%** 由维护 Agent 按 Issue 自动查证、改写并合入，人工不手写 md
> - 提 Issue 到更新入库 P50 耗时 **2.6 小时**（人只负责提线索和拍板）

我很喜欢 bytedcli、mew 等自助问答群的设计，最近也搞了个 VPC 自助答疑群，把 VPC 值班 Agent 放到群里，大家直接在群里 @ 它就能自助解决问题，不用再提 Oncall（当然仅限咨询产品或分析问题，不能实际操作，后续考虑接入自助提单审批）。

用了几天，效果还不错，让我产生了一种感觉：**任何一个 Loop Agent 加上团队 Wiki，就能自动变成团队 Agent**。不过还需要再试验一段时间。

*[配图说明：飞书“VPC自助答疑群”群聊截图，VPC 值班 bot 主动介绍系统并响应群成员咨询，以卡片消息返回跨 VPC 网络打通方案解答。]*

---

## 附件清单（均已完整保存）

| 文件名 | 原文用途 | 本地路径 |
| --- | --- | --- |
| `global.md` | agy 全局 `AGENTS.md`（表达风格、Wiki 读写规则、无上下文审查、Persona 派工） | [`attachments/global.md`](./attachments/global.md) |
| `about-me.md` | Persona 值班助手人设与红线（只读、止损 3 轮、分档派工） | [`attachments/about-me.md`](./attachments/about-me.md) |
| `team-wiki-AGENTS.md` | 团队 Wiki 读写方法论（编译不追加、代码事实是缓存、无人值守、不留修订痕迹） | [`attachments/team-wiki-AGENTS.md`](./attachments/team-wiki-AGENTS.md) |
| `personal-wiki-AGENTS.md` | 个人 Wiki 读写边界、与团队 Wiki 关系及读取顺序 | [`attachments/personal-wiki-AGENTS.md`](./attachments/personal-wiki-AGENTS.md) |
| `vpc-oncall-bot-reply-SKILL.md` | Oncall 群发卡规范（默认闭嘴门控、说人话、Card 2.0 6 套模板与避坑） | [`attachments/vpc-oncall-bot-reply-SKILL.md`](./attachments/vpc-oncall-bot-reply-SKILL.md) |
| `vpc-team-wiki-SKILL.md` | 团队 Wiki 上报与初始化 Skill 入口 | [`attachments/vpc-team-wiki-SKILL.md`](./attachments/vpc-team-wiki-SKILL.md) |
| `vpc-team-wiki-init.md` | 成员本人视角初始化目录规范（只扫元数据不出正文、防敏感、15 分钟自查） | [`attachments/vpc-team-wiki-init.md`](./attachments/vpc-team-wiki-init.md) |
| `team-wiki-MAINTAIN.md` | 团队 Wiki Agent 完整维护 SOP（三 Agent 流水线、三轨 Oncall 频次查法、定期巡检、问人礼仪） | [`attachments/team-wiki-MAINTAIN.md`](./attachments/team-wiki-MAINTAIN.md) |
