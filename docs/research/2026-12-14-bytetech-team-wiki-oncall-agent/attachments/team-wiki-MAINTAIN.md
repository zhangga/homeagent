# 维护流程

本文件写维护方怎么把 issue 处理成正文：收单、判断规模、小条目、查 Oncall 历史频次、大批量吸纳、定期整体检查、问人、提交与关闭。记什么、放哪、怎么判断来源见 [SCHEMA.md](SCHEMA.md)；读写方法论见 [AGENTS.md](AGENTS.md)。

## 收单

- 每小时取一次未关闭的 issue。先评论“已接收”，改为 `in_progress`。
- 上报方只需粗查、把线索和上下文带全；深入调研由维护方做。
- 维护时自己发现、还没确证的知识，开 `缺口` issue。
- 上报只是信息源，不沿用它的结构和措辞，可以重组、拆到多页、合并或整条不收。
- **先过分类 Checklist**：收单即对照 [SCHEMA.md](SCHEMA.md#入仓前分类-checklist) 判断准入。明确不达标的在 issue 说明理由并 `canceled` 关闭；未上线验收的需求（写入现状）或未经本人/负责人确认的 AI 自查推断不直接入仓，保留 issue 等验收或确认后再编入。

## 判断规模

要新建目录、改主场，或一条 issue 需要拆成 2 条以上才能处理完，走[大批量吸纳](#大批量吸纳)；其余走[小条目](#小条目)。

## 小条目

先看主题有没有能看到全貌的入口页，没有就按 SCHEMA「主场」建。然后按下面的步骤走：前三步各由独立的 Agent 做，前一步的结果写成本机临时文件交给下一步，用完即删，不进仓库；线索来自某位成员（其初始化目录或上报）的，提交后再由维护方做第 4 步。

1. **查证**（Codex）：对照 [SCHEMA.md](SCHEMA.md#入仓前分类-checklist) 核验准入（Oncall / 告警类按[查 Oncall 历史频次](#查-oncall-历史频次)核对；未经本人或负责人确认的 AI 自查推断标明待确认，不得当实锤结论往下传）。拆成信息条后，逐条按 [周边](周边/index.md) 定归属：表里的团队及其产品都算外部（责任田的「X 对接」只指 VPC 侧那一半），表里没有的按 SCHEMA「周边目录」判，拿不准记待确认。外部服务只查与 VPC 的交互、以哪方为准、找谁，不查它内部实现。查齐来源，每条写结论、依据、raw 路径，原文存进 raw。不写正文。
2. **写正文**（Claude Opus）：只看通过 Checklist 的查证清单，读主题现有全部正文，合起来整体重写；共性机制写进公共主场；保留旧结论的 `sources`、`code_paths`、`verified_commit`。不提交。
3. **复核**（Codex）：对照 [SCHEMA.md](SCHEMA.md#入仓前分类-checklist) 复核准入（未达门槛或未经确认的 AI 自查推断直接入仓的，一律不通过）；逐句核对能否追到依据，外部服务的内部实现写进了正文也不通过（SCHEMA 允许的对方根因和影响我们的进行中事项除外）；沿用的旧结论核对依据未丢；过一遍**说人话检查**（有生造黑话、看不懂的压缩表述、修订痕迹或多余否定句的，退回改写）。依据不足的删掉或缩小说法。通过就提交推送；不通过退回第 2 步。第二轮起只剩措辞或小范围超出依据的，直接改好提交；两轮仍有实质问题，维护方自己改好或撤下该条。
4. **对齐**（维护方）：提交正文后，在原 issue 评论列出改了哪几页、每条结论用的依据与提交链接，确认依据就是该成员所指的来源。有待对齐事项时，在评论里 `@` 相关成员（按 上报人 / 责任田 POC / git 作者 顺序）并挂 `待确认` 标签异步等待，请对方核对依据来源与正文现状是否一致，不私下催办。对方答复后原文存进 `raw/问答/`：
   - 无误：摘 `待确认` 标签，关闭 issue。
   - 有偏差：按回复给的来源重走 1～3 步后再对齐；两轮仍有偏差或长期卡住的，按[定期整体检查](#定期整体检查)汇总交张硕。
   - 所指来源无权限公开（只有对方能看到）：请对方在 issue 补要点与出处后，重走 1～3 步。

每条信息命中一行即停：

| 情况 | 动作 |
| --- | --- |
| 未完成上线验收的需求（写入现状），或未经本人/负责人确认的 AI 自查推断 | 不直接入仓，保留 issue 挂 `待确认` 等验收或确认后再编入（有代码、MR、评审依据的设计意图仍可按 SCHEMA「反推」写入） |
| 不符合 SCHEMA 收录标准，或未通过分类 Checklist | 不收，在 issue 里说明理由并 `canceled` 关闭 |
| 信息够、通过 Checklist 且已确认 | 编入正文（对应“反推”的改成正式结论），证据存进 raw |
| 代码能回答 | 正文只写代码位置，不抄细节 |
| 各来源都查过仍不够，且是 P0、P1 | 有代码、MR、评审依据的设计意图先按“反推”写进正文，其余加 `待确认`，按[问人](#问人)处理 |
| 仍不够，是 P2 | 有代码、MR、评审依据的按“反推”写，其余丢弃，不问人 |

- 能核查的都看原文，对不上按 SCHEMA「怎么判断来源」处理，commit 写明纠正了什么；上报引用的原文能核查却找不到的不收。核查不了的（他人私聊、口头约定、成员在 issue 补充的无权限原文要点）照常采纳，正文写明来源方和出处。
- 核对代码用版本号最大的 `feat-x.y.z` 分支，没有就用 `master` 或 `main`；上报写的分支和行号不作数。

## 查 Oncall 历史频次

评估 Oncall / 告警类条目是否值得收录时，禁止拿飞书搜索返回条数直接当频次，必须用下面实测验证过的三轨 `lark-cli` + `jq` 查法（默认拉近 **90 天**；若命中 ≤ 2 起，改 `-v-180d` 拉 **180 天**确认是偶发还是孤例）：

```bash
# 前置环境（非交互 shell 须补 node 路径，并禁用更新与代理提示）
export PATH="/opt/homebrew/bin:$PATH"
export LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 LARK_CLI_NO_PROXY_WARN=1
START="$(date -v-90d +%Y-%m-%dT00:00:00+08:00)"
END="$(date +%Y-%m-%dT23:59:59+08:00)"
KW="托管安全组"                         # 按需替换：目标核心词（精确规则名 / 唯一标识 / 4 字以上专词）
RE="托管安全组"                         # 按需替换：本地正则复筛，防飞书拆词假阳性

# 轨 1：人工群聊讨论（排除 bot 与私聊，辅助核实人工关注度与相关性）
/Users/bytedance/.local/bin/lark-cli im +messages-search --as user \
  --query "$KW" --chat-type group --exclude-sender-type bot \
  --start "$START" --end "$END" --page-size 50 --page-limit 10 --no-reactions --format json \
  | jq -r --arg re "$RE" '
    .data as $d | [$d.messages[] | select((.content // "") | test($re; "i"))] as $m |
    {raw: ($d.messages|length), literal: ($m|length), has_more: $d.has_more,
     min_time: ([$d.messages[].create_time]|min),
     uniq_chats: ([$m[].chat_id]|unique|length), uniq_days: ([$m[].create_time[0:10]]|unique|length),
     chats: ([$m[].chat_name]|unique)}'

# 轨 2：独立 Oncall 工单群（工单去重主口径，覆盖 Copilot 诊断出专业词的工单，按 chat_id 去重）
/Users/bytedance/.local/bin/lark-cli im +messages-search --as user \
  --query "$KW" --chat-type group \
  --start "$START" --end "$END" --page-size 50 --page-limit 10 --no-reactions --format json \
  | jq -r --arg re "$RE" '
    .data as $d | [$d.messages[]
      | select((.content // "") | test($re; "i"))
      | select((.chat_name // "") | test("P[0-4]:|【线上】|【BOE】|【预发】|已结单|工单群聊|TCE P0"))
      | select((.chat_name // "") | test("试跑|演练|\\[测试\\]") | not)
    ] as $m |
    {raw: ($d.messages|length), has_more: $d.has_more,
     min_time: ([$d.messages[].create_time]|min),
     uniq_tickets: ($m | group_by(.chat_id) | length),
     tickets: ($m | group_by(.chat_id) | map("\(map(.create_time[0:10])|min) | \(.[0].chat_name)") | sort)}'

# 轨 3：线上告警群真实触发（限定 VPC线上告警群，仅统计 Argos平台报警，按 thread_id 与日期去重）
ALERT_KW="$KW"                          # 告警类可改为精确规则名，如 VPC-Broker-Client
ALERT_RE="$RE"
/Users/bytedance/.local/bin/lark-cli im +messages-search --as user \
  --query "$ALERT_KW" --chat-id "oc_191d446de156f5290fb1cd8034c772d5" \
  --start "$START" --end "$END" --page-size 50 --page-limit 10 --no-reactions --format json \
  | jq -r --arg re "$ALERT_RE" '
    .data as $d
    | [$d.messages[] | select((.content // "") | test($re; "i"))] as $m
    | [$m[] | select((.sender.name // "") == "Argos平台报警")] as $a |
    {raw: ($d.messages|length), literal: ($m|length), has_more: $d.has_more,
     min_time: ([$d.messages[].create_time]|min),
     argos_cards: ($a|length),
     uniq_threads: ([$a[] | (.thread_id // .message_id)] | unique | length),
     uniq_days: ([$a[].create_time[0:10]] | unique | length)}'
```

### 查频次避坑口径

- **视野只是下界**：`--as user` 只能搜到当前账号加入的群，结果仅作定性分档，不能宣称“全团队精确发生 X 次”。
- **防 2000 条截断**：默认 `--page-limit 10`（`--page-all` 最多 40 页即 2000 条），`data.total` 只是本次拉回条数而非真实总数；必须检查 `has_more` 和 `min_time`（最早返回时间），一旦 `has_more == true` 不可直接下结论，须缩时间窗或限定 `--chat-id` 重查，避免被线下/预发告警群占满额度。
- **必须本地字面/正则复筛**：飞书对中文长词拆词会导致高达 94% 的假阳性，必须用 `jq` 的 `test()` 复筛正文。
- **带 `--chat-id` 搜复合词用空格代 `-`/`_`**：带 `--chat-id` 时连字符或下划线会走群内精确匹配，搜组件名等复合词若不确定原文一字不差（如 `VPC-Broker-Client`），改用空格分隔（如 `"bvs broker controller"`）。
- **选词与去重**：禁用纯符号/CIDR 片段（如 `::/0`）和 2–3 字母通用词（如 `CEN`、`AZ`），优先用精确规则名、唯一标识或 4 字以上业务专词；工单去重以轨 2 `chat_id` 为准（1 群 = 1 单），轨 1 仅辅助核实人工讨论热度与相关性；告警先过滤 `Argos平台报警` 再按 `thread_id // message_id` 与独立日期去重（排除 `VPC运维助手` 分析卡干扰），同时剔除线下/预发告警群、`Oncall 助手` RAG 引用和 `VPC小助手` 封版刷屏。

### 分档判据（近 90–180 天，个人可见群下界）

| 分档 | 信号特征 | 收录判断 |
| --- | --- | --- |
| 高频 Oncall | 轨 2 命中 ≥ 5 个真相关独立工单群（轨 1 辅助核实） | 必收，写清排查方法与边界 |
| 稳态实用告警 | 轨 3 线上告警 ≥ 10 天（或近月集中 ≥ 5 天）且非已知噪音、有排查价值 | 值得沉淀根因与排查步骤；共性机制写进公共主场 |
| 纯噪音告警 | 轨 3 极高频（几十上百天）但轨 2 独立工单 ≈ 0、无业务受损（AIOps 多标误报/自动修复） | 不收进 Wiki，推人修掉 |
| 孤例罕见 | 轨 2 仅 1 起独立工单且轨 3 为 0 | 从严不收，除非有跨服务共性教训或已定级故障复盘 |

## 大批量吸纳

1. **调研**：两个模型各自独立看来源，互不参照：它是什么、谁在维护、做到哪；有哪些本仓没有的知识；和正文哪里不一致；对全局结构有什么启发。两份结论分歧处重点看。
2. **原则**：符合收录标准的全部吸纳；当来源以后不存在，正文必须自足，不用“见某仓”代替内容，表达式、清单这类快照写进正文并标日期。冲突按 SCHEMA「怎么判断来源」处理。
3. **存 raw**：按 SCHEMA「原始资料」整份存档，之后的依据都指向这份存档。
4. **先定结构再拆**：先出目标目录树，定好每类知识的主场。再开 issue：一条父 issue 管结构；子 issue 按依赖分批，每批一个组件或一个主题，写明源文件、目标页、要核实的点；来源还没定稿的部分单独一条，等定稿再收；由它牵出的其他来源单独一条；增量怎么跟进单独一条。
5. **逐条消化**：每条子 issue 按[小条目](#小条目)处理，以下安排以本条为准。上一步做完、下一步有空位就接，不按固定时间等；待问事项仍按[问人](#问人)处理。
   - 查证只读，使用第 3 条的存档，最多并行 3 批。
   - 写正文和复核合计同时只跑一批。改动页面不重叠时，可用独立 worktree 并行，最多 2 批，按提交顺序依次合入。
   - 复核只在方向错或主场放错时退回写正文；其余问题由复核人直接改，复核通过后提交。另检查正文不依赖来源也能读懂。
6. **收尾**：结构 issue 在各批落地后关闭；增量跟进开始定期跑（对比来源新提交，按组件开 `缺口` issue）。

## 定期整体检查

逐条处理容易把正文写成追加，外部变化也会带来内容漂移。维护方每周从全局检查一遍并做增量巡检，发现的问题或变化按组件开 `缺口` issue，按[判断规模](#判断规模)处理：

### 正文质量兜底

- **编译**：按 AGENTS「方法论」，每页读起来像一次写成，没有堆叠的补充段、例外行、修订痕迹或互相重复的页面。
- **主场**：按 SCHEMA「主场」，一个事实只有一个主场，入口页能看到全貌。
- **重点在正文**：抽近一周关闭的 10 条 issue 和最近一次 Oncall 回放的答题记录，看答案是否只能从 raw 找到；运维页是否按场景写清。

### 每周增量巡检清单

- **代码仓**（看上周增量，有变化按组件开 `缺口` issue）：
  - 运维/工具：`iaas-vnet/vpc-ops-harness`、`iaas-vnet/vpc-skills`
  - 核心服务（看整体功能变化，有疑惑找对应 owner，不逐条抄代码细节）：`iaasng/vega`、`iaasng/hydra`、`iaas-vnet/vpc-ipam`、`iaasng/vpc-broker`、`iaas-vnet/vnet-proxy`
- **飞书群**：仅看 `VPC研发小分队`（不扫告警群、Oncall 群、消防员群等）。
- **文档**：[VPC 管控周会周报](https://bytedance.larkoffice.com/docx/TT5vdBx74oZxebx0FuYcEdVIn3e)。

### 挂起超 7 天的待确认 issue

- 每周捞出所有挂 `待确认` 且自挂标签或上次评论起已满 7 天的 issue，汇总成极简表（编号、主题、卡点与在等谁、挂起天数）交张硕拍板：**继续等 / 催一下 / 关闭**。

## 问人

问人不阻塞：能写的先写、复核、提交，待问的问题留在原 issue。该 issue 各批次完成不依赖答复的工作后，按人去重，一次问齐；等回复时继续推进其他工作。还有待问、待答或待对齐的事项，保留 `待确认` 标签，不关闭 issue。

1. **在 issue 提问**：按 上报人 / 责任田 POC / git 作者 顺序选定相关成员，直接在原 issue 评论 `@` 对方并挂 `待确认` 标签异步等待，不私下催办。评论写清：问谁、请选（给选项，选一个就能答；选项后留一行“为什么 / 出处（可选）”）、为什么问、已查到、写到哪。问题说人话，一句话说清要什么，不贴内部编号和生造词；只问自己查不到的那一点，能自己查到的背景由维护方补，不再追问。
2. **收到答复**：原文存进 `raw/问答/`，更新正文对应位置并摘掉 `待确认` 标签，确认无其余待办后关单。对方答不知道且不影响主结论的，不写这一项并关单；复核发现不达门槛（需求取消、问题不存在、答复是“还没定”）就 `canceled` 关闭；涉及无权限公开的资料，请对方在 issue 补要点与出处后重走 1～3 步。
3. **长期卡住**：仍答不了，或挂 `待确认` 且自挂标签或上次评论起已满 7 天的，按[定期整体检查](#定期整体检查)汇总交张硕拍板。

## 提交与关闭

- 直接提交并推送 master，不建 MR。只 `git add` 本条相关的文件，commit 写清改了什么、依据是什么，带 `#编号`。
- 在 issue 里回复改了哪几页、依据是什么并附提交链接，再关闭；线索来自成员的，对齐无误才关闭。还有待问人或等对齐的点，`@` 相关成员并加 `待确认` 保留，不关闭。
