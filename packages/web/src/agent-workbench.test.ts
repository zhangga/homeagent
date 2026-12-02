import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AgentActivityRun,
  SpaceMeta,
  TaskRun,
} from "@homeagent/core";
import { curatedProviderModels, type DetectedProvider } from "@homeagent/llm";
import {
  buildAgentWorkbench,
  agentInputForEditor,
  editorValuesFor,
  generatedAgentName,
  reasoningEffortsForEditor,
  validateAgentEditor,
  type AgentEditorValues,
} from "./agent-workbench.ts";

const agent: Agent = {
  id: "agent_research",
  name: "研究助手",
  instruction: "先核对事实，再给出结论。",
  provider: "codex",
  model: "",
  reasoningEffort: "high",
  visibility: "Team",
  permission: "read-only",
  skills: [{ kind: "legacy-name", name: "web-search" }],
  createdAt: 100,
  updatedAt: 200,
};

const providers: DetectedProvider[] = [
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    available: true,
    detail: "0.42.0",
  },
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    available: false,
    detail: "未找到命令",
  },
];

test("the editor preserves explicit Codex execution mode and refuses legacy full or conflicting permissions", () => {
  const workdir = mkdtempSync(join(tmpdir(), "ha-editor-mode-"));
  try {
    const current = { ...agent, executionMode: "local-full-access" as const, permission: "full" as const, workdir };
    const defaults = { provider: "codex", model: "gpt-5.6-sol" };
    const values = editorValuesFor(current, providers, defaults);
    expect(values.executionMode).toBe("local-full-access");
    expect(agentInputForEditor(values, undefined, current).executionMode).toBe("local-full-access");
    const context = { providers, defaults, current };
    expect(validateAgentEditor(values, context).ok).toBe(true);
    for (const executionMode of [undefined, "", "isolated", "invalid"]) {
      expect(validateAgentEditor({ ...values, executionMode }, context).errors.executionMode).toBeDefined();
    }
    expect(validateAgentEditor({ ...values, permission: "write" }, context).errors.executionMode).toBeDefined();
    expect(validateAgentEditor({ ...values, provider: "claude", reasoningEffort: "" }, context).errors.executionMode).toBeDefined();
  } finally { rmSync(workdir, { recursive: true, force: true }); }
});

const bindings: SpaceMeta[] = [
  {
    id: "team/oc_product",
    name: "产品讨论群",
    chatId: "oc_product",
    agentId: agent.id,
    createdAt: 10,
  },
];

const runs: TaskRun[] = [
  {
    id: "run_latest",
    taskId: "task_weekly",
    taskName: "行业周报",
    space: "team/oc_product",
    topic: "AI 行业动态",
    trigger: "manual",
    agentId: agent.id,
    provider: "codex",
    model: "gpt-5.6-sol",
    distill: true,
    priority: "manual",
    status: "running",
    queuedAt: 300,
    startedAt: 300,
    runStartedAt: 300,
  },
];

describe("Agent create defaults", () => {
  test("generates a provider-specific Agent name", () => {
    expect(generatedAgentName("codex", [])).toBe("Codex Agent");
  });

  test("uses the lowest available suffix without matching similar names", () => {
    expect(generatedAgentName("codex", [
      { name: "Codex Agent" },
      { name: "Codex Agent (2)" },
      { name: "Codex Agent (4)" },
      { name: "Codex Agent draft" },
    ])).toBe("Codex Agent (3)");
  });

  test("builds a fresh create state with generated candidates", () => {
    const view = buildAgentWorkbench({
      agents: [{ ...agent, name: "Codex Agent" }],
      mode: "create",
      selected: null,
      providers,
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
    });

    expect(view.editor.name).toBe("Codex Agent (2)");
    expect(view.generatedNames).toEqual({
      claude: "Claude Code Agent",
      codex: "Codex Agent (2)",
      agy: "Antigravity CLI Agent",
      "trae-cli": "Trae CLI Agent",
    });
    expect(view.automaticName).toBe(true);
  });

  test("preserves a submitted create name as manual", () => {
    const submitted: AgentEditorValues = {
      name: "我的研究助手",
      instruction: "",
      provider: "codex",
      model: "",
      reasoningEffort: "",
      visibility: "Team",
      permission: "read-only",
      workdir: "",
      skills: "",
    };
    const view = buildAgentWorkbench({
      agents: [],
      mode: "create",
      selected: null,
      providers,
      models: {},
      defaults: { provider: "codex", model: "" },
      bindings: [],
      runs: [],
      values: submitted,
    });

    expect(view.editor.name).toBe("我的研究助手");
    expect(view.automaticName).toBe(false);
  });
});

describe("Agent workbench presenter", () => {
  test("presents a durable Chat Run from the unified activity query", () => {
    const activityRuns: AgentActivityRun[] = [{
      kind: "chat",
      legacy: false,
      startedAt: 400,
      run: {
        id: "chat_run_failed",
        space: "team/oc_product",
        rawId: "raw_failed",
        chatId: "oc_product",
        messageId: "om_failed",
        input: "继续分析",
        trigger: "message",
        agentId: agent.id,
        provider: "claude",
        model: "sonnet",
        priority: "interactive",
        status: "failed",
        delivery: { status: "sent", attempts: 1, sentAt: 410 },
        queuedAt: 400,
        startedAt: 400,
        runStartedAt: 400,
        finishedAt: 405,
        error: {
          kind: "authentication",
          message: "Provider authentication expired",
        },
      },
      record: {
        id: "raw_failed",
        agentId: agent.id,
        space: "team/oc_product",
        content: "继续分析",
        createdAt: 390,
      },
    }];

    const view = buildAgentWorkbench({
      agents: [agent],
      mode: "edit",
      selected: agent,
      providers,
      models: {},
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
      activityRuns,
    });

    expect(view.inspector?.runs).toEqual([
      expect.objectContaining({
        id: "chat_run_failed",
        kind: "chat",
        href: "/chats/runs/chat_run_failed",
        status: "failed",
        error: "Provider authentication expired",
        provider: "claude",
        model: "sonnet",
        retryable: true,
      }),
    ]);
  });

  test("presents an available shared Skill without exposing its local file path", () => {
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
      agents: [],
      mode: "create",
      selected: null,
      providers,
      models: {},
      defaults: { provider: "codex", model: "" },
      bindings: [],
      runs: [],
      catalog: {
        sources: [{ ...source, providerIds: [...source.providerIds] }],
        entries: [{
          key: `review:${"a".repeat(64)}`,
          name: "review",
          description: source.description,
          skillFileHash: source.skillFileHash,
          sources: [{ ...source, providerIds: [...source.providerIds] }],
        }],
        diagnostics: [],
        refreshedAt: 123,
      },
    });

    expect(view.skillCatalog.rows).toEqual([
      expect.objectContaining({
        name: "review",
        sourceKey: "shared-agents:review",
        sourceLabel: "共享 · review",
        providerIds: ["claude", "codex", "trae-cli"],
        status: "available",
      }),
    ]);
    expect(JSON.stringify(view.skillCatalog)).not.toContain("C:\\\\Users");
  });

  test("hides Provider-native Skills while preserving an existing exact binding", () => {
    const source = {
      sourceKey: "codex-user:review",
      rootKind: "codex-user" as const,
      relativeDir: "review",
      name: "review",
      description: "Codex-native review.",
      providerIds: ["codex"] as const,
      skillFile: "C:\\Users\\alice\\.codex\\skills\\review\\SKILL.md",
      skillFileHash: "b".repeat(64),
      status: "available" as const,
      diagnostics: [],
    };
    const selected = {
      ...agent,
      skills: [{
        kind: "source" as const,
        sourceKey: source.sourceKey,
        name: source.name,
      }],
    };
    const view = buildAgentWorkbench({
      agents: [selected],
      mode: "edit",
      selected,
      providers,
      models: {},
      defaults: { provider: "codex", model: "" },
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

    expect(view.skillCatalog.rows).toEqual([]);
    expect(view.skillCatalog.selected).toEqual([
      expect.objectContaining({
        sourceKey: "codex-user:review",
        status: "provider-native",
        statusLabel: "Provider 自带 · 保留绑定",
      }),
    ]);
  });

  test("exposes a durable run error without deriving one from task content", () => {
    const failedRun: TaskRun = {
      ...runs[0]!,
      id: "run_failed",
      status: "failed",
      error: "Provider process exited before producing a result",
    };
    const view = buildAgentWorkbench({
      agents: [agent],
      mode: "edit",
      selected: agent,
      providers,
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings,
      runs: [failedRun],
    });

    expect(view.inspector?.runs[0]).toEqual(
      expect.objectContaining({
        id: "run_failed",
        error: "Provider process exited before producing a result",
      }),
    );
  });

  test("derives honest readiness, effective model, bindings, and run snapshots", () => {
    const view = buildAgentWorkbench({
      agents: [agent],
      mode: "edit",
      selected: agent,
      providers,
      models: { codex: ["gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings,
      runs,
    });

    expect(view.list).toEqual([
      expect.objectContaining({
        id: agent.id,
        selected: true,
        providerName: "Codex",
        modelLabel: "gpt-5.6-sol",
        readiness: "ready",
        running: true,
      }),
    ]);
    expect(view.inspector?.provider).toEqual(
      expect.objectContaining({
        available: true,
        detail: "0.42.0",
      }),
    );
    expect(view.inspector?.bindings).toEqual([
      expect.objectContaining({
        label: "产品讨论群",
        detail: "team/oc_product",
      }),
    ]);
    expect(view.inspector?.runs).toEqual([
      expect.objectContaining({
        id: "run_latest",
        provider: "codex",
        model: "gpt-5.6-sol",
        status: "running",
      }),
    ]);
  });

  test("marks a stored provider unavailable without inventing device state", () => {
    const unavailableAgent = { ...agent, provider: "claude" as const, model: "opus" };
    const view = buildAgentWorkbench({
      agents: [unavailableAgent],
      mode: "edit",
      selected: unavailableAgent,
      providers,
      models: {},
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      bindings: [],
      runs: [],
    });

    expect(view.list[0]).toEqual(
      expect.objectContaining({
        readiness: "unavailable",
        readinessLabel: "CLI 不可用",
        running: false,
      }),
    );
    expect(view.inspector?.provider.detail).toBe("未找到命令");
    expect(view.inspector?.provider.recovery).toEqual({
      kind: "cli",
      title: "让这个 Agent 恢复工作",
      description: "请先在运行 HomeAgent 的同一台电脑上检查 CLI，然后重新检测。",
      actionLabel: "重新检测",
      command: "claude --version",
    });
  });

  test("offers direct recovery when HomeAgent has lost the Codex account connection", () => {
    const view = buildAgentWorkbench({
      agents: [agent],
      mode: "edit",
      selected: agent,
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

    expect(view.list[0]?.readinessLabel).toBe("需要连接");
    expect(view.inspector?.provider).toEqual(expect.objectContaining({
      statusLabel: "需要连接",
      recovery: expect.objectContaining({
        kind: "codex-auth",
        actionLabel: "恢复 Codex",
      }),
    }));
  });

  test("explains and offers direct setup when only the elevated Windows sandbox is missing", () => {
    const view = buildAgentWorkbench({
      agents: [agent],
      mode: "edit",
      selected: agent,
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
        state: "idle",
        message: "Windows 安全沙箱尚未设置",
      },
    });

    expect(view.list[0]?.readinessLabel).toBe("安全沙箱待设置");
    expect(view.list[0]?.readiness).toBe("unavailable");
    expect(view.inspector?.provider).toEqual(expect.objectContaining({
      available: true,
      statusLabel: "安全沙箱待设置",
      recovery: {
        kind: "codex-windows-sandbox",
        title: "完成 Windows 安全沙箱设置",
        description:
          "Codex 已登录并可执行普通任务。完成一次 Windows 系统授权后，HomeAgent 才能安全地连续使用飞书话题会话。",
        actionLabel: "启用 Windows 安全沙箱",
        pending: false,
      },
    }));
  });

  test("marks an available local-full-access Codex Agent with caution instead of unavailable or isolated ready", () => {
    const fullAgent = { ...agent, executionMode: "local-full-access" as const, permission: "full" as const };
    const view = buildAgentWorkbench({
      agents: [fullAgent],
      mode: "edit",
      selected: fullAgent,
      providers: [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        nativeSessions: false,
        detail: "codex-cli 0.169.1",
      }],
      models: { codex: ["gpt-6.2-sol"] },
      defaults: { provider: "codex", model: "gpt-6.2-sol" },
      bindings: [],
      runs: [],
    });
    expect(view.list[0]?.readiness).toBe("caution");
    expect(view.list[0]?.readinessLabel).toContain("本机完全访问");
  });
});

describe("Agent editor validation", () => {
  test.each([
    ["gpt-6.2-sol", "ultra"], ["gpt-6.2-astra", "ultra"], ["gpt-6.1-terra", "ultra"],
    ["gpt-6.1-sol", "ultra"], ["gpt-6-astra", "ultra"], ["gpt-6-luna", "max"],
  ])("accepts current Codex options for explicit and inherited models: %s %s", (model, effort) => {
    const defaults = { provider: "codex", model };
    const values = { ...editorValuesFor(agent, providers, defaults), model, reasoningEffort: effort };
    const context = { providers, models: curatedProviderModels(), defaults };
    expect(validateAgentEditor(values, context).ok).toBe(true);
    expect(validateAgentEditor({ ...values, model: "" }, context).ok).toBe(true);
    expect(reasoningEffortsForEditor(values, defaults)).toContain(effort);
    expect(reasoningEffortsForEditor({ ...values, model: "" }, defaults)).toContain(effort);
    expect(validateAgentEditor({ ...values, reasoningEffort: "none" }, context).errors.reasoningEffort)
      .toBeDefined();
    if (model.endsWith("luna")) {
      expect(validateAgentEditor({ ...values, reasoningEffort: "ultra" }, context).errors.reasoningEffort)
        .toBeDefined();
    }
  });

  test("legacy and retired models remain editable on existing Agents but are absent from new selections", () => {
    const defaults = { provider: "codex", model: "gpt-6.1-sol" };
    for (const model of [
      "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark",
    ]) {
      const current = { ...agent, model };
      const values = editorValuesFor(current, providers, defaults);
      const context = { providers, models: curatedProviderModels(), defaults };
      expect(validateAgentEditor(values, context).errors.model).toBeDefined();
      expect(validateAgentEditor(values, { ...context, current }).ok).toBe(true);
    }
  });

  test("returns field-level errors for unsafe or incompatible values", () => {
    const values: AgentEditorValues = {
      name: "",
      instruction: "x".repeat(20_001),
      provider: "codex",
      model: "gpt-5.5",
      reasoningEffort: "max",
      visibility: "Elsewhere",
      permission: "write",
      workdir: "",
      skills: "",
    };

    const result = validateAgentEditor(values, {
      providers,
      models: { codex: ["gpt-5.5", "gpt-5.6-sol"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(
      expect.objectContaining({
        name: expect.any(String),
        instruction: expect.any(String),
        reasoningEffort: expect.any(String),
        visibility: expect.any(String),
        workdir: expect.any(String),
      }),
    );
  });

  test("allows an existing custom model unchanged but rejects carrying it to another provider", () => {
    const current = { ...agent, model: "codex-custom" };
    const values: AgentEditorValues = {
      name: current.name,
      instruction: current.instruction,
      provider: "codex",
      model: "codex-custom",
      reasoningEffort: "",
      visibility: "Team",
      permission: "read-only",
      workdir: "",
      skills: "web-search",
    };
    const context = {
      providers,
      models: { codex: ["gpt-5.6-sol"], claude: ["opus"] },
      defaults: { provider: "codex", model: "gpt-5.6-sol" },
      current,
    };

    expect(validateAgentEditor(values, context)).toEqual({ ok: true, errors: {} });
    const changed = validateAgentEditor(
      { ...values, provider: "claude", model: "codex-custom" },
      context,
    );
    expect(changed.ok).toBe(false);
    expect(changed.errors.model).toContain("不属于");
  });

  test("validates Workdir existence and bounded skill identifiers", () => {
    const realDir = mkdtempSync(join(tmpdir(), "ha-agent-workdir-"));
    try {
      const base: AgentEditorValues = {
        name: "执行助手",
        instruction: "",
        provider: "codex",
        model: "gpt-5.6-sol",
        reasoningEffort: "",
        visibility: "Team",
        permission: "write",
        workdir: realDir,
        skills: "code-review, bad skill",
      };
      const context = {
        providers,
        models: { codex: ["gpt-5.6-sol"] },
        defaults: { provider: "codex", model: "gpt-5.6-sol" },
      };

      const invalidSkill = validateAgentEditor(base, context);
      expect(invalidSkill.errors.workdir).toBeUndefined();
      expect(invalidSkill.errors.skills).toContain("Skill");

      const invalidDir = validateAgentEditor(
        { ...base, workdir: join(realDir, "missing"), skills: "code-review" },
        context,
      );
      expect(invalidDir.errors.workdir).toContain("不存在");
    } finally {
      rmSync(realDir, { recursive: true, force: true });
    }
  });
});
