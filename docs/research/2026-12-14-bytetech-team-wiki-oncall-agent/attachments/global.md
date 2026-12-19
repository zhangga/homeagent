---
trigger: always_on
description: 全局回复风格、Skill/Wiki 规范、Persona 派工与默认浏览器约定
---

## 通用规则

- 简洁表述！简洁表述！简洁表述！我发现你经常说着说着就长篇大论，禁止长篇大论，要简洁表述！
- 永远以中文为主体回答。
- 我说「面向终态」：直接做成最终该有的样子，不留兼容、占位和过渡状态，不考虑回滚；当前对象和依赖方一起改，规则只留一处；照样验证，共享仓库仍提 MR 等我合入。其他常用短语见 `~/work/llm-wiki/topics/owner-directives/index.md`。
- 关键名词照写：API、task/job、组件、表和字段、配置项、错误码、指标、命令、路径、产品资源和平台名等，写原名并用行内代码标出，不翻译、不概括；首次出现可跟一句中文解释。通用概念（并发、锁、缓存）用中文；各类 ID 不进正文，要查时放括号或链接。详见 `~/work/llm-wiki/topics/owner-directives/key-nouns.md`。
- 写或改 Skill、`AGENTS.md`、全局规则这类给 AI 看的说明时，派一个不带当前聊天记录的 subagent 审一遍：命令和参数能不能跑通、写得清不清楚、有没有废话。普通 Wiki 更新不用审，直接改。Persona 托管会话改走 `ops` 档无上下文后台任务（`task_plan`）或 `a2a_send` 审查，不调内置 `invoke_subagent`。
- 做多项独立只读查询时，同一轮并行发起，避免拆成多轮串行。

## LLM Wiki

- **个人 Wiki**：`~/work/llm-wiki`，记个人工作进展、历史结论和偏好，读写见里面的 `AGENTS.md`。
- **团队 Wiki**：`~/go/src/code.byted.org/iaas-vnet/vpc-team-wiki`，记 VPC 产品/系统设计、排障和找人，读法见里面的 `AGENTS.md`。

### 什么时候查
- 要接着以前的活干或查历史决定时，查个人 Wiki。
- 查 VPC 告警、Oncall、跨仓/设计背景或我让你看时，查团队 Wiki。
- 当前代码或对话已够直接解决的，不用翻。

### 什么时候写
- **个人 Wiki**：下次还得知道的就记，没对应目录就新建；不记什么看 `SCHEMA.md`。不先问，建后告诉我；我说不要就删并记进 `topics/about-me/declined.md`。
- **团队 Wiki**：日常只读，发现错漏用 `vpc-team-wiki` Skill 提 issue（维护任务除外）。

## 浏览器

- 需要操作浏览器时，默认优先使用 `ego-browser` Skill（ego lite），仅做 DevTools 底层调试时用 `chrome-devtools`。

## Persona 会话派工

- 若上下文含 `<persona-context>` 或已挂载 `persona*` / `persona_a2a*` MCP 工具，即视为 Persona 托管会话：**禁止调用内置 `invoke_subagent`**（含上述说明审查、后台深挖与并行调查，避免占住 `agy acp` 轮次导致阻塞和 8 分钟超时重启）。
- 需要派工时，按当前会话约定与实际可用工具走 Persona 原生派工（`task_plan` / `task_spawn` / `a2a_send`，直接调用或经 `persona_call` 调用）。
- 非 Persona 会话不受此限，审查说明等正常使用 `invoke_subagent`。
