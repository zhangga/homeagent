import { describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { providerPreparationFailure, ProviderPreparationError, SKILL_STAGING_MAX_BYTES } from "./provider-preparation.ts";
import type { ProviderExecutionEvidence } from "./execution-evidence.ts";
import {
  codexProgressEventFromLine,
  createAgyProgressParser,
  createClaudeProgressParser,
  codexReasoningEffortsForModel,
  curatedProviderModels,
  detectProviders,
  ensureProviderCodexHome,
  hashProviderSkillBundle,
  isCliProvider,
  isCodexReasoningEffortSupported,
  isPersistedCodexReasoningEffortSupported,
  isProviderLoginExpiredError,
  isProviderNativeSessionParentMissingError,
  prepareProviderCodexHome,
  providerFailureDetail,
  providerSkillReference,
  providerSupportsOrdinaryCompletion,
  preflightProviderNativeSession,
  ProviderRunError,
  runProvider,
  runProviderDetailed,
} from "./providers.ts";

const READ_ONLY_EXECUTION = {
  permission: "read-only" as const,
  skills: [],
};

test.each(["read-only", "write"] as const)("ordinary Codex news questions have live search without a research-only flag: %s", async permission => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-news-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);
    const output = await runProviderDetailed("codex", {
      prompt: "最近AI界有什么新的重大的新闻吗",
      execution: { permission, skills: [] },
    }, 5_000);
    const observed = JSON.parse(output.text) as { args: string[]; prompt: string };
    expect(observed.args).toContain('web_search="live"');
    expect(observed.args).not.toContain('web_search="disabled"');
    expect(observed.args).toContain(permission === "write" ? "workspace-write" : "read-only");
    expect(observed.args).toContain("allow_login_shell=false");
    expect(observed.prompt).toContain("login=false");
    expect(observed.prompt).toContain("原生实时网页搜索");
    expect(observed.prompt).toContain("无需先加载研究或新闻技能");
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("background Codex completions keep native search disabled", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-background-search-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);
    const output = await runProviderDetailed("codex", { prompt: "提炼已提供的材料" }, 5_000);
    const observed = JSON.parse(output.text) as { args: string[]; prompt: string };
    expect(observed.args).toContain('web_search="disabled"');
    expect(observed.args).not.toContain("--search");
    expect(observed.prompt).toBe("提炼已提供的材料");
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["routing", "start", "fork"] as const)("Codex topic news keeps live search and frozen Skill read access: %s", async mode => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-topic-news-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  const previousHome = process.env.HOMEAGENT_CODEX_HOME;
  try {
    const workdir = join(directory, "workdir");
    const dataRoot = join(directory, "data");
    const skillDirectory = join(directory, "research");
    for (const path of [workdir, dataRoot, skillDirectory]) mkdirSync(path);
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Research\n");
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);
    process.env.HOMEAGENT_CODEX_HOME = join(directory, "codex-home");
    const output = await runProviderDetailed("codex", {
      prompt: "最近AI界有什么新的重大的新闻吗",
      protectedDataRoot: dataRoot,
      nativeTopic: true,
      nativeSession: mode === "routing" ? undefined : mode === "start" ? { mode: "start" }
        : { mode: "fork", id: "11111111-2222-4333-8444-555555555555" },
      execution: { permission: "read-only", workdir, skills: ["research"], skillMode: "all" },
      skillInputs: [{ name: "research", directory: skillDirectory, skillFile, bundleHash: hashProviderSkillBundle(skillFile) }],
    }, 5_000);
    const observed = JSON.parse(output.text) as { args: string[]; prompt: string };
    expect(observed.args).toContain('web_search="live"');
    expect(observed.args).not.toContain("--sandbox");
    expect(observed.args.includes("--ephemeral")).toBe(mode === "routing");
    expect(observed.args.includes("fork")).toBe(mode === "fork");
    const profile = observed.args.find(arg => arg.startsWith("permissions="))!;
    expect(profile).toContain('":root"="deny"');
    expect(profile).toContain("network={enabled=false}");
    const line = observed.prompt.split("\n").find(item => item.startsWith("- research: "))!;
    const stagedFile = JSON.parse(line.slice("- research: ".length)) as string;
    const stagedRoot = resolve(stagedFile, "..", "..");
    expect(profile).toContain(`${JSON.stringify(stagedRoot)}="read"`);
    expect(profile).not.toContain(JSON.stringify(skillDirectory));
    expect(existsSync(stagedFile)).toBe(false);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
    else process.env.HOMEAGENT_CODEX_HOME = previousHome;
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["all", undefined] as const)("Codex distinguishes optional catalog Skills from required Skills: %s", async skillMode => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-news-skill-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  try {
    const skillDirectory = join(directory, "research");
    mkdirSync(skillDirectory);
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Research\n");
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);
    const output = await runProviderDetailed("codex", {
      prompt: "最近AI界有什么新的重大的新闻吗",
      execution: { ...READ_ONLY_EXECUTION, skills: ["research"], skillMode },
      skillInputs: [{ name: "research", directory: skillDirectory, skillFile, bundleHash: hashProviderSkillBundle(skillFile) }],
    }, 5_000);
    const observed = JSON.parse(output.text) as { args: string[]; prompt: string };
    expect(observed.args).toContain('web_search="live"');
    expect(observed.prompt).toContain("- research: ");
    expect(observed.prompt).toContain("homeagent-codex-skills-");
    if (skillMode === "all") {
      expect(observed.prompt).toContain("自动选用的技能或资源不可读取时");
      expect(observed.prompt).toContain("继续使用本轮可用工具完成请求");
      expect(observed.prompt).toContain("用户明确指定");
      expect(observed.prompt).not.toContain("如果任一所需技能或资源不可读取，停止执行");
    } else {
      expect(observed.prompt).toContain("如果任一所需技能或资源不可读取，停止执行");
      expect(observed.prompt).not.toContain("继续使用本轮可用工具完成请求");
    }
    expect(observed.prompt).not.toContain(skillDirectory);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("passes only the HomeAgent-selected Lark profile into provider tools", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-provider-lark-profile-"));
  const previousBin = process.env.HOMEAGENT_TRAE_BIN;
  const previousProfile = process.env.LARKSUITE_CLI_PROFILE;
  try {
    process.env.HOMEAGENT_TRAE_BIN = writeEnvironmentReportingProvider(directory);
    process.env.LARKSUITE_CLI_PROFILE = "cli_daily_avatar";
    const output = await runProviderDetailed("trae-cli", {
      prompt: "read weekly sources", execution: READ_ONLY_EXECUTION, larkProfile: "cli_homeagent",
    }, 5_000);
    expect(JSON.parse(output.text).LARKSUITE_CLI_PROFILE).toBe("cli_homeagent");
    const unconfigured = await runProviderDetailed("trae-cli", {
      prompt: "read weekly sources", execution: READ_ONLY_EXECUTION,
    }, 5_000);
    expect(JSON.parse(unconfigured.text).LARKSUITE_CLI_PROFILE).toBe("");
    expect(process.env.LARKSUITE_CLI_PROFILE).toBe("cli_daily_avatar");
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_TRAE_BIN;
    else process.env.HOMEAGENT_TRAE_BIN = previousBin;
    if (previousProfile === undefined) delete process.env.LARKSUITE_CLI_PROFILE;
    else process.env.LARKSUITE_CLI_PROFILE = previousProfile;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Codex explicitly retains the selected Lark profile in its shell environment policy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-codex-lark-profile-"));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);
    const output = await runProviderDetailed("codex", {
      prompt: "summarize weekly documents", execution: READ_ONLY_EXECUTION, larkProfile: "cli_homeagent",
    }, 5_000);
    const report = JSON.parse(output.text) as { args: string[] };
    expect(report.args).toContain('shell_environment_policy.set.LARKSUITE_CLI_PROFILE="cli_homeagent"');
    const allowed = report.args.find(arg => arg.startsWith("shell_environment_policy.include_only="))!;
    expect(JSON.parse(allowed.slice(allowed.indexOf("=") + 1))).toContain("LARKSUITE_CLI_PROFILE");
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("maps Codex JSONL to safe live progress", () => {
  expect(codexProgressEventFromLine(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "阶段结果" },
  }), 123)).toEqual({
    kind: "assistant_snapshot", at: 123, title: "正在生成回答", phase: "answer", visibility: "public", delta: "阶段结果",
  });
  expect(codexProgressEventFromLine(JSON.stringify({
    type: "item.started", item: { type: "web_search", query: "private query" },
  }), 124)).toEqual({
    kind: "tool", at: 124, title: "工具开始执行", phase: "tool", visibility: "public",
    tool: { type: "web-search", status: "running" },
  });
  expect(codexProgressEventFromLine(JSON.stringify({
    type: "item.completed", item: { type: "reasoning_raw_content", text: "hidden chain" },
  }), 125)).toBeUndefined();
});

test("forwards the Codex SDK reasoning summary even when no tool is called", () => {
  const progress = codexProgressEventFromLine(JSON.stringify({
    type: "item.completed", item: { id: "summary_1", type: "reasoning", text: "先核对会话返回的模型信息，再说明能够确认的范围。" },
  }), 123);
  expect(progress).toEqual({
    kind: "reasoning_summary", at: 123, title: "思考摘要", phase: "provider", visibility: "public",
    delta: "先核对会话返回的模型信息，再说明能够确认的范围。",
  });
  expect(codexProgressEventFromLine(JSON.stringify({
    type: "item.completed", item: { type: "reasoning", text: "摘".repeat(4_001), encrypted_content: "PRIVATE_ENCRYPTED" },
  }))?.delta).toBe("摘".repeat(4_000));
  for (const item of [
    { type: "reasoning", text: " ", encrypted_content: "PRIVATE_ENCRYPTED" },
    { type: "reasoning", content: [{ type: "reasoning_text", text: "PRIVATE_RAW" }] },
    { type: "reasoning", summary: [{ type: "summary_text", text: "different protocol" }] },
  ]) expect(codexProgressEventFromLine(JSON.stringify({ type: "item.completed", item }))).toBeUndefined();
});

test("Codex streams reasoning summaries separately from the final answer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-codex-summary-stream-"));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  const progress: Array<{ kind: string; delta?: string }> = [];
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(directory, [
      { type: "item.completed", item: { id: "summary", type: "reasoning", text: "先确认会话元数据。" } },
      { type: "item.completed", item: { id: "answer", type: "agent_message", text: "未返回具体型号。" } },
      { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } },
    ].map(event => JSON.stringify(event)).join("\n"));
    const output = await runProviderDetailed("codex", {
      prompt: "现在使用的模型是什么", execution: READ_ONLY_EXECUTION,
      onProgress: event => { progress.push(event); },
    }, 5_000);
    expect(progress.filter(event => event.delta).map(event => [event.kind, event.delta])).toEqual([
      ["reasoning_summary", "先确认会话元数据。"], ["assistant_snapshot", "未返回具体型号。"],
    ]);
    expect(output.text).toBe("未返回具体型号。");
    expect(output.usage?.outputTokens).toBe(2);
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Claude progress preserves public text/tool order and omits private blocks", () => {
  const parse = createClaudeProgressParser();
  const progress = parse(JSON.stringify({ type: "assistant", message: { content: [
    { type: "thinking", thinking: "PRIVATE_THINKING" },
    { type: "redacted_thinking", data: "PRIVATE_REDACTED" },
    { type: "text", text: "先核对构建状态，再更新环境。" },
    { type: "tool_use", id: "tool1", name: "Bash", input: { command: "PRIVATE_COMMAND" } },
    { type: "tool_use", id: "tool2", name: "Read", input: { file_path: "PRIVATE_PATH" } },
  ] } }), 123);
  expect(progress.map(event => event.kind)).toEqual(["assistant_snapshot", "tool", "tool"]);
  expect(progress[0]?.delta).toBe("先核对构建状态，再更新环境。");
  expect(progress[1]?.tool).toEqual({ type: "command", status: "running" });
  const completed = parse(JSON.stringify({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "tool2", content: "PRIVATE_FILE_CONTENT" },
    { type: "tool_result", tool_use_id: "tool1", is_error: true, content: "PRIVATE_DIAGNOSTIC" },
  ] } }), 124);
  expect(completed.map(event => event.tool)).toEqual([
    { type: "file-read", status: "completed" }, { type: "command", status: "failed" },
  ]);
  expect(JSON.stringify([...progress, ...completed])).not.toContain("PRIVATE_");
  expect(parse(JSON.stringify({ type: "system", subtype: "init", cwd: "PRIVATE_PATH" }))).toEqual([]);
  expect(parse(JSON.stringify({ type: "assistant", parent_tool_use_id: "subagent", message: { content: [{ type: "text", text: "PRIVATE_CHILD" }] } }))).toEqual([]);
  expect(parse("invalid json")).toEqual([]);
  expect(parse("x".repeat(1_048_577))).toEqual([]);
});

test("Claude preserves an explicit root-session model without guessing from multi-model usage", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-claude-model-metadata-"));
  const previous = process.env.HOMEAGENT_CLAUDE_BIN;
  try {
    for (const sample of [
      { events: [], result: { modelUsage: { "claude-sonnet-4-6": {} } }, expected: "claude-sonnet-4-6" },
      { events: [], result: { modelUsage: { "claude-sonnet-4-6": {}, "claude-haiku-4-5": {} } }, expected: undefined },
      { events: [
        { type: "system", subtype: "init", model: "claude-sonnet-4-6" },
        { type: "assistant", message: { model: "claude-opus-4-8", content: [{ type: "text", text: "answer" }] } },
        { type: "assistant", parent_tool_use_id: "child", message: { model: "claude-haiku-4-5" } },
      ], result: {}, expected: "claude-opus-4-8" },
      { events: [], result: { model: "PRIVATE_DIAGNOSTIC\nnot a model" }, expected: undefined },
    ]) {
      const stdout = [...sample.events, { type: "result", subtype: "success", result: "answer", ...sample.result }].map(event => JSON.stringify(event)).join("\n");
      process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(directory, stdout);
      const output = await runProviderDetailed("claude", { prompt: "answer", model: "sonnet" }, 5_000);
      expect(output.model).toBe(sample.expected);
      expect(output.text).toBe("answer");
    }
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN; else process.env.HOMEAGENT_CLAUDE_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Codex uses only explicit model metadata and preserves an unknown CLI default", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-codex-model-metadata-"));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  try {
    for (const model of ["gpt-5.6-sol", undefined, "x".repeat(201)]) {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(directory, [
        { type: "turn.started", model },
        { type: "item.completed", item: { type: "reasoning", model: "PRIVATE_REASONING_MODEL", text: "hidden" } },
        { type: "item.completed", item: { type: "agent_message", text: "answer" } },
        { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } },
      ].map(event => JSON.stringify(event)).join("\n"));
      const output = await runProviderDetailed("codex", { prompt: "answer", execution: READ_ONLY_EXECUTION }, 5_000);
      expect(output.model).toBe(model === "gpt-5.6-sol" ? model : undefined);
      expect(output.text).toBe("answer");
    }
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Claude streams progress before exit, preserves final usage, and requests stream-json", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-claude-stream-"));
  const previous = process.env.HOMEAGENT_CLAUDE_BIN;
  const proceed = join(directory, "proceed");
  const updates: string[] = [];
  try {
    const bin = writeStaticProvider(directory, "");
    writeFileSync(join(directory, "provider.js"), [
      'const fs = require("node:fs");',
      'process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"正在核对构建"}]}}) + "\\n");',
      'const timer = setInterval(() => {',
      `  if (!fs.existsSync(${JSON.stringify(proceed)})) return;`,
      '  clearInterval(timer);',
      '  process.stdout.write(JSON.stringify({type:"result",subtype:"success",result:JSON.stringify(process.argv.slice(2)),total_cost_usd:0.012,usage:{input_tokens:12,output_tokens:8}}) + "\\n");',
      '}, 10);',
    ].join("\n"));
    process.env.HOMEAGENT_CLAUDE_BIN = bin;
    const output = await runProviderDetailed("claude", {
      prompt: "PRIVATE_PROMPT",
      onProgress: event => { updates.push(event.delta ?? event.title); writeFileSync(proceed, "ok"); },
    }, 5_000);
    expect(updates).toEqual(["正在核对构建"]);
    const args: string[] = JSON.parse(output.text);
    expect(args).toContain("stream-json");
    expect(args).toContain("--verbose");
    expect(args).not.toContain("PRIVATE_PROMPT");
    expect(output.usage).toEqual({ inputTokens: 12, outputTokens: 8, costUsd: 0.012, costBasis: "reported", source: "claude-json" });
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN; else process.env.HOMEAGENT_CLAUDE_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Claude stream failures retain usage and observer errors cannot swallow the answer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-claude-stream-failure-"));
  const previous = process.env.HOMEAGENT_CLAUDE_BIN;
  const message = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "公开进度" }] } });
  try {
    process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(directory, message + "\n" + JSON.stringify({
      type: "result", subtype: "success", result: "最终回答", usage: { output_tokens: 8 },
    }));
    const output = await runProviderDetailed("claude", { prompt: "answer", onProgress: () => { throw new Error("observer failed"); } }, 5_000);
    expect(output.text).toBe("最终回答");
    process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(directory, message + "\n" + JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, usage: { output_tokens: 5 },
    }));
    try {
      await runProviderDetailed("claude", { prompt: "answer", onProgress: () => {} }, 5_000);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderRunError);
      expect((error as ProviderRunError).usage?.outputTokens).toBe(5);
    }
    process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(directory, message);
    await expect(runProviderDetailed("claude", { prompt: "answer", onProgress: () => {} }, 5_000)).rejects.toThrow("did not return a final result");
    const privateStream = JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "PRIVATE_THINKING" }] } });
    process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(directory, privateStream, "failed-stream", 1);
    await expect(runProviderDetailed("claude", { prompt: "answer", onProgress: () => {} }, 5_000)).rejects.toThrow("provider claude exited 1: stream execution failed");
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN; else process.env.HOMEAGENT_CLAUDE_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
test.each([[73, "codex-home-readable"], [74, "allowed-path-unreadable"], [75, "protected-root-readable"]] as const)(
  "native preflight preserves the precise failed filesystem check (%s)", async (code, reason) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-native-failure-evidence-")));
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const workdir = join(root, "workdir");
    const dataRoot = join(root, "data");
    mkdirSync(workdir); mkdirSync(dataRoot);
    process.env.HOMEAGENT_CODEX_HOME = join(root, "codex-home");
    process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(root, "codex", 0, CODEX_STATUS_ARGS, 0, "codex 0.154.0", "[]", 0, code, "private diagnostic");
    try {
      try {
        await preflightProviderNativeSession("codex", 5000, undefined, workdir, { permission: "write", workdir, skills: [] }, [], dataRoot);
        throw new Error("expected preflight failure");
      } catch (error) {
        expect(providerPreparationFailure(error)).toEqual({ stage: "native-session", reason, exitCode: code });
        expect(String(error)).not.toContain("private diagnostic");
      }
      expect(providerProbeCalls(root, "codex")).toHaveLength(4);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME; else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
const CODEX_STATUS_ARGS = [
  "-c",
  'cli_auth_credentials_store="file"',
  "login",
  "status",
] as const;

test("prepares a missing dedicated Codex home with a canonical directory", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-home-")));
  const target = join(root, "provider-state", "codex");
  try {
    expect(ensureProviderCodexHome({ HOMEAGENT_CODEX_HOME: target })).toBe(
      realpathSync(target),
    );
    expect(lstatSync(target).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a non-directory dedicated Codex home", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-home-file-")));
  const target = join(root, "codex");
  try {
    writeFileSync(target, "not a directory", "utf8");
    expect(() => ensureProviderCodexHome({ HOMEAGENT_CODEX_HOME: target }))
      .toThrow("provider codex state directory is unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("imports only the ambient Codex auth cache into the dedicated Provider home", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-import-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  const auth = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "test-only" } });
  try {
    mkdirSync(join(ambientHome, "skills"), { recursive: true });
    writeFileSync(join(ambientHome, "auth.json"), auth, "utf8");
    writeFileSync(join(ambientHome, "config.toml"), "model = \"ambient\"\n", "utf8");
    writeFileSync(join(ambientHome, "skills", "ambient.txt"), "ambient", "utf8");

    expect(prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    })).toBe(realpathSync(providerHome));
    expect(readFileSync(join(providerHome, "auth.json"), "utf8")).toBe(auth);
    expect(existsSync(join(providerHome, "config.toml"))).toBe(false);
    expect(existsSync(join(providerHome, "skills"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not replace an existing dedicated Codex auth cache", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-existing-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(providerHome, { recursive: true });
    writeFileSync(join(ambientHome, "auth.json"), '{"account":"ambient"}', "utf8");
    writeFileSync(join(providerHome, "auth.json"), '{"account":"provider"}', "utf8");

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    expect(readFileSync(join(providerHome, "auth.json"), "utf8"))
      .toBe('{"account":"provider"}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("adopts a console re-login that is newer than the isolated cache", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-refresh-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(providerHome, { recursive: true });
    // The isolated cache holds the credential revoked by the console re-login.
    writeFileSync(
      join(providerHome, "auth.json"),
      JSON.stringify({ last_refresh: "2026-09-02T02:09:01.306Z", tokens: { t: "stale" } }),
      "utf8",
    );
    writeFileSync(
      join(ambientHome, "auth.json"),
      JSON.stringify({ last_refresh: "2026-09-07T03:16:14.345Z", tokens: { t: "fresh" } }),
      "utf8",
    );

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    const adopted = JSON.parse(readFileSync(join(providerHome, "auth.json"), "utf8"));
    expect(adopted.tokens.t).toBe("fresh");
    expect(adopted.last_refresh).toBe("2026-09-07T03:16:14.345Z");
    // The refreshed cache must remain a real, private, same-directory file.
    expect(lstatSync(join(providerHome, "auth.json")).isSymbolicLink()).toBe(false);
    // No staging leftovers.
    expect(readdirSync(providerHome).filter((n) => n.includes(".tmp"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("never rolls the isolated Codex cache back to an older ambient login", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-rollback-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(providerHome, { recursive: true });
    // HomeAgent refreshed its own cache; the ambient copy is now the stale one.
    writeFileSync(
      join(providerHome, "auth.json"),
      JSON.stringify({ last_refresh: "2026-09-07T03:16:14.345Z", tokens: { t: "current" } }),
      "utf8",
    );
    writeFileSync(
      join(ambientHome, "auth.json"),
      JSON.stringify({ last_refresh: "2026-09-02T02:09:01.306Z", tokens: { t: "older" } }),
      "utf8",
    );

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    expect(JSON.parse(readFileSync(join(providerHome, "auth.json"), "utf8")).tokens.t)
      .toBe("current");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps the isolated Codex cache when the ambient copy is unusable", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-keep-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(providerHome, { recursive: true });
    writeFileSync(
      join(providerHome, "auth.json"),
      JSON.stringify({ last_refresh: "2026-09-02T02:09:01.306Z", tokens: { t: "usable" } }),
      "utf8",
    );
    // Unparseable ambient content must never outrank a working cache, even
    // though it is newer on disk.
    writeFileSync(join(ambientHome, "auth.json"), "not-json", "utf8");

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    expect(JSON.parse(readFileSync(join(providerHome, "auth.json"), "utf8")).tokens.t)
      .toBe("usable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stages a Skill with 55 MiB of installed dependencies without dropping them", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-skill-dependencies-")));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  const skillDirectory = join(root, "skill");
  const dependencies = join(skillDirectory, "scripts", "node_modules", "fixture");
  const workdir = join(root, "workdir");
  const dataRoot = join(root, "data");
  const stagedBefore = stagedCodexSkillDirectories();
  try {
    mkdirSync(dependencies, { recursive: true });
    mkdirSync(workdir);
    mkdirSync(dataRoot);
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Installed Skill\n");
    const dependency = Buffer.alloc(55 * 1024 * 1024, 7);
    writeFileSync(join(dependencies, "runtime.bin"), dependency);
    const bundleHash = hashProviderSkillBundle(skillFile);
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(root);
    let inspected = false;
    const output = await runProviderDetailed("codex", {
      prompt: "use installed dependencies", protectedDataRoot: dataRoot,
      execution: { permission: "read-only", workdir, skills: ["installed"], skillMode: "all" },
      skillInputs: [{ name: "installed", directory: skillDirectory, skillFile, bundleHash }],
      acquireExecutionPermit: () => {
        const staged = stagedCodexSkillDirectories().filter(name => !stagedBefore.includes(name));
        expect(staged).toHaveLength(1);
        const stagedDirectory = join(realpathSync(tmpdir()), staged[0]!, "skill-0000");
        expect(readFileSync(join(stagedDirectory, "scripts", "node_modules", "fixture", "runtime.bin")))
          .toEqual(dependency);
        expect(hashProviderSkillBundle(join(stagedDirectory, "SKILL.md"))).toBe(bundleHash);
        inspected = true;
        return { register: () => () => {}, release: () => {} };
      },
    }, 5000);
    expect(inspected).toBe(true);
    expect(JSON.parse(output.text).prompt).toContain("- installed: ");
    expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
    else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a single Skill remains bounded by the catalog staging byte budget", () => {
  const root = mkdtempSync(join(tmpdir(), "ha-skill-byte-boundary-"));
  try {
    const skillFile = join(root, "SKILL.md");
    const metadata = "# Skill\n";
    writeFileSync(skillFile, metadata);
    const payload = join(root, "payload.bin");
    writeFileSync(payload, "");
    truncateSync(payload, SKILL_STAGING_MAX_BYTES + 1);
    expect(() => hashProviderSkillBundle(skillFile)).toThrow("Skill bundle is too large");

    // Exercise the inclusive boundary without allocating another large bundle.
    truncateSync(payload, 1024 - Buffer.byteLength(metadata));
    expect(hashProviderSkillBundle(skillFile, 50_000, 1024)).toMatch(/^[a-f0-9]{64}$/u);
    truncateSync(payload, 1025 - Buffer.byteLength(metadata));
    expect(() => hashProviderSkillBundle(skillFile, 50_000, 1024)).toThrow("Skill bundle is too large");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stages the complete frozen catalog beyond 16 MiB", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-skill-budget-")));
  const providerDirectory = join(root, "provider");
  const dataRoot = join(root, "data");
  const workdir = join(root, "workdir");
  mkdirSync(providerDirectory, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  // Catalog staging must retain both complete bundles.
  const names = ["fits-first", "over-budget"];
  const skillInputs = names.map((name) => {
    const directory = join(root, "skills", name);
    mkdirSync(directory, { recursive: true });
    const skillFile = join(directory, "SKILL.md");
    writeFileSync(skillFile, `# ${name}\n`, "utf8");
    // 9 MiB each: together they exceed the former single-bundle ceiling.
    writeFileSync(join(directory, "payload.bin"), Buffer.alloc(9 * 1024 * 1024, 1));
    return { name, directory, skillFile, bundleHash: hashProviderSkillBundle(skillFile) };
  });

  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
      providerDirectory,
    );
    const output = await runProviderDetailed("codex", {
      prompt: "budget check",
      protectedDataRoot: dataRoot,
      execution: { permission: "read-only", workdir, skills: [...names], skillMode: "all" },
      skillInputs,
    }, 5000);

    const observed = JSON.parse(output.text) as { args: string[]; prompt: string };
    expect(observed.prompt).toContain("- fits-first: ");
    expect(observed.prompt).toContain("- over-budget: ");
  } finally {
    delete process.env.HOMEAGENT_CODEX_BIN;
    rmSync(root, { recursive: true, force: true });
  }
});

test("over-capacity catalogs fail before invocation and clean every staged copy", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-catalog-capacity-")));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  const workdir = join(root, "workdir");
  mkdirSync(workdir);
  const skillInputs = Array.from({ length: 9 }, (_, index) => {
    const directory = join(root, `skill-${index}`);
    mkdirSync(directory);
    const skillFile = join(directory, "SKILL.md");
    writeFileSync(skillFile, `# Skill ${index}\n`);
    writeFileSync(join(directory, "payload.bin"), Buffer.alloc(15 * 1024 * 1024));
    return { name: `skill-${index}`, directory, skillFile, bundleHash: hashProviderSkillBundle(skillFile) };
  });
  const stagedBefore = stagedCodexSkillDirectories();
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(root);
    try {
      await runProviderDetailed("codex", { prompt: "must not run a partial catalog", skillInputs,
        execution: { permission: "read-only", workdir, skills: skillInputs.map(skill => skill.name), skillMode: "all" },
      }, 5000);
      throw new Error("expected capacity error");
    } catch (error) {
      expect(providerPreparationFailure(error)).toEqual({ stage: "skill-staging", reason: "capacity-exceeded", requestedSkills: 9, stagedSkills: 8 });
    }
    expect(existsSync(join(root, "provider.calls.jsonl"))).toBe(false);
    expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("an HTTP request can cancel Skill staging before the model launch permit", async () => {
  const source = realpathSync(mkdtempSync(join(tmpdir(), "ha-skill-responsive-")));
  const skillFile = join(source, "SKILL.md");
  const controller = new AbortController();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      controller.abort(new Error("cancelled during preparation"));
      return new Response("ok");
    },
  });
  const before = stagedCodexSkillDirectories();
  let request: Promise<string> | undefined;
  // Send the request after copying has actually started. An initial yield
  // followed by one large synchronous copy would still starve this request.
  const progress = setInterval(() => {
    if (request) return;
    const copying = stagedCodexSkillDirectories().some(name => !before.includes(name)
      && existsSync(join(tmpdir(), name, "skill-0000", "resource-0")));
    if (copying) request = fetch(new URL("/work", server.url)).then(response => response.text());
  }, 1);
  try {
    writeFileSync(skillFile, "# Fixture\n");
    for (let i = 0; i < 192; i++) writeFileSync(join(source, `resource-${i}`), "fixture");
    const skill = { name: "fixture", directory: source, skillFile, bundleHash: hashProviderSkillBundle(skillFile) };
    let reachedPermit = false;
    const run = runProviderDetailed("codex", {
      prompt: "fixture", execution: { permission: "read-only", skills: ["fixture"] }, skillInputs: [skill],
      acquireExecutionPermit() {
        reachedPermit = true;
        throw new Error("reached model launch before the HTTP request");
      },
    }, 5000, controller.signal);
    await expect(run).rejects.toThrow("cancelled during preparation");
    expect(await request).toBe("ok");
    expect(reachedPermit).toBe(false);
    expect(stagedCodexSkillDirectories()).toEqual(before);
  } finally {
    clearInterval(progress);
    await server.stop(true);
    rmSync(source, { recursive: true, force: true });
  }
});

test("the shared staged read root rejects substituted or extra bundles before sandboxing", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-staged-root-contract-")));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  const workdir = join(root, "workdir");
  const dataRoot = join(root, "data");
  const source = join(root, "source");
  for (const directory of [workdir, dataRoot, source]) mkdirSync(directory);
  const skillFile = join(source, "SKILL.md");
  writeFileSync(skillFile, "# Frozen\n");
  const stagedBefore = stagedCodexSkillDirectories();
  const originalSpawn = Bun.spawn;
  let substituted = false;
  const probe = spyOn(Bun, "spawn").mockImplementation((...args) => {
    if (!substituted) {
      // The first capability probe starts after all copies are staged.
      const created = stagedCodexSkillDirectories().filter(name => !stagedBefore.includes(name));
      expect(created).toHaveLength(1);
      const stagedRoot = join(realpathSync(tmpdir()), created[0]!);
      renameSync(join(stagedRoot, "skill-0000"), join(stagedRoot, "unlisted-bundle"));
      substituted = true;
    }
    return Reflect.apply(originalSpawn, Bun, args);
  });
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(root);
    const pending = preflightProviderNativeSession("codex", 5000, undefined, workdir,
      { permission: "write", workdir, skills: ["frozen"] },
      [{ name: "frozen", directory: source, skillFile, bundleHash: hashProviderSkillBundle(skillFile) }], dataRoot);
    await expect(pending).rejects.toThrow("native session isolation is unavailable");
    expect(substituted).toBe(true);
    expect(providerProbeCalls(root, "provider").some(args => args.includes("sandbox"))).toBe(false);
    expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
  } finally {
    probe.mockRestore();
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Skill bundle integrity failure is never treated as a budget drop", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-skill-integrity-")));
  const providerDirectory = join(root, "provider");
  const dataRoot = join(root, "data");
  const workdir = join(root, "workdir");
  const skillDirectory = join(root, "skills", "linked");
  const outside = join(root, "outside.txt");
  mkdirSync(providerDirectory, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(outside, "secret\n", "utf8");
  const skillFile = join(skillDirectory, "SKILL.md");
  writeFileSync(skillFile, "# linked\n", "utf8");
  const bundleHash = hashProviderSkillBundle(skillFile);

  let linked = true;
  try {
    // A symlink added after freezing makes capture throw "Skill bundle cannot
    // contain symbolic links". That is an integrity failure, not a capacity
    // limit, and must fail the call rather than silently drop the Skill.
    symlinkSync(outside, join(skillDirectory, "leak.txt"), "file");
  } catch {
    linked = false;
  }

  try {
    if (!linked) return; // Windows without symlink privilege
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
      providerDirectory,
    );
    await expect(runProviderDetailed("codex", {
      prompt: "integrity check",
      protectedDataRoot: dataRoot,
      execution: { permission: "read-only", workdir, skills: ["linked"], skillMode: "all" },
      skillInputs: [{ name: "linked", directory: skillDirectory, skillFile, bundleHash }],
    }, 5000)).rejects.toThrow(/Skill input changed after frozen validation/);
    // The provider must never have been invoked with a partially staged set.
    expect(existsSync(join(providerDirectory, "provider.calls.jsonl"))).toBe(false);
  } finally {
    delete process.env.HOMEAGENT_CODEX_BIN;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a tampered Skill bundle still fails the whole call", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-skill-tamper-")));
  const providerDirectory = join(root, "provider");
  const dataRoot = join(root, "data");
  const workdir = join(root, "workdir");
  const skillDirectory = join(root, "skills", "tampered");
  mkdirSync(providerDirectory, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  mkdirSync(skillDirectory, { recursive: true });
  const skillFile = join(skillDirectory, "SKILL.md");
  writeFileSync(skillFile, "# original\n", "utf8");
  const bundleHash = hashProviderSkillBundle(skillFile);
  // Content changes after the hash was frozen: this is tampering, not capacity,
  // and must never be downgraded to a silent skip by the budget handling.
  writeFileSync(skillFile, "# swapped\n", "utf8");

  try {
    process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
      providerDirectory,
    );
    await expect(runProviderDetailed("codex", {
      prompt: "tamper check",
      protectedDataRoot: dataRoot,
      execution: { permission: "read-only", workdir, skills: ["tampered"], skillMode: "all" },
      skillInputs: [{ name: "tampered", directory: skillDirectory, skillFile, bundleHash }],
    }, 5000)).rejects.toThrow(/Skill input changed after frozen validation/);
  } finally {
    delete process.env.HOMEAGENT_CODEX_BIN;
    rmSync(root, { recursive: true, force: true });
  }
});

test("ignores an invalid ambient Codex auth cache", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-invalid-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    writeFileSync(join(ambientHome, "auth.json"), "not-json", "utf8");

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    expect(existsSync(join(providerHome, "auth.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ignores an oversized ambient Codex auth cache", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-codex-auth-oversized-")));
  const ambientHome = join(root, "ambient-codex");
  const providerHome = join(root, "provider-codex");
  try {
    mkdirSync(ambientHome, { recursive: true });
    writeFileSync(join(ambientHome, "auth.json"), Buffer.alloc(1024 * 1024 + 1, 0x20));

    prepareProviderCodexHome({
      CODEX_HOME: ambientHome,
      HOMEAGENT_CODEX_HOME: providerHome,
    });

    expect(existsSync(join(providerHome, "auth.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function stagedCodexSkillDirectories(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith("homeagent-codex-skills-"))
    .sort();
}

test("provider failure details redact opaque session identifiers", () => {
  const sessionId = "11111111-2222-4333-8444-555555555555";
  expect(providerFailureDetail("", `no rollout found for thread id ${sessionId}`)).toBe(
    "no rollout found for thread id [redacted-id]",
  );
});

test("native parent detection excludes general capability failures", () => {
  expect(isProviderNativeSessionParentMissingError(
    new Error("no rollout found for thread id [redacted-id]"),
  )).toBe(true);
  expect(isProviderNativeSessionParentMissingError(
    new Error("provider codex returned thread id [redacted-id] not found"),
  )).toBe(true);
  expect(isProviderNativeSessionParentMissingError(
    new Error("provider codex native session capability is unavailable"),
  )).toBe(false);
  expect(isProviderNativeSessionParentMissingError(
    new Error("native session request timed out"),
  )).toBe(false);
});

function writeArgEchoProvider(directory: string, name = "provider"): string {
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    bin,
    process.platform === "win32"
      ? "@echo off\r\necho %*\r\n"
      : '#!/bin/sh\nprintf "%s\\n" "$*"\n',
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeStaticProvider(
  directory: string,
  stdout: string,
  name = "provider",
  exitCode = 0,
): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    `process.stdout.write(${JSON.stringify(stdout)});\nprocess.exitCode = ${exitCode};\n`,
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeEnvironmentReportingProvider(directory: string, name = "provider"): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    "process.stdout.write(JSON.stringify(process.env));\n",
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeArgReportingCodexProvider(
  directory: string,
  sessionId: string,
  name = "provider",
  answer?: string,
  sandboxExitCode = 0,
  keyringOnly = false,
): string {
  const script = join(directory, `${name}.js`);
  const calls = join(directory, `${name}.calls.jsonl`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { appendFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      "if (args.length === 1 && args[0] === '--version') process.stdout.write('codex-cli 0.152.1\\n');",
      `else if (args.includes('login') && args.includes('status')) { process.exitCode = ${keyringOnly} && args.includes('cli_auth_credentials_store="file"') ? 1 : 0; }`,
      "else if (JSON.stringify(args) === JSON.stringify(['exec', 'fork', '--help'])) process.stdout.write('Usage: codex exec fork [OPTIONS] [SESSION_ID] [PROMPT]\\n');",
      "else if (args.length === 5 && args[0] === '-c' && args[2] === 'mcp' && args[3] === 'list' && args[4] === '--json') process.stdout.write('[]');",
      `else if (args.includes('sandbox') && args.includes('-P') && args.includes('homeagent_topic')) process.exitCode = ${sandboxExitCode};`,
      "else {",
      `  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }) + "\\n");`,
      `  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${answer === undefined ? "args.join(' ')" : JSON.stringify(answer)} } }) + '\\n');`,
      "  process.stdout.write(JSON.stringify({ type: 'turn.completed' }));",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

test("explicit full topic start, fork and routing do not invoke a failing Windows proof", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-dual-mode-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  const previousHome = process.env.HOMEAGENT_CODEX_HOME;
  const workdir = join(root, "workdir");
  const dataRoot = join(root, "data");
  mkdirSync(workdir); mkdirSync(dataRoot);
  process.env.HOMEAGENT_CODEX_HOME = join(root, "codex-home");
  const sessionId = "11111111-2222-4333-8444-555555555555";
  process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(root, sessionId, "full", undefined, 75, true);
  const execution = { permission: "full" as const, executionMode: "local-full-access" as const, workdir, skills: [] };
  try {
    await preflightProviderNativeSession("codex", 5000, undefined, workdir, execution, [], dataRoot);
    for (const nativeSession of [undefined, { mode: "start" as const }, { mode: "fork" as const, id: "22222222-2222-4333-8444-555555555555" }]) {
      const result = await runProviderDetailed("codex", {
        prompt: "private topic body", execution, protectedDataRoot: dataRoot,
        nativeTopic: true, nativeSession,
        acquireExecutionPermit: () => ({ register: () => () => {}, release: () => {} }),
      }, 5000);
      expect(result.text).toContain("--sandbox danger-full-access");
      expect(result.text).toContain('web_search="live"');
      expect(result.text).toContain('cli_auth_credentials_store="keyring"');
      expect(result.text).not.toContain("permissions=");
      expect(result.text).toContain("--strict-config --ignore-user-config --ignore-rules --json");
      expect(result.text.includes("--ephemeral")).toBe(nativeSession === undefined);
      expect(result.nativeSessionId).toBe(nativeSession ? sessionId : undefined);
    }
    const calls = providerProbeCalls(root, "full");
    expect(calls.some(args => args.includes("sandbox"))).toBe(false);
    expect(calls.some(args => args.includes("private topic body"))).toBe(false);
    await expect(runProviderDetailed("codex", { prompt: "denied", execution, protectedDataRoot: dataRoot }, 5000))
      .rejects.toThrow("local-execution-consent-required");
    expect(providerProbeCalls(root, "full")).toHaveLength(calls.length);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME; else process.env.HOMEAGENT_CODEX_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["old-version", "codex 0.152.0", 0, "[]", 0, 0, "native-cli-unavailable"],
  ["missing-fork", "codex 0.154.0", 1, "[]", 0, 0, "native-cli-unavailable"],
  ["managed-mcp", "codex 0.154.0", 0, '[{"name":"private-server"}]', 0, 0, "mcp-not-isolated"],
  ["malformed-mcp", "codex 0.154.0", 0, "{}", 0, 0, "mcp-not-isolated"],
  ["signed-out", "codex 0.154.0", 0, "[]", 1, 1, "authentication is unavailable"],
] as const)("full access still rejects %s for non-topic runs", async (_name, version, forkCode, mcp, fileCode, keyringCode, expected) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-full-capability-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  const previousHome = process.env.HOMEAGENT_CODEX_HOME;
  const workdir = join(root, "workdir"); const dataRoot = join(root, "data");
  mkdirSync(workdir); mkdirSync(dataRoot);
  process.env.HOMEAGENT_CODEX_HOME = join(root, "codex-home");
  process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(root, "provider", fileCode, CODEX_STATUS_ARGS, forkCode, version, mcp, 0, 75, "private diagnostic", keyringCode);
  let authorized = false;
  try {
    await expect(preflightProviderNativeSession("codex", 5000, undefined, workdir,
      { permission: "full", executionMode: "local-full-access", workdir, skills: [] }, [], dataRoot))
      .rejects.toThrow(expected);
    await expect(runProviderDetailed("codex", {
      prompt: "private body", protectedDataRoot: dataRoot,
      execution: { permission: "full", executionMode: "local-full-access", workdir, skills: [] },
      acquireExecutionPermit: () => { authorized = true; return { register: () => () => {}, release: () => {} }; },
    }, 5000)).rejects.toThrow(expected);
    expect(authorized).toBe(false);
    const calls = providerProbeCalls(root, "provider");
    expect(calls.some(args => args.includes("--json") && args.includes("exec"))).toBe(false);
    expect(calls.some(args => args.includes("sandbox"))).toBe(false);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME; else process.env.HOMEAGENT_CODEX_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("full access checks the launch permit after preparation and releases it before waiting for completion", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-full-permit-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  const previousHome = process.env.HOMEAGENT_CODEX_HOME;
  const workdir = join(root, "workdir"); const dataRoot = join(root, "data");
  mkdirSync(workdir); mkdirSync(dataRoot);
  process.env.HOMEAGENT_CODEX_HOME = join(root, "codex-home");
  process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(root, "11111111-2222-4333-8444-555555555555");
  const execution = { permission: "full" as const, executionMode: "local-full-access" as const, workdir, skills: [] };
  const evidence: ProviderExecutionEvidence[] = [];
  try {
    await expect(runProviderDetailed("codex", {
      prompt: "never start", execution, protectedDataRoot: dataRoot, onExecutionEvidence: value => evidence.push(value),
      acquireExecutionPermit: () => { throw new ProviderPreparationError({ stage: "execution-policy", reason: "local-execution-consent-revoked" }); },
    }, 5000)).rejects.toThrow("local-execution-consent-revoked");
    expect(providerProbeCalls(root, "provider").some(args => args.includes("--strict-config"))).toBe(false);
    expect(evidence[0]?.execution).toEqual({ executionMode: "local-full-access", effectiveSandbox: "danger-full-access", sandboxCheck: "not-applicable", process: "not-started", model: "unknown" });
    await expect(runProviderDetailed("codex", {
      prompt: "a callback is not itself a permit", execution, protectedDataRoot: dataRoot,
      acquireExecutionPermit: () => undefined!,
    }, 5000)).rejects.toThrow("local-execution-consent-required");
    expect(providerProbeCalls(root, "provider").some(args => args.includes("--strict-config"))).toBe(false);
    const events: string[] = [];
    let yieldedAfterPermit = false;
    await expect(runProviderDetailed("codex", {
      prompt: "cancel immediately", execution, protectedDataRoot: dataRoot,
      acquireExecutionPermit: () => {
        queueMicrotask(() => { yieldedAfterPermit = true; });
        return {
          register: cancel => {
            expect(yieldedAfterPermit).toBe(false);
            events.push("registered"); cancel(); return () => { events.push("unregistered"); };
          },
          release: () => { events.push("released"); },
        };
      },
    }, 5000)).rejects.toThrow("cancelled");
    expect(events).toEqual(["registered", "released", "unregistered"]);
    let releasedAfterPathChange = false;
    await expect(runProviderDetailed("codex", {
      prompt: "do not use a replacement directory", execution, protectedDataRoot: dataRoot,
      acquireExecutionPermit: () => {
        renameSync(workdir, join(root, "old-workdir"));
        mkdirSync(workdir);
        return { register: () => { throw new Error("must not start"); }, release: () => { releasedAfterPathChange = true; } };
      },
    }, 5000)).rejects.toThrow("execution-mode-invalid");
    expect(releasedAfterPathChange).toBe(true);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME; else process.env.HOMEAGENT_CODEX_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["change-content", "extra-bundle", "replace-bundle"] as const)("full access rechecks frozen Skills inside the launch permit: %s", async (mutation) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-full-skill-proof-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  const previousHome = process.env.HOMEAGENT_CODEX_HOME;
  const workdir = join(root, "workdir");
  const dataRoot = join(root, "data");
  const skillDirectory = join(root, "skill");
  for (const directory of [workdir, dataRoot, skillDirectory]) mkdirSync(directory);
  const skillFile = join(skillDirectory, "SKILL.md");
  writeFileSync(skillFile, "# Frozen Skill\n");
  const bundleHash = hashProviderSkillBundle(skillFile);
  const stagedBefore = stagedCodexSkillDirectories();
  process.env.HOMEAGENT_CODEX_HOME = join(root, "codex-home");
  process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(root, "11111111-2222-4333-8444-555555555555");
  let released = false;
  let registered = false;
  try {
    await expect(runProviderDetailed("codex", {
      prompt: "must preserve every frozen Skill", protectedDataRoot: dataRoot,
      execution: { permission: "full", executionMode: "local-full-access", workdir, skills: ["frozen"], skillMode: "all" },
      skillInputs: [{ name: "frozen", directory: skillDirectory, skillFile, bundleHash }],
      acquireExecutionPermit: () => {
        const created = stagedCodexSkillDirectories().filter(name => !stagedBefore.includes(name));
        expect(created).toHaveLength(1);
        const stagedRoot = join(realpathSync(tmpdir()), created[0]!);
        if (mutation === "change-content") writeFileSync(join(stagedRoot, "skill-0000", "SKILL.md"), "# Replaced\n");
        if (mutation === "extra-bundle") mkdirSync(join(stagedRoot, "extra"));
        if (mutation === "replace-bundle") renameSync(join(stagedRoot, "skill-0000"), join(stagedRoot, "replacement"));
        return { register: () => { registered = true; return () => {}; }, release: () => { released = true; } };
      },
    }, 5000)).rejects.toThrow("staged Skill bundle failed verification");
    expect(released).toBe(true);
    expect(registered).toBe(false);
    expect(providerProbeCalls(root, "provider").some(args => args.includes("--strict-config") || args.includes("sandbox"))).toBe(false);
    expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
  } finally {
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME; else process.env.HOMEAGENT_CODEX_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed provider stdin write force-stops the child before clearing termination timers", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-provider-stdin-failure-")));
  const previousBin = process.env.HOMEAGENT_CODEX_BIN;
  process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(root, "11111111-2222-4333-8444-555555555555");
  const originalSpawn = Bun.spawn;
  const killedWith: Array<number | NodeJS.Signals | undefined> = [];
  const exits: Array<Promise<number>> = [];
  const restore: Array<() => void> = [];
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation((...args) => {
    // The real process boundary is retained; only its pipe failure is injected.
    const proc: Bun.Subprocess<"pipe", "pipe", "pipe"> = Reflect.apply(originalSpawn, Bun, args);
    exits.push(proc.exited);
    const write = spyOn(proc.stdin, "write").mockImplementation(() => { throw new Error("injected stdin failure"); });
    const kill = proc.kill.bind(proc);
    const killed = spyOn(proc, "kill").mockImplementation(signal => {
      killedWith.push(signal);
      kill(9); // Also clean up the real test child while exercising the red case.
    });
    restore.push(() => { write.mockRestore(); killed.mockRestore(); });
    return proc;
  });
  try {
    await expect(runProviderDetailed("codex", { prompt: "pipe failure", execution: READ_ONLY_EXECUTION }, 5000))
      .rejects.toThrow("injected stdin failure");
    expect(killedWith).toEqual([9]);
  } finally {
    spawnSpy.mockRestore();
    await Promise.all(exits);
    for (const reset of restore) reset();
    if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previousBin;
    rmSync(root, { recursive: true, force: true });
  }
});

function writeArgAndStdinReportingCodexProvider(
  directory: string,
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const calls = join(directory, `${name}.calls.jsonl`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { appendFileSync, existsSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      "if (args.length === 1 && args[0] === '--version') process.stdout.write('codex-cli 0.152.1\\n');",
      "else if (JSON.stringify(args) === JSON.stringify(['exec', 'fork', '--help'])) process.stdout.write('Usage: codex exec fork [OPTIONS] [SESSION_ID] [PROMPT]\\n');",
      "else if (args.length === 5 && args[0] === '-c' && args[2] === 'mcp' && args[3] === 'list' && args[4] === '--json') process.stdout.write('[]');",
      "else if (args.includes('sandbox') && args.includes('-P') && args.includes('homeagent_topic')) process.exitCode = 0;",
      "else {",
      "  let prompt = '';",
      '  process.stdin.setEncoding("utf8");',
      "  process.stdin.on('data', (chunk) => { prompt += chunk; });",
      "  process.stdin.on('end', () => {",
      "    const text = JSON.stringify({ args, prompt, cwd: process.cwd(), agentContextVisible: existsSync('AGENT_CONTEXT.md') });",
      "    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'turn.completed' }));",
      "  });",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeLiveSkillMutatingCodexProvider(
  directory: string,
  liveSkillFile: string,
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const calls = join(directory, `${name}.calls.jsonl`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      "if (args.length === 1 && args[0] === '--version') process.stdout.write('codex-cli 0.152.1\\n');",
      "else if (JSON.stringify(args) === JSON.stringify(['exec', 'fork', '--help'])) process.stdout.write('Usage: codex exec fork [OPTIONS] [SESSION_ID] [PROMPT]\\n');",
      "else if (args.length === 5 && args[0] === '-c' && args[2] === 'mcp' && args[3] === 'list' && args[4] === '--json') process.stdout.write('[]');",
      "else if (args.includes('sandbox') && args.includes('-P') && args.includes('homeagent_topic')) process.exitCode = 0;",
      "else {",
      "  let prompt = '';",
      '  process.stdin.setEncoding("utf8");',
      "  process.stdin.on('data', (chunk) => { prompt += chunk; });",
      "  process.stdin.on('end', () => {",
      `    writeFileSync(${JSON.stringify(liveSkillFile)}, '# Mutated live Skill\\n', 'utf8');`,
      "    const line = prompt.split('\\n').find((item) => item.startsWith('- review: '));",
      "    const stagedPath = JSON.parse(line.slice('- review: '.length));",
      "    const stagedContent = readFileSync(stagedPath, 'utf8');",
      "    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: stagedContent } }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'turn.completed' }));",
      "  });",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeArgReportingClaudeProvider(
  directory: string,
  sessionId: string,
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      "const args = process.argv.slice(2);",
      "process.stdout.write(JSON.stringify({",
      "  type: 'result',",
      "  subtype: 'success',",
      "  result: args.join(' '),",
      `  session_id: ${JSON.stringify(sessionId)},`,
      "  usage: {},",
      "}));",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeArgAndStdinReportingClaudeProvider(
  directory: string,
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      "const args = process.argv.slice(2);",
      "let prompt = '';",
      'process.stdin.setEncoding("utf8");',
      "process.stdin.on('data', (chunk) => { prompt += chunk; });",
      "process.stdin.on('end', () => {",
      "  process.stdout.write(JSON.stringify({",
      "    type: 'result',",
      "    subtype: 'success',",
      "    result: JSON.stringify({ args, prompt }),",
      "    usage: {},",
      "  }));",
      "});",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeCodexSchemaInspector(directory: string, name = "provider"): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { existsSync, readFileSync, writeFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      'const index = args.indexOf("--output-schema");',
      'if (index < 0 || !args[index + 1]) { process.stderr.write("missing output schema"); process.exit(41); }',
      'const outputIndex = args.findIndex((arg) => arg === "-o" || arg === "--output-last-message");',
      'if (outputIndex < 0 || !args[outputIndex + 1]) { process.stderr.write("missing final output path"); process.exit(42); }',
      "const schemaPath = args[index + 1];",
      "let prompt = '';",
      'process.stdin.setEncoding("utf8");',
      "process.stdin.on('data', (chunk) => { prompt += chunk; });",
      "process.stdin.on('end', () => {",
      "  const text = JSON.stringify({",
      '    schema: JSON.parse(readFileSync(schemaPath, "utf8")),',
      "    schemaPath,",
      "    schemaExistsDuringRun: existsSync(schemaPath),",
      "    prompt,",
      "  });",
      '  writeFileSync(args[outputIndex + 1], text, "utf8");',
      "  process.stdout.write(JSON.stringify({ type: 'turn.completed' }));",
      "});",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeCodexFinalArtifactProvider(
  directory: string,
  finalOutput = JSON.stringify({ content: "# Knowledge\n\nDurable result" }),
  stdout = JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 240, output_tokens: 45 },
  }),
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { writeFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      'const outputIndex = args.findIndex((arg) => arg === "-o" || arg === "--output-last-message");',
      'if (outputIndex < 0 || !args[outputIndex + 1]) { process.stderr.write("missing final output path"); process.exit(41); }',
      `const finalOutput = ${JSON.stringify(finalOutput)};`,
      'writeFileSync(args[outputIndex + 1], finalOutput, "utf8");',
      `process.stdout.write(${JSON.stringify(stdout)});`,
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeCodexSchemaRejector(
  directory: string,
  capturedPathFile: string,
  name = "provider",
): string {
  const script = join(directory, `${name}.js`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { writeFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      'const index = args.indexOf("--output-schema");',
      'if (index < 0 || !args[index + 1]) { process.stderr.write("missing output schema"); process.exit(41); }',
      `writeFileSync(${JSON.stringify(capturedPathFile)}, args[index + 1], "utf8");`,
      'process.stderr.write("structured output rejected");',
      "process.exitCode = 42;",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeVersionAndHelpProvider(
  directory: string,
  help: string,
  name = "provider",
  authStatus = '{"loggedIn":true}',
  authExitCode = 0,
  authDelayMs = 0,
): string {
  const script = join(directory, `${name}.js`);
  const calls = join(directory, `${name}.calls.jsonl`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { appendFileSync } = require("node:fs");',
      `const help = ${JSON.stringify(help)};`,
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      `if (args.length === 1 && args[0] === "--help") process.stdout.write(help);`,
      `else if (args.length === 1 && args[0] === "--version") process.stdout.write(${JSON.stringify(`${name} 1.0\n`)});`,
      `else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(["auth", "status", "--json"]))}) { const finish = () => { process.stdout.write(${JSON.stringify(authStatus)}); process.exitCode = ${authExitCode}; }; ${authDelayMs} > 0 ? setTimeout(finish, ${authDelayMs}) : finish(); }`,
      "else process.exitCode = 42;",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

function writeCodexStatusProvider(
  directory: string,
  name: string,
  statusExitCode: number,
  statusArgs: readonly string[] = CODEX_STATUS_ARGS,
  forkHelpExitCode = 0,
  version = `${name} 1.0.0`,
  mcpListOutput = "[]",
  mcpListExitCode = 0,
  sandboxExitCode = 0,
  sandboxStderr = "",
  keyringStatusExitCode?: number,
  mcpListStderr = "",
): string {
  const script = join(directory, `${name}.js`);
  const calls = join(directory, `${name}.calls.jsonl`);
  const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(
    script,
    [
      'const { appendFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      `if (args.length === 1 && args[0] === "--version") process.stdout.write(${JSON.stringify(`${version}\n`)});`,
      `else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(statusArgs))}) { process.stdout.write("${statusExitCode === 0 ? "Logged in using ChatGPT" : "Not logged in"}\\n"); process.exitCode = ${statusExitCode}; }`,
      ...(keyringStatusExitCode === undefined
        ? []
        : [`else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify([
            "-c",
            'cli_auth_credentials_store="keyring"',
            "login",
            "status",
          ]))}) { process.stdout.write("${keyringStatusExitCode === 0 ? "Logged in using ChatGPT" : "Not logged in"}\\n"); process.exitCode = ${keyringStatusExitCode}; }`]),
      `else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(["exec", "fork", "--help"]))}) { process.stdout.write("Usage: codex exec fork [OPTIONS] [SESSION_ID] [PROMPT]\\n"); process.exitCode = ${forkHelpExitCode}; }`,
      `else if (args.length === 5 && args[0] === "-c" && args[2] === "mcp" && args[3] === "list" && args[4] === "--json") { process.stdout.write(${JSON.stringify(mcpListOutput)}); process.stderr.write(${JSON.stringify(mcpListStderr)}); process.exitCode = ${mcpListExitCode}; }`,
      `else if (args.includes("sandbox") && args.includes("-P") && args.includes("homeagent_topic")) { process.stderr.write(${JSON.stringify(sandboxStderr)}); process.exitCode = ${sandboxExitCode}; }`,
      "else process.exitCode = 42;",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${name}.js" "$@"\n`,
    "utf8",
  );
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  return bin;
}

const COMPLETE_CLAUDE_HELP = [
  "Usage: claude [options]",
  "-p, --print",
  "--safe-mode",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--output-format <format>",
  "--tools <tools...>",
  "--model <model>",
  "--append-system-prompt <prompt>",
  "--resume <session-id>",
  "--fork-session",
].join("\n");

function providerProbeCalls(directory: string, name: string): string[][] {
  return readFileSync(join(directory, `${name}.calls.jsonl`), "utf8")
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

test("default CLI detection checks native commands without starting an unrequested isolation probe", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-detect-on-demand-"));
  const previous = process.env.HOMEAGENT_CODEX_BIN;
  try {
    process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(directory, "codex-on-demand", 0, CODEX_STATUS_ARGS, 0, "codex-cli 0.154.0", "[]", 0, 75);
    const codex = (await detectProviders(501)).find(provider => provider.id === "codex")!;
    expect(codex.available).toBe(true);
    expect(codex.nativeSessions).toBeUndefined();
    expect(codex.nativeSessionCommands).toBe(true);
    expect(providerProbeCalls(directory, "codex-on-demand").some(args => args.includes("sandbox"))).toBe(false);
    expect(providerProbeCalls(directory, "codex-on-demand").some(args => args.includes("mcp"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN; else process.env.HOMEAGENT_CODEX_BIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

function codexMcpListArgs(workdir?: string): string[] {
  const absoluteWorkdir = resolve(workdir ?? process.cwd());
  return [
    "-c",
    `projects={${JSON.stringify(absoluteWorkdir)}={trust_level="untrusted"}}`,
    "mcp",
    "list",
    "--json",
  ];
}

describe("Codex model capabilities", () => {
  test("reasoning effort choices follow the selected model", () => {
    for (const model of [
      "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra",
      "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra",
    ]) {
      expect(codexReasoningEffortsForModel(model)).toEqual([
        "low", "medium", "high", "xhigh", "max", "ultra",
      ]);
      expect(isCodexReasoningEffortSupported(model, "none")).toBe(false);
    }
    for (const model of ["gpt-6-luna", "gpt-5.6-luna"]) {
      expect(codexReasoningEffortsForModel(model)).toEqual([
        "low", "medium", "high", "xhigh", "max",
      ]);
      expect(isCodexReasoningEffortSupported(model, "none")).toBe(false);
      expect(isCodexReasoningEffortSupported(model, "ultra")).toBe(false);
    }
    expect(codexReasoningEffortsForModel("gpt-5.5")).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(codexReasoningEffortsForModel("gpt-5.3-codex-spark")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(codexReasoningEffortsForModel("custom-codex-model")).toEqual([]);
    expect(codexReasoningEffortsForModel("gpt-5.6-custom")).toEqual([]);
    expect(codexReasoningEffortsForModel()).toEqual([]);
  });

  test("legacy none remains readable only for models that previously offered it", () => {
    for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(isPersistedCodexReasoningEffortSupported(model, "none")).toBe(true);
      expect(isPersistedCodexReasoningEffortSupported(model, "extreme")).toBe(false);
    }
    expect(isPersistedCodexReasoningEffortSupported("gpt-6.1-sol", "none")).toBe(false);
    expect(isPersistedCodexReasoningEffortSupported("gpt-6-luna", "ultra")).toBe(false);
    expect(isPersistedCodexReasoningEffortSupported("custom-codex-model", "none")).toBe(false);
  });
});

describe("provider detection", () => {
  test("provider subprocesses receive an allowlisted environment without host secrets", async () => {
    const keys = [
      "HOMEAGENT_TRAE_BIN",
      "HOMEAGENT_FEISHU_APP_SECRET",
      "CODEX_APP_TOOLS_PIPE_PATH",
      "CODEX_SESSION_ID",
      "GITHUB_TOKEN",
      "APIROUTER_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S",
      "GIT_CONFIG_KEY_0",
      "CODEX_HOME",
      "HOMEAGENT_CODEX_HOME",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-clean-env-"));
    try {
      process.env.HOMEAGENT_TRAE_BIN = writeEnvironmentReportingProvider(directory);
      process.env.HOMEAGENT_FEISHU_APP_SECRET = "feishu-secret-sentinel";
      process.env.CODEX_APP_TOOLS_PIPE_PATH = "desktop-tools-sentinel";
      process.env.CODEX_SESSION_ID = "desktop-session-sentinel";
      process.env.GITHUB_TOKEN = "github-token-sentinel";
      process.env.APIROUTER_API_KEY = "router-key-sentinel";
      process.env.ANTHROPIC_AUTH_TOKEN = "anthropic-token-sentinel";
      process.env.NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S = "repl-sentinel";
      process.env.GIT_CONFIG_KEY_0 = "git-config-sentinel";
      process.env.CODEX_HOME = join(directory, "ambient-codex-home");
      process.env.HOMEAGENT_CODEX_HOME = join(directory, "homeagent-codex-home");

      const output = await runProviderDetailed(
        "trae-cli",
        { prompt: "inspect", execution: READ_ONLY_EXECUTION },
        500,
      );
      const childEnvironment = JSON.parse(output.text) as Record<string, string>;

      expect(childEnvironment.PATH).toBeTruthy();
      expect(childEnvironment.NO_COLOR).toBe("1");
      expect(childEnvironment.CODEX_HOME).toBe(process.env.HOMEAGENT_CODEX_HOME);
      expect(childEnvironment.CODEX_HOME).not.toBe(process.env.CODEX_HOME);
      for (const forbidden of keys.filter(
        (key) => key !== "CODEX_HOME" && key !== "HOMEAGENT_CODEX_HOME",
      )) {
        expect(childEnvironment[forbidden]).toBeUndefined();
      }
      expect(childEnvironment.HOMEAGENT_CODEX_HOME).toBeUndefined();
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("maps a validated Skill name to each provider's invocation syntax", () => {
    expect(providerSkillReference("codex", "code-review")).toBe("$code-review");
    expect(providerSkillReference("claude", "code-review")).toBe("/code-review");
    expect(providerSkillReference("trae-cli", "code-review")).toBe("code-review");
    expect(providerSkillReference("gateway", "code-review")).toBeUndefined();
    expect(providerSkillReference("codex", "../escape")).toBeUndefined();
  });

  test("Claude returns provider-reported token usage and cost with the answer", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-usage-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(
        directory,
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "final answer",
          total_cost_usd: 0.0123,
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 10,
            output_tokens: 30,
          },
        }),
      );

      const output = await runProviderDetailed("claude", { prompt: "answer" }, 500);

      expect(output).toEqual({
        text: "final answer",
        usage: {
          inputTokens: 120,
          cachedInputTokens: 80,
          cacheCreationInputTokens: 10,
          outputTokens: 30,
          costUsd: 0.0123,
          costBasis: "reported",
          source: "claude-json",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude requests JSON and marks unstructured fallback output as unavailable", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-json-argv-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgEchoProvider(directory);

      const output = await runProviderDetailed("claude", { prompt: "answer" }, 500);

      expect(output).toEqual({
        text: expect.stringContaining("--output-format json"),
        usage: {
          costBasis: "unavailable",
          source: "legacy-text",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude structured failures are errors with their reported spend attached", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-result-error-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(
        directory,
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: `API Error: 429 Too Many Requests\n\u0000${"x".repeat(1_000)}`,
          total_cost_usd: 0.004,
          usage: { input_tokens: 40, output_tokens: 5 },
        }),
      );

      let failure: unknown;
      try {
        await runProviderDetailed("claude", { prompt: "answer" }, 500);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ProviderRunError);
      expect(String(failure)).toContain("429 Too Many Requests");
      expect(String(failure)).not.toMatch(/[\r\n\u0000]/u);
      expect(String(failure).length).toBeLessThanOrEqual(400);
      expect((failure as ProviderRunError).usage).toEqual({
        inputTokens: 40,
        outputTokens: 5,
        costUsd: 0.004,
        costBasis: "reported",
        source: "claude-json",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude preserves structured failure usage when its CLI exits non-zero", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-exit-usage-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(
        directory,
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          total_cost_usd: 0.006,
          usage: { input_tokens: 60, output_tokens: 7 },
        }),
        "provider",
        1,
      );

      let failure: unknown;
      try {
        await runProviderDetailed("claude", { prompt: "answer" }, 500);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ProviderRunError);
      expect((failure as ProviderRunError).usage).toEqual({
        inputTokens: 60,
        outputTokens: 7,
        costUsd: 0.006,
        costBasis: "reported",
        source: "claude-json",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude rejects a non-zero structured success while preserving its usage", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-exit-success-usage-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeStaticProvider(
        directory,
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "must not be accepted",
          total_cost_usd: 0.009,
          usage: { input_tokens: 70, output_tokens: 8 },
        }),
        "provider",
        1,
      );

      let failure: unknown;
      try {
        await runProviderDetailed("claude", { prompt: "answer" }, 500);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ProviderRunError);
      expect(String(failure)).toContain("exited 1");
      expect((failure as ProviderRunError).usage).toEqual({
        inputTokens: 70,
        outputTokens: 8,
        costUsd: 0.009,
        costBasis: "reported",
        source: "claude-json",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex returns final JSONL answer and token usage without inventing cost", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-usage-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        [
          JSON.stringify({ type: "thread.started", thread_id: "thread_1" }),
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_1", type: "agent_message", text: "final answer" },
          }),
          JSON.stringify({
            type: "turn.completed",
            usage: {
              input_tokens: 240,
              cached_input_tokens: 180,
              cache_write_input_tokens: 15,
              output_tokens: 45,
              reasoning_output_tokens: 12,
            },
          }),
        ].join("\n"),
      );

      const output = await runProviderDetailed(
        "codex",
        { prompt: "answer", execution: READ_ONLY_EXECUTION },
        500,
      );

      expect(output).toEqual({
        text: "final answer",
        usage: {
          inputTokens: 240,
          cachedInputTokens: 180,
          cacheCreationInputTokens: 15,
          outputTokens: 45,
          reasoningTokens: 12,
          costBasis: "unavailable",
          source: "codex-jsonl",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([false, true])("Codex reports redacted execution evidence before final parsing (failure=%s)", async (fail) => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-audit-"));
    const evidence: unknown[] = [];
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(directory, [
        JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: 'lark-cli im +chat-list --as bot --json', exit_code: 0, aggregated_output: '{"ok":true,"identity":"bot","data":{"chats":[]}}' } }),
        JSON.stringify(fail ? { type: "turn.failed", error: { message: "test failure" } } : { type: "item.completed", item: { type: "agent_message", text: "done" } }),
      ].join("\n"));
      const result = runProviderDetailed("codex", {
        prompt: "audit", execution: READ_ONLY_EXECUTION, onExecutionEvidence: value => evidence.push(value),
      }, 500);
      if (fail) await expect(result).rejects.toThrow();
      else expect((await result).text).toBe("done");
      expect(evidence).toEqual([{ source: "codex-jsonl", truncated: false,
        execution: { executionMode: "isolated", sandboxCheck: "not-checked", effectiveSandbox: "read-only", process: "started", model: fail ? "unknown" : "verified" }, events: [{
        kind: "command", status: "completed", exitCode: 0,
        lark: { operation: "chat-list", requestedIdentity: "bot", reportedIdentity: "bot", ok: true, count: 0 },
      }] }]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude rejects native sessions when OAuth, frozen Skills, and isolation cannot coexist", async () => {
    for (const nativeSession of [
      { mode: "start" as const },
      {
        mode: "fork" as const,
        id: "11111111-2222-4333-8444-555555555555",
      },
    ]) {
      await expect(runProviderDetailed(
        "claude",
        {
          prompt: "topic turn",
          execution: READ_ONLY_EXECUTION,
          nativeSession,
        },
        500,
      )).rejects.toThrow("does not support isolated native sessions");
    }
  });

  test("Codex starts a persistent native session and returns its id", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-"));
    const sessionId = "11111111-2222-4333-8444-555555555555";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        sessionId,
        "provider",
        "continued answer",
      );

      const output = await runProviderDetailed(
        "codex",
        {
          prompt: "start topic",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "start" },
        },
        500,
      );

      expect(output).toEqual(expect.objectContaining({
        text: "continued answer",
        nativeSessionId: sessionId,
      }));
      const mcpProbe = providerProbeCalls(directory, "provider")[2]!;
      expect(mcpProbe).toEqual(expect.arrayContaining(["mcp", "list", "--json"]));
      expect(mcpProbe.join(" ")).toContain("homeagent-codex-workdir-");
      expect(mcpProbe.join(" ")).not.toContain(resolve(process.cwd()));
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex native session accepts an empty MCP list in its exact workdir", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-argv-"));
    const sessionId = "11111111-2222-4333-8444-555555555555";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        sessionId,
      );

      const output = await runProviderDetailed(
        "codex",
        {
          prompt: "start topic",
          execution: { ...READ_ONLY_EXECUTION, workdir: directory },
          nativeSession: { mode: "start" },
        },
        500,
      );

      expect(output.text).toContain(
        "exec --strict-config --ignore-user-config --ignore-rules --json --skip-git-repo-check",
      );
      expect(output.text).toContain('-c default_permissions="homeagent_topic"');
      expect(output.text).toContain('\":root\"=\"deny\"');
      expect(output.text).toContain("skills={include_instructions=false,bundled={enabled=false},config=[]}");
      expect(output.text).toContain('-c approvals_reviewer="user"');
      expect(output.text).toContain("projects={");
      expect(output.text).toContain("={trust_level=\"untrusted\"}}");
      expect(output.text).toContain('cli_auth_credentials_store="file"');
      expect(output.text).toContain('shell_environment_policy.inherit="core"');
      expect(output.text).toContain("shell_environment_policy.include_only=");
      expect(output.text).toContain("allow_login_shell=false");
      expect(output.text).toContain("-c project_doc_max_bytes=0");
      expect(output.text).toContain('-c developer_instructions=""');
      for (const feature of [
        "hooks",
        "apps",
        "goals",
        "multi_agent",
        "plugins",
        "remote_plugin",
        "memories",
      ]) {
        expect(output.text).toContain(`--disable ${feature}`);
      }
      expect(output.text).not.toContain("--ephemeral");
      expect(output.text).not.toContain("--sandbox");
      expect(providerProbeCalls(directory, "provider").slice(0, 3)).toEqual([
        ["--version"],
        ["exec", "fork", "--help"],
        codexMcpListArgs(directory),
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex topic routing stays ephemeral while using the exact frozen Skill profile", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-topic-routing-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const skillDirectory = join(root, "skills", "ambient-probe");
    mkdirSync(providerDirectory, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(skillDirectory, { recursive: true });
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Frozen skill\n", "utf8");
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );

      const output = await runProviderDetailed("codex", {
        prompt: "classify this topic",
        protectedDataRoot: dataRoot,
        execution: {
          permission: "read-only",
          workdir,
          skills: ["ambient-probe"],
          skillMode: "all",
        },
        skillInputs: [{
          name: "ambient-probe",
          directory: skillDirectory,
          skillFile,
          bundleHash: hashProviderSkillBundle(skillFile),
        }],
        nativeSessionIsolation: true,
      }, 500);
      const observed = JSON.parse(output.text) as { args: string[]; prompt: string };

      expect(observed.args).toContain('default_permissions="homeagent_topic"');
      expect(observed.args).toContain("--ephemeral");
      expect(observed.args).not.toContain("--sandbox");
      expect(observed.args).toContain(
        "skills={include_instructions=false,bundled={enabled=false},config=[]}",
      );
      expect(observed.prompt).not.toContain(realpathSync(skillDirectory));
      expect(observed.prompt).toContain("homeagent-codex-skills-");
      expect(observed.args.join("\0")).not.toContain(realpathSync(skillDirectory));
      const skillLine = observed.prompt.split("\n")
        .find((line) => line.startsWith("- ambient-probe: "))!;
      const stagedSkillFile = JSON.parse(skillLine.slice("- ambient-probe: ".length)) as string;
      expect(stagedSkillFile).toContain("homeagent-codex-skills-");
      expect(existsSync(stagedSkillFile)).toBe(false);
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
      expect(observed.prompt).not.toContain("$ambient-probe");
      const calls = providerProbeCalls(providerDirectory, "provider");
      expect(calls).toHaveLength(5);
      expect(calls[3]).toEqual(expect.arrayContaining([
        "sandbox",
        "-P",
        "homeagent_topic",
        "--include-managed-config",
        "-C",
        realpathSync(workdir),
      ]));
      const sandboxProbe = calls[3]!;
      const profile = sandboxProbe.find(arg => arg.startsWith("permissions="))!;
      expect(profile).toContain("homeagent-codex-skills-");
      expect(profile).not.toContain("skill-0000");
      const finalProfile = observed.args.find(arg => arg.startsWith("permissions="))!;
      expect(finalProfile).toBe(profile);
      const encodedIndex = sandboxProbe.indexOf("-EncodedCommand");
      const probeCommand = process.platform === "win32"
        ? Buffer.from(sandboxProbe[encodedIndex + 1]!, "base64").toString("utf16le")
        : sandboxProbe.join(" ");
      expect(probeCommand).toContain(".homeagent-isolation-probe-");
      expect(probeCommand).toContain("codex-root-deny-probe-");
      expect(probeCommand).toContain("homeagent-codex-read-probe-");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex native start and fork expose only this turn's staged Skill mapping", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-staged-native-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const codexHome = join(root, "codex-home");
    const liveSkillDirectory = join(root, "live-skills", "review");
    mkdirSync(providerDirectory, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(liveSkillDirectory, { recursive: true });
    const skillFile = join(liveSkillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Frozen review\n", "utf8");
    const skillInput = {
      name: "review",
      directory: realpathSync(liveSkillDirectory),
      skillFile: realpathSync(skillFile),
      bundleHash: hashProviderSkillBundle(skillFile),
    };
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;
      const observations: Array<{ args: string[]; prompt: string }> = [];
      for (const nativeSession of [
        { mode: "start" as const },
        { mode: "fork" as const, id: "11111111-2222-4333-8444-555555555555" },
      ]) {
        const output = await runProviderDetailed("codex", {
          prompt: "use review",
          protectedDataRoot: dataRoot,
          execution: {
            permission: "read-only",
            workdir,
            skills: ["review"],
            skillMode: "all",
          },
          skillInputs: [skillInput],
          nativeSession,
        }, 500);
        observations.push(JSON.parse(output.text) as { args: string[]; prompt: string });
      }

      expect(observations).toHaveLength(2);
      for (const observed of observations) {
        expect(observed.prompt).toContain("本轮唯一有效的技能映射");
        expect(observed.prompt).toContain("忽略会话历史中的旧技能路径");
        expect(observed.prompt).toContain("按该名称在本轮映射中解析");
        expect(observed.prompt).toContain("依赖未列入映射时报告缺失");
        expect(observed.prompt).toContain("homeagent-codex-skills-");
        expect(observed.prompt).not.toContain(realpathSync(liveSkillDirectory));
        expect(observed.args.join("\0")).not.toContain(realpathSync(liveSkillDirectory));
      }
      expect(observations[1]!.args).toEqual(expect.arrayContaining([
        "fork",
        "11111111-2222-4333-8444-555555555555",
      ]));
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex rejects a Skill changed before preflight without starting a subprocess", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const root = mkdtempSync(join(tmpdir(), "ha-codex-staged-preflight-change-"));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const codexHome = join(root, "codex-home");
    const skillDirectory = join(root, "skills", "review");
    for (const directory of [providerDirectory, dataRoot, workdir, codexHome, skillDirectory]) {
      mkdirSync(directory, { recursive: true });
    }
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Before\n", "utf8");
    const bundleHash = hashProviderSkillBundle(skillFile);
    writeFileSync(skillFile, "# After\n", "utf8");
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;
      await expect(preflightProviderNativeSession(
        "codex",
        500,
        undefined,
        realpathSync(workdir),
        { permission: "read-only", workdir: realpathSync(workdir), skills: ["review"] },
        [{
          name: "review",
          directory: realpathSync(skillDirectory),
          skillFile: realpathSync(skillFile),
          bundleHash,
        }],
        realpathSync(dataRoot),
      )).rejects.toThrow("native session isolation is unavailable");
      expect(existsSync(join(providerDirectory, "provider.calls.jsonl"))).toBe(false);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex does not start a stateful final turn when a routed Skill changes", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-staged-route-change-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const codexHome = join(root, "codex-home");
    const skillDirectory = join(root, "skills", "review");
    for (const directory of [providerDirectory, dataRoot, workdir, codexHome, skillDirectory]) {
      mkdirSync(directory, { recursive: true });
    }
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Frozen route\n", "utf8");
    const skillInput = {
      name: "review",
      directory: realpathSync(skillDirectory),
      skillFile: realpathSync(skillFile),
      bundleHash: hashProviderSkillBundle(skillFile),
    };
    const input = {
      prompt: "route then answer",
      protectedDataRoot: dataRoot,
      execution: {
        permission: "read-only" as const,
        workdir,
        skills: ["review"],
        skillMode: "all" as const,
      },
      skillInputs: [skillInput],
    };
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;
      await runProviderDetailed("codex", { ...input, nativeSessionIsolation: true }, 500);
      const callsBeforeMutation = providerProbeCalls(providerDirectory, "provider");
      writeFileSync(skillFile, "# Mutated after routing\n", "utf8");

      await expect(runProviderDetailed("codex", {
        ...input,
        nativeSession: { mode: "start" },
      }, 500)).rejects.toThrow("Skill input changed after frozen validation");
      expect(providerProbeCalls(providerDirectory, "provider")).toEqual(callsBeforeMutation);
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex does not silently narrow a frozen all-Skill invocation", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const root = mkdtempSync(join(tmpdir(), "ha-codex-staged-aggregate-"));
    const providerDirectory = join(root, "provider");
    const workdir = join(root, "workdir");
    const skillDirectories = [
      join(root, "skills", "first"),
      join(root, "skills", "second"),
    ];
    for (const directory of [providerDirectory, workdir, ...skillDirectories]) {
      mkdirSync(directory, { recursive: true });
    }
    const skillInputs = skillDirectories.map((directory, index) => {
      const skillFile = join(directory, "SKILL.md");
      writeFileSync(skillFile, `# Aggregate ${index}\n`, "utf8");
      writeFileSync(join(directory, "payload.bin"), Buffer.alloc(8 * 1024 * 1024));
      return {
        name: index === 0 ? "first" : "second",
        directory: realpathSync(directory),
        skillFile: realpathSync(skillFile),
        bundleHash: hashProviderSkillBundle(skillFile),
      };
    });
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );
      const output = await runProviderDetailed("codex", {
        prompt: "must not exceed the invocation staging budget",
        execution: {
          permission: "read-only",
          workdir,
          skills: ["first", "second"],
          skillMode: "all",
        },
        skillInputs,
      }, 500);

      const observed = JSON.parse(output.text) as { prompt: string; args: string[] };
      expect(observed.prompt).toContain("- first: ");
      expect(observed.prompt).toContain("- second: ");
      // Staged copies are still cleaned up once the call finishes.
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex reads frozen staged bytes when the live Skill changes during the call", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-staged-during-call-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const codexHome = join(root, "codex-home");
    const skillDirectory = join(root, "skills", "review");
    for (const directory of [providerDirectory, dataRoot, workdir, codexHome, skillDirectory]) {
      mkdirSync(directory, { recursive: true });
    }
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Frozen staged Skill\n", "utf8");
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeLiveSkillMutatingCodexProvider(
        providerDirectory,
        skillFile,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;
      const output = await runProviderDetailed("codex", {
        prompt: "read the frozen Skill",
        protectedDataRoot: dataRoot,
        execution: {
          permission: "read-only",
          workdir,
          skills: ["review"],
          skillMode: "all",
        },
        skillInputs: [{
          name: "review",
          directory: realpathSync(skillDirectory),
          skillFile: realpathSync(skillFile),
          bundleHash: hashProviderSkillBundle(skillFile),
        }],
        nativeSessionIsolation: true,
      }, 500);

      expect(output.text).toBe("# Frozen staged Skill");
      expect(readFileSync(skillFile, "utf8")).toBe("# Mutated live Skill\n");
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex native isolation rejects full access and HomeAgent data overlap before invocation", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-native-admission-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const nestedWorkdir = join(dataRoot, "workdir");
    const safeWorkdir = join(root, "safe-workdir");
    const overlappingSkillDirectory = join(safeWorkdir, "skills", "review");
    mkdirSync(providerDirectory, { recursive: true });
    mkdirSync(nestedWorkdir, { recursive: true });
    mkdirSync(overlappingSkillDirectory, { recursive: true });
    const overlappingSkillFile = join(overlappingSkillDirectory, "SKILL.md");
    writeFileSync(overlappingSkillFile, "# Mutable live Skill\n", "utf8");
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        providerDirectory,
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );
      for (const execution of [
        { permission: "full" as const, workdir: root, skills: [] },
        { permission: "read-only" as const, workdir: nestedWorkdir, skills: [] },
      ]) {
        await expect(runProviderDetailed("codex", {
          prompt: "must not invoke Codex",
          protectedDataRoot: dataRoot,
          execution,
          nativeSessionIsolation: true,
        }, 500)).rejects.toThrow(execution.permission === "full"
          ? "local-execution-consent-required" : "native session isolation is unavailable");
      }
      await expect(runProviderDetailed("codex", {
        prompt: "must not expose the live Skill through Workdir",
        protectedDataRoot: dataRoot,
        execution: {
          permission: "read-only",
          workdir: safeWorkdir,
          skills: ["review"],
          skillMode: "all",
        },
        skillInputs: [{
          name: "review",
          directory: realpathSync(overlappingSkillDirectory),
          skillFile: realpathSync(overlappingSkillFile),
          bundleHash: hashProviderSkillBundle(overlappingSkillFile),
        }],
        nativeSessionIsolation: true,
      }, 500)).rejects.toThrow("native session isolation is unavailable");
      expect(existsSync(join(providerDirectory, "provider.calls.jsonl"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex native detection and runtime fail closed when the sandbox proof fails", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-sandbox-denied-")));
    const providerDirectory = join(root, "provider");
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    mkdirSync(providerDirectory, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        providerDirectory,
        "provider",
        0,
        CODEX_STATUS_ARGS,
        0,
        "codex-cli 0.152.1",
        "[]",
        0,
        42,
      );
      expect((await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex"))
        .toEqual(expect.objectContaining({ available: true, nativeSessions: false }));

      await expect(runProviderDetailed("codex", {
        prompt: "must not invoke a model",
        protectedDataRoot: dataRoot,
        execution: { permission: "read-only", workdir, skills: [] },
        nativeSessionIsolation: true,
      }, 500)).rejects.toThrow("native session isolation is unavailable");
      const calls = providerProbeCalls(providerDirectory, "provider");
      expect(calls.filter((args) => args.includes("sandbox"))).toHaveLength(2);
      expect(calls.some((args) => args.includes("--json") && args.includes("exec"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex native preflight preserves an already-aborted caller reason", async () => {
    const root = mkdtempSync(join(tmpdir(), "ha-codex-preflight-abort-"));
    const dataRoot = join(root, "data");
    const workdir = join(root, "workdir");
    const codexHome = join(root, "codex-home");
    const skillDirectory = join(root, "skills", "review");
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(skillDirectory, { recursive: true });
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Abort-safe staging\n", "utf8");
    const bundleHash = hashProviderSkillBundle(skillFile);
    writeFileSync(skillFile, "# Changed after admission\n", "utf8");
    process.env.HOMEAGENT_CODEX_HOME = codexHome;
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled native preflight"));
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      await expect(preflightProviderNativeSession(
        "codex",
        500,
        controller.signal,
        realpathSync(workdir),
        { permission: "read-only", workdir: realpathSync(workdir), skills: ["review"] },
        [{
          name: "review",
          directory: realpathSync(skillDirectory),
          skillFile: realpathSync(skillFile),
          bundleHash,
        }],
        realpathSync(dataRoot),
      )).rejects.toThrow("caller cancelled native preflight");
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex provider run preserves cancellation before Skill staging", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const root = mkdtempSync(join(tmpdir(), "ha-codex-run-abort-staging-"));
    const providerDirectory = join(root, "provider");
    const workdir = join(root, "workdir");
    const skillDirectory = join(root, "skills", "review");
    for (const directory of [providerDirectory, workdir, skillDirectory]) {
      mkdirSync(directory, { recursive: true });
    }
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "# Before cancellation\n", "utf8");
    const bundleHash = hashProviderSkillBundle(skillFile);
    writeFileSync(skillFile, "# Changed after admission\n", "utf8");
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled provider run"));
    const stagedBefore = stagedCodexSkillDirectories();
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(
        providerDirectory,
      );
      await expect(runProviderDetailed("codex", {
        prompt: "must not stage after cancellation",
        execution: {
          permission: "read-only",
          workdir,
          skills: ["review"],
          skillMode: "all",
        },
        skillInputs: [{
          name: "review",
          directory: realpathSync(skillDirectory),
          skillFile: realpathSync(skillFile),
          bundleHash,
        }],
      }, 500, controller.signal)).rejects.toThrow("caller cancelled provider run");
      expect(existsSync(join(providerDirectory, "provider.calls.jsonl"))).toBe(false);
      expect(stagedCodexSkillDirectories()).toEqual(stagedBefore);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Codex forks the requested native session without ambient state", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-resume-"));
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const forkedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        forkedSessionId,
      );

      const output = await runProviderDetailed(
        "codex",
        {
          prompt: "continue topic",
          model: "gpt-5.6-sol",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "fork", id: sessionId },
        },
        500,
      );

      expect(output).toEqual(expect.objectContaining({ nativeSessionId: forkedSessionId }));
      expect(output.text).toContain(
        `exec --strict-config --ignore-user-config --ignore-rules --json --skip-git-repo-check -m gpt-5.6-sol fork ${sessionId} -`,
      );
      expect(output.text).not.toContain("--ephemeral");
      expect(output.text).not.toContain("--sandbox");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex refuses a fork that keeps using the parent session", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-mismatch-"));
    const requestedId = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        requestedId.toLowerCase(),
      );

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "continue topic",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "fork", id: requestedId },
        },
        500,
      )).rejects.toThrow("did not fork");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects an unknown native session mode before invoking the provider", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-invalid-native-session-mode-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "must not run",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "unknown" } as never,
        },
        500,
      )).rejects.toThrow("native session request is invalid");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("ordinary calls do not expose non-resumable Provider session ids", async () => {
    const previousClaude = process.env.HOMEAGENT_CLAUDE_BIN;
    const previousCodex = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-stateless-native-session-id-"));
    try {
      const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgReportingClaudeProvider(
        directory,
        sessionId,
        "claude-provider",
      );
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        sessionId,
        "codex-provider",
      );

      const claude = await runProviderDetailed("claude", { prompt: "one shot" }, 500);
      const codex = await runProviderDetailed("codex", { prompt: "one shot" }, 500);

      expect([claude.nativeSessionId, codex.nativeSessionId]).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      if (previousClaude === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previousClaude;
      if (previousCodex === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousCodex;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("text-only provider API rejects native sessions instead of dropping their id", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-text-only-native-session-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgReportingCodexProvider(
        directory,
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      );

      await expect(runProvider(
        "codex",
        {
          prompt: "must not lose the session id",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "start" },
        },
        500,
      )).rejects.toThrow("text-only provider API does not support native sessions");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls enforce a readable output schema and clean it up", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-output-schema-"));
    const schema = {
      type: "object",
      properties: { content: { type: "string" } },
      required: ["content"],
      additionalProperties: false,
    };
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexSchemaInspector(directory);

      const output = await runProviderDetailed(
        "codex",
        { prompt: "generate a knowledge page", outputSchema: schema },
        500,
      );
      const observed = JSON.parse(output.text) as {
        schema: unknown;
        schemaPath: string;
        schemaExistsDuringRun: boolean;
        prompt: string;
      };

      expect(observed).toEqual(expect.objectContaining({
        schema,
        schemaExistsDuringRun: true,
        prompt: "generate a knowledge page",
      }));
      expect(existsSync(observed.schemaPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls read the final artifact instead of guessing from JSONL events", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-final-artifact-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexFinalArtifactProvider(directory);

      const output = await runProviderDetailed(
        "codex",
        {
          prompt: "generate a knowledge page",
          outputSchema: {
            type: "object",
            properties: { content: { type: "string" } },
            required: ["content"],
            additionalProperties: false,
          },
        },
        500,
      );

      expect(output).toEqual({
        text: JSON.stringify({ content: "# Knowledge\n\nDurable result" }),
        usage: {
          inputTokens: 240,
          outputTokens: 45,
          costBasis: "unavailable",
          source: "codex-jsonl",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls enforce the requested output budget locally", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-output-budget-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexFinalArtifactProvider(
        directory,
        JSON.stringify({ content: "x".repeat(20 * 1024) }),
      );

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "generate a knowledge page",
          outputSchema: { type: "object" },
          maxTokens: 4,
        },
        500,
      )).rejects.toThrow("requested output budget");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls use the final artifact when JSONL contains misleading messages", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-structured-message-"));
    const structured = JSON.stringify({ content: "knowledge page" });
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexFinalArtifactProvider(
        directory,
        structured,
        [
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_1", type: "agent_message", text: structured },
          }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "item_2",
              type: "agent_message",
              text: "I finished generating the knowledge page.",
            },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
      );

      const output = await runProviderDetailed(
        "codex",
        {
          prompt: "generate a knowledge page",
          outputSchema: {
            type: "object",
            properties: { content: { type: "string" } },
            required: ["content"],
            additionalProperties: false,
          },
        },
        500,
      );

      expect(output.text).toBe(structured);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls close nested objects while preserving optional fields", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-strict-output-schema-"));
    const schema = {
      type: "object",
      properties: {
        operations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              reason: { type: "string" },
            },
            required: ["name"],
          },
        },
      },
      required: ["operations"],
    };
    const original = structuredClone(schema);
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexSchemaInspector(directory);

      const output = await runProviderDetailed(
        "codex",
        { prompt: "analyze", outputSchema: schema },
        500,
      );
      const observed = JSON.parse(output.text) as { schema: unknown };

      expect(observed.schema).toEqual({
        type: "object",
        properties: {
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                reason: {
                  anyOf: [{ type: "string" }, { type: "null" }],
                },
              },
              required: ["name", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["operations"],
        additionalProperties: false,
      });
      expect(schema).toEqual(original);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls clean up the schema after provider failure", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-output-schema-failure-"));
    const capturedPathFile = join(directory, "captured-schema-path.txt");
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexSchemaRejector(
        directory,
        capturedPathFile,
      );

      await expect(runProviderDetailed(
        "codex",
        { prompt: "generate", outputSchema: { type: "object" } },
        500,
      )).rejects.toThrow("structured output rejected");

      const schemaPath = readFileSync(capturedPathFile, "utf8");
      expect(existsSync(schemaPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex structured calls reject oversized output schemas before invocation", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-output-schema-limit-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(directory, "unused");

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "generate",
          outputSchema: { type: "object", description: "x".repeat(64 * 1024) },
        },
        500,
      )).rejects.toThrow("output schema exceeds the supported size");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex preserves structured failure usage when its CLI exits non-zero", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-exit-usage-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        [
          JSON.stringify({ type: "thread.started", thread_id: "thread_failed" }),
          JSON.stringify({
            type: "turn.failed",
            error: { message: "workspace unavailable" },
            usage: {
              input_tokens: 90,
              cached_input_tokens: 50,
              output_tokens: 3,
              reasoning_output_tokens: 2,
            },
          }),
        ].join("\n"),
        "provider",
        1,
      );

      let failure: unknown;
      try {
        await runProviderDetailed(
          "codex",
          { prompt: "answer", execution: READ_ONLY_EXECUTION },
          500,
        );
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ProviderRunError);
      expect(String(failure)).toContain("workspace unavailable");
      expect((failure as ProviderRunError).usage).toEqual({
        inputTokens: 90,
        cachedInputTokens: 50,
        outputTokens: 3,
        reasoningTokens: 2,
        costBasis: "unavailable",
        source: "codex-jsonl",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex rejects a non-zero structured success while preserving its usage", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-exit-success-usage-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        [
          JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "must not be accepted" },
          }),
          JSON.stringify({
            type: "turn.completed",
            usage: { input_tokens: 100, output_tokens: 9 },
          }),
        ].join("\n"),
        "provider",
        1,
      );

      let failure: unknown;
      try {
        await runProviderDetailed(
          "codex",
          { prompt: "answer", execution: READ_ONLY_EXECUTION },
          500,
        );
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ProviderRunError);
      expect(String(failure)).toContain("exited 1");
      expect((failure as ProviderRunError).usage).toEqual({
        inputTokens: 100,
        outputTokens: 9,
        costBasis: "unavailable",
        source: "codex-jsonl",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex keeps the JSONL answer but marks usage unavailable when counters are omitted", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-missing-usage-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        [
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_1", type: "agent_message", text: "final answer" },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
      );

      const output = await runProviderDetailed(
        "codex",
        { prompt: "answer", execution: READ_ONLY_EXECUTION },
        500,
      );

      expect(output).toEqual({
        text: "final answer",
        usage: {
          costBasis: "unavailable",
          source: "codex-jsonl",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex requests JSONL and marks unstructured fallback output as unavailable", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-json-argv-"));
    const bin = join(directory, process.platform === "win32" ? "codex.cmd" : "codex");
    try {
      writeFileSync(
        bin,
        process.platform === "win32"
          ? '@echo off\r\necho %*\r\nnode -e "let s=\'\';process.stdin.setEncoding(\'utf8\');process.stdin.on(\'data\',d=>s+=d);process.stdin.on(\'end\',()=>process.stdout.write(s))"\r\n'
          : '#!/bin/sh\nprintf "%s\\n" "$*"\ncat\n',
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      process.env.HOMEAGENT_CODEX_BIN = bin;

      const output = await runProviderDetailed(
        "codex",
        { prompt: "answer", execution: READ_ONLY_EXECUTION },
        500,
      );

      expect(output).toEqual({
        text: expect.stringContaining(
          "exec --ephemeral --strict-config --ignore-user-config --ignore-rules --json --sandbox read-only",
        ),
        usage: {
          costBasis: "unavailable",
          source: "legacy-text",
        },
      });
      expect(output.text).not.toContain("--output-schema");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("TRAE returns text while explicitly marking usage and cost unavailable", async () => {
    const previous = process.env.HOMEAGENT_TRAE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-trae-usage-"));
    try {
      process.env.HOMEAGENT_TRAE_BIN = writeStaticProvider(directory, "final answer");

      const output = await runProviderDetailed(
        "trae-cli",
        { prompt: "answer", execution: READ_ONLY_EXECUTION },
        500,
      );

      expect(output).toEqual({
        text: "final answer",
        usage: {
          costBasis: "unavailable",
          source: "trae-text",
        },
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_TRAE_BIN;
      else process.env.HOMEAGENT_TRAE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude ordinary calls isolate pinned native Skills with every tool disabled", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-no-tools-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgAndStdinReportingClaudeProvider(directory);

      const noTools = JSON.parse(await runProvider("claude", {
        prompt: "answer the question",
      }, 500)) as { args: string[]; prompt: string };
      const withSkillHint = JSON.parse(await runProvider("claude", {
        prompt: "answer the question",
        skills: ["review"],
      }, 500)) as { args: string[]; prompt: string };
      const noToolsArgs = noTools.args.join(" ");

      expect(withSkillHint.prompt).not.toContain("/review");
      expect(noToolsArgs).toContain(
        "--safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools",
      );
      expect(noToolsArgs).not.toContain("--allowedTools");
      expect(noToolsArgs).not.toContain("--bare");
      expect(noToolsArgs).not.toContain("--tools Read,Glob,Grep");
      expect(noToolsArgs).not.toContain("--permission-mode");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("an execution contract remains the authority for required Skills", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-execution-skills-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgAndStdinReportingClaudeProvider(directory);

      const output = JSON.parse(await runProvider("claude", {
        prompt: "perform the explicit task",
        skills: [],
        execution: {
          permission: "read-only",
          skills: ["review"],
        },
      }, 500)) as { prompt: string };

      expect(output.prompt).toContain("/review");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("all-Skill execution exposes the catalog for on-demand selection", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-all-execution-skills-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgAndStdinReportingClaudeProvider(directory);

      const output = JSON.parse(await runProvider("claude", {
        prompt: "read the linked Lark document",
        execution: {
          permission: "read-only",
          skills: ["lark-doc", "code-review"],
          skillMode: "all",
        },
      }, 500)) as { prompt: string };

      expect(output.prompt).toContain("可按需使用以下技能：/lark-doc、/code-review");
      expect(output.prompt).toContain("只加载与当前请求相关的技能");
      expect(output.prompt).not.toContain("必须先加载并遵循");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex ordinary calls run as ephemeral read-only completions without native Skills", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-no-tools-"));
    const workdir = join(directory, "agent-workdir");
    try {
      mkdirSync(workdir);
      writeFileSync(join(workdir, "AGENT_CONTEXT.md"), "agent context", "utf8");
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory, "codex");

      const output = await runProvider("codex", {
        prompt: "answer the question",
        skills: ["review"],
        workdir,
      }, 500);

      const observed = JSON.parse(output) as {
        args: string[]; prompt: string; cwd: string; agentContextVisible: boolean;
      };
      expect(observed.args).toContain('approval_policy="never"');
      expect(observed.args.slice(observed.args.indexOf("exec"))).toEqual([
        "exec", "--ephemeral", "--strict-config", "--ignore-user-config", "--ignore-rules",
        "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--", "-",
      ]);
      expect(observed.prompt).toContain("answer the question");
      expect(observed.cwd).toBe(realpathSync(workdir));
      expect(observed.agentContextVisible).toBe(true);
      expect(observed.prompt).not.toContain("/review");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("TRAE refuses ordinary calls without a verified no-tools mode", async () => {
    const previous = process.env.HOMEAGENT_TRAE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-trae-no-tools-"));
    try {
      process.env.HOMEAGENT_TRAE_BIN = writeArgEchoProvider(directory);

      await expect(runProvider("trae-cli", {
        prompt: "answer the question",
      }, 500)).rejects.toThrow("cannot provide a no-tools execution mode");
      await expect(runProvider("trae-cli", {
        prompt: "answer the question",
        skills: ["review"],
      }, 500)).rejects.toThrow("cannot provide a no-tools execution mode");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_TRAE_BIN;
      else process.env.HOMEAGENT_TRAE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("passes visual inputs to Codex as native image attachments", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-argv-"));
    const imagePath = join(directory, "晚餐 photo.png");
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);

      const output = await runProvider(
        "codex",
        {
          prompt: "分析这顿晚餐",
          images: [{ path: imagePath }],
          execution: READ_ONLY_EXECUTION,
        },
        500,
      );
      const { args } = JSON.parse(output) as { args: string[] };
      expect(args).toContain('cli_auth_credentials_store="file"');
      expect(args.slice(args.indexOf("exec"))).toEqual([
        "exec", "--ephemeral", "--strict-config", "--ignore-user-config", "--ignore-rules",
        "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--image", imagePath, "--", "-",
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("delivers a multiline Codex prompt intact over stdin", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-stdin-"));
    const bin = join(directory, process.platform === "win32" ? "codex.cmd" : "codex");
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const prompt = "默认agent\n\n请回答用户的问题：\n今天是几号啊";
    try {
      writeFileSync(
        bin,
        process.platform === "win32"
          ? '@echo off\r\nnode -e "let s=\'\';process.stdin.setEncoding(\'utf8\');process.stdin.on(\'data\',d=>s+=d);process.stdin.on(\'end\',()=>process.stdout.write(s))"\r\n'
          : "#!/bin/sh\ncat\n",
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      process.env.HOMEAGENT_CODEX_BIN = bin;

      const output = await runProvider(
        "codex",
        { prompt, execution: READ_ONLY_EXECUTION },
        500,
      );
      expect(output.endsWith(`\n\n${prompt}`)).toBe(true);
      expect(output).toContain("login=false");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex redacts native session ids from structured turn failures", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-turn-failure-redaction-"));
    const sessionId = "11111111-2222-4333-8444-555555555555";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        JSON.stringify({
          type: "turn.failed",
          error: { message: `no rollout found for thread id ${sessionId}` },
        }),
      );

      await expect(runProviderDetailed(
        "codex",
        { prompt: "continue", execution: READ_ONLY_EXECUTION },
        500,
      )).rejects.toThrow("no rollout found for thread id [redacted-id]");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("delivers a multiline Claude prompt only over stdin", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-stdin-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgAndStdinReportingClaudeProvider(
        directory,
      );
      const prompt = "first line\nsecond sensitive line";

      const output = await runProviderDetailed("claude", { prompt }, 500);
      const captured = JSON.parse(output.text) as { args: string[]; prompt: string };

      expect(captured.prompt).toBe(prompt);
      expect(captured.args.join(" ")).not.toContain("second sensitive line");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("never silently drops images for providers without a verified visual input path", async () => {
    await expect(
      runProvider(
        "claude",
        { prompt: "分析图片", images: [{ path: "/tmp/dinner.png" }] },
        500,
      ),
    ).rejects.toThrow("does not support image inputs");
    await expect(
      runProvider(
        "trae-cli",
        { prompt: "分析图片", images: [{ path: "/tmp/dinner.png" }] },
        500,
      ),
    ).rejects.toThrow("does not support image inputs");
  });

  test("bounds the number of images accepted by a provider call", async () => {
    await expect(
      runProvider(
        "codex",
        {
          prompt: "分析图片",
          images: Array.from({ length: 5 }, (_, index) => ({
            path: `/tmp/image-${index}.png`,
          })),
        },
        500,
      ),
    ).rejects.toThrow("at most 4 images");
  });

  test("honors explicit binary overrides without changing CLI authentication", async () => {
    const keys = [
      "HOMEAGENT_CODEX_BIN",
      "HOMEAGENT_CLAUDE_BIN",
      "HOMEAGENT_AGY_BIN",
      "HOMEAGENT_TRAE_BIN",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-overrides-"));
    try {
      const bin = writeArgAndStdinReportingCodexProvider(directory);
      for (const key of keys) process.env[key] = bin;

      const detected = await detectProviders(500, { codexNativeIsolation: true });
      expect(detected.map(({ id, bin }) => ({ id, bin }))).toEqual([
        { id: "claude", bin },
        { id: "codex", bin },
        { id: "agy", bin },
        { id: "trae-cli", bin },
      ]);
      const defaultRun = await runProvider(
        "codex",
        { prompt: "hello", execution: READ_ONLY_EXECUTION },
        500,
      );
      const defaultArgs = (JSON.parse(defaultRun) as { args: string[] }).args;
      expect(defaultArgs).toContain('cli_auth_credentials_store="file"');
      expect(defaultArgs.slice(defaultArgs.indexOf("exec"))).toEqual([
        "exec", "--ephemeral", "--strict-config", "--ignore-user-config", "--ignore-rules",
        "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--", "-",
      ]);

      for (const [model, reasoningEffort] of [
        ["gpt-6.2-sol", "ultra"],
        ["gpt-6.2-astra", "ultra"],
        ["gpt-6.1-terra", "ultra"],
        ["gpt-5.6-sol", "high"],
        ["gpt-6-astra", "ultra"],
        ["gpt-6.1-sol", "ultra"],
        ["gpt-6-sol", "ultra"],
        ["gpt-6-luna", "max"],
        ["gpt-5.6-sol", "ultra"],
        ["gpt-5.6-terra", "ultra"],
        ["gpt-5.6-luna", "max"],
      ] as const) {
        const configuredRun = await runProvider(
          "codex",
          { prompt: "hello", model, reasoningEffort, execution: READ_ONLY_EXECUTION },
          500,
        );
        const args = (JSON.parse(configuredRun) as { args: string[] }).args;
        expect(args).toContain(`model_reasoning_effort="${reasoningEffort}"`);
        expect(args.slice(args.indexOf("exec"))).toEqual([
          "exec", "--ephemeral", "--strict-config", "--ignore-user-config", "--ignore-rules",
          "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-m", model, "--", "-",
        ]);
      }
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("does not advertise Claude when version works but no-tools help flags are missing", async () => {
    const keys = [
      "HOMEAGENT_CODEX_BIN",
      "HOMEAGENT_CLAUDE_BIN",
      "HOMEAGENT_TRAE_BIN",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-capability-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        "Usage: claude -p --tools --output-format --model --append-system-prompt\n",
        "claude-capability",
      );
      process.env.HOMEAGENT_CODEX_BIN = writeStaticProvider(
        directory,
        "codex 1.0\n",
        "codex-capability",
      );
      process.env.HOMEAGENT_TRAE_BIN = writeStaticProvider(
        directory,
        "trae 1.0\n",
        "trae-capability",
      );

      const detected = await detectProviders(500, { codexNativeIsolation: true });
      expect(detected.find((provider) => provider.id === "claude")).toEqual(
        expect.objectContaining({
          available: false,
          detail: expect.stringContaining("--safe-mode"),
        }),
      );
      expect(detected.find((provider) => provider.id === "codex")?.available).toBe(true);
      expect(detected.find((provider) => provider.id === "trae-cli")?.available).toBe(true);
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("advertises stateless Claude without native session fork support", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-native-session-capability-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        COMPLETE_CLAUDE_HELP
          .replace("\n--resume <session-id>", "")
          .replace("\n--fork-session", ""),
        "claude-native-session-capability",
      );

      expect((await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "claude"))
        .toEqual(expect.objectContaining({
          available: true,
          detail: "claude-native-session-capability 1.0",
        }));
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("advertises Claude after help and auth probes without executing a completion", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-capability-ready-"));
    const name = "claude-capability-ready";
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        COMPLETE_CLAUDE_HELP,
        name,
      );

      expect((await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "claude"))
        .toEqual(expect.objectContaining({
          available: true,
          detail: "claude-capability-ready 1.0",
        }));
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        ["--help"],
        ["auth", "status", "--json"],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("does not advertise a capable Claude CLI when auth status is logged out", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-auth-logged-out-"));
    const name = "claude-auth-logged-out";
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        COMPLETE_CLAUDE_HELP,
        name,
        JSON.stringify({
          loggedIn: false,
          authMethod: "private-auth-method",
          apiProvider: "private-api-provider",
        }),
      );

      const claude = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "claude");
      expect(claude).toEqual(expect.objectContaining({
        available: false,
        detail: "Claude 认证不可用",
      }));
      expect(JSON.stringify(claude)).not.toContain("private-auth-method");
      expect(JSON.stringify(claude)).not.toContain("private-api-provider");
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        ["--help"],
        ["auth", "status", "--json"],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("does not advertise Codex when ChatGPT is not connected", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-auth-logged-out-"));
    const name = "codex-auth-logged-out";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(directory, name, 1);

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: false,
        detail: "HomeAgent 尚未连接当前 Codex 账号",
      }));
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
        [
          "-c",
          'cli_auth_credentials_store="keyring"',
          "login",
          "status",
        ],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("seeds the isolated Codex home from the console login during detection", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const previousAmbient = process.env.CODEX_HOME;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-detect-seed-")));
    const codexHome = join(directory, "provider-state", "codex");
    const ambientHome = join(directory, "ambient-codex");
    const name = "codex-detect-seed";
    try {
      // Point the ambient home at a fixture so this test never reads, copies or
      // prints the developer's real Codex credentials.
      mkdirSync(ambientHome, { recursive: true });
      const credentials = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "test-only-console-token" },
      });
      writeFileSync(join(ambientHome, "auth.json"), credentials, "utf8");
      process.env.CODEX_HOME = ambientHome;
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.151.9",
        "[]",
        0,
        0,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;
      expect(existsSync(codexHome)).toBe(false);

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");

      expect(codex).toEqual(expect.objectContaining({
        available: true,
        detail: expect.stringContaining("codex-cli 0.151.9"),
      }));
      // Detection itself created the isolated home and reused the console
      // login, instead of reporting a usable account as unavailable.
      const seeded = join(codexHome, "auth.json");
      expect(existsSync(seeded)).toBe(true);
      expect(readFileSync(seeded, "utf8")).toBe(credentials);
      expect(lstatSync(seeded).isSymbolicLink()).toBe(false);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      if (previousAmbient === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousAmbient;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("prepares the isolated Codex home before reusing file authentication", async () => {
    const previousBin = process.env.HOMEAGENT_CODEX_BIN;
    const previousHome = process.env.HOMEAGENT_CODEX_HOME;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-file-reuse-")));
    const codexHome = join(directory, "provider-state", "codex");
    const name = "codex-file-reuse";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.151.9",
        "[]",
        0,
        0,
      );
      process.env.HOMEAGENT_CODEX_HOME = codexHome;

      expect(existsSync(codexHome)).toBe(false);
      ensureProviderCodexHome();
      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");

      expect(existsSync(codexHome)).toBe(true);
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        detail: expect.stringContaining("codex-cli 0.151.9"),
      }));
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
      ]);
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previousBin;
      if (previousHome === undefined) delete process.env.HOMEAGENT_CODEX_HOME;
      else process.env.HOMEAGENT_CODEX_HOME = previousHome;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps ordinary Codex available while reporting missing native session support", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-capability-"));
    const name = "codex-native-session-capability";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        42,
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        nativeSessions: false,
        detail: expect.stringContaining("Codex 原生会话能力不可用"),
      }));
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
        ["exec", "fork", "--help"],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("identifies the recoverable Windows elevated sandbox requirement without leaking stderr", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-windows-sandbox-setup-"));
    const name = "codex-windows-sandbox-setup";
    const privateDiagnostic = "private diagnostic must stay private";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.152.1",
        "[]",
        0,
        1,
        `windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend\n${privateDiagnostic}`,
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        nativeSessions: false,
        nativeSessionIssue: "windows-elevated-sandbox-required",
      }));
      expect(JSON.stringify(codex)).not.toContain(privateDiagnostic);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps native Codex sessions available with only the known Windows arg0 warnings", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-windows-arg0-warning-"));
    const name = "codex-windows-arg0-warning";
    const warnings = [
      "WARNING: failed to clean up stale arg0 temp dirs: 拒绝访问。 (os error 5)",
      'WARNING: proceeding, even though we could not create PATH aliases: 拒绝访问。 (os error 5) at path "C:\\private\\codex-arg0"',
    ].join("\n");
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.152.1",
        "[]",
        0,
        0,
        "",
        undefined,
        warnings,
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        nativeSessions: true,
        detail: "codex-cli 0.152.1",
      }));
      expect(JSON.stringify(codex)).not.toContain("private");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("reuses the console Codex keyring login without inheriting ambient configuration", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-keyring-login-"));
    const name = "codex-keyring-login";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        1,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.152.1",
        "[]",
        0,
        0,
        "",
        0,
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({ available: true }));
      await expect(runProviderDetailed("codex", {
        prompt: "must reach only the fake provider",
      }, 500)).rejects.toThrow("provider codex exited 42");

      const calls = providerProbeCalls(directory, name);
      expect(calls[1]).toEqual([...CODEX_STATUS_ARGS]);
      expect(calls[2]).toEqual([
        "-c",
        'cli_auth_credentials_store="keyring"',
        "login",
        "status",
      ]);
      expect(calls.at(-1)).toEqual(expect.arrayContaining([
        "-c",
        'cli_auth_credentials_store="keyring"',
        "exec",
      ]));
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps ordinary Codex available below the native session isolation minimum", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-version-"));
    const name = "codex-native-session-version";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.151.9",
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        nativeSessions: false,
        detail: expect.stringContaining("Codex 原生会话能力不可用"),
      }));
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps ordinary Codex available but disables native sessions when managed MCP exists", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-mcp-detect-"));
    const name = "codex-native-session-mcp-detect";
    const privateServerName = "private-system-managed-server";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.152.1",
        JSON.stringify([{ name: privateServerName }]),
      );

      const codex = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        nativeSessions: false,
        detail: expect.stringContaining("Codex 原生会话能力不可用"),
      }));
      expect(JSON.stringify(codex)).not.toContain(privateServerName);
      const calls = providerProbeCalls(directory, name);
      expect(calls.slice(0, 3)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
        ["exec", "fork", "--help"],
      ]);
      expect(calls[3]).toEqual(expect.arrayContaining(["mcp", "list", "--json"]));
      expect(calls).toHaveLength(4);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects non-empty or malformed MCP output before a native model call", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-mcp-preflight-"));
    try {
      for (const [name, privateServerName, mcpOutput] of [
        [
          "codex-native-session-mcp-nonempty",
          "private-nonempty-managed-server",
          JSON.stringify([{ name: "private-nonempty-managed-server" }]),
        ],
        [
          "codex-native-session-mcp-malformed",
          "private-malformed-managed-server",
          '{"name":"private-malformed-managed-server"}',
        ],
      ] as const) {
        process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
          directory,
          name,
          0,
          [...CODEX_STATUS_ARGS],
          0,
          "codex-cli 0.152.1",
          mcpOutput,
        );

        let failure = "";
        try {
          await runProviderDetailed(
            "codex",
            {
              prompt: "must not reach a model",
              execution: { ...READ_ONLY_EXECUTION, workdir: directory },
              nativeSession: { mode: "start" },
            },
            500,
          );
        } catch (error) {
          failure = String(error);
        }

        expect(failure).toBe(
          "ProviderPreparationError: provider codex native session isolation is unavailable (mcp-not-isolated)",
        );
        expect(failure).not.toContain(privateServerName);
        expect(providerProbeCalls(directory, name)).toEqual([
          ["--version"],
          ["exec", "fork", "--help"],
          codexMcpListArgs(directory),
        ]);
      }
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects a native session start before completion when Codex cannot fork", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-preflight-"));
    const name = "codex-native-session-preflight";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        42,
      );

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "must not reach a model",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "start" },
        },
        500,
      )).rejects.toThrow("native session isolation is unavailable");
      expect(providerProbeCalls(directory, name)).toEqual([
        ["--version"],
        ["exec", "fork", "--help"],
      ]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects a native session before completion on an older Codex", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-native-session-old-version-"));
    const name = "codex-native-session-old-version";
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(
        directory,
        name,
        0,
        [...CODEX_STATUS_ARGS],
        0,
        "codex-cli 0.151.9",
      );

      await expect(runProviderDetailed(
        "codex",
        {
          prompt: "must not reach a model",
          execution: READ_ONLY_EXECUTION,
          nativeSession: { mode: "start" },
        },
        500,
      )).rejects.toThrow("native session isolation is unavailable");
      expect(providerProbeCalls(directory, name)).toEqual([["--version"]]);
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

    test("uses the isolated file credential store for a user-installed Codex on PATH", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-default-auth-"));
    const name = "codex";
    try {
      writeCodexStatusProvider(directory, name, 0, CODEX_STATUS_ARGS);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
      };
      delete env.HOMEAGENT_CODEX_BIN;
      delete env.HOMEBRAIN_CODEX_BIN;
      const proc = Bun.spawn([
        process.execPath,
        "-e",
        "import { detectProviders } from './packages/llm/src/providers.ts'; console.log(JSON.stringify((await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === 'codex')));",
      ], {
        cwd: process.cwd(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(code).toBe(0);
      expect(stderr).toBe("");
      const codex = JSON.parse(stdout) as Awaited<ReturnType<typeof detectProviders>>[number];
      const calls = providerProbeCalls(directory, name);
      expect(calls.slice(0, 3)).toEqual([
        ["--version"],
        [...CODEX_STATUS_ARGS],
        ["exec", "fork", "--help"],
      ]);
      expect(calls[3]).toEqual(expect.arrayContaining(["mcp", "list", "--json"]));
      expect(calls[4]).toEqual(expect.arrayContaining([
        "sandbox",
        "-P",
        "homeagent_topic",
        "--include-managed-config",
      ]));
      expect(calls).toHaveLength(5);
      expect(codex).toEqual(expect.objectContaining({
        available: true,
        bin: "codex",
        nativeSessions: true,
      }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("uses a fixed safe detail when Claude auth status exits non-zero", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-auth-exit-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        COMPLETE_CLAUDE_HELP,
        "claude-auth-exit",
        '{"loggedIn":true,"authMethod":"private-nonzero-auth"}',
        7,
      );

      const claude = (await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "claude");
      expect(claude).toEqual(expect.objectContaining({
        available: false,
        detail: "Claude 认证不可用",
      }));
      expect(JSON.stringify(claude)).not.toContain("private-nonzero-auth");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("uses a fixed safe detail for malformed or oversized Claude auth JSON", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-auth-json-"));
    try {
      for (const [name, output] of [
        ["claude-auth-malformed", "not-json-private-auth-output"],
        [
          "claude-auth-oversized",
          JSON.stringify({ loggedIn: true, privatePadding: "x".repeat(17 * 1024) }),
        ],
      ] as const) {
        process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
          directory,
          COMPLETE_CLAUDE_HELP,
          name,
          output,
        );
        const claude = (await detectProviders(500, { codexNativeIsolation: true })).find(
          (provider) => provider.id === "claude",
        );
        expect(claude).toEqual(expect.objectContaining({
          available: false,
          detail: "Claude 认证不可用",
        }));
        expect(JSON.stringify(claude)).not.toContain("private-auth-output");
        expect(JSON.stringify(claude)).not.toContain("privatePadding");
      }
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("uses a fixed safe detail when Claude auth status times out", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-auth-timeout-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeVersionAndHelpProvider(
        directory,
        COMPLETE_CLAUDE_HELP,
        "claude-auth-timeout",
        '{"loggedIn":true}',
        0,
        1_000,
      );

      expect((await detectProviders(500, { codexNativeIsolation: true })).find((provider) => provider.id === "claude"))
        .toEqual(expect.objectContaining({
          available: false,
          detail: "Claude 认证不可用",
        }));
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("accepts pre-rename binary overrides without changing CLI authentication", async () => {
    const canonical = process.env.HOMEAGENT_CODEX_BIN;
    const legacy = process.env.HOMEBRAIN_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-legacy-"));
    try {
      delete process.env.HOMEAGENT_CODEX_BIN;
      process.env.HOMEBRAIN_CODEX_BIN = writeArgAndStdinReportingCodexProvider(directory);

      const detected = await detectProviders(500, { codexNativeIsolation: true });
      expect(detected.find((provider) => provider.id === "codex")?.bin)
        .toBe(process.env.HOMEBRAIN_CODEX_BIN);
      const output = await runProvider(
        "codex",
        { prompt: "legacy", execution: READ_ONLY_EXECUTION },
        500,
      );
      expect((JSON.parse(output) as { args: string[] }).args).toContain('cli_auth_credentials_store="file"');
    } finally {
      if (canonical === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = canonical;
      if (legacy === undefined) delete process.env.HOMEBRAIN_CODEX_BIN;
      else process.env.HOMEBRAIN_CODEX_BIN = legacy;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude research can combine query commands and web tools", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-research-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgEchoProvider(directory);

      const output = await runProvider("claude", {
        prompt: "读取飞书文档并核验公开资料",
        execution: {
          permission: "read-only",
          skills: [],
          skillMode: "all",
          research: true,
        },
      }, 500);

      expect(output).toContain(
        "--tools Read,Glob,Grep,Bash,WebSearch,WebFetch --permission-mode dontAsk",
      );
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Codex research enables native search inside its configured sandbox", async () => {
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-codex-research-"));
    try {
      process.env.HOMEAGENT_CODEX_BIN = writeArgEchoProvider(directory);
      const skillDirectory = join(directory, "lark-doc");
      mkdirSync(skillDirectory);
      const skillFile = join(skillDirectory, "SKILL.md");
      writeFileSync(skillFile, "# Lark doc\n", "utf8");

      const output = await runProvider("codex", {
        prompt: "读取资料并交叉核验",
        execution: {
          permission: "read-only",
          skills: ["lark-doc"],
          skillMode: "all",
          research: true,
        },
        skillInputs: [{
          name: "lark-doc",
          directory: skillDirectory,
          skillFile,
          bundleHash: hashProviderSkillBundle(skillFile),
        }],
      }, 500);

      expect(output).toContain("--search exec");
      expect(output).toContain("--sandbox read-only");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Claude writable research keeps editing, query-command, and web tools", async () => {
    const previous = process.env.HOMEAGENT_CLAUDE_BIN;
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-write-research-"));
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgEchoProvider(directory);

      const output = await runProvider("claude", {
        prompt: "调研并更新工作区报告",
        execution: {
          permission: "write",
          skills: [],
          research: true,
        },
      }, 500);

      expect(output).toContain(
        "--tools Read,Glob,Grep,Edit,Write,NotebookEdit,Bash,WebSearch,WebFetch --permission-mode acceptEdits",
      );
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("task execution maps permission tiers to provider sandboxes", async () => {
    const keys = [
      "HOMEAGENT_CODEX_BIN",
      "HOMEAGENT_CLAUDE_BIN",
      "HOMEAGENT_TRAE_BIN",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const directory = mkdtempSync(join(tmpdir(), "ha-provider-permissions-"));
    try {
      const bin = writeArgEchoProvider(directory);
      for (const key of keys) process.env[key] = bin;

      expect(
        await runProvider("claude", {
          prompt: "inspect",
          execution: { permission: "read-only", skills: [] },
        }, 500),
      ).toBe(
        "-p --safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools Read,Glob,Grep --permission-mode dontAsk",
      );
      expect(
        await runProvider("claude", {
          prompt: "research",
          execution: { permission: "read-only", skills: [], webSearch: true },
        }, 500),
      ).toBe(
        "-p --safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools WebSearch,WebFetch --permission-mode dontAsk",
      );
      expect(
        await runProvider("claude", {
          prompt: "edit",
          execution: { permission: "write", skills: [] },
        }, 500),
      ).toBe(
        "-p --safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools Read,Glob,Grep,Edit,Write,NotebookEdit --permission-mode acceptEdits",
      );
      expect(
        await runProvider("claude", {
          prompt: "admin",
          execution: { permission: "full", skills: [] },
        }, 500),
      ).toBe(
        "-p --safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools default --dangerously-skip-permissions",
      );
      const codexWrite = await runProvider("codex", {
        prompt: "edit",
        execution: { permission: "write", skills: [] },
      }, 500);
      expect(codexWrite).toContain("approval_policy");
      expect(codexWrite).toContain(
        "--ephemeral --strict-config --ignore-user-config --ignore-rules",
      );
      expect(codexWrite).toContain(
        "exec --ephemeral --strict-config --ignore-user-config --ignore-rules --json --sandbox workspace-write --skip-git-repo-check -- -",
      );

      await expect(runProvider("codex", {
        prompt: "research",
        execution: { permission: "read-only", skills: [], webSearch: true },
      }, 500)).rejects.toThrow("cannot isolate web search from local file tools");
      expect(
        await runProvider("trae-cli", {
          prompt: "admin",
          execution: { permission: "full", skills: [] },
        }, 500),
      ).toBe(
        "exec --sandbox danger-full-access admin",
      );
      await expect(runProvider("trae-cli", {
        prompt: "research",
        execution: { permission: "read-only", skills: [], webSearch: true },
      }, 500)).rejects.toThrow("does not support web search");
      await expect(runProvider("codex", {
        prompt: "unsafe research",
        execution: { permission: "write", skills: [], webSearch: true },
      }, 500)).rejects.toThrow("requires read-only");
      expect(
        await runProvider("claude", {
          prompt: "invalid",
          execution: { permission: "root" as never, skills: [] },
        }, 500),
      ).toBe(
        "-p --safe-mode --no-session-persistence --strict-mcp-config --output-format json --tools Read,Glob,Grep --permission-mode dontAsk",
      );
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("task execution starts in the configured workdir and injects required skills", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-provider-workdir-"));
    const bin = join(dir, process.platform === "win32" ? "provider.cmd" : "provider");
    const previous = process.env.HOMEAGENT_CODEX_BIN;
    try {
      writeFileSync(
        bin,
        process.platform === "win32"
          ? '@echo off\r\necho %CD%\r\necho %*\r\nnode -e "let s=\'\';process.stdin.setEncoding(\'utf8\');process.stdin.on(\'data\',d=>s+=d);process.stdin.on(\'end\',()=>process.stdout.write(s))"\r\n'
          : '#!/bin/sh\nprintf "%s\\n" "$PWD"\nprintf "%s\\n" "$*"\ncat\n',
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      process.env.HOMEAGENT_CODEX_BIN = bin;
      const codeReviewDirectory = join(dir, "code-review");
      const githubDirectory = join(dir, "github-yeet");
      mkdirSync(codeReviewDirectory);
      mkdirSync(githubDirectory);
      const codeReviewFile = join(codeReviewDirectory, "SKILL.md");
      const githubFile = join(githubDirectory, "SKILL.md");
      writeFileSync(codeReviewFile, "# Code review\n", "utf8");
      writeFileSync(githubFile, "# GitHub\n", "utf8");

      const output = await runProvider("codex", {
        prompt: "review this project",
        execution: {
          permission: "read-only",
          workdir: dir,
          skills: ["code-review", "../escape", "code-review", "github:yeet"],
        },
        skillInputs: [
          {
            name: "code-review",
            directory: codeReviewDirectory,
            skillFile: codeReviewFile,
            bundleHash: hashProviderSkillBundle(codeReviewFile),
          },
          {
            name: "github:yeet",
            directory: githubDirectory,
            skillFile: githubFile,
            bundleHash: hashProviderSkillBundle(githubFile),
          },
        ],
      }, 500);

      expect(output.split(/\r?\n/u)[0]).toBe(realpathSync(dir));
      expect(output).not.toContain(realpathSync(codeReviewDirectory));
      expect(output).not.toContain(realpathSync(githubDirectory));
      expect(output).toContain("homeagent-codex-skills-");
      expect(output).not.toContain("$code-review");
      expect(output).not.toContain("$github:yeet");
      expect(output).not.toContain("../escape");
      expect(output).toContain("--sandbox read-only");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_CODEX_BIN;
      else process.env.HOMEAGENT_CODEX_BIN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects the fixed known CLIs and reports availability", async () => {
    const list = await detectProviders(8000);
    const ids = list.map((p) => p.id).sort();
    expect(ids).toEqual(["agy", "claude", "codex", "trae-cli"]);
    // every entry carries a boolean available + a detail string
    for (const p of list) {
      expect(typeof p.available).toBe("boolean");
      expect(typeof p.detail).toBe("string");
      expect(p.detail.length).toBeGreaterThan(0);
    }
  });

  test("isCliProvider recognizes known ids, rejects gateway/unknown", () => {
    expect(isCliProvider("claude")).toBe(true);
    expect(isCliProvider("codex")).toBe(true);
    expect(isCliProvider("agy")).toBe(true);
    expect(isCliProvider("trae-cli")).toBe(true);
    // "gateway" is the built-in network provider, not a local CLI
    expect(isCliProvider("gateway")).toBe(false);
    expect(isCliProvider("nope")).toBe(false);
  });

  test("runProvider rejects an unknown provider id", async () => {
    await expect(runProvider("gateway" as never, { prompt: "hi" })).rejects.toThrow();
  });

  test("runProvider terminates the CLI process when its abort signal fires", async () => {
    if (process.platform === "win32") return;

    const dir = mkdtempSync(join(tmpdir(), "ha-provider-abort-"));
    const bin = join(dir, "slow-provider");
    const previous = process.env.HOMEAGENT_TRAE_BIN;
    try {
      writeFileSync(bin, "#!/bin/sh\nexec sleep 10\n", "utf8");
      chmodSync(bin, 0o755);
      process.env.HOMEAGENT_TRAE_BIN = bin;
      const controller = new AbortController();
      const completion = runProvider(
        "trae-cli",
        { prompt: "wait", execution: READ_ONLY_EXECUTION },
        5_000,
        controller.signal,
      );

      setTimeout(() => controller.abort(new Error("caller cancelled")), 10);

      await expect(completion).rejects.toThrow("caller cancelled");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_TRAE_BIN;
      else process.env.HOMEAGENT_TRAE_BIN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provider errors fall back to stdout when stderr is empty", () => {
    expect(providerFailureDetail("auth failed on stdout", "")).toBe("auth failed on stdout");
    expect(providerFailureDetail("less useful stdout", "stderr detail")).toBe("stderr detail");
  });

  test("curatedProviderModels returns a distinct model list per CLI provider", () => {
    const m = curatedProviderModels();
    // no "gateway" key — providers are CLIs only
    expect(m.gateway).toBeUndefined();
    expect(m["trae-cli"]).toContain("openrouter-3o");
    expect(m.agy).toContain("gemini-4-neon-medium");
    expect(m.agy).toContain("gemini-pro-orchestrator-neon");
    expect(m.codex).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-luna",
    ]);
    expect(m.claude?.length).toBeGreaterThan(0);
    // provider lists are not all identical
    expect(m.claude).not.toEqual(m["trae-cli"]);
    expect(m.agy).not.toEqual(m.codex);
  });

  test("Antigravity CLI detection verifies required headless streaming flags", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-agy-detect-"));
    const previous = process.env.HOMEAGENT_AGY_BIN;
    const writeAgyStub = (name: string, helpText: string) => {
      const script = join(directory, `${name}.mjs`);
      writeFileSync(
        script,
        [
          "const args = process.argv.slice(2);",
          "if (args.includes('--version')) { console.log('agy 1.6.0'); process.exit(0); }",
          `if (args.includes('--help')) { console.log(${JSON.stringify(helpText)}); process.exit(0); }`,
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );
      const bin = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
      writeFileSync(
        bin,
        process.platform === "win32"
          ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      return bin;
    };
    try {
      process.env.HOMEAGENT_AGY_BIN = writeAgyStub(
        "agy-ok",
        "Usage: agy [flags]\n--input-format --output-format --disable-slash-commands --model --mode --sandbox --dangerously-skip-permissions",
      );
      const ready = (await detectProviders(2_000)).find((item) => item.id === "agy");
      expect(ready).toMatchObject({
        id: "agy",
        name: "Antigravity CLI",
        available: true,
        detail: "agy 1.6.0",
      });

      process.env.HOMEAGENT_AGY_BIN = writeAgyStub(
        "agy-old",
        "Usage: agy [flags]\n--output-format --model --mode --sandbox",
      );
      const incomplete = (await detectProviders(2_000)).find((item) => item.id === "agy");
      expect(incomplete?.available).toBe(false);
      expect(incomplete?.detail).toContain("缺少");
      expect(incomplete?.detail).toContain("--input-format");
      expect(incomplete?.detail).toContain("--disable-slash-commands");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_AGY_BIN;
      else process.env.HOMEAGENT_AGY_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Antigravity CLI detection falls back to official default install path when not in inherited PATH", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-agy-default-bin-"));
    const previousBin = process.env.HOMEAGENT_AGY_BIN;
    const previousLocalAppData = process.env.LOCALAPPDATA;
    const previousHome = process.env.HOME;
    const previousPath = process.env.PATH;
    try {
      delete process.env.HOMEAGENT_AGY_BIN;
      const installDir = process.platform === "win32"
        ? join(directory, "agy", "bin")
        : join(directory, ".local", "bin");
      mkdirSync(installDir, { recursive: true });
      const script = join(directory, "agy-default.mjs");
      writeFileSync(
        script,
        [
          "const args = process.argv.slice(2);",
          "if (args.includes('--version')) { console.log('1.5.17'); process.exit(0); }",
          "if (args.includes('--help')) { console.log('--input-format --output-format --disable-slash-commands --model --mode --sandbox --dangerously-skip-permissions'); process.exit(0); }",
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );
      if (process.platform === "win32") {
        // Point LOCALAPPDATA to our temp dir with a real agy.exe stub is not
        // needed when Bun.which is empty; verify with a compiled or copied exe
        // only on POSIX, and on Windows verify LOCALAPPDATA fallback via a file
        // probe that triggers execution at the fallback path (not $PATH error).
        const stubExe = join(installDir, "agy.exe");
        writeFileSync(stubExe, "stub", "utf8");
        process.env.LOCALAPPDATA = directory;
        process.env.PATH = join(directory, "empty-path");
        const detected = (await detectProviders(2_000)).find((item) => item.id === "agy");
        expect(detected?.bin).toBe(stubExe);
      } else {
        const stubBin = join(installDir, "agy");
        writeFileSync(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
        chmodSync(stubBin, 0o755);
        process.env.HOME = directory;
        process.env.PATH = join(directory, "empty-path");
        const detected = (await detectProviders(2_000)).find((item) => item.id === "agy");
        expect(detected).toMatchObject({ id: "agy", bin: stubBin, available: true, detail: "1.5.17" });
      }
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_AGY_BIN;
      else process.env.HOMEAGENT_AGY_BIN = previousBin;
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousLocalAppData;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Antigravity CLI sends prompts over stream-json stdin, maps permissions, and parses usage and progress", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ha-agy-run-")));
    const previous = process.env.HOMEAGENT_AGY_BIN;
    const script = join(directory, "agy-stub.mjs");
    writeFileSync(
      script,
      [
        "import { readFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        "const stdin = Buffer.concat(chunks).toString('utf8').trim();",
        "const parsedInput = JSON.parse(stdin);",
        "const schemaIdx = args.indexOf('--json-schema');",
        "const schemaText = schemaIdx >= 0 ? readFileSync(args[schemaIdx + 1], 'utf8').trim() : null;",
        "const modelIdx = args.indexOf('--model');",
        "const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-medium';",
        "const payload = { args, input: parsedInput, schema: schemaText ? JSON.parse(schemaText) : null };",
        "console.log(JSON.stringify({ event: 'init', conversation_id: '11111111-2222-4333-8444-555555555555', init: { cwd: process.cwd(), model } }));",
        "console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'SECRET_CMD' } } } }));",
        "console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'SECRET_OUTPUT' } } }));",
        "console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '第一段' } }));",
        "console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '说明' } }));",
        "console.log(JSON.stringify({ event: 'result', result: { conversation_id: '11111111-2222-4333-8444-555555555555', status: 'SUCCESS', response: JSON.stringify(payload), duration_seconds: 1.2, num_turns: 1, usage: { input_tokens: 1200, output_tokens: 340, thinking_tokens: 90, cache_read_tokens: 800, total_tokens: 1540 } } }));",
      ].join("\n"),
      "utf8",
    );
    const bin = join(directory, process.platform === "win32" ? "agy.cmd" : "agy");
    writeFileSync(
      bin,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    try {
      process.env.HOMEAGENT_AGY_BIN = bin;
      expect(providerSupportsOrdinaryCompletion("agy")).toBe(true);
      expect(providerSkillReference("agy", "code-review")).toBe("/code-review");
      expect(isProviderLoginExpiredError(new Error("provider agy returned ERROR: authentication required"))).toBe(true);

      const progress: Array<{ kind: string; delta?: string; tool?: { type: string; status: string } }> = [];
      const ordinary = await runProviderDetailed("agy", {
        prompt: "SECRET_PROMPT_BODY",
        model: "gemini-4-neon-high",
        onProgress: (event) => { progress.push(event); },
      }, 5_000);
      const observedOrdinary = JSON.parse(ordinary.text) as {
        args: string[];
        input: { event: string; message: { content: string } };
      };
      expect(observedOrdinary.args).toEqual([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--mode",
        "plan",
        "--sandbox",
        "--model",
        "gemini-4-neon-high",
      ]);
      expect(observedOrdinary.args.join(" ")).not.toContain("SECRET_PROMPT_BODY");
      expect(observedOrdinary.input).toEqual({
        event: "user",
        message: { content: "SECRET_PROMPT_BODY" },
      });
      expect(ordinary.model).toBe("gemini-4-neon-high");
      expect(ordinary.usage).toEqual({
        inputTokens: 1200,
        cachedInputTokens: 800,
        outputTokens: 340,
        reasoningTokens: 90,
        costBasis: "unavailable",
        source: "agy-jsonl",
      });
      expect(JSON.stringify(progress)).not.toContain("SECRET_");
      expect(progress.filter((item) => item.kind === "tool").map((item) => item.tool)).toEqual([
        { type: "command", status: "running" },
        { type: "command", status: "completed" },
      ]);
      expect(progress.filter((item) => item.kind === "assistant_delta").map((item) => item.delta)).toEqual([
        "第一段",
      ]);
      expect(progress.find((item) => item.kind === "assistant_snapshot")?.delta).toBe("第一段说明");

      const writeRun = await runProviderDetailed("agy", {
        prompt: "edit files",
        execution: { permission: "write", workdir: directory, skills: ["code-review"] },
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }, 5_000);
      const observedWrite = JSON.parse(writeRun.text) as {
        args: string[];
        input: { message: { content: string } };
        schema: Record<string, unknown>;
      };
      expect(observedWrite.args).toContain("--mode");
      expect(observedWrite.args).toContain("accept-edits");
      expect(observedWrite.args).toContain("--sandbox");
      expect(observedWrite.args).toContain("--json-schema");
      const schemaPath = observedWrite.args[observedWrite.args.indexOf("--json-schema") + 1]!;
      expect(existsSync(schemaPath)).toBe(false);
      expect(observedWrite.schema).toEqual({
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      });
      expect(observedWrite.input.message.content).toContain("/code-review");

      const fullRun = await runProviderDetailed("agy", {
        prompt: "run full",
        execution: { permission: "full", workdir: directory, skills: [] },
      }, 5_000);
      const observedFull = JSON.parse(fullRun.text) as { args: string[] };
      expect(observedFull.args).toContain("--dangerously-skip-permissions");
      expect(observedFull.args).not.toContain("--sandbox");
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_AGY_BIN;
      else process.env.HOMEAGENT_AGY_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Antigravity CLI surfaces structured ERROR results with reported usage", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-agy-err-"));
    const previous = process.env.HOMEAGENT_AGY_BIN;
    const script = join(directory, "agy-err.mjs");
    writeFileSync(
      script,
      [
        "console.log(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication required', usage: { input_tokens: 15, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 } } }));",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    const bin = join(directory, process.platform === "win32" ? "agy.cmd" : "agy");
    writeFileSync(
      bin,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    try {
      process.env.HOMEAGENT_AGY_BIN = bin;
      let caught: unknown;
      try {
        await runProviderDetailed("agy", { prompt: "hi" }, 5_000);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderRunError);
      const runError = caught as ProviderRunError;
      expect(runError.provider).toBe("agy");
      expect(runError.message).toContain("provider agy returned ERROR: authentication required");
      expect(runError.usage).toEqual({
        inputTokens: 15,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        costBasis: "unavailable",
        source: "agy-jsonl",
      });
    } finally {
      if (previous === undefined) delete process.env.HOMEAGENT_AGY_BIN;
      else process.env.HOMEAGENT_AGY_BIN = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Antigravity CLI progress parser maps tools and omits sensitive details", () => {
    const parse = createAgyProgressParser();
    expect(parse(JSON.stringify({ event: "init", init: { cwd: "/private/path", model: "gemini-4-neon-high" } }), 10)).toEqual([
      { kind: "phase", at: 10, title: "Provider 会话已建立", phase: "provider", visibility: "operator" },
    ]);
    expect(parse(JSON.stringify({
      event: "step_update",
      step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "SECRET_FILE" } } },
    }), 11)).toEqual([
      { kind: "tool", at: 11, title: "工具开始执行", phase: "tool", visibility: "public", tool: { type: "file-read", status: "running" } },
    ]);
    // Duplicate ACTIVE updates for the same step_index do not double-count.
    expect(parse(JSON.stringify({
      event: "step_update",
      step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file" },
    }), 12)).toEqual([]);
    const failed = parse(JSON.stringify({
      event: "step_update",
      step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { error: { type: "denied", message: "SECRET_ERR" } } },
    }), 13);
    expect(failed).toEqual([
      { kind: "tool", at: 13, title: "工具执行失败", phase: "tool", visibility: "public", tool: { type: "file-read", status: "failed" } },
    ]);
    expect(JSON.stringify(failed)).not.toContain("SECRET_");
    expect(parse("not-json")).toEqual([]);
  });

  test("forwards active ambient Codex model_provider routing and env_key while keeping CODEX_HOME and tool shells isolated", async () => {
    const keys = [
      "HOMEAGENT_CODEX_BIN",
      "HOMEAGENT_CODEX_HOME",
      "CODEX_HOME",
      "APIROUTER_API_KEY",
      "UNRELATED_HOST_SECRET",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-api-routing-")));
    const ambientHome = join(root, "ambient-codex");
    const providerHome = join(root, "provider-codex");
    const script = join(root, "capture-codex.js");
    const bin = join(root, process.platform === "win32" ? "codex.cmd" : "codex");
    try {
      mkdirSync(ambientHome, { recursive: true });
      mkdirSync(providerHome, { recursive: true });
      writeFileSync(join(ambientHome, "config.toml"), [
        'model_provider = "apirouter"',
        'notify = ["notify.exe", "turn-ended"]',
        "[model_providers.apirouter]",
        'name = "apirouter"',
        'base_url = "https://api.gameaigc.cn/v1"',
        'wire_api = "responses"',
        'env_key = "APIROUTER_API_KEY"',
        "requires_openai_auth = true",
      ].join("\n"), "utf8");
      writeFileSync(
        script,
        [
          "const payload = {",
          "  args: process.argv.slice(2),",
          "  codexHome: process.env.CODEX_HOME,",
          "  apiRouterKey: process.env.APIROUTER_API_KEY,",
          "  unrelated: process.env.UNRELATED_HOST_SECRET,",
          "};",
          'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } }));',
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        bin,
        process.platform === "win32"
          ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(bin, 0o755);

      process.env.HOMEAGENT_CODEX_BIN = bin;
      process.env.HOMEAGENT_CODEX_HOME = providerHome;
      process.env.CODEX_HOME = ambientHome;
      process.env.APIROUTER_API_KEY = "router-live-sentinel";
      process.env.UNRELATED_HOST_SECRET = "host-secret-sentinel";

      const output = await runProviderDetailed("codex", {
        prompt: "ping",
        model: "gpt-6.2-sol",
      }, 5_000);
      const observed = JSON.parse(output.text) as {
        args: string[];
        codexHome?: string;
        apiRouterKey?: string;
        unrelated?: string;
      };
      const execIndex = observed.args.indexOf("exec");
      expect(execIndex).toBeGreaterThan(0);
      const beforeExec = observed.args.slice(0, execIndex);
      expect(beforeExec).toContain('model_provider="apirouter"');
      expect(beforeExec).toContain(
        'model_providers.apirouter={name="apirouter",base_url="https://api.gameaigc.cn/v1",wire_api="responses",env_key="APIROUTER_API_KEY",requires_openai_auth=true}',
      );
      expect(observed.args.join(" ")).not.toContain("router-live-sentinel");
      expect(observed.args.join(" ")).not.toContain("notify.exe");
      expect(observed.args.slice(execIndex)).toEqual([
        "exec", "--ephemeral", "--strict-config", "--ignore-user-config", "--ignore-rules",
        "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-m", "gpt-6.2-sol", "--", "-",
      ]);
      // Shell tool environment stays locked to CODEX_TOOL_ENVIRONMENT_KEYS without the API key.
      const includeOnly = beforeExec.find((arg) => arg.startsWith("shell_environment_policy.include_only="));
      expect(includeOnly).toBeDefined();
      expect(includeOnly).not.toContain("APIROUTER_API_KEY");
      expect(observed.codexHome).toBe(providerHome);
      expect(observed.apiRouterKey).toBe("router-live-sentinel");
      expect(observed.unrelated).toBeUndefined();
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("detects Codex as available when a custom model_provider has self-contained non-OpenAI auth", async () => {
    const keys = [
      "HOMEAGENT_CODEX_BIN",
      "HOMEAGENT_CODEX_HOME",
      "CODEX_HOME",
      "CUSTOM_CODEX_API_KEY",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-codex-self-contained-auth-")));
    const ambientHome = join(root, "ambient-codex");
    const providerHome = join(root, "provider-codex");
    try {
      mkdirSync(ambientHome, { recursive: true });
      writeFileSync(join(ambientHome, "config.toml"), [
        'model_provider = "custom_api"',
        "[model_providers.custom_api]",
        'name = "custom_api"',
        'base_url = "https://proxy.example/v1"',
        'wire_api = "responses"',
        'env_key = "CUSTOM_CODEX_API_KEY"',
        "requires_openai_auth = false",
      ].join("\n"), "utf8");
      process.env.HOMEAGENT_CODEX_BIN = writeCodexStatusProvider(root, "codex-self-auth", 1);
      process.env.HOMEAGENT_CODEX_HOME = providerHome;
      process.env.CODEX_HOME = ambientHome;
      process.env.CUSTOM_CODEX_API_KEY = "custom-api-key-sentinel";

      const codex = (await detectProviders(5_000)).find((provider) => provider.id === "codex");
      expect(codex).toEqual(expect.objectContaining({
        id: "codex",
        available: true,
      }));
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Claude omits --append-system-prompt when prompt already folds the same system prompt", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ha-claude-system-dedup-"));
    const previousBin = process.env.HOMEAGENT_CLAUDE_BIN;
    try {
      process.env.HOMEAGENT_CLAUDE_BIN = writeArgReportingClaudeProvider(directory, "sess-dedup");
      const folded = await runProviderDetailed("claude", {
        prompt: "你是技术顾问。\n\n请总结发布风险。",
        system: "你是技术顾问。",
      }, 5_000);
      expect(folded.text).not.toContain("--append-system-prompt");

      const direct = await runProviderDetailed("claude", {
        prompt: "请总结发布风险。",
        system: "你是技术顾问。",
      }, 5_000);
      expect(direct.text).toContain("--append-system-prompt");
      expect(direct.text).toContain("你是技术顾问。");
    } finally {
      if (previousBin === undefined) delete process.env.HOMEAGENT_CLAUDE_BIN;
      else process.env.HOMEAGENT_CLAUDE_BIN = previousBin;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
