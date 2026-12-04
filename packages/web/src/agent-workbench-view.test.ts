import { describe, expect, test } from "bun:test";
import type { Agent, AgentActivityRun } from "@homeagent/core";
import { curatedProviderModels } from "@homeagent/llm";
import { buildAgentWorkbench } from "./agent-workbench.ts";
import { agentWorkbenchView } from "./agent-workbench-view.ts";
import { ADMIN_CSS } from "./ui/styles.ts";

const selected: Agent = {
  id: "agent_ops",
  name: "运营研究员",
  instruction: "只报告经过核验的事实。",
  provider: "codex",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  visibility: "Team",
  permission: "read-only",
  skills: [],
  createdAt: 100,
  updatedAt: 200,
};

describe("Agent workbench view", () => {
  test("the overview shows published duties and bound spaces and opens the draft only in the editor", async () => {
    const agent = { ...selected, publishedRevisionId: "rev_published" };
    const draft = {
      id: "rev_draft", agentId: agent.id, number: 2, source: "draft" as const, createdAt: 200,
      snapshot: { ...selected, name: "尚未发布的名称", instruction: "这段职责还在草稿中。" },
    };
    const input = {
      agents: [agent], selected: agent, draft, revisions: [draft],
      providers: [{ id: "codex" as const, name: "Codex", bin: "codex", available: true, detail: "CLI 就绪" }],
      models: { codex: ["gpt-6.2-sol"] }, defaults: { provider: "codex", model: "gpt-6.2-sol" },
      bindings: [{ id: "team/oc_ops" as const, name: "运营群", agentId: agent.id, createdAt: 1 }], runs: [],
    };
    const overview = String(await agentWorkbenchView(buildAgentWorkbench({ ...input, mode: "overview" })));
    expect(overview).toContain(selected.name);
    expect(overview).toContain(selected.instruction);
    expect(overview).toContain("草稿");
    expect(overview).not.toContain(draft.snapshot.instruction);
    expect(overview).toContain('href="/spaces/team%2Foc_ops"');
    expect(overview).toContain("运营群");
    expect(overview).toContain('href="/agents/agent_ops?edit=1"');
    expect(overview).not.toContain('id="agent-editor-form"');
    expect(overview).not.toContain('id="agent-model"');
    const editor = String(await agentWorkbenchView(buildAgentWorkbench({ ...input, mode: "edit" })));
    expect(editor).toContain(draft.snapshot.instruction);
    expect(editor).toContain('id="agent-model"');
    expect(editor).toContain("保存草稿");
  });

  test.each([
    ["unknown", "配置待检测"], ["checking", "正在检测"],
    ["ready", "准备检查通过"], ["unavailable", "准备检查未通过"],
  ] as const)("overview reports published configuration readiness when it is %s", async (state, label) => {
    const view = buildAgentWorkbench({
      mode: "overview", selected, agents: [selected], models: {}, bindings: [], runs: [],
      defaults: { provider: "codex", model: "" },
      providers: [{ id: "codex", name: "Codex", bin: "codex", available: true, detail: "CLI 就绪" }],
      readiness: { csrfToken: "fixture", snapshot: {
        state, mode: "isolated", sandboxCheck: "not-checked", modelCall: "not-verified",
      } },
    });
    const body = String(await agentWorkbenchView(view));
    expect(body).toContain(`data-agent-readiness="${state}"`);
    expect(body).toContain(label);
    expect(body).toContain("实际模型调用未验证");
  });

  test("the overview retains every binding and the full responsibility behind native disclosures", async () => {
    const agent = { ...selected, instruction: "需要逐项检查资料来源。".repeat(20) + "最终复核。" };
    const bindings = Array.from({ length: 5 }, (_, index) => ({
      id: `team/oc_${index}` as const, name: `运营群 ${index + 1}`, agentId: agent.id, createdAt: index,
    }));
    const view = buildAgentWorkbench({
      mode: "overview", agents: [agent], selected: agent, bindings, runs: [],
      providers: [], models: {}, defaults: { provider: "", model: "" },
    });
    const body = String(await agentWorkbenchView(view));
    expect(body).toMatch(/<details>\s*<summary>完整职责<\/summary>/u);
    expect(body).toContain(agent.instruction);
    expect(body).toMatch(/<details>\s*<summary>其余 2 个空间<\/summary>/u);
    for (const binding of bindings) {
      expect(body).toContain(`href="/spaces/${encodeURIComponent(binding.id)}"`);
    }
  });
  test.each(["create", "edit"] as const)("%s shows current Codex model and reasoning choices", async (mode) => {
    for (const model of curatedProviderModels().codex ?? []) {
      const agent = { ...selected, model, reasoningEffort: "" as const };
      const view = buildAgentWorkbench({ agents: mode === "edit" ? [agent] : [], mode,
        selected: mode === "edit" ? agent : null,
        providers: [{ id: "codex", name: "Codex", bin: "codex", available: true, detail: "0.169.1" }],
        models: curatedProviderModels(), defaults: { provider: "codex", model }, bindings: [], runs: [],
      });
      const body = String(await agentWorkbenchView(view));
      const models = body.match(/<select\s[^>]*id="agent-model"[\s\S]*?<\/select>/u)?.[0] ?? "";
      const reasoning = body.match(/<select\s[^>]*id="agent-reasoning-effort"[\s\S]*?<\/select>/u)?.[0] ?? "";
      for (const offered of curatedProviderModels().codex ?? []) {
        expect(models).toContain(`value="${offered}"`);
      }
      expect(models).not.toMatch(/value="(?:gpt-6-sol|gpt-5\.6-(?:sol|terra|luna)|gpt-5\.5|gpt-5\.4(?:-mini)?|gpt-5\.3-codex-spark)"/u);
      expect(reasoning).toContain('value="max"');
      expect(reasoning).not.toContain('value="none"');
      expect(reasoning.includes('value="ultra"')).toBe(!model.endsWith("luna"));
      for (const added of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]) {
        expect(body).toContain(`"${added}":["low","medium","high","xhigh","max","ultra"]`);
      }
      expect(body).toContain('"gpt-6-luna":["low","medium","high","xhigh","max"]');
    }
  });

  test.each(["create", "edit"] as const)("%s model selector names the actual default source", async (mode) => {
    for (const sample of [
      { provider: "codex" as const, globalModel: "gpt-5.6-sol", label: "继承 HomeAgent 全局：gpt-5.6-sol" },
      { provider: "claude" as const, globalModel: "gpt-5.6-sol", label: "由 CLI 自身选择默认模型" },
      { provider: "codex" as const, globalModel: "", label: "继承本机 Codex CLI 模型" },
    ]) {
      const agent = { ...selected, provider: sample.provider, model: "", reasoningEffort: "" as const };
      const view = buildAgentWorkbench({ agents: mode === "edit" ? [agent] : [], mode,
        selected: mode === "edit" ? agent : null,
        providers: [
          { id: "codex", name: "Codex", bin: "codex", available: true, detail: "CLI 就绪" },
          { id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "CLI 就绪" },
        ],
        models: { codex: ["gpt-5.6-sol"], claude: ["sonnet"] },
        defaults: { provider: "codex", model: sample.globalModel }, bindings: [], runs: [],
        values: { name: "模型来源", instruction: "", provider: sample.provider, model: "", reasoningEffort: "", visibility: "Team", permission: "read-only", workdir: "", skills: "" },
      });
      const body = String(await agentWorkbenchView(view));
      const select = body.match(/<select\s[^>]*id="agent-model"[\s\S]*?<\/select>/u)?.[0];
      expect(select).toContain(`selected>${sample.label}</option>`);
      expect(select).toContain('aria-describedby="agent-model-help"');
      expect(body).toContain("Codex 随后继承本机 config.toml 中保存的模型");
      expect(body).toContain("继承本机 Codex CLI 推理强度");
      expect(body).toContain("进行中的运行和重试保留冻结配置");
      expect(body).not.toContain(">使用默认模型<");
    }
  });
  test("a mode error opens the create execution controls instead of hiding the required correction", async () => {
    const view = buildAgentWorkbench({ agents: [], mode: "create", selected: null,
      providers: [], models: {}, defaults: { provider: "codex", model: "gpt-5.6-sol" }, bindings: [], runs: [],
      errors: { executionMode: "请选择执行模式" },
    });
    const body = String(await agentWorkbenchView(view));
    expect(body).toContain('<details class="agent-task-execution" open>');
  });
  test("a readable protected root is not presented as a login or UAC setup problem", async () => {
    const view = buildAgentWorkbench({ agents: [selected], mode: "edit", selected,
      providers: [{ id: "codex", name: "Codex", bin: "codex", available: true, nativeSessions: false,
        nativeSessionIssue: "protected-root-readable", detail: "受保护数据目录仍可读取" }],
      models: {}, defaults: { provider: "codex", model: "gpt-5.6-sol" }, bindings: [], runs: [],
    });
    const body = String(await agentWorkbenchView(view));
    expect(body).toContain("原生话题隔离未通过");
    expect(body).toContain("受保护数据目录仍可读取");
    expect(body).toContain("可明确选择本机完全访问并确认风险");
    expect(body).toContain("重新检测");
    expect(body).not.toContain("启用 Windows 安全沙箱");
    expect(body).not.toContain("恢复 Codex 连接");
  });
  test("renders an actionable Codex recovery card in the Agent inspector", async () => {
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "edit",
      selected,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: false,
        detail: "HomeAgent 尚未连接当前 Codex 账号",
      }],
      models: {},
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain("Codex · 需要连接");
    expect(body).toContain("恢复 Codex 连接");
    expect(body).toContain(
      `action="/agents/${encodeURIComponent(selected.id)}/provider/recover?edit=1"`,
    );
    expect(body).toContain(">恢复 Codex<");
    expect(body).toContain('href="/settings"');
    expect(body).toContain("打开设置");
    expect(body).toContain("本机完全访问（无沙箱）");
    expect(body).toContain("隔离模式使用 read-only/write");
    expect(body).toContain("发布前须明确确认");
  });

  test("renders a safe CLI check and re-detection action for another unavailable Provider", async () => {
    const claudeAgent = { ...selected, provider: "claude" as const };
    const view = buildAgentWorkbench({
      agents: [claudeAgent],
      mode: "edit",
      selected: claudeAgent,
      providers: [{
        id: "claude",
        name: "Claude Code",
        bin: "C:\\private\\claude.exe",
        available: false,
        detail: "未找到命令",
      }],
      models: {},
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain("claude --version");
    expect(body).toContain(">重新检测<");
    expect(body).not.toContain("C:\\private");
  });

  test("renders and polls the in-page Windows sandbox setup", async () => {
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "edit",
      selected,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        nativeSessions: false,
        nativeSessionIssue: "windows-elevated-sandbox-required",
        detail: "codex-cli 0.153.2；Codex 原生会话能力不可用",
      }],
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
      codexWindowsSandboxSetup: {
        state: "waiting_for_user",
        message: "请在 Windows 系统窗口中批准 Codex 安全沙箱设置",
      },
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain('data-provider-recovery="codex-windows-sandbox"');
    expect(body).toContain(
      `action="/agents/${encodeURIComponent(selected.id)}/provider/windows-sandbox?edit=1"`,
    );
    expect(body).toContain("等待系统授权…");
    expect(body).toContain(
      `data-windows-sandbox-status="/agents/${encodeURIComponent(selected.id)}/provider/windows-sandbox/session"`,
    );
    expect(body).toContain("window.setTimeout(pollWindowsSandbox, 1000)");
  });

  test.each(["overview", "edit"] as const)("%s renders Chat delivery failure and its Chat retry endpoint", async (mode) => {
    const activityRuns: AgentActivityRun[] = [{
      kind: "chat",
      legacy: false,
      startedAt: 300,
      run: {
        id: "chat_run_delivery",
        space: "team/oc_ops",
        chatId: "oc_ops",
        messageId: "om_delivery",
        input: "继续分析",
        trigger: "message",
        agentId: selected.id,
        provider: "codex",
        model: "gpt-5.6-sol",
        priority: "interactive",
        status: "succeeded",
        delivery: {
          status: "failed",
          attempts: 1,
          error: "Feishu unavailable",
        },
        queuedAt: 300,
        startedAt: 300,
        runStartedAt: 300,
        finishedAt: 320,
        output: "分析结果",
      },
    }];
    const view = buildAgentWorkbench({
      agents: [selected], mode, selected, providers: [], models: {},
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [], runs: [], activityRuns,
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain("投递失败");
    expect(body).toContain("/chats/runs/chat_run_delivery");
    expect(body).toContain("/chats/runs/chat_run_delivery/retry");
  });

  test("explains that Chat and Task automatically receive every compatible Skill", async () => {
    const source = {
      sourceKey: "shared-agents:review",
      rootKind: "shared-agents" as const,
      relativeDir: "review",
      name: "review",
      description: "Review observable behavior.",
      providerIds: ["claude", "codex", "trae-cli"] as const,
      skillFile: "C:\\Users\\alice\\.agents\\skills\\review\\SKILL.md",
      skillFileHash: "a".repeat(64),
      status: "available" as const,
      diagnostics: [],
    };
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "edit",
      selected,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        detail: "0.42.0",
      }],
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
      catalog: {
        sources: [{ ...source, providerIds: [...source.providerIds] }],
        entries: [{
          key: `review:${source.skillFileHash}`,
          name: source.name,
          description: source.description,
          skillFileHash: source.skillFileHash,
          sources: [{ ...source, providerIds: [...source.providerIds] }],
        }],
        diagnostics: [],
        refreshedAt: 123,
      },
    });

    const body = String(await agentWorkbenchView(view));
    const capabilitiesAt = body.indexOf("Skills 自动加载");
    const taskAt = body.indexOf('data-pane="agent-inspector"');

    expect(capabilitiesAt).toBeGreaterThan(-1);
    expect(capabilitiesAt).toBeLessThan(taskAt);
    expect(body).toContain('<details class="agent-skill-selector"');
    expect(body).not.toContain('<details class="agent-skill-selector" open');
    expect(body).toContain('<summary class="agent-skill-summary"');
    expect(body).toContain("0 个历史固定项");
    expect(body).toContain("普通聊天和任务会自动获得当前 Provider 兼容的全部本机 Skills");
    expect(body).toContain("无需逐个固定");
    expect(body).toContain('id="agent-skill-search"');
    expect(body).toContain('name="skillSourceKeys"');
    expect(body).toContain('value="shared-agents:review"');
    expect(body).toContain('data-skill-name="review"');
    expect(body).toContain('id="agent-skill-chips"');
    expect(body).toContain("syncSelectedSkillChips");
    expect(body).toContain('action="/agent-skills/refresh"');
    expect(body).not.toContain('name="skills" type="text"');
    expect(body).not.toContain("C:\\Users\\alice");
  });

  test("renders a focused create workbench without an empty inspector", async () => {
    const view = buildAgentWorkbench({
      agents: [{ ...selected, name: "Codex Agent" }],
      mode: "create",
      selected: null,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        detail: "0.42.0",
      }],
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain('class="agent-workbench has-editor is-create"');
    expect(body).toContain('id="agent-name"');
    expect(body).toContain('form="agent-editor-form"');
    expect(body).toContain('value="Codex Agent (2)"');
    expect(body).toContain('data-name-mode="automatic"');
    expect(body).toContain('class="agent-create-core-grid"');
    expect(body).toContain('<details class="agent-task-execution"');
    expect(body).toContain("Codex · CLI 就绪");
    expect(body).not.toContain('data-pane="agent-inspector"');
    expect(body).not.toContain('<button class="agent-inspector-overlay"');
    expect(body).not.toContain("Device");
    expect(body).not.toContain("Repositories");
    expect(body).not.toContain("Environment");
  });

  test("explicit editing retains all three panes and configuration controls", async () => {
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "edit",
      selected,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        detail: "0.42.0",
      }],
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [{
        id: "team/oc_ops",
        name: "运营群",
        agentId: selected.id,
        createdAt: 10,
      }],
      runs: [{
        id: "run_1",
        taskId: "task_1",
        taskName: "竞品周报",
        space: "team/oc_ops",
        topic: "竞品动态",
        trigger: "manual",
        agentId: selected.id,
        provider: "codex",
        model: "gpt-5.6-sol",
        distill: true,
        priority: "manual",
        status: "failed",
        error: "Provider process exited before producing a result",
        queuedAt: 1_785_283_200_000,
        startedAt: 1_785_283_200_000,
        runStartedAt: 1_785_283_200_000,
        finishedAt: 1_785_283_260_000,
      }],
      runTotal: 25,
      runLimit: 20,
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain('class="agent-workbench has-editor"');
    expect(body).toContain('data-pane="agent-list"');
    expect(body).toContain('data-pane="agent-editor"');
    expect(body).toContain('data-pane="agent-inspector"');
    expect(body).toContain('class="agent-edit-name"');
    const editorBody = body.slice(
      body.indexOf('data-pane="agent-editor"'),
      body.indexOf('data-pane="agent-inspector"'),
    );
    expect(editorBody).toContain("最近运行");
    expect(editorBody).toContain("Provider process exited before producing a result");
    expect(body).toContain("运营研究员");
    expect(body).toContain("CLI 就绪");
    expect(body).toContain("运营群");
    expect(body).toContain("/tasks/runs/run_1");
    expect(body).toContain("/tasks/runs/run_1/retry");
    expect(body).toContain("runs=40");
    expect(body).toContain('role="separator"');
    expect(body).toContain('data-agent-name="运营研究员"');
    expect(body).toContain('data-binding-count="1"');
    expect(body).toContain("保存草稿");
    expect(body).toContain(">发布<");
    expect(body).toContain('name="agentAction"');
    expect(body).toContain('value="draft"');
    expect(body).toContain('value="publish"');
    const inspectorBody = body.slice(body.indexOf('data-pane="agent-inspector"'));
    expect(inspectorBody).toContain(">Agent 设置<");
    expect(inspectorBody).not.toContain("Recent task runs");
    for (const id of [
      "agent-provider",
      "agent-model",
      "agent-reasoning-effort",
      "agent-permission",
      "agent-visibility",
      "agent-workdir",
    ]) {
      const control = inspectorBody.slice(inspectorBody.indexOf(`id="${id}"`));
      expect(control.slice(0, control.indexOf(">"))).toContain('form="agent-editor-form"');
    }
    expect(editorBody).toContain('id="agent-skills"');
    expect(body).not.toContain("Device");
    expect(body).not.toContain("Repositories");
  });

  test("renders field errors beside preserved create values", async () => {
    const view = buildAgentWorkbench({
      agents: [],
      mode: "create",
      selected: null,
      providers: [{
        id: "claude",
        name: "Claude Code",
        bin: "claude",
        available: true,
        detail: "2.1",
      }],
      models: { claude: ["sonnet"] },
      defaults: { provider: "claude", model: "sonnet" },
      bindings: [],
      runs: [],
      values: {
        name: "",
        instruction: "保留这段内容",
        provider: "claude",
        model: "",
        reasoningEffort: "",
        visibility: "Team",
        permission: "write",
        workdir: "C:\\missing\\project",
        skills: "",
      },
      errors: {
        name: "请输入 Agent 名称",
        workdir: "Workdir 不存在",
        skills: "Pinned Skill 已不可用",
      },
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).toContain("创建 Agent");
    expect(body).toContain("保留这段内容");
    expect(body).toContain("请输入 Agent 名称");
    expect(body).toContain('value="C:\\missing\\project"');
    expect(body).toContain("Workdir 不存在");
    expect(body).toContain('<details class="agent-task-execution" open>');
    expect(body).toContain('<details class="agent-skill-selector" open');
    expect(body).toContain("Pinned Skill 已不可用");
    expect(body).toContain('aria-invalid="true"');
  });

  test("deducts mobile bar height below 900px and avoids nested scroll containers on narrow screens", async () => {
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "overview",
      selected,
      providers: [{
        id: "claude",
        name: "Claude Code",
        bin: "claude",
        available: true,
        detail: "2.1.0",
      }],
      models: { claude: ["claude-sonnet-4-6"] },
      defaults: { provider: "claude", model: "claude-sonnet-4-6" },
      bindings: [],
      runs: [],
    });

    const body = String(await agentWorkbenchView(view));
    expect(body).not.toContain("<style");
    expect(ADMIN_CSS).toContain("@media (max-width:900px)");
    expect(ADMIN_CSS).toContain("calc(100dvh - 56px)");
    expect(ADMIN_CSS).toContain(".agent-pane { height:auto; min-height:0; overflow:visible; }");
  });
});
