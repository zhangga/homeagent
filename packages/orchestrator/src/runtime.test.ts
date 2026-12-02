import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderRunError, ProviderPreparationError, codexProgressEventFromLine, type JSONOptions } from "@homeagent/llm";
import {
  AI_OPERATION_TIMEOUT_MS,
  resetConfig,
  saveSettings,
  type SpaceId,
} from "@homeagent/shared";
import {
  KnowledgeEngine,
  FakeLlm,
  SkillCatalog,
  topicNativeSessionCompatibilityKey,
  type AgentInput,
  type LlmClient,
} from "@homeagent/core";
import {
  CliConnector,
  FeishuConnector,
  buildLiveReplyCard,
  type Connector,
  type LiveReplyHandle,
  type LiveReplySnapshot,
  type OutboundReply,
} from "@homeagent/connectors";
import { Orchestrator } from "./runtime.ts";

let dir: string;
let engine: KnowledgeEngine;
let connector: CliConnector;
let orch: Orchestrator;
let fake: FakeLlm;
const cliOnlyRuntimes: Array<{
  engine: KnowledgeEngine;
  connector: CliConnector;
  orchestrator: Orchestrator;
}> = [];

function grantGroupAdministrator(): void {
  (connector as CliConnector & Connector).isChatAdministrator = async () => true;
}

/**
 * One fake serves participation, routing, and synthesis by inspecting each
 * call's schema/prompt.
 */
function makeFake(): FakeLlm {
  const f = new FakeLlm();
  f.onJSON((call: JSONOptions<unknown>) => {
    const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
    if ("participationScore" in props) {
      const prompt = String(call.prompt ?? "");
      return {
        participationScore: /谁负责后端服务/.test(prompt) && !/@Alice/.test(prompt) ? 95 : 10,
        disruptionRisk: /谁负责后端服务/.test(prompt) && !/@Alice/.test(prompt) ? 10 : 80,
        reason: "测试中的群聊参与判断",
      };
    }
    if ("triggerAt" in props) {
      const prompt = String(call.prompt ?? "");
      if (/@agent 7\.22日上午七点半/u.test(prompt)) {
        return {
          resolved: true,
          title: "购买8.5日北京去苏州的火车票",
          triggerAt: "2099-07-22T07:30:00+08:00",
          untilConfirmed: false,
        };
      }
      return { resolved: false, title: "", triggerAt: "", untilConfirmed: false };
    }
    if ("steps" in props) {
      return {
        name: "Rust 异步",
        steps: [
          { title: "Future", objective: "理解 Future" },
          { title: "运行时", objective: "理解运行时" },
        ],
      };
    }
    if ("mastery" in props) {
      return {
        feedback: "## 回应点评\n理解正确\n\n## 需要澄清\n无\n\n## 今日总结\n掌握重点\n\n## 下一步\n继续应用",
        mastery: "ready",
        nextFocus: "进入下一个知识点",
        learningRecord: {
          title: "原则支持稳定决策",
          summary: "原则帮助学习者在不同情境中稳定地做出决策。",
          evidence: "学习者能够用自己的话说明原则的实际作用。",
          implications: [],
        },
      };
    }
    if ("relevant" in props) {
      // route: pick the alice page when the question mentions 后端
      const prompt = String(call.prompt ?? "");
      if (/后端/.test(prompt)) return { slugs: ["entities/alice"], relevant: true };
      return { slugs: [], relevant: false };
    }
    if ("grounded" in props) {
      return {
        answer: "后端由 [[entities/alice|Alice]] 负责。",
        grounded: true,
        usedSlugs: ["entities/alice"],
        gaps: [],
      };
    }
    throw new Error("unexpected schema");
  });
  f.onText((opts) => String(opts.prompt).includes("## 学习者回答")
    ? "## 回应点评\n理解正确\n\n## 今日总结\n掌握重点"
    : "这不在知识库记录中，以下是我的一般性回答：暂无更多信息。");
  return f;
}

function makeCliOnlyRuntime(
  cliEngine: KnowledgeEngine,
  space: SpaceId,
  agentInput?: AgentInput,
  runtimeOptions: { chatAnswerTimeoutMs?: number } = {},
) {
  cliEngine.ensureSpace(space);
  if (space.startsWith("team/")) {
    const chatId = space.slice("team/".length);
    cliEngine.feishuBindings.connect({
      chatId,
      spaceId: space,
      responseMode: "smart",
      participationLevel: "balanced",
      replyInThread: true,
    });
  }
  if (agentInput) {
    const agent = cliEngine.agents.create({
      ...agentInput,
      visibility: agentInput.visibility ?? (space.startsWith("personal/") ? "Personal" : "Team"),
    });
    cliEngine.registry.updateMeta(space, { agentId: agent.id });
  }
  const cliConnector = new CliConnector({
    groupChatId: "oc_team",
    p2pChatId: "oc_dm",
    userId: "ou_me",
  });
  const cliOrch = new Orchestrator({
    engine: cliEngine,
    connector: cliConnector,
    ...runtimeOptions,
  });
  const runtime = { engine: cliEngine, connector: cliConnector, orchestrator: cliOrch };
  cliOnlyRuntimes.push(runtime);
  return runtime;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hb-orch-"));
  process.env.HOMEAGENT_DATA_DIR = dir;
  resetConfig();
  fake = makeFake();
  engine = new KnowledgeEngine({
    dataDir: dir,
    llm: fake,
    skillCatalog: new SkillCatalog({ roots: [] }),
  });
  engine.feishuBindings.connect({
    chatId: "oc_team",
    spaceId: "team/oc_team",
    responseMode: "smart",
    participationLevel: "balanced",
    replyInThread: true,
  });
  connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
  orch = new Orchestrator({ engine, connector, llm: fake });
});

afterEach(async () => {
  for (const runtime of cliOnlyRuntimes.splice(0)) {
    await runtime.orchestrator.stop();
    runtime.engine.close();
  }
  await orch.stop();
  engine.close();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HOMEAGENT_DATA_DIR;
  resetConfig();
});

describe("orchestrator trunk (cli connector, no feishu)", () => {
  test("checks the Raw body for a report named only in a private reply", async () => {
    const space = "personal/ou_me";
    const title = "工作周报｜11 月 16—22 日";
    const body = `${title}\n本周已完成客户端联调，剩余两项等待验收。`;
    const parent = "om_quoted_report";
    let preview: string | undefined = title;
    (connector as Connector).resolveReplyTarget = async () => preview === undefined ? undefined
      : { messageId: parent, messageType: "post", text: preview };
    const candidatesSeen: string[][] = [];
    fake.onJSON(call => {
      const candidates: { key: string; rawId: string; content: string }[] =
        JSON.parse(call.prompt!.split("已入库 Raw 候选（JSON 数据）：\n")[1]!);
      candidatesSeen.push(candidates.map(candidate => candidate.rawId));
      return { matches: candidates.map(candidate => ({ key: candidate.key, quote: candidate.content })) };
    });
    engine.ensureSpace(space);
    engine.workItems.create({ space, title: "整理报告", brief: "核对每期报告" });
    await engine.remember({ space, source: "message", chatId: "oc_dm", messageId: parent, content: title });
    await engine.remember({ space, source: "message", chatId: "oc_dm", content: "工作周报｜11 月 9—15 日\n上一期的发布结论。" });
    await engine.remember({ space, source: "message", chatId: "oc_dm", content: `《${title}》的全文已收录了吗？` });
    engine.ensureSpace("team/oc_team");
    await engine.remember({ space: "team/oc_team", source: "message", chatId: "oc_dm", messageId: parent, content: body });
    let turn = 0;
    const check = async () => {
      const messageId = `om_report_check_${++turn}`;
      await connector.inject({ kind: "message", eventId: messageId, chatType: "p2p", chatId: "oc_dm", senderId: "ou_me",
        messageId, parentMessageId: parent, text: "这个报告记录下来了吗", mentionsBot: false, createdAt: Date.now() });
      return connector.sent.at(-1)!.markdown;
    };
    await orch.start();
    const missing = await check();
    expect(missing).toContain("未找到能核验");
    expect(missing).toContain("未调用（固定回复）");
    const imported = await engine.remember({ space, source: "manual", content: body });
    expect(await check()).toContain(imported);
    preview = body;
    const direct = await engine.remember({ space, source: "message", chatId: "oc_dm", messageId: parent, content: body });
    const confirmed = await check();
    expect(confirmed).toContain("已核对被回复消息的完整正文");
    expect(confirmed).toContain(direct);
    expect(confirmed).toContain("剩余两项等待验收");
    preview = undefined;
    const offline = await check();
    expect(offline).toContain(direct);
    expect(offline).not.toContain("已核对被回复消息的完整正文");
    expect(candidatesSeen).toEqual([[imported], [direct, imported]]);
    expect(engine.workDispatch.summaries(space).every(input => input.operation === "chat")).toBe(true);
  });

  test("a Feishu post link checks the linked document even when the original message only saved its label", async () => {
    const title = "验收周报";
    const url = "https://example.test/docs/acceptance";
    const messageId = "om_acceptance_card";
    const space = "personal/ou_me";
    const feishu = new FeishuConnector({ runCommand: async cmd => JSON.stringify({ data: { items: [
      cmd.some(part => part.endsWith("/" + messageId))
        ? { msg_type: "post", body: { content: JSON.stringify({ zh_cn: { title, content: [[{ tag: "a", href: url, text: "查看全文" }]] } }) } }
        : { parent_id: messageId },
    ] } }) });
    (connector as Connector).resolveReplyTarget = (id, options) => feishu.resolveReplyTarget(id, options);
    const shell = await engine.remember({ space, source: "message", chatId: "oc_dm", messageId, content: `${title}\n查看全文` });
    const check = (id: string) => connector.inject({
      kind: "message", eventId: id, chatType: "p2p", chatId: "oc_dm", senderId: "ou_me",
      messageId: id, parentMessageId: messageId, messageType: "text", text: "这个报告记录下来了吗", mentionsBot: false, createdAt: Date.now(),
    });
    await orch.start();
    await check("om_before_document");
    expect(connector.sent.at(-1)?.markdown).toContain("未找到能核验");
    const passage = "本周完成验收，剩余问题由产品跟进。";
    const document = await engine.remember({ space, source: "doc", content: `# 来源资料：${url}\n\n${passage}` });
    fake.onJSON(call => {
      const candidates: { rawId: string; key: string }[] = JSON.parse(call.prompt!.split("已入库 Raw 候选（JSON 数据）：\n")[1]!);
      expect(candidates.map(raw => raw.rawId)).toEqual([document]);
      return { matches: [{ key: candidates[0]!.key, quote: passage }] };
    });
    await check("om_after_document");
    const reply = connector.sent.at(-1)?.markdown;
    expect(reply).toContain(document);
    expect(reply).toContain(passage);
    expect(reply).not.toContain(shell);
  });

  test("checks a weekly report by title without counting status questions as stored reports", async () => {
    const space = "team/oc_team";
    const title = "工作周报｜11 月 16—22 日";
    const body = `${title}\n本周完成了移动端验收，周五已交付。`;
    const seen: string[][] = [];
    fake.onJSON(call => {
      const candidates: { key: string; rawId: string; content: string }[] =
        JSON.parse(call.prompt!.split("已入库 Raw 候选（JSON 数据）：\n")[1]!);
      seen.push(candidates.map(candidate => candidate.rawId));
      return { matches: candidates.map(candidate => ({ key: candidate.key, quote: candidate.content })) };
    });
    engine.ensureSpace(space);
    engine.workItems.create({ space, title: "整理工作周报", brief: "整理本周工作周报" });
    await orch.start();
    await connector.sendGroup(`@HomeAgent 《${title}》是否已收录？`, true);
    expect(connector.sent.at(-1)?.markdown).toContain("未找到能核验");
    expect(connector.sent.at(-1)?.markdown).not.toContain("知识库还是空的");

    const id = await engine.remember({ space, source: "message", chatId: "oc_team", messageId: "om_weekly_report", content: body });
    await connector.sendGroup(`@HomeAgent 帮我核对一下《${title}》是否已经保存到 HomeAgent。`, true);
    expect(seen).toEqual([[id]]);
    expect(engine.workDispatch.summaries(space).map(input => input.operation)).toEqual(["chat", "chat"]);
    const reply = connector.sent.at(-1)?.markdown;
    expect(reply).toContain(id);
    expect(reply).toContain("查到已收录的原文记录");
    expect(reply).toContain("本周完成了移动端验收");
    expect(reply).not.toContain("入库未完成");
  });

  test("a punctuation-free reply check never saves the question or quoted material, even on redelivery", async () => {
    const space = "personal/ou_me";
    engine.ensureSpace(space);
    const parent = "om_unstored_report";
    const body = "星桥工作周报\n本周完成联调。\n【图片】";
    (connector as Connector).resolveReplyTarget = async () => ({ messageId: parent, messageType: "post", text: body });
    const downloads: string[] = [];
    orch = new Orchestrator({ engine, connector, llm: fake, attachmentDownloader: async messageId => {
      downloads.push(messageId);
      return [];
    } });
    await orch.start();
    const message = { kind: "message" as const, eventId: "evt_check", chatType: "p2p" as const, chatId: "oc_dm",
      senderId: "ou_me", messageId: "om_check", parentMessageId: parent, text: "收录这份资料了没", mentionsBot: false, createdAt: 100 };
    await connector.inject(message);
    await connector.inject({ ...message, eventId: "evt_check_redelivery" });
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("未找到能核验");
    expect(engine.registry.store(space).index().listRaw({})).toEqual([]);
    expect(downloads).toEqual([]);
    const runs = engine.chatRuns.list(space);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.delivery.status).toBe("sent");
    expect(runs[0]?.rawId).toBeUndefined();
    expect(engine.workDispatch.summaries(space)).toHaveLength(1);

    await connector.inject({ ...message, eventId: "evt_save", messageId: "om_save", text: "记录下来" });
    expect(connector.sent.at(-1)?.markdown).toContain("已记下被回复消息的正文");
    expect(engine.registry.store(space).index().findRawsByMessageId(parent, "oc_dm").map(raw => raw.content)).toContain(body);
  });

  test("a recovered legacy save plan for a status question only checks the quoted message", async () => {
    const space = "personal/ou_me";
    engine.ensureSpace(space);
    const msg = { kind: "message" as const, eventId: "evt_legacy_check", chatType: "p2p" as const, chatId: "oc_dm",
      senderId: "ou_me", messageId: "om_legacy_check", parentMessageId: "om_report", text: "收录这份资料了没", mentionsBot: false, createdAt: 100 };
    const input = engine.workDispatch.accept({ connector: "cli", space, message: msg });
    engine.workDispatch.update(input.id, input.revision, { state: "planned", operation: "chat",
      plan: { space, input: msg.text, chatId: msg.chatId, messageId: msg.messageId, author: msg.senderId, trigger: "message",
        executionPlan: engine.agentRunExecutionSnapshot(space).executionPlan, dispatchKey: input.id, launchAdmission: "pending" },
      response: { kind: "remember", text: "好的，我记下了。" } });
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    (connector as Connector).resolveReplyTarget = async () => ({ messageId: "om_report", text: "验收周报\n本周联调完毕。" });
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();
    await connector.inject(msg);
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("未找到能核验");
    expect(engine.registry.store(space).index().listRaw({})).toEqual([]);
    expect(engine.workDispatch.get(input.id)?.state).toBe("settled");
  });

  test("checking a Feishu document link only reads existing Raw and sharing the link still captures it", async () => {
    const space = "personal/ou_me";
    const url = "https://example.feishu.cn/docx/xingqiao?from=share_link";
    const passage = "本周完成两个版本的联调。";
    const fetched: string[] = [];
    (connector as Connector).resolveReplyTarget = async () => ({ messageId: "om_other", messageType: "image", text: "【图片】" });
    const downloads: string[] = [];
    fake.onJSON(call => {
      if (!call.prompt?.includes("已入库 Raw 候选（JSON 数据）：\n")) return { relevant: false, slugs: [] };
      const rows: { key: string; content: string }[] = JSON.parse(call.prompt.split("已入库 Raw 候选（JSON 数据）：\n")[1]!);
      return { matches: rows.filter(row => row.content.includes(passage)).map(row => ({ key: row.key, quote: passage })) };
    });
    orch = new Orchestrator({ engine, connector, llm: fake, docFetcher: async link => {
      fetched.push(link);
      return "# 星桥工作周报\n" + passage;
    }, attachmentDownloader: async messageId => { downloads.push(messageId); return []; } });
    await orch.start();
    const send = (id: string, text: string) => connector.inject({ kind: "message", eventId: id, chatType: "p2p", chatId: "oc_dm",
      senderId: "ou_me", messageId: id, parentMessageId: "om_other", docLinks: [url], text, mentionsBot: false, createdAt: Date.now() });
    await send("om_empty_check", "这个文档收录了吗？\n" + url);
    expect(connector.sent.at(-1)?.markdown).toContain("未找到能核验");
    expect(fetched).toEqual([]);
    expect(downloads).toEqual([]);
    if (engine.registry.has(space)) expect(engine.registry.store(space).index().listRaw({})).toEqual([]);

    await send("om_share", url);
    const index = engine.registry.store(space).index();
    const shared = index.findRawsByMessageId("om_share", "oc_dm");
    expect(shared.some(raw => raw.source === "message")).toBe(true);
    const doc = shared.find(raw => raw.source === "doc")!;
    expect(doc.content).toContain(passage);
    await send("om_second_check", "查一下这个文档是否已收录 " + url);
    expect(connector.sent.at(-1)?.markdown).toContain(doc.id);
    expect(fetched).toEqual([url]);
    expect(index.listRaw({})).toHaveLength(shared.length);
  });

  test.each([
    ["在知识库找一下上周小王说过的发布结论", true],
    ["上周的工作周报是否已收录", false],
  ] as const)("relative retrieval dates use the original message time: %s", async (text, captured) => {
    const originalTime = Date.parse("2026-10-18T12:00:00+08:00");
    let referenceTime: number | undefined;
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      referenceTime = opts?.referenceTime;
      return { answer: "查到已入库原文。", source: "knowledge", citations: [] };
    };
    await orch.start();
    await connector.inject({ kind: "message", eventId: "relative-raw-time", chatType: "group", chatId: "oc_team", senderId: "ou_me",
      text, messageId: "om_relative_raw", mentionsBot: true, createdAt: originalTime });
    expect(referenceTime).toBe(originalTime);
    if (captured) expect(engine.registry.store("team/oc_team").index().findRawsByMessageId("om_relative_raw", "oc_team")[0]?.createdAt).toBe(originalTime);
    else expect(engine.chatRuns.list("team/oc_team")[0]?.rawId).toBeUndefined();
    expect(connector.sent.at(-1)?.markdown).toContain("查到已入库原文");
  });
  test("card callbacks are dispatched once without message capture or model invocation", async () => {
    const actions: string[] = [];
    orch = new Orchestrator({ engine, connector, llm: fake, onCardAction: event => { actions.push(event.operatorId); } });
    await orch.start();
    const event = { kind: "card_action" as const, eventId: "evt_approval_callback", chatId: "oc_team",
      messageId: "om_approval", operatorId: "ou_owner", actionTag: "button", createdAt: Date.now(),
      actionValue: { action: "homeagent.task-approval", runId: "run_test", requestedAt: 100, decision: "approve" } };
    await orch.enqueue(event);
    await orch.enqueue(event);
    expect(actions).toEqual(["ou_owner"]);
    expect(fake.calls).toHaveLength(0);
    expect(engine.chatRuns.list()).toHaveLength(0);
    expect(engine.registry.has("team/oc_team")).toBe(false);
  });
  test.each(["p2p", "group"] as const)("hi fixed replies show model metadata without invoking a Provider: %s", async (chatType) => {
    const space: SpaceId = chatType === "p2p" ? "personal/ou_me" : "team/oc_team";
    engine.ensureSpace(space);
    const agent = engine.agents.create({ name: "问候标注助手", provider: "codex", model: "gpt-6-astra",
      reasoningEffort: "xhigh", visibility: chatType === "p2p" ? "Personal" : "Team" });
    engine.updateSpaceMeta(space, { agentId: agent.id });
    await orch.start();
    if (chatType === "p2p") await connector.sendP2P("hi");
    else await connector.sendGroup("@HomeAgent hi", true);
    expect(connector.sent).toHaveLength(1);
    const reply = connector.sent[0]!.markdown;
    expect(reply).toContain("本次模型：未调用（固定回复）");
    expect(reply).toContain("Agent 配置：Codex · `gpt-6-astra`（本次运行配置）");
    expect(reply).toContain("推理等级：`xhigh`（本次运行配置，未调用）");
    expect(reply).toContain("👋 我在。有需要随时问我，或把要记住的事告诉我。");
    expect(fake.calls).toHaveLength(0);
    const run = engine.chatRuns.list(space)[0]!;
    expect(run.output).toBe(reply);
    expect(engine.runEvents.list(run.id).find(event => event.kind === "run.succeeded")?.delta).toBe(reply);
  });

  test("fixed reply metadata survives a delivery failure, Agent changes, and restart", async () => {
    engine.ensureSpace("personal/ou_me");
    const agent = engine.agents.create({ name: "固定回复快照", provider: "codex", model: "gpt-6-astra",
      reasoningEffort: "xhigh", visibility: "Personal" });
    engine.updateSpaceMeta("personal/ou_me", { agentId: agent.id });
    connector.reply = async () => { throw new Error("delivery unavailable"); };
    await orch.start();
    await expect(connector.sendP2P("hi")).rejects.toThrow("delivery unavailable");
    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(run.output).toContain("本次模型：未调用（固定回复）");
    expect(run.output).toContain("推理等级：`xhigh`（本次运行配置，未调用）");
    engine.agents.update(agent.id, { model: "gpt-5.6-sol", reasoningEffort: "low" });
    await orch.stop();
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();
    await orch.retryChatRun(run.id);
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]?.markdown).toBe(run.output);
    expect(connector.sent[0]?.markdown.split("本次模型：")).toHaveLength(2);
    expect(connector.sent[0]?.markdown.split("推理等级：")).toHaveLength(2);
    expect(fake.calls).toHaveLength(0);
  });

  test.each(["p2p", "group"] as const)("unrelated conversations omit catalog warnings while explicitly requested Skills retain them: %s", async (chatType) => {
    engine.askWithExecutionPlan = async () => ({
      answer: "测试回复。", source: "general", context: "agent-workdir", citations: [],
      skillWarnings: [{ name: "baoyu-post-to-wechat", code: "invalid_skill", message: "Skill 包体积超过加载上限，已跳过" }],
    });
    await orch.start();
    const send = (text: string) => chatType === "p2p"
      ? connector.sendP2P(text) : connector.sendGroup(`@HomeAgent ${text}`, true);
    await send("测试会话");
    await send("现在使用的模型是什么");
    expect(connector.sent).toHaveLength(2);
    for (const sent of connector.sent) expect(sent.markdown).not.toContain("Skill 提示");
    await send("请使用 baoyu-post-to-wechat 发布文章");
    expect(connector.sent[2]?.markdown).toContain("baoyu-post-to-wechat：Skill 包体积超过加载上限");
    const run = engine.chatRuns.list(chatType === "p2p" ? "personal/ou_me" : "team/oc_team")
      .find(item => item.input.includes("发布文章"))!;
    expect(run.output).toBe(connector.sent[2]?.markdown);
  });

  test.each([
    { provider: "claude" as const, model: "sonnet", reasoningEffort: undefined,
      reportedModel: "claude-sonnet-4-6", nextModel: "opus", nextEffort: undefined,
      caption: "> 本次模型：Claude Code · `claude-sonnet-4-6`（Provider 返回）" },
    { provider: "codex" as const, model: "gpt-5.6-sol", reasoningEffort: "high",
      reportedModel: "gpt-6.1-sol", nextModel: "gpt-6-astra", nextEffort: "ultra",
      caption: "> 本次模型：Codex · `gpt-6.1-sol`（Provider 返回）\n> 推理等级：`high`（本次运行配置）" },
  ])("session metadata survives delivery failure, configuration changes, and restart: $provider", async (sample) => {
    engine.ensureSpace("personal/ou_me");
    const agent = engine.agents.create({ name: "模型来源助手", provider: sample.provider,
      model: sample.model, reasoningEffort: sample.reasoningEffort, visibility: "Personal" });
    engine.updateSpaceMeta("personal/ou_me", { agentId: agent.id });
    let answers = 0;
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      answers++;
      await opts?.onProgress?.({ kind: "phase", at: 100, phase: "provider", title: "会话模型已确认", model: sample.reportedModel });
      return { answer: "这次使用了 Provider 返回的型号。", source: "general", context: "agent-workdir", citations: [] };
    };
    connector.reply = async () => { throw new Error("delivery unavailable"); };
    await orch.start();
    await expect(connector.sendP2P("请回答并显示模型")).rejects.toThrow("delivery unavailable");
    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(run.output).toBe(`${sample.caption}\n\n这次使用了 Provider 返回的型号。`);
    expect(run.model).toBe(sample.model);
    expect(run.reasoningEffort).toBe(sample.reasoningEffort);
    engine.agents.update(agent.id, { model: sample.nextModel, reasoningEffort: sample.nextEffort });
    await orch.stop();
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();
    await orch.retryChatRun(run.id);
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]?.markdown).toBe(run.output);
    expect(connector.sent[0]?.markdown.split("本次模型：")).toHaveLength(2);
    if (sample.reasoningEffort) expect(connector.sent[0]?.markdown.split("推理等级：")).toHaveLength(2);
    expect(engine.chatRuns.get(run.id)?.delivery.status).toBe("sent");
    expect(answers).toBe(1);
  });

  test.each(["p2p", "group"] as const)("completed Codex replies display inherited model and reasoning from the current Run: %s", async (chatType) => {
    const previousHome = process.env.CODEX_HOME;
    const consoleHome = join(dir, "console-codex");
    mkdirSync(consoleHome);
    const localConfig = join(consoleHome, "config.toml");
    writeFileSync(localConfig, 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"');
    process.env.CODEX_HOME = consoleHome;
    try {
      const space: SpaceId = chatType === "p2p" ? "personal/ou_me" : "team/oc_team";
      engine.ensureSpace(space);
      const agent = engine.agents.create({ name: "继承标注助手", provider: "codex", permission: "read-only",
        visibility: chatType === "p2p" ? "Personal" : "Team" });
      engine.updateSpaceMeta(space, { agentId: agent.id });
      engine.askWithExecutionPlan = async (_spaces, _question, plan, _evidence, opts) => {
        expect(plan.model).toBe("gpt-6.1-sol");
        expect(plan.reasoningEffort).toBe("xhigh");
        writeFileSync(localConfig, 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"');
        return { answer: "本次会话已完成。", source: "general", context: "agent-workdir", citations: [],
          ...(opts?.nativeSession ? { nativeSessionId: "00000000-0000-4000-8000-000000000101" } : {}) };
      };
      await orch.start();
      if (chatType === "p2p") await connector.sendP2P("请回答并展示本次模型和推理等级");
      else await connector.sendGroup("@HomeAgent 请回答并展示本次模型和推理等级", true);
      expect(connector.sent).toHaveLength(1);
      const run = engine.chatRuns.list(space)[0]!;
      expect(connector.sent[0]?.markdown).toBe("> 本次模型：Codex · `gpt-6.1-sol`（本次运行配置）\n> 推理等级：`xhigh`（本次运行配置）\n\n本次会话已完成。");
      expect(run.output).toBe(connector.sent[0]?.markdown);
      expect(engine.agentRunExecutionSnapshot(space)).toEqual(expect.objectContaining({ model: "gpt-6-astra", reasoningEffort: "low" }));
    } finally {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
    }
  });
  test("projects one Chat Run onto a progress card and still sends the final reply", async () => {
    const created: LiveReplySnapshot[] = [];
    const liveTargets: OutboundReply[] = [];
    const updated: LiveReplySnapshot[] = [];
    const finalized: LiveReplySnapshot[] = [];
    const liveConnector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" }) as CliConnector & Connector;
    liveConnector.createLiveReply = async (out: OutboundReply, snapshot: LiveReplySnapshot) => {
      liveTargets.push(out);
      created.push(snapshot);
      return { messageId: "om_live_runtime", revision: snapshot.seq };
    };
    liveConnector.updateLiveReply = async (handle: LiveReplyHandle, snapshot: LiveReplySnapshot) => {
      updated.push(snapshot);
      return { messageId: handle.messageId, revision: snapshot.seq };
    };
    liveConnector.finalizeLiveReply = async (_handle: LiveReplyHandle, snapshot: LiveReplySnapshot) => {
      finalized.push(snapshot);
    };
    const originalAsk = engine.askWithExecutionPlan.bind(engine);
    engine.askWithExecutionPlan = async (spaces, question, plan, evidence, opts, agentId) => {
      await opts?.onProgress?.({ kind: "assistant_snapshot", at: 100, title: "进度说明", visibility: "public", delta: "先检查构建，再更新环境。" });
      await opts?.onProgress?.({ kind: "tool", at: 101, title: "工具开始执行", tool: { type: "command", status: "running" } });
      await opts?.onProgress?.({ kind: "tool", at: 102, title: "工具执行完成", tool: { type: "command", status: "completed" } });
      await opts?.onProgress?.({ kind: "assistant_snapshot", at: 103, title: "进度说明", visibility: "public", delta: "构建成功，正在更新。" });
      return originalAsk(spaces, question, plan, evidence, opts, agentId);
    };
    orch = new Orchestrator({ engine, connector: liveConnector, llm: fake });
    await orch.start();
    await liveConnector.sendP2P("请回答一个问题");

    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(created).toHaveLength(1);
    expect(created[0]?.state).toBe("queued");
    expect(updated.length).toBeGreaterThan(0);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]?.state).toBe("succeeded");
    expect(finalized[0]?.answerPreview).toContain("CLI 默认（未返回具体型号）");
    expect(finalized[0]?.commentary).toEqual(["先检查构建，再更新环境。", "构建成功，正在更新。"]);
    expect(finalized[0]?.toolCallCount).toBe(1);
    expect(liveConnector.sent).toHaveLength(1);
    expect(run.delivery.status).toBe("sent");
    expect(liveTargets[0]?.idempotencyKey).toBe(run.id);
    expect(run.delivery.liveReply?.messageId).toBe("om_live_runtime");
    expect(engine.runEvents.list(run.id).some((event) => event.kind === "delivery.updated")).toBeTrue();
  });
  test("falls back to the original markdown reply when live card finalization fails", async () => {
    const liveConnector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" }) as CliConnector & Connector;
    liveConnector.createLiveReply = async (_out: OutboundReply, snapshot: LiveReplySnapshot) => ({
      messageId: "om_live_failed", revision: snapshot.seq,
    });
    liveConnector.updateLiveReply = async (handle: LiveReplyHandle, snapshot: LiveReplySnapshot) => ({
      messageId: handle.messageId, revision: snapshot.seq,
    });
    liveConnector.finalizeLiveReply = async () => { throw new Error("patch unavailable"); };
    orch = new Orchestrator({ engine, connector: liveConnector, llm: fake });
    await orch.start();
    await liveConnector.sendP2P("请给出一个简短回答");

    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(liveConnector.sent).toHaveLength(1);
    expect(run.delivery.status).toBe("sent");
    expect(run.delivery.liveReply).toBeUndefined();
    expect(engine.runEvents.list(run.id).some((event) => event.kind === "delivery.updated")).toBeTrue();
  });

  test("survives a transient live card update failure and still finalizes the card", async () => {
    let updateAttempts = 0;
    let finalizeAttempts = 0;
    const finalized: LiveReplySnapshot[] = [];
    const liveConnector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" }) as CliConnector & Connector;
    liveConnector.createLiveReply = async (_out: OutboundReply, snapshot: LiveReplySnapshot) => ({
      messageId: "om_live_flaky", revision: snapshot.seq,
    });
    liveConnector.updateLiveReply = async (handle: LiveReplyHandle, snapshot: LiveReplySnapshot) => {
      updateAttempts += 1;
      if (updateAttempts === 1) throw new Error("429 rate limited");
      return { messageId: handle.messageId, revision: snapshot.seq };
    };
    liveConnector.finalizeLiveReply = async (_handle: LiveReplyHandle, snapshot: LiveReplySnapshot) => {
      finalizeAttempts += 1;
      if (finalizeAttempts === 1) throw new Error("transient network error");
      finalized.push(snapshot);
    };
    const originalAsk = engine.askWithExecutionPlan.bind(engine);
    engine.askWithExecutionPlan = async (spaces, question, plan, evidence, opts, agentId) => {
      await opts?.onProgress?.({ kind: "assistant_snapshot", at: 100, title: "进度说明", visibility: "public", delta: "正在读取资料。" });
      return originalAsk(spaces, question, plan, evidence, opts, agentId);
    };
    orch = new Orchestrator({ engine, connector: liveConnector, llm: fake });
    await orch.start();
    await liveConnector.sendP2P("测试瞬时限流恢复");

    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(updateAttempts).toBeGreaterThanOrEqual(1);
    expect(finalizeAttempts).toBe(2);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]?.state).toBe("succeeded");
    expect(run.delivery.liveReply?.messageId).toBe("om_live_flaky");
    expect(run.delivery.status).toBe("sent");
  });

  test("ordinary unmentioned group chat with 提醒/完成/计划 is captured without unsolicited admin denial", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => false;
    await orch.start();

    await connector.sendGroup("提醒一下大家三点开会", false);
    await connector.sendGroup("完成开发了，准备提测", false);
    await connector.sendGroup("今天按计划发布新版本", false);

    expect(connector.sent).toHaveLength(0);
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(3);
  });

  test("short affirmative reply in a quoted thread reaches the answering model instead of chitchat greeting", async () => {
    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "evt_reply_ok",
      chatType: "p2p",
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "好的",
      messageId: "om_reply_ok",
      parentMessageId: "om_prev_question",
      mentionsBot: true,
      createdAt: Date.now(),
    });
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).not.toContain("👋 我在");
    expect(fake.calls.length).toBeGreaterThan(0);
  });
  test("a no-tool model question retains Provider summaries and sends the answer only outside the process card", async () => {
    const finalized: LiveReplySnapshot[] = [];
    const liveConnector = connector as CliConnector & Connector;
    liveConnector.createLiveReply = async (_out, snapshot) => ({ messageId: "om_summary", revision: snapshot.seq });
    liveConnector.updateLiveReply = async (handle, snapshot) => ({ ...handle, revision: snapshot.seq });
    liveConnector.finalizeLiveReply = async (_handle, snapshot) => { finalized.push(snapshot); };
    fake.onText(options => {
      for (const item of [
        { type: "reasoning", text: "需要依据会话返回的信息说明型号，无法确认时明确说明。" },
        { type: "agent_message", text: "当前会话未返回具体型号。" },
      ]) {
        const progress = codexProgressEventFromLine(JSON.stringify({ type: "item.completed", item }));
        if (progress) void options.onProgress?.(progress);
      }
      return "当前会话未返回具体型号。";
    });
    await orch.start();
    await liveConnector.sendP2P("现在使用的模型是什么");
    const run = engine.chatRuns.list("personal/ou_me")[0]!;
    expect(finalized).toHaveLength(1);
    expect(finalized[0]?.toolCallCount).toBe(0);
    expect(finalized[0]?.commentary).toEqual(["需要依据会话返回的信息说明型号，无法确认时明确说明。"]);
    const card = JSON.stringify(buildLiveReplyCard(finalized[0]!));
    expect(card).toContain('"expanded":true');
    expect(card).toContain("需要依据会话返回的信息说明型号");
    expect(card).not.toContain("当前会话未返回具体型号。");
    expect(liveConnector.sent).toHaveLength(1);
    expect(liveConnector.sent[0]?.markdown).toBe(run.output);
    expect(liveConnector.sent[0]?.markdown).toContain("本次模型：");
    expect(liveConnector.sent[0]?.markdown).toContain("当前会话未返回具体型号。");
    expect(run.delivery.status).toBe("sent");
    await orch.stop();
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    expect(engine.runEvents.list(run.id).find(event => event.title === "思考摘要")?.delta)
      .toBe("需要依据会话返回的信息说明型号，无法确认时明确说明。");
  });
  test("structured answer progress reaches the live card as execution results while final JSON stays private", async () => {
    const finalized: LiveReplySnapshot[] = [];
    const cliEngine = new KnowledgeEngine({ dataDir: dir, skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_provider, input) => {
        const schema = JSON.stringify(input.outputSchema ?? {});
        if (schema.includes("relevant")) {
          await input.onProgress?.({ kind: "phase", at: 100, title: "Provider 执行完成", phase: "provider" });
          return JSON.stringify({ relevant: true, slugs: ["entities/alice"] });
        }
        if (schema.includes("grounded")) {
          expect(input.prompt).toContain("每完成一个有意义的执行阶段");
          for (const item of [
            { type: "agent_message", text: "执行进展：先核对负责人及相关记录。" },
            { type: "command_execution", command: "lark-cli im +chat-messages-list --chat-id oc_fixture --as user --json",
              exit_code: 0, status: "completed", aggregated_output: JSON.stringify({ ok: true,
                data: { messages: Array.from({ length: 28 }, () => ({ text: "PRIVATE_SOURCE_BODY" })), has_more: false } }) },
            { type: "agent_message", text: "执行进展：已核对 28 条记录，负责人为 Alice。" },
            { type: "agent_message", text: '{"answer":"PRIVATE_STRUCTURED_PROGRESS"}' },
          ]) {
            const progress = codexProgressEventFromLine(JSON.stringify({ type: "item.completed", item }));
            if (progress) await input.onProgress?.(progress);
          }
          return JSON.stringify({ answer: "后端由 [[entities/alice|Alice]] 负责。", grounded: true, usedSlugs: ["entities/alice"], gaps: [] });
        }
        return "ok";
      } });
    const runtime = makeCliOnlyRuntime(cliEngine, "personal/ou_me", { provider: "codex", permission: "read", workdir: dir });
    await cliEngine.upsertPage("personal/ou_me", { slug: "entities/alice", type: "entity", title: "Alice", summary: "后端负责人",
      aliases: [], tags: [], sources: [], links: [], content: "Alice 负责后端服务。", updatedAt: Date.now(), contentHash: "fixture" });
    const live = runtime.connector as CliConnector & Connector;
    live.createLiveReply = async (_out, snapshot) => ({ messageId: "om_result_progress", revision: snapshot.seq });
    live.updateLiveReply = async (handle, snapshot) => ({ ...handle, revision: snapshot.seq });
    live.finalizeLiveReply = async (_handle, snapshot) => { finalized.push(snapshot); };
    await runtime.orchestrator.start();
    await live.sendP2P("后端负责人是谁，请核对相关记录？");
    expect(finalized).toHaveLength(1);
    const card = JSON.stringify(buildLiveReplyCard(finalized[0]!));
    expect(card).toContain("已核对 28 条记录，负责人为 Alice。");
    expect(card).toContain("群消息查询返回 28 条结果");
    expect(card).not.toContain("执行进展：");
    expect(card).not.toContain("Provider 执行完成");
    expect(card).not.toContain("PRIVATE_");
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]?.markdown).toContain("Alice");
  });

  test("static greetings and remember commands skip live reply cards for fast single-message delivery", async () => {
    let createLiveCount = 0;
    const live = connector as CliConnector & Connector;
    live.createLiveReply = async (_out, snapshot) => {
      createLiveCount += 1;
      return { messageId: `om_live_${createLiveCount}`, revision: snapshot.seq };
    };
    live.updateLiveReply = async (handle, snapshot) => ({ ...handle, revision: snapshot.seq });
    live.finalizeLiveReply = async () => {};
    await orch.start();

    await connector.sendP2P("hi");
    await connector.sendP2P("记住：周五上午十点发版。");
    expect(createLiveCount).toBe(0);
    expect(connector.sent).toHaveLength(2);
    expect(connector.sent[0]?.markdown).toContain("我在");
    expect(connector.sent[1]?.markdown).toContain("记下");
  });
  test("a new Chat Run is attached to the current work item", async () => {
    const workItem = engine.workItems.create({
      space: "team/oc_team",
      title: "跟进群聊结论",
    });
    await orch.start();

    await connector.sendGroup("hello", true);

    const run = engine.chatRuns.list("team/oc_team")[0]!;
    expect(run.workItemId).toBe(workItem.id);
    expect(engine.workItems.get(workItem.id)?.chatRunIds).toContain(run.id);
  });

  test("an unbound group event has no capture, model, or reply side effects", async () => {
    engine.feishuBindings.disconnect("team/oc_team");
    let downloads = 0;
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => {
        downloads += 1;
        return [];
      },
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "unbound-file",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "@agent remember this file",
      messageId: "om_unbound",
      messageType: "file",
      mentionsBot: true,
      createdAt: Date.now(),
    });

    expect(engine.registry.has("team/oc_team")).toBeFalse();
    expect(connector.sent).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(downloads).toBe(0);
  });

  test("a binding for a replaced Bot cannot be consumed by the running Bot", async () => {
    engine.feishuBindings.connect({
      chatId: "oc_team",
      spaceId: "team/oc_team",
      boundAppId: "cli_new",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      activeFeishuAppId: "cli_old",
    });
    await orch.start();

    await connector.sendGroup("@agent do not consume this", true);

    expect(engine.registry.has("team/oc_team")).toBeFalse();
    expect(connector.sent).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  test("health reports answer, proactive participation, and queue metrics without content", async () => {
    await engine.upsertPage(
      "team/oc_team",
      {
        slug: "entities/alice",
        type: "entity",
        title: "Alice",
        summary: "Alice 负责后端服务",
        aliases: [],
        tags: [],
        sources: [],
        links: [],
        content: "Alice 负责后端服务。",
        updatedAt: Date.now(),
        contentHash: "health",
      },
    );
    const originalAsk = engine.askWithExecutionPlan.bind(engine);
    engine.askWithExecutionPlan = async (spaces, question, plan, evidence, opts) => {
      await Bun.sleep(5);
      return originalAsk(spaces, question, plan, evidence, opts);
    };
    await orch.start();
    await connector.sendGroup("@agent 谁负责后端服务？", true);
    await connector.sendGroup("Alice 今天更新了后端服务。", false);

    const health = orch.health();
    expect(health.answers).toEqual(expect.objectContaining({
      total: 1,
      succeeded: 1,
      failed: 0,
      recent: expect.objectContaining({ sampleSize: 1, failureRate: 0 }),
    }));
    expect(health.answers.averageLatencyMs).toBeGreaterThanOrEqual(5);
    expect(health.answers.maxLatencyMs).toBeGreaterThanOrEqual(5);
    expect(health.proactiveParticipation).toEqual(expect.objectContaining({
      evaluated: 1,
      skipped: 1,
      model: 1,
    }));
    expect(health.queue).toEqual(expect.objectContaining({
      key: "main",
      pending: 0,
      completed: 2,
    }));
    expect(health.runs).toEqual(expect.objectContaining({
      queued: 0,
      running: 0,
      completed: 1,
      limited: 0,
    }));
    expect(JSON.stringify(health)).not.toContain("Alice 今天更新了后端服务");
    expect(JSON.stringify(health)).not.toContain("oc_team");
  });

  test("health counts an answer provider failure", async () => {
    const failing = new FakeLlm();
    failing.onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["entities/alice"], relevant: true };
      throw new Error("provider failed");
    });
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: failing, skillCatalog: new SkillCatalog({ roots: [] }) });
    await engine.upsertPage("team/oc_team", {
      slug: "entities/alice",
      type: "entity",
      title: "Alice",
      summary: "Alice 负责后端服务",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "Alice 负责后端服务。",
      updatedAt: Date.now(),
      contentHash: "health-failure",
    });
    const failureAgent = engine.agents.create({
      name: "Failure diagnostics Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: failureAgent.id });
    orch = new Orchestrator({ engine, connector, llm: failing });
    await orch.start();
    await connector.sendGroup("@agent 谁负责后端服务？", true);

    expect(orch.health().answers).toEqual(expect.objectContaining({
      total: 1,
      succeeded: 0,
      failed: 1,
      recent: expect.objectContaining({ sampleSize: 1, failureRate: 1 }),
    }));
    expect(engine.chatRuns.listByAgent(failureAgent.id, 10)).toEqual([
      expect.objectContaining({
        status: "failed",
        error: {
          kind: "unknown",
          message: "provider failed",
        },
        delivery: expect.objectContaining({
          status: "sent",
          attempts: 1,
        }),
      }),
    ]);
  });

  test("a failed Chat and its new provider retry use different delivery identities", async () => {
    let providerFails = true;
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    engine.askWithExecutionPlan = async () => {
      if (providerFails) throw new Error("provider failed before retry");
      return { answer: "retry succeeded", source: "general", citations: [] };
    };
    const agent = engine.agents.create({
      name: "Delivery identity Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    await orch.start();

    await connector.sendGroup("@agent 解释量子纠缠", true);
    const failed = engine.chatRuns.listByAgent(agent.id, 10)[0]!;
    providerFails = false;
    const retried = await orch.retryChatRun(failed.id);

    expect(failed.status).toBe("failed");
    expect(retried).toEqual(expect.objectContaining({
      retryOf: failed.id,
      status: "succeeded",
    }));
    expect(connector.sent.map((reply) => reply.idempotencyKey)).toEqual([
      `${failed.id}:final`,
      `${retried.id}:final`,
    ]);
    expect(engine.runEvents.list(failed.id).some((event) => event.kind === "run.failed")).toBeTrue();
    expect(engine.runEvents.list(retried.id).some((event) => event.kind === "run.succeeded")).toBeTrue();
  });

  test("a provider failure links its quality trace and usage to the durable Chat Run", async () => {
    const failing = new FakeLlm();
    const providerFailure = () => {
      throw new ProviderRunError("claude", "provider claude exited 1", {
        inputTokens: 60,
        outputTokens: 7,
        costUsd: 0.006,
        costBasis: "reported",
        source: "claude-json",
      });
    };
    failing.onJSON(providerFailure);
    failing.onText(providerFailure);
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: failing, skillCatalog: new SkillCatalog({ roots: [] }) });
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Failure usage Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    orch = new Orchestrator({ engine, connector, llm: failing });
    await orch.start();

    await connector.sendGroup("@agent diagnose the provider failure", true);

    const run = engine.chatRuns.listByAgent(agent.id, 10)[0]!;
    expect(run).toEqual(expect.objectContaining({
      status: "failed",
      traceId: expect.any(String),
      usage: {
        calls: 1,
        knownTokenCalls: 1,
        unknownTokenCalls: 0,
        knownCostCalls: 1,
        unknownCostCalls: 0,
        inputTokens: 60,
        outputTokens: 7,
        costUsd: 0.006,
        costBasis: "reported",
        sources: ["claude-json"],
      },
    }));
    expect(engine.answerTrace(run.traceId!)).toEqual(expect.objectContaining({
      outcome: "failed",
      usage: run.usage,
    }));
  });

  test("bot-added events do not reopen a locally disconnected group", async () => {
    engine.feishuBindings.disconnect("team/oc_team");
    await orch.start();
    await connector.sendBotAdded();
    expect(connector.notices).toEqual([]);
    expect(engine.registry.has("team/oc_team")).toBe(false);
    expect(engine.feishuBindings.activeByChatId("oc_team")).toBeUndefined();
  });

  test("a new group stays pending until an administrator confirms in-group", async () => {
    const capableConnector = connector as CliConnector & Connector;
    capableConnector.getBotChat = async (chatId) => ({
      chatId,
      name: "Product",
    });
    capableConnector.checkChatAdministrator = async (_chatId, userId) =>
      userId === "ou_admin";
    await orch.start();

    await connector.inject({
      kind: "bot_added",
      eventId: "added-new-group",
      chatId: "oc_product",
      createdAt: Date.now(),
    });
    await connector.inject({
      kind: "message",
      eventId: "pending-ordinary-message",
      chatType: "group",
      chatId: "oc_product",
      senderId: "ou_member",
      text: "do not capture this",
      messageId: "om_pending",
      mentionsBot: false,
      createdAt: Date.now(),
    });

    expect(engine.feishuBindings.getByChatId("oc_product")?.state)
      .toBe("pending_confirmation");
    expect(engine.registry.has("team/oc_product")).toBeFalse();
    expect(connector.notices).toHaveLength(1);
    expect(connector.notices[0]?.markdown).toContain("@HomeAgent 启用群聊");
    expect(connector.notices[0]?.markdown).toContain(
      "请群主或管理员在群内发送“@HomeAgent 启用群聊”。",
    );

    await connector.inject({
      kind: "message",
      eventId: "activate-new-group",
      chatType: "group",
      chatId: "oc_product",
      senderId: "ou_admin",
      text: "@HomeAgent 启用群聊",
      messageId: "om_activate",
      mentionsBot: true,
      createdAt: Date.now(),
    });

    expect(engine.feishuBindings.getByChatId("oc_product")).toMatchObject({
      state: "active",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    expect(engine.registry.get("team/oc_product")).toMatchObject({
      chatId: "oc_product",
      name: "Product",
    });
    expect(connector.sent.at(-1)?.markdown).toContain("本群已启用");
  });

  test("unaddressed group message is captured but gets no reply (Q2)", async () => {
    await orch.start();
    await connector.sendGroup("Alice 负责后端服务，主导架构。", false);
    expect(connector.sent.length).toBe(0); // no reply
    // captured into team space
    const pending = engine.registry.store("team/oc_team").index().countRaw(true);
    expect(pending).toBe(1);
    expect(fake.calls.some((call) =>
      call.kind === "json"
      && String(call.opts.prompt).includes("群消息是否值得机器人主动回答")
    )).toBe(true);
  });

  test("mentions-only captures delivered group messages without classification", async () => {
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "mentions_only",
      participationLevel: undefined,
      replyInThread: true,
    });
    await orch.start();

    await connector.sendGroup("ordinary unmentioned update", false);

    expect(engine.registry.store("team/oc_team").index().countRaw(true)).toBe(1);
    expect(connector.sent).toEqual([]);
    expect(fake.calls.some((call) =>
      call.kind === "json"
      && String(call.opts.prompt).includes("群消息是否值得机器人主动回答")
    )).toBeFalse();
  });

  test("all-messages replies to eligible unmentioned messages without classification", async () => {
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "all_messages",
      participationLevel: undefined,
      replyInThread: true,
    });
    await orch.start();

    await connector.sendGroup("hello", false);

    expect(connector.sent).toHaveLength(1);
    expect(engine.registry.store("team/oc_team").index().countRaw(true)).toBe(1);
    expect(fake.calls.some((call) =>
      call.kind === "json"
      && String(call.opts.prompt).includes("群消息是否值得机器人主动回答")
    )).toBeFalse();
  });

  test("an addressed Chat is durably attributed to the Agent that handled it", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Group Chat Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    await orch.start();

    await connector.sendGroup("@agent what is the release process?", true);

    const chats = engine.listAgentChatRecords(agent.id, 10);
    expect(chats).toEqual([
      expect.objectContaining({
        agentId: agent.id,
        space: "team/oc_team",
        content: "@agent what is the release process?",
      }),
    ]);
    const detail = await engine.getRawGovernanceDetail("team/oc_team", chats[0]!.id);
    expect(detail?.raw).toMatchObject({
      agentResponse: connector.sent[0]!.markdown,
      agentRespondedAt: expect.any(Number),
    });
    expect(engine.chatRuns.listByAgent(agent.id, 10)).toEqual([
      expect.objectContaining({
        rawId: chats[0]!.id,
        agentId: agent.id,
        provider: "claude",
        status: "succeeded",
        output: connector.sent[0]!.markdown,
        usage: {
          calls: 1,
          knownTokenCalls: 0,
          unknownTokenCalls: 1,
          knownCostCalls: 0,
          unknownCostCalls: 1,
          costBasis: "unavailable",
          sources: [],
        },
        delivery: expect.objectContaining({
          status: "sent",
          attempts: 1,
          sentAt: expect.any(Number),
        }),
      }),
    ]);
    expect(engine.listAgentActivityRuns(agent.id, 10)).toEqual([
      expect.objectContaining({
        kind: "chat",
        legacy: false,
        run: expect.objectContaining({ status: "succeeded" }),
        record: expect.objectContaining({ id: chats[0]!.id }),
      }),
    ]);
  });

  test("a failed outbound delivery is not recorded as an Agent response", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Delivery-aware Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const deliver = connector.reply.bind(connector);
    let failedDeliveryIdentity: string | undefined;
    connector.reply = async (out) => {
      failedDeliveryIdentity = out.idempotencyKey;
      throw new Error("Feishu delivery failed");
    };
    await orch.start();

    await expect(connector.sendGroup("@agent hello", true))
      .rejects.toThrow("Feishu delivery failed");

    const chats = engine.listAgentChatRecords(agent.id, 10);
    expect(chats).toHaveLength(1);
    const detail = await engine.getRawGovernanceDetail("team/oc_team", chats[0]!.id);
    expect(detail?.raw.agentResponse).toBeUndefined();
    expect(detail?.raw.agentRespondedAt).toBeUndefined();
    expect(engine.chatRuns.listByAgent(agent.id, 10)).toEqual([
      expect.objectContaining({
        rawId: chats[0]!.id,
        status: "succeeded",
        delivery: expect.objectContaining({
          status: "failed",
          attempts: 1,
          error: "Feishu delivery failed",
        }),
      }),
    ]);

    const failedDeliveryRun = engine.chatRuns.listByAgent(agent.id, 10)[0]!;
    connector.reply = deliver;
    const retried = await orch.retryChatRun(failedDeliveryRun.id);

    expect(retried).toEqual(expect.objectContaining({
      id: failedDeliveryRun.id,
      status: "succeeded",
      delivery: expect.objectContaining({
        status: "sent",
        attempts: 2,
      }),
    }));
    expect(connector.sent).toHaveLength(1);
    expect(failedDeliveryIdentity).toBe(`${failedDeliveryRun.id}:final`);
    expect(connector.sent[0]!.idempotencyKey).toBe(failedDeliveryIdentity);
  });

  test("an in-flight reply keeps its Chat Run audit and blocks space export or deletion", async () => {
    let markReplyStarted!: () => void;
    let releaseReply!: () => void;
    const replyStarted = new Promise<void>((resolve) => {
      markReplyStarted = resolve;
    });
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    const originalReply = connector.reply.bind(connector);
    connector.reply = async (out) => {
      markReplyStarted();
      await replyGate;
      await originalReply(out);
    };
    await orch.start();

    const handling = connector.sendGroup("hello", true);
    await replyStarted;
    const run = engine.chatRuns.list("team/oc_team")[0]!;
    expect(run).toEqual(expect.objectContaining({
      status: "succeeded",
      delivery: expect.objectContaining({ status: "pending", attempts: 1 }),
    }));

    try {
      expect(await engine.retractMessage("team/oc_team", {
        chatId: "oc_team",
        messageId: "om_cli-1",
        requestedBy: "ou_me",
      })).toEqual(expect.objectContaining({ status: "retracted" }));
      expect(engine.chatRuns.get(run.id)).toEqual(expect.objectContaining({
        delivery: expect.objectContaining({ status: "pending", attempts: 1 }),
      }));
      await expect(engine.exportSpace("team/oc_team"))
        .rejects.toThrow("delivering chat responses");
      await expect(engine.deleteSpace("team/oc_team"))
        .rejects.toThrow("delivering chat responses");
    } finally {
      releaseReply();
      await handling;
    }

    expect(engine.chatRuns.get(run.id)?.delivery.status).toBe("sent");
    expect((await engine.exportSpace("team/oc_team")).chatRuns).toHaveLength(1);
  });

  test("retrying a failed text Chat preserves the original frozen execution", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const originalAgent = engine.agents.create({
      name: "Original Retry Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    const frozenExecution = {
      permission: "read-only" as const,
      skills: [],
      skillMode: "all" as const,
      research: true,
    };
    const frozenSkillEvidence = {
      requested: [{ kind: "legacy-name" as const, name: "frozen-skill" }],
      resolved: [],
      skipped: [{
        name: "frozen-skill",
        code: "missing_source" as const,
        message: "Frozen skill was unavailable when the original Run started.",
      }],
    };
    const frozenExecutionPlan = {
      version: 1 as const,
      instruction: "Use only the original frozen retry persona.",
      provider: "codex" as const,
      model: "gpt-5.4",
      reasoningEffort: "high" as const,
      skillMode: "all" as const,
      execution: frozenExecution,
    };
    const previous = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_retry_source",
      author: "ou_me",
      input: "请重新给出结论",
      trigger: "message",
      agentId: originalAgent.id,
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high",
      skillEvidence: frozenSkillEvidence,
      execution: frozenExecution,
      executionPlan: frozenExecutionPlan,
      timeoutMs: 321_000,
    });
    engine.chatRuns.fail(previous.id, {
      finishedAt: previous.startedAt,
      error: {
        kind: "provider_unavailable",
        message: "Provider unavailable",
      },
    });
    const replacementAgent = engine.agents.create({
      name: "Replacement Retry Agent",
      instruction: "Use the changed live retry persona.",
      provider: "claude",
      model: "claude-current",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: replacementAgent.id });

    const retried = await orch.retryChatRun(previous.id);

    expect(retried).toEqual(expect.objectContaining({
      id: expect.not.stringMatching(previous.id),
      retryOf: previous.id,
      trigger: "retry",
      agentId: originalAgent.id,
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high",
      skillEvidence: frozenSkillEvidence,
      execution: frozenExecution,
      executionPlan: frozenExecutionPlan,
      timeoutMs: 321_000,
      status: "succeeded",
      delivery: expect.objectContaining({
        status: "sent",
        attempts: 1,
      }),
    }));
    expect(engine.chatRuns.get(previous.id)?.status).toBe("failed");
  });

  test("retrying a legacy failed Chat without an execution plan fails closed", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Legacy Retry Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const previous = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_legacy_retry_source",
      author: "ou_me",
      input: "旧数据不能借用当前配置重试",
      trigger: "message",
      agentId: agent.id,
      provider: "claude",
    });
    engine.chatRuns.fail(previous.id, {
      finishedAt: previous.startedAt,
      error: {
        kind: "provider_unavailable",
        message: "Provider unavailable",
      },
    });

    await expect(orch.retryChatRun(previous.id)).rejects.toThrow(/execution plan/i);

    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(1);
    expect(fake.calls).toHaveLength(0);
  });

  test("retrying a failed Feishu topic Run keeps its frozen native conversation route", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const originalAgent = engine.agents.create({
      name: "Original Topic Retry Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    const executionPlan = {
      version: 1 as const,
      instruction: "Keep using the original topic context.",
      provider: "codex" as const,
      model: "gpt-5.4",
    };
    const skillEvidence = { requested: [], resolved: [], skipped: [] };
    const topicNativeSession = {
      kind: "feishu-topic" as const,
      chatId: "oc_team",
      rootMessageId: "om_topic_retry_root",
      threadId: "omt_topic_retry",
      parentMessageId: "om_topic_retry_root",
      provider: "codex" as const,
      compatibilityKey: topicNativeSessionCompatibilityKey({
        agentId: originalAgent.id,
        executionPlan,
        skillEvidence,
      }),
    };
    const parentSessionId = "11111111-2222-4333-8444-555555555555";
    const childSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const seed = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_topic_retry_root",
      author: "ou_alice",
      input: "先给出方案",
      trigger: "message",
      agentId: originalAgent.id,
      provider: "codex",
      model: "gpt-5.4",
      skillEvidence,
      executionPlan,
      timeoutMs: 456_000,
      topicNativeSession,
    });
    engine.chatRuns.begin(seed.id, seed.startedAt);
    engine.chatRuns.prepareTopicNativeSession(seed.id);
    engine.chatRuns.succeed(seed.id, {
      finishedAt: seed.startedAt,
      output: "seed answer",
      nativeSessionId: parentSessionId,
    });
    engine.chatRuns.deliverySent(seed.id, seed.startedAt);
    const previous = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_topic_retry_failed",
      author: "ou_bob",
      input: "继续展开",
      trigger: "message",
      agentId: originalAgent.id,
      provider: "codex",
      model: "gpt-5.4",
      skillEvidence,
      executionPlan,
      timeoutMs: 456_000,
      topicNativeSession,
    });
    engine.chatRuns.fail(previous.id, {
      finishedAt: previous.startedAt,
      error: {
        kind: "provider_unavailable",
        message: "Provider unavailable",
      },
    });
    const replacementAgent = engine.agents.create({
      name: "Replacement Topic Retry Agent",
      provider: "claude",
      model: "claude-current",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: replacementAgent.id });
    const calls: Array<{
      nativeSession: unknown;
      agentId: string | undefined;
      plan: unknown;
      evidence: unknown;
    }> = [];
    engine.askWithExecutionPlan = async (_spaces, _question, plan, evidence, opts, agentId) => {
      calls.push({ nativeSession: opts?.nativeSession, agentId, plan, evidence });
      return {
        answer: "retried topic answer",
        source: "general",
        citations: [],
        ...(opts?.nativeSession ? { nativeSessionId: childSessionId } : {}),
      };
    };

    const retried = await orch.retryChatRun(previous.id);

    expect(calls).toEqual([{
      nativeSession: { mode: "fork", id: parentSessionId },
      agentId: originalAgent.id,
      plan: executionPlan,
      evidence: skillEvidence,
    }]);
    expect(engine.chatRuns.topicNativeSessionForRun(retried.id)).toEqual(topicNativeSession);
    expect(retried).toEqual(expect.objectContaining({
      retryOf: previous.id,
      agentId: originalAgent.id,
      provider: "codex",
      model: "gpt-5.4",
      timeoutMs: 456_000,
      status: "succeeded",
    }));
  });

  test("retrying a native-session Run with a missing local topic plan fails closed", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const executionPlan = {
      version: 1 as const,
      instruction: "Frozen topic plan",
      provider: "codex" as const,
      model: "gpt-5.4",
    };
    const topicNativeSession = {
      kind: "feishu-topic" as const,
      chatId: "oc_team",
      rootMessageId: "om_missing_retry_plan_root",
      provider: "codex" as const,
      compatibilityKey: topicNativeSessionCompatibilityKey({ executionPlan }),
    };
    const previous = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_missing_retry_plan",
      author: "ou_me",
      input: "不能降级成无状态重试",
      trigger: "message",
      provider: "codex",
      model: "gpt-5.4",
      executionPlan,
      topicNativeSession,
    });
    engine.chatRuns.fail(previous.id, {
      finishedAt: previous.startedAt,
      error: { kind: "provider_unavailable", message: "Provider unavailable" },
    });
    const topicPlanForRun = engine.chatRuns.topicNativeSessionForRun.bind(engine.chatRuns);
    engine.chatRuns.topicNativeSessionForRun = (runId) =>
      runId === previous.id ? undefined : topicPlanForRun(runId);

    await expect(orch.retryChatRun(previous.id)).rejects.toThrow(/native.*plan/i);

    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(1);
    expect(fake.calls).toHaveLength(0);
  });

  test("a queued Chat Run resumes with its immutable execution plan after Agent edits", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Queued Chat Agent",
      instruction: "Use the original queued Chat persona.",
      provider: "claude",
      model: "claude-original",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const queued = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_queued_restart",
      author: "ou_me",
      input: "@agent explain the queued snapshot?",
      trigger: "message",
      agentId: agent.id,
      provider: "claude",
      model: "claude-original",
      executionPlan: {
        version: 1,
        instruction: "Use the original queued Chat persona.",
        provider: "claude",
        model: "claude-original",
      },
    });
    engine.agents.update(agent.id, {
      instruction: "Use the changed live Chat persona.",
      provider: "codex",
      model: "gpt-changed",
    });
    engine.close();

    let providerCall: {
      provider: string;
      system?: string;
      model?: string;
      execution?: unknown;
    } | undefined;
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (provider, input) => {
        providerCall = {
          provider,
          system: input.system,
          model: input.model,
          execution: input.execution,
        };
        return "snapshot answer";
      },
    });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector });
    await orch.start();
    for (let attempt = 0; attempt < 100 && engine.chatRuns.get(queued.id)?.delivery.status !== "sent"; attempt++) {
      await Bun.sleep(5);
    }
    await orch.stop();

    expect(engine.chatRuns.get(queued.id)).toEqual(expect.objectContaining({
      id: queued.id,
      status: "succeeded",
      runStartedAt: expect.any(Number),
      delivery: expect.objectContaining({ status: "sent" }),
    }));
    expect(providerCall).toEqual(expect.objectContaining({
      provider: "claude",
      system: expect.stringContaining("Use the original queued Chat persona."),
      model: "claude-original",
      execution: undefined,
    }));
    expect(providerCall?.system).not.toContain("Use the changed live Chat persona.");
    expect(connector.sent[0]?.markdown).toContain("`claude-original`（本次运行配置）");
    expect(connector.sent[0]?.markdown).not.toContain("gpt-changed");
  });

  test("a legacy queued Chat Run without an execution plan fails closed on recovery", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Legacy Queued Chat Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const queued = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_legacy_queued_restart",
      author: "ou_me",
      input: "@agent this legacy run must fail closed?",
      trigger: "message",
      agentId: agent.id,
      provider: "claude",
    });
    engine.close();

    let providerCalls = 0;
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => {
        providerCalls += 1;
        return "must not execute";
      },
    });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector });
    await orch.start();
    await orch.stop();

    expect(providerCalls).toBe(0);
    expect(engine.chatRuns.get(queued.id)).toEqual(expect.objectContaining({
      status: "failed",
      error: expect.objectContaining({
        message: expect.stringMatching(/execution plan/i),
      }),
    }));
  });

  test("a queued native-session Run with a missing local topic plan fails closed on recovery", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const executionPlan = {
      version: 1 as const,
      instruction: "Frozen queued topic plan",
      provider: "codex" as const,
      model: "gpt-5.4",
    };
    const queued = engine.chatRuns.start({
      space: "team/oc_team",
      chatId: "oc_team",
      messageId: "om_missing_queued_topic_plan",
      author: "ou_me",
      input: "@agent 不能降级成无状态恢复",
      trigger: "message",
      provider: "codex",
      model: "gpt-5.4",
      executionPlan,
      topicNativeSession: {
        kind: "feishu-topic",
        chatId: "oc_team",
        rootMessageId: "om_missing_queued_topic_plan",
        provider: "codex",
        compatibilityKey: topicNativeSessionCompatibilityKey({ executionPlan }),
      },
    });
    const topicPlanForRun = engine.chatRuns.topicNativeSessionForRun.bind(engine.chatRuns);
    engine.chatRuns.topicNativeSessionForRun = (runId) =>
      runId === queued.id ? undefined : topicPlanForRun(runId);

    await orch.start();
    await orch.stop();

    expect(fake.calls).toHaveLength(0);
    expect(connector.sent).toHaveLength(0);
    expect(engine.chatRuns.get(queued.id)).toEqual(expect.objectContaining({
      status: "failed",
      error: expect.objectContaining({
        kind: "interrupted",
        message: expect.stringMatching(/native.*plan/i),
      }),
    }));
  });

  test("different chats run concurrently while the provider/model layer queues overflow", async () => {
    const completions: Array<(text: string) => void> = [];
    const blockingLlm: LlmClient = {
      complete: async () => new Promise((resolve) => {
        completions.push((text) => resolve({
          text,
          model: "blocking",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
        }));
      }),
      completeJSON: (options) => fake.completeJSON(options),
    };
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      llm: blockingLlm,
      skillCatalog: new SkillCatalog({ roots: [] }),
    });
    for (const chatId of ["oc_layer_a", "oc_layer_b", "oc_layer_c"]) {
      engine.feishuBindings.connect({
        chatId,
        spaceId: `team/${chatId}`,
        responseMode: "mentions_only",
        replyInThread: true,
      });
    }
    orch = new Orchestrator({ engine, connector, llm: blockingLlm });
    const send = (chatId: string) => orch.enqueue({
      kind: "message",
      eventId: `event_${chatId}`,
      chatType: "group",
      chatId,
      senderId: "ou_me",
      text: "@agent 请分析",
      messageId: `message_${chatId}`,
      mentionsBot: true,
      createdAt: Date.now(),
    });

    const pending = ["oc_layer_a", "oc_layer_b", "oc_layer_c"].map(send);
    for (let attempt = 0; attempt < 200 && completions.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(completions).toHaveLength(2);
    expect(engine.runScheduler.snapshot()).toEqual(expect.objectContaining({
      running: 2,
      queued: 1,
      limited: 1,
    }));
    expect(engine.chatRuns.list().filter((run) => run.status === "queued")).toHaveLength(1);

    completions.shift()!("first");
    for (let attempt = 0; attempt < 200 && completions.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(completions).toHaveLength(2);

    completions.splice(0).forEach((resolve, index) => resolve(`answer ${index}`));
    await Promise.all(pending);
    expect(engine.chatRuns.list().every((run) => run.status === "succeeded")).toBeTrue();
  });

  test("a running Chat Run can be cancelled through its provider boundary", async () => {
    const blockingLlm: LlmClient = {
      complete: async () => new Promise(() => undefined),
      completeJSON: (options) => fake.completeJSON(options),
    };
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      llm: blockingLlm,
      skillCatalog: new SkillCatalog({ roots: [] }),
    });
    engine.feishuBindings.connect({
      chatId: "oc_cancel_chat",
      spaceId: "team/oc_cancel_chat",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    orch = new Orchestrator({ engine, connector, llm: blockingLlm });
    const pending = orch.enqueue({
      kind: "message",
      eventId: "event_cancel_chat",
      chatType: "group",
      chatId: "oc_cancel_chat",
      senderId: "ou_me",
      text: "@agent 请分析",
      messageId: "message_cancel_chat",
      mentionsBot: true,
      createdAt: Date.now(),
    });
    let running;
    for (let attempt = 0; attempt < 200 && !running; attempt += 1) {
      running = engine.chatRuns.list().find((run) => run.status === "running");
      if (!running) await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(running).toBeDefined();
    expect(orch.cancelChatRun(running!.id)).toBe(true);
    await pending;
    expect(engine.chatRuns.get(running!.id)).toEqual(expect.objectContaining({
      status: "cancelled",
      error: expect.objectContaining({ kind: "cancelled" }),
    }));
    expect(engine.runEvents.list(running!.id).some((event) => event.kind === "run.cancelled")).toBeTrue();
  });

  test("cancellation after the provider returns cannot succeed during the cold-start check", async () => {
    let enteredColdStart!: () => void;
    const coldStartEntered = new Promise<void>((resolve) => {
      enteredColdStart = resolve;
    });
    let releaseColdStart!: () => void;
    const coldStartGate = new Promise<void>((resolve) => {
      releaseColdStart = resolve;
    });
    const listPages = engine.listPages.bind(engine);
    engine.listPages = async (space, type) => {
      enteredColdStart();
      await coldStartGate;
      return listPages(space, type);
    };
    engine.askWithExecutionPlan = async () => ({
      answer: "provider already returned",
      source: "general",
      citations: [],
    });
    await orch.start();

    const pending = orch.enqueue({
      kind: "message",
      eventId: "event_cancel_after_provider",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "@agent 请分析",
      messageId: "message_cancel_after_provider",
      mentionsBot: true,
      createdAt: Date.now(),
    });
    await coldStartEntered;
    const running = engine.chatRuns.list().find((run) => run.status === "running");

    expect(running).toBeDefined();
    expect(orch.cancelChatRun(running!.id)).toBe(true);
    releaseColdStart();
    await pending.catch(() => undefined);

    expect(engine.chatRuns.get(running!.id)).toEqual(expect.objectContaining({
      status: "cancelled",
      error: expect.objectContaining({ kind: "cancelled" }),
    }));
    expect(connector.sent).toHaveLength(0);
  });

  test("a retry does not duplicate a reply when delivery succeeded before Run persistence failed", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Idempotent delivery Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const persistDelivery = engine.chatRuns.deliverySent.bind(engine.chatRuns);
    engine.chatRuns.deliverySent = () => {
      throw new Error("disk unavailable after delivery");
    };
    await orch.start();

    await connector.sendGroup("@agent hello", true);

    const run = engine.chatRuns.listByAgent(agent.id, 10)[0]!;
    expect(run.delivery.status).toBe("pending");
    expect(connector.sent).toHaveLength(1);

    engine.chatRuns.deliverySent = persistDelivery;
    const retried = await orch.retryChatRun(run.id);

    expect(retried.delivery.status).toBe("sent");
    expect(connector.sent).toHaveLength(1);
  });

  test("a capture-only group message is not shown as an Agent Chat run", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Mentions-only Agent",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "mentions_only",
      participationLevel: undefined,
      replyInThread: true,
    });
    await orch.start();

    await connector.sendGroup("ordinary unmentioned update", false);

    expect(connector.sent).toEqual([]);
    expect(engine.listAgentChatRecords(agent.id, 10)).toEqual([]);
  });

  test("an unmentioned group message is captured before participation classification finishes", async () => {
    let markClassificationStarted!: () => void;
    let releaseClassification!: () => void;
    const classificationStarted = new Promise<void>((resolve) => {
      markClassificationStarted = resolve;
    });
    const classificationGate = new Promise<void>((resolve) => {
      releaseClassification = resolve;
    });
    const slowClassifier = {
      async complete() {
        throw new Error("unexpected text completion");
      },
      async completeJSON(opts: JSONOptions<unknown>) {
        markClassificationStarted();
        await classificationGate;
        const raw = {
          participationScore: 10,
          disruptionRisk: 80,
          reason: "普通陈述",
        };
        return {
          value: opts.validate ? opts.validate(raw) : raw,
          result: {
            text: "",
            model: "test",
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
          },
        };
      },
    } as LlmClient;
    orch = new Orchestrator({ engine, connector, llm: slowClassifier });

    await orch.start();
    const sending = connector.sendGroup("Alice 今天更新了后端服务。", false);
    await classificationStarted;
    const queued = connector.sendGroup("Bob 今天更新了客户端。", false);
    for (let i = 0; i < 100 && engine.registry.store("team/oc_team").index().countRaw(true) < 2; i++) await Bun.sleep(5);
    expect(orch.health().queue).toEqual(expect.objectContaining({
      queued: 0,
      running: 2,
      pending: 2,
      maxPending: 2,
    }));
    const capturedBeforeDecision = engine.registry.has("team/oc_team")
      ? engine.registry.store("team/oc_team").index().countRaw(true)
      : 0;
    releaseClassification();
    await Promise.all([sending, queued]);

    expect(capturedBeforeDecision).toBe(2);
    expect(connector.sent).toHaveLength(0);
  });

  test("an unmentioned group question is proactively answered and still captured", async () => {
    const agent = engine.agents.create({
      name: "Proactive Chat Agent",
      provider: "claude",
      visibility: "Team",
    });
    await engine.upsertPage("team/oc_team", {
      slug: "entities/alice",
      type: "entity",
      title: "Alice",
      summary: "后端负责人",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "# Alice\nAlice 负责后端服务。\n",
      updatedAt: Date.now(),
      contentHash: "h",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });

    await orch.start();
    await connector.sendGroup("谁负责后端服务", false);

    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("Alice");
    expect(engine.registry.store("team/oc_team").index().countRaw(true)).toBe(1);
    expect(engine.listAgentChatRecords(agent.id, 10)[0]?.agentId).toBe(agent.id);
  });

  test("group participation level progressively answers more optional discussion", async () => {
    engine.askWithExecutionPlan = async (_spaces, text) => ({
      answer: `参与：${text}`,
      source: "general",
      citations: [],
    });
    const scoredParticipation = new FakeLlm().onJSON((opts) => {
      const prompt = String(opts.prompt);
      if (prompt.includes("失败重试策略")) {
        return {
          participationScore: 70,
          disruptionRisk: 30,
          reason: "对讨论有明确补充价值",
        };
      }
      if (prompt.includes("加一点监控")) {
        return {
          participationScore: 45,
          disruptionRisk: 40,
          reason: "属于可选的轻量补充",
        };
      }
      return {
        participationScore: 10,
        disruptionRisk: 80,
        reason: "普通闲聊",
      };
    });
    orch = new Orchestrator({ engine, connector, llm: scoredParticipation });
    engine.ensureSpace("team/oc_team");

    await orch.start();
    await connector.sendGroup("这个方案值得补充失败重试策略", false);
    expect(connector.sent).toHaveLength(1); // defaults to balanced

    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "smart",
      participationLevel: "reserved",
    });
    await connector.sendGroup("这个方案值得补充失败重试策略", false);
    expect(connector.sent).toHaveLength(1);

    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "smart",
      participationLevel: "balanced",
    });
    await connector.sendGroup("这个方案值得补充失败重试策略", false);
    expect(connector.sent).toHaveLength(2);

    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "smart",
      participationLevel: "active",
    });
    await connector.sendGroup("这个改动看起来还可以加一点监控", false);
    expect(connector.sent).toHaveLength(3);
  });

  test("a question addressed to another group member stays silent even if the model says respond", async () => {
    let asked = 0;
    engine.askWithExecutionPlan = async () => {
      asked += 1;
      return { answer: "不应发送", source: "general", citations: [] };
    };
    const overEager = new FakeLlm().onJSON(() => ({
      participationScore: 100,
      disruptionRisk: 0,
      reason: "错误地认为应该参与",
    }));
    orch = new Orchestrator({ engine, connector, llm: overEager });
    engine.ensureSpace("team/oc_team");
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "smart",
      participationLevel: "active",
    });

    await orch.start();
    await connector.sendGroup("@Alice 谁负责后端服务？", false);

    expect(asked).toBe(0);
    expect(connector.sent).toHaveLength(0);
    expect(engine.registry.store("team/oc_team").index().countRaw(true)).toBe(1);
  });

  test("an obvious unmentioned question is answered when participation classification fails", async () => {
    let asked = 0;
    engine.askWithExecutionPlan = async () => {
      asked += 1;
      return {
        answer: "小贝儿是张洺汐。",
        source: "knowledge",
        citations: [{ slug: "entities/zhang-ming-xi", title: "张洺汐" }],
      };
    };
    const unavailable = new FakeLlm().onJSON(() => {
      throw new Error("participation model unavailable");
    });
    orch = new Orchestrator({ engine, connector, llm: unavailable });

    await orch.start();
    await connector.sendGroup("小贝儿是谁", false);

    expect(asked).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("小贝儿是张洺汐");
  });

  test("@-mentioned group question answers from knowledge with citations", async () => {
    // seed a page directly so ask has something to route to
    await engine.upsertPage("team/oc_team", {
      slug: "entities/alice",
      type: "entity",
      title: "Alice",
      summary: "后端负责人",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "# Alice\nAlice 负责后端服务。\n",
      updatedAt: Date.now(),
      contentHash: "h",
    });
    await orch.start();
    await connector.sendGroup("谁负责后端服务？", true);
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("Alice");
    expect(connector.sent[0]!.markdown).toContain("依据");
    expect(connector.sent[0]!.inThread).toBe(true);
  });

  test("group reply placement comes from the active binding", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    engine.updateSpaceMeta("team/oc_team", { replyInThread: true });
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "mentions_only",
      replyInThread: false,
    });
    await orch.start();

    await connector.sendGroup("hello", true);

    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.inThread).toBe(false);
  });

  test("disconnecting during answer generation suppresses the outbound reply", async () => {
    let markAsked!: () => void;
    let releaseAnswer!: () => void;
    const asked = new Promise<void>((resolve) => {
      markAsked = resolve;
    });
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = resolve;
    });
    engine.askWithExecutionPlan = async () => {
      markAsked();
      await answerGate;
      return {
        answer: "This reply must be suppressed.",
        source: "general",
        citations: [],
      };
    };
    await orch.start();

    const handling = connector.sendGroup("answer this", true);
    await asked;
    engine.feishuBindings.disconnect("team/oc_team");
    releaseAnswer();
    await handling;

    expect(connector.sent).toEqual([]);
  });

  test("retracting an active Chat generation prevents its late provider result from being sent", async () => {
    let markAsked!: () => void;
    let releaseAnswer!: () => void;
    const asked = new Promise<void>((resolve) => {
      markAsked = resolve;
    });
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = resolve;
    });
    engine.askWithExecutionPlan = async () => {
      markAsked();
      await answerGate;
      return {
        answer: "This retracted answer must never be delivered.",
        source: "general",
        citations: [],
      };
    };
    await orch.start();

    const handling = connector.sendGroup("answer this", true);
    await asked;
    const active = engine.chatRuns.list("team/oc_team").find(
      (run) => run.status === "running",
    )!;
    expect(await engine.retractMessage("team/oc_team", {
      chatId: "oc_team",
      messageId: "om_cli-1",
      requestedBy: "ou_me",
    })).toEqual(expect.objectContaining({ status: "retracted" }));
    expect(engine.chatRuns.get(active.id)).toBeUndefined();

    releaseAnswer();
    await handling;

    expect(connector.sent).toEqual([]);
  });

  test("a natural-language analysis request reaches conversation without intent classification", async () => {
    let asked = 0;
    engine.askWithExecutionPlan = async () => {
      asked += 1;
      return {
        answer: "这顿晚餐准备得很用心。",
        source: "general",
        citations: [],
      };
    };
    const noClassificationExpected = {
      async complete() {
        throw new Error("unexpected text completion");
      },
      async completeJSON() {
        throw new Error("ordinary conversation must not invoke an intent classifier");
      },
    } as LlmClient;
    orch = new Orchestrator({ engine, connector, llm: noClassificationExpected });

    await orch.start();
    await connector.sendGroup("@agent 分析下这个晚餐的用心程度", true);

    expect(asked).toBe(1);
    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("这顿晚餐准备得很用心");
    expect(connector.sent[0]!.markdown).not.toContain("目前支持");
  });

  test("a contextual request includes the replied message when asking the model", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_dinner",
      senderId: "ou_other",
      text: "晚餐有三菜一汤，还专门做了对方喜欢的菜。",
      messageType: "text",
    });
    let userMessage = "";
    engine.askWithExecutionPlan = async (_spaces, question) => {
      userMessage = question;
      return {
        answer: "从菜品数量和偏好照顾来看，准备得比较用心。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await connector.sendGroup("@agent 分析下这个晚餐的用心程度", true);

    expect(userMessage).toContain("分析下这个晚餐的用心程度");
    expect(userMessage).toContain("被回复的消息");
    expect(userMessage).toContain("晚餐有三菜一汤");
    expect(connector.sent[0]!.markdown).toContain("准备得比较用心");
  });

  test("an explicit reply never falls back to a newer unrelated source when target lookup fails", async () => {
    const now = Date.now();
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_alice",
      chatId: "oc_team",
      messageId: "om_exact_parent",
      content: "精确父消息：蓝色方案的预算是 42 万元。",
      createdAt: now - 2_000,
    });
    await engine.remember({
      space: "team/oc_team",
      source: "doc",
      author: "ou_carol",
      chatId: "oc_team",
      messageId: "om_unrelated_newer_source",
      content: "无关新文档：红色方案的预算是 99 万元。",
      createdAt: now - 1_000,
    });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
      resolveReplyTarget: async () => {
        throw new Error("simulated Feishu target lookup failure");
      },
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    let question = "";
    engine.askWithExecutionPlan = async (_spaces, input) => {
      question = input;
      return {
        answer: "蓝色方案预算为 42 万元。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await transport.inject({
      kind: "message",
      eventId: "explicit-parent-fallback-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 这个方案预算是多少？",
      messageId: "om_explicit_parent_question",
      rootMessageId: "om_exact_parent",
      threadId: "omt_exact_parent",
      parentMessageId: "om_exact_parent",
      mentionsBot: true,
      createdAt: now,
    });

    expect(question).toContain("被回复的消息");
    expect(question).toContain("蓝色方案的预算是 42 万元");
    expect(question).not.toContain("红色方案的预算是 99 万元");
  });

  test.each(["@HomeAgent 上周的工作周报也记录下", "@HomeAgent 记住这条周报"])(
    "recording a quoted HomeAgent report persists its body without another model turn: %s",
    async (text) => {
      const body = "工作周报 · 10月26日—11月1日｜本周49个事项有进展，共63条记录。线上交付、本地修改和待验收范围分别保留；本次补齐无新增，不另发日报。";
      const reactive = connector as CliConnector & Connector;
      reactive.resolveReplyTarget = async () => ({
        messageId: "om_weekly_report",
        senderId: "bot_homeagent",
        messageType: "text",
        text: body,
      });
      let calls = 0;
      engine.askWithExecutionPlan = async () => {
        calls++;
        return { answer: "请回复包含完整正文的消息。", source: "general", citations: [] };
      };
      await orch.start();
      await connector.inject({ kind: "message", eventId: "record-weekly-report", chatType: "group", chatId: "oc_team",
        senderId: "ou_me", text, messageId: "om_record_report", parentMessageId: "om_weekly_report",
        mentionsBot: true, createdAt: Date.now() });

      expect(engine.registry.store("team/oc_team").index().findRawsByMessageId("om_weekly_report", "oc_team")).toEqual([
        expect.objectContaining({ content: body, author: "bot_homeagent", admission: "ready" }),
      ]);
      expect(calls).toBe(0);
      expect(connector.sent.at(-1)?.markdown).toContain("已记下被回复消息的正文");
    },
  );

  test.each(["success", "transient-error", "empty-first-target"] as const)(
    "saving a quoted text reuses a retrieved body and retries an unavailable target: %s", async scenario => {
      const body = "项目交付单已回收。";
      const command = "om_save";
      const source = "om_source";
      const reads: string[] = [];
      const feishu = new FeishuConnector({ runCommand: async args => {
        const id = args[3]!.split("/").at(-1)!;
        reads.push(id);
        if (scenario === "success" && reads.length > 2) throw new Error("unexpected repeated lookup");
        if (scenario === "transient-error" && reads.length === 1) throw new Error("transient lookup failure");
        const items = scenario === "empty-first-target" && reads.length === 2 ? [] : [id === command
          ? { parent_id: source }
          : { msg_type: "text", body: { content: JSON.stringify({ text: body }) } }];
        return JSON.stringify({ data: { items } });
      } });
      (connector as Connector).resolveReplyTarget = (id, options) => feishu.resolveReplyTarget(id, options);
      orch = new Orchestrator({ engine, connector, llm: fake, attachmentDownloader: async () => [] });
      await orch.start();
      await connector.inject({ kind: "message", eventId: "quote-save", chatType: "p2p", chatId: "oc_dm",
        senderId: "ou_me", text: "记下这条消息", messageId: command, parentMessageId: source,
        messageType: "text", mentionsBot: false, createdAt: Date.now() });
      expect(connector.sent.at(-1)?.markdown).toContain("已记下被回复消息的正文");
      expect(engine.registry.store("personal/ou_me").index().findRawsByMessageId(source, "oc_dm"))
        .toEqual([expect.objectContaining({ content: body })]);
      const expectedReads = scenario === "success" ? [command, source] : scenario === "transient-error"
        ? [command, command, source] : [command, source, command, source];
      expect(reads).toEqual(expectedReads);
    },
  );

  test.each(["group", "p2p"] as const)("quoted long reports retain their complete body, ownership and timestamp across retries/reopen: %s", async chatType => {
    const space = chatType === "group" ? "team/oc_team" : "personal/ou_me";
    const body = "本周工作进展。".repeat(30_000) + "\n末尾：验收尚未完成，不能当作线上交付。";
    const createdAt = Date.parse("2026-11-01T12:00:00+08:00");
    const fetcher = new FeishuConnector({ runCommand: async cmd => JSON.stringify({ ok: true, data: { items: [
      cmd.some(part => part.endsWith("/om_long_report"))
        ? { message_id: "om_long_report", msg_type: "post", sender: { id: "bot_homeagent" }, create_time: String(createdAt),
            body: { content: JSON.stringify({ zh_cn: { title: "工作周报", content: [[{ tag: "md", text: body }]] } }) } }
        : { parent_id: "om_long_report" },
    ] } }) });
    const lookups: Array<{ fullText?: boolean } | undefined> = [];
    (connector as Connector).resolveReplyTarget = (id, options) => {
      lookups.push(options);
      return fetcher.resolveReplyTarget(id, options);
    };
    orch = new Orchestrator({ engine, connector, llm: fake, attachmentDownloader: async () => [] });
    engine.askWithExecutionPlan = async () => { throw new Error("recording quoted text must not invoke a Provider"); };
    await orch.start();
    for (let i = 0; i < 2; i++) {
      await connector.inject({ kind: "message", eventId: `record-long-${i}`, chatType, chatId: chatType === "group" ? "oc_team" : "oc_dm",
        senderId: "ou_me", text: "@HomeAgent 上周的工作周报也记录下", messageId: `om_record_long_${i}`,
        parentMessageId: "om_long_report", mentionsBot: true, createdAt: Date.now() });
      expect(connector.sent.at(-1)?.markdown).toContain("已记下被回复消息的正文");
      expect(lookups).toEqual(Array(i + 1).fill({ fullText: true }));
    }
    const records = engine.registry.store(space).index().findRawsByMessageId("om_long_report", chatType === "group" ? "oc_team" : "oc_dm");
    expect(records).toHaveLength(2);
    const first = records.find(raw => raw.content.startsWith("正文分段：1/2\n\n"));
    const second = records.find(raw => raw.content.startsWith("正文分段：2/2\n\n"));
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first!.content.replace(/^正文分段：1\/2\n\n/u, "") + second!.content.replace(/^正文分段：2\/2\n\n/u, "")).toBe(`工作周报\n${body}`);
    expect(records.every(raw => raw.createdAt === createdAt && raw.author === "bot_homeagent" && raw.admission === "ready")).toBe(true);
    await orch.stop();
    engine.close();
    const reopened = new KnowledgeEngine({ dataDir: dir, skillCatalog: new SkillCatalog({ roots: [] }) });
    try {
      expect(reopened.registry.store(space).index().findRawsByMessageId("om_long_report", chatType === "group" ? "oc_team" : "oc_dm")
        .map(raw => raw.id).sort()).toEqual(records.map(raw => raw.id).sort());
    } finally { reopened.close(); }
  });

  test.each(["missing", "truncated", "retracted"] as const)("quoted report capture does not acknowledge an unavailable body: %s", async state => {
    engine.ensureSpace("team/oc_team");
    if (state === "retracted") {
      await engine.remember({ space: "team/oc_team", source: "message", chatId: "oc_team", messageId: "om_unavailable_report",
        author: "bot_homeagent", content: "不能作为完整周报保存的正文" });
      await engine.retractMessage("team/oc_team", {
        chatId: "oc_team", messageId: "om_unavailable_report", requestedBy: "bot_homeagent",
      });
    }
    (connector as CliConnector & Connector).resolveReplyTarget = async () => state === "missing" ? undefined : {
      messageId: "om_unavailable_report", senderId: "bot_homeagent", messageType: "text", text: "不能作为完整周报保存的正文",
      ...(state === "truncated" ? { textTruncated: true as const } : {}),
    };
    engine.askWithExecutionPlan = async () => { throw new Error("recording quoted text must not invoke a Provider"); };
    await orch.start();
    await connector.inject({ kind: "message", eventId: "unavailable-report", chatType: "group", chatId: "oc_team", senderId: "ou_me",
      text: "@HomeAgent 上周的工作周报也记录下", messageId: "om_record_unavailable", parentMessageId: "om_unavailable_report",
      mentionsBot: true, createdAt: Date.now() });
    expect(engine.registry.store("team/oc_team").index().findRawsByMessageId("om_unavailable_report", "oc_team")).toHaveLength(0);
    expect(connector.sent.at(-1)?.markdown).not.toContain("已记下被回复消息的正文");
    expect(connector.sent.at(-1)?.markdown).toContain(state === "retracted" ? "已撤回" : "未取得");
  });

  test("a quoted report projection failure reports failure and retries ingestion without a model or duplicate", async () => {
    const body = "周报正文：待验收项仍须保留。";
    engine.ensureSpace("team/oc_team");
    const store = engine.registry.store("team/oc_team");
    const db = new Database(store.dbPath);
    (connector as CliConnector & Connector).resolveReplyTarget = async () => ({
      messageId: "om_failing_report", messageType: "text", text: body,
    });
    engine.askWithExecutionPlan = async () => { throw new Error("recording quoted text must not invoke a Provider"); };
    try {
      db.exec("CREATE TRIGGER fail_report BEFORE INSERT ON raw WHEN NEW.message_id = 'om_failing_report' BEGIN SELECT RAISE(FAIL, 'private fixture diagnostic'); END");
      await orch.start();
      await connector.sendGroup("@HomeAgent 上周的工作周报也记录下", true);
      const failed = engine.chatRuns.list("team/oc_team")[0]!;
      expect(failed.status).toBe("failed");
      expect(connector.sent.at(-1)?.markdown).toContain("未完成收录");
      expect(connector.sent.at(-1)?.markdown).not.toContain("private fixture diagnostic");
      db.exec("DROP TRIGGER fail_report");
      const retried = await orch.retryChatRun(failed.id);
      expect(retried.status).toBe("succeeded");
      expect(retried.executionPlan).toEqual(failed.executionPlan);
      expect(connector.sent.at(-1)?.markdown).toContain("已记下被回复消息的正文");
      expect(store.index().findRawsByMessageId("om_failing_report", "oc_team")).toHaveLength(1);
    } finally { db.close(); }
  });

  test("an explicit reply cannot reintroduce a retracted Feishu target into Provider context", async () => {
    const now = Date.now();
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_alice",
      chatId: "oc_team",
      messageId: "om_retracted_context_target",
      content: "撤回后的秘密预算是 314159 元。",
      createdAt: now - 1_000,
    });
    expect(await engine.retractMessage("team/oc_team", {
      chatId: "oc_team",
      messageId: "om_retracted_context_target",
      requestedBy: "ou_alice",
    })).toEqual(expect.objectContaining({ status: "retracted" }));
    const transport = connector;
    let downloadCalls = 0;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
      resolveReplyTarget: async () => ({
        messageId: "om_retracted_context_target",
        senderId: "ou_alice",
        text: "撤回后的秘密预算是 314159 元。",
        messageType: "image",
      }),
    };
    orch = new Orchestrator({
      engine,
      connector: feishuConnector,
      llm: fake,
      attachmentDownloader: async () => {
        downloadCalls += 1;
        return [];
      },
    });
    let question = "";
    let imageCount = -1;
    engine.askWithExecutionPlan = async (_spaces, input, _plan, _evidence, opts) => {
      question = input;
      imageCount = opts?.images?.length ?? 0;
      return {
        answer: "原消息已撤回，无法据此回答。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await transport.inject({
      kind: "message",
      eventId: "retracted-context-reply-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 这张图里的预算是多少？",
      messageId: "om_retracted_context_question",
      rootMessageId: "om_retracted_context_target",
      threadId: "omt_retracted_context_target",
      parentMessageId: "om_retracted_context_target",
      mentionsBot: true,
      createdAt: now,
    });

    expect(question).toContain("被回复的消息已撤回");
    expect(question).not.toContain("314159");
    expect(imageCount).toBe(0);
    expect(downloadCalls).toBe(0);
  });

  test("a contextual file request includes extracted attachment text before distillation", async () => {
    const messageId = "om_attachment_probe";
    const chatId = "oc_team";
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId,
      messageId,
      content: '<file key="file_probe" name="attachment-probe.txt"/>',
    });
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId,
      messageId,
      content: [
        "# 附件：attachment-probe.txt",
        "",
        "测试编号：HA-SOAK-20260717-A",
        "家庭采购清单负责人：小林",
        "复核时间：周日 16:30",
      ].join("\n"),
      attachments: [{ kind: "file", ref: "file_probe", name: "attachment-probe.txt" }],
    });
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId,
      senderId: "ou_me",
      text: '<file key="file_probe" name="attachment-probe.txt"/>',
      messageType: "file",
    });
    let question = "";
    engine.askWithExecutionPlan = async (_spaces, input) => {
      question = input;
      return {
        answer: "编号 HA-SOAK-20260717-A，负责人小林，复核时间周日 16:30。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await connector.sendGroup(
      "@agent 读取这个文件，告诉我测试编号、负责人和复核时间",
      true,
    );

    expect(question).toContain("被回复的消息");
    expect(question).toContain("HA-SOAK-20260717-A");
    expect(question).toContain("家庭采购清单负责人：小林");
    expect(question).toContain("复核时间：周日 16:30");
  });

  test("proactive participation can use the most recent extracted attachment in the chat", async () => {
    const messageId = "om_recent_attachment";
    const chatId = "oc_team";
    const attachmentCreatedAt = Date.now() - 1_000;
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId,
      messageId,
      content: '<file key="file_recent" name="attachment-probe.txt"/>',
      createdAt: attachmentCreatedAt,
    });
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId,
      messageId,
      content: [
        "# 附件：attachment-probe.txt",
        "",
        "家庭采购清单负责人：小林",
      ].join("\n"),
      attachments: [{ kind: "file", ref: "file_recent", name: "attachment-probe.txt" }],
      createdAt: attachmentCreatedAt,
    });
    const proactive = new FakeLlm().onJSON((opts) => {
      const props = (opts.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("participationScore" in props) {
        return {
          participationScore: 95,
          disruptionRisk: 5,
          reason: "明确向群体提问",
        };
      }
      throw new Error("unexpected JSON completion");
    });
    orch = new Orchestrator({ engine, connector, llm: proactive });
    let question = "";
    engine.askWithExecutionPlan = async (_spaces, input) => {
      question = input;
      return {
        answer: "负责人是小林。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await connector.sendGroup(
      "最终浸泡主动参与-20260717-C：大家知道刚才附件里的负责人是谁吗？",
      false,
    );

    expect(question).toContain("最近的附件或文档");
    expect(question).toContain("家庭采购清单负责人：小林");
  });

  test("a contextual image request sends the replied image to the answering model", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_dinner_image",
      senderId: "ou_other",
      text: "【图片】",
      messageType: "image",
    });
    let downloadedMessageId = "";
    let cleaned = false;
    let images: unknown;
    orch = new Orchestrator({
      engine,
      connector,
      attachmentDownloader: async (messageId) => {
        downloadedMessageId = messageId;
        return [{
          attachment: { kind: "image", ref: "img_dinner" },
          localPath: "/tmp/dinner.png",
          sizeBytes: 1_024,
          cleanup: () => {
            cleaned = true;
          },
        }];
      },
    });
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, options) => {
      images = (options as { images?: unknown }).images;
      return {
        answer: "从摆盘和菜品搭配看，这顿晚餐准备得很用心。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await connector.sendGroup("@agent 分析一下", true);

    expect(downloadedMessageId).toBe("om_dinner_image");
    expect(images).toEqual([{ path: "/tmp/dinner.png" }]);
    expect(cleaned).toBe(true);
    expect(connector.sent[0]!.markdown).toContain("摆盘和菜品搭配");
  });

  test("an unsupported visual provider gives actionable guidance and still cleans up", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_dinner_image",
      text: "【图片】",
      messageType: "image",
    });
    let cleaned = false;
    orch = new Orchestrator({
      engine,
      connector,
      attachmentDownloader: async () => [{
        attachment: { kind: "image", ref: "img_dinner" },
        localPath: "/tmp/dinner.png",
        sizeBytes: 1_024,
        cleanup: () => {
          cleaned = true;
        },
      }],
    });
    engine.askWithExecutionPlan = async () => {
      throw new Error("provider claude does not support image inputs");
    };

    await orch.start();
    await connector.sendGroup("@agent 分析下这个晚餐", true);

    expect(connector.sent[0]!.markdown).toContain("当前 Agent 不支持图片输入");
    expect(connector.sent[0]!.markdown).toContain("不会为了图片绕过 no-tools 隔离");
    expect(cleaned).toBe(true);
  });

  test("a failed reply-image download is disclosed to the answering model", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_missing_image",
      text: "【图片】",
      messageType: "image",
    });
    let question = "";
    let images: unknown;
    orch = new Orchestrator({
      engine,
      connector,
      attachmentDownloader: async () => [],
    });
    engine.askWithExecutionPlan = async (_spaces, input, _plan, _evidence, options) => {
      question = input;
      images = (options as { images?: unknown }).images;
      return {
        answer: "我暂时没能读取这张图片，请重新发送。",
        source: "general",
        citations: [],
      };
    };

    await orch.start();
    await connector.sendGroup("@agent 分析下这个晚餐", true);

    expect(images).toEqual([]);
    expect(question).toContain("图片未能下载");
    expect(question).toContain("不要假设已经看到了图片");
  });

  test("a mentioned Chinese question without punctuation reaches ask directly", async () => {
    let asked = 0;
    engine.askWithExecutionPlan = async (spaces, question) => {
      asked += 1;
      expect(spaces).toEqual(["team/oc_team", "personal/ou_me"]);
      expect(question).toBe("小贝儿是谁");
      return {
        answer: "小贝儿是张洺汐。",
        source: "knowledge",
        citations: [{ slug: "entities/zhang-ming-xi", title: "张洺汐" }],
      };
    };
    await orch.start();
    await connector.sendGroup("@agent 小贝儿是谁", true);

    expect(asked).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("小贝儿是张洺汐");
    expect(connector.sent[0]!.markdown).not.toContain("记下");
  });

  test("p2p message always gets a reply and is captured to personal space", async () => {
    await orch.start();
    await connector.sendP2P("记住：我们的发布流程是先灰度再全量。");
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("记下");
    expect(engine.registry.has("personal/ou_me")).toBe(true);
    expect(engine.registry.store("personal/ou_me").index().countRaw(true)).toBe(1);
  });

  test("first-use private chat examples recall the saved note before the first Dream cycle", async () => {
    const note = "记住：我的试用笔记叫《周五交接》。";
    const question = "查一下已收录的原文，我的「试用笔记」叫什么名字？";
    fake.onJSON(call => {
      const candidates: { key: string; content: string }[] =
        JSON.parse(call.prompt!.split("已入库 Raw 候选（JSON 数据）：\n")[1]!);
      return { matches: candidates.filter(record => record.content.includes("周五交接"))
        .map(record => ({ key: record.key, quote: record.content })) };
    });
    await orch.start();
    await connector.sendP2P(note);
    expect(connector.sent.at(-1)?.markdown).toContain("记下");
    const index = engine.registry.store("personal/ou_me").index();
    const record = index.searchRaw("试用笔记", 1)[0]!;
    expect(record.content).toContain("周五交接");
    expect(record.ingested).toBeFalse();

    await connector.sendP2P(question);
    const reply = connector.sent.at(-1)?.markdown;
    expect(reply).toContain(record.id);
    expect(reply).toContain("周五交接");
  });

  test("a long message with a trailing addressed memory command is captured and acknowledged", async () => {
    engine.askWithExecutionPlan = async () => {
      throw new Error("explicit memory must not reach the answer model");
    };
    const text = [
      "UE 5.8 Iris 已支持按连接并行 Tick。",
      "DS 使用 -nothreading 时会失去多核收益。",
      "@HomeAgent 记住上面的信息",
    ].join("\n");

    await orch.start();
    await connector.sendP2P(text);

    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("记下");
    expect(engine.registry.store("personal/ou_me").index().listRaw({})).toEqual([
      expect.objectContaining({ content: text, admission: "ready" }),
    ]);
  });

  test("an addressed natural-language reminder creates a durable reminder", async () => {
    grantGroupAdministrator();
    const before = Date.now();
    await orch.start();
    await connector.sendGroup("@agent 1小时后提醒我喝水", true);

    const reminders = engine.reminders.list();
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toEqual(expect.objectContaining({
      title: "喝水",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      status: "scheduled",
    }));
    expect(reminders[0]!.triggerAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(reminders[0]!.triggerAt).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(connector.sent.at(-1)?.markdown).toContain("已创建提醒");
    expect(connector.sent.at(-1)?.markdown).toContain("喝水");
    expect(connector.sent.at(-1)?.idempotencyKey).toBe("source:om_cli-1");
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("ordinary group members cannot create direct, repeating, or inferred reminders", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => false;
    let providerCalls = 0;
    const countingLlm: LlmClient = {
      complete: (options) => fake.complete(options),
      completeJSON: (options) => {
        providerCalls += 1;
        return fake.completeJSON(options);
      },
    };
    orch = new Orchestrator({ engine, connector, llm: countingLlm });
    await orch.start();

    await connector.sendGroup("@agent 1小时后提醒我喝水", true);
    await connector.sendGroup(
      "@agent 1小时后提醒我喝水，每隔1小时重复，直到我回复确认",
      true,
    );
    await connector.sendGroup(
      "7.22日上午七点半提醒我购买8.5日北京去苏州的火车票",
      false,
    );

    expect(providerCalls).toBe(0);
    expect(engine.reminders.list()).toEqual([]);
    expect(connector.sent).toHaveLength(3);
    expect(connector.sent.every((item) => item.markdown.includes("只有群主或群管理员")))
      .toBe(true);
  });

  test("an inferred reminder candidate rechecks group administration before confirmation", async () => {
    const reactive = connector as CliConnector & Connector;
    let administrator = true;
    reactive.isChatAdministrator = async () => administrator;
    let providerCalls = 0;
    const countingLlm: LlmClient = {
      complete: (options) => fake.complete(options),
      completeJSON: (options) => {
        providerCalls += 1;
        return fake.completeJSON(options);
      },
    };
    orch = new Orchestrator({ engine, connector, llm: countingLlm });
    await orch.start();

    await connector.sendGroup(
      "@agent 7.22日上午七点半提醒我购买8.5日北京去苏州的火车票",
      true,
    );
    expect(providerCalls).toBe(1);
    expect(engine.reminders.list()).toEqual([]);

    administrator = false;
    await connector.sendGroup("确认", false);

    expect(providerCalls).toBe(1);
    expect(engine.reminders.list()).toEqual([]);
    expect(connector.sent.at(-1)?.markdown).toContain("只有群主或群管理员");
  });

  test("ordinary group members cannot mutate an existing reminder", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => false;
    const now = Date.now();
    const reminder = engine.reminders.create({
      title: "去茶饼斋",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 3600_000,
    }, now)!;
    await orch.start();

    await connector.sendGroup("@agent 取消去茶饼斋的提醒", true);

    expect(engine.reminders.get(reminder.id)?.status).toBe("scheduled");
    expect(connector.sent.at(-1)?.markdown).toContain("只有群主或群管理员");
  });

  test("p2p reminder creation keeps its existing owner authorization behavior", async () => {
    await orch.start();

    await connector.sendP2P("1小时后提醒我喝水");

    expect(engine.reminders.list()).toEqual([
      expect.objectContaining({
        space: "personal/ou_me",
        creatorId: "ou_me",
        title: "喝水",
        status: "scheduled",
      }),
    ]);
  });

  test("the reminder page's tomorrow example creates once and tomorrow's agenda reads it", async () => {
    await orch.start();
    await connector.sendP2P("明天上午 9 点提醒我开会");
    expect(connector.sent.at(-1)?.markdown).toContain("已创建提醒：开会");
    const [meeting] = engine.reminders.list();
    const tomorrow = new Date(Date.now() + (24 + 8) * 3600_000);
    expect(meeting?.triggerAt).toBe(Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate(), 1));
    await connector.sendP2P("明天有哪些提醒？");
    expect(connector.sent.at(-1)?.markdown).toContain("明天的安排");
    expect(connector.sent.at(-1)?.markdown).toContain("开会");
    expect(engine.reminders.list()).toHaveLength(1);
    await connector.sendP2P("把开会的提醒延后2小时");
    expect(connector.sent.at(-1)?.markdown).toContain("11:00");
    expect(engine.reminders.get(meeting!.id)?.nextTriggerAt).toBe(meeting!.triggerAt + 2 * 3600_000);
  });

  test("asking for the coming week lists scheduled reminders instead of searching the wiki", async () => {
    grantGroupAdministrator();
    const now = Date.now();
    engine.reminders.create({
      title: "去茶饼斋",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 2 * 3600_000,
    }, now);
    engine.reminders.create({
      title: "他人的私密安排",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_other",
      triggerAt: now + 3 * 3600_000,
    }, now);
    await orch.start();
    await connector.sendGroup("@agent 我最近一周有什么安排吗", true);

    expect(connector.sent.at(-1)?.markdown).toContain("未来 7 天的安排");
    expect(connector.sent.at(-1)?.markdown).toContain("去茶饼斋");
    expect(connector.sent.at(-1)?.markdown).not.toContain("他人的私密安排");
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("the creator can confirm a repeating reminder in natural language", async () => {
    grantGroupAdministrator();
    const now = Date.now();
    const reminder = engine.reminders.create({
      title: "确认去大同",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 3600_000,
      repeatEveryMs: 3 * 3600_000,
      untilConfirmed: true,
    }, now)!;
    await orch.start();
    await connector.sendGroup("@agent 确认去大同", true);

    expect(engine.reminders.get(reminder.id)?.status).toBe("completed");
    expect(connector.sent.at(-1)?.markdown).toContain("已完成提醒");
    expect(connector.sent.at(-1)?.markdown).toContain("确认去大同");
  });

  test("a standalone explicit confirmation still completes the only own reminder in this chat", async () => {
    const space = "personal/ou_me", chatId = "oc_dm", now = Date.now();
    const create = (title: string, chat = chatId) => engine.reminders.create({ space, chatId: chat,
      title, creatorId: "ou_me", triggerAt: now, untilConfirmed: true, repeatEveryMs: 600_000 }, now)!;
    const first = create("寄件");
    engine.reminders.markNotified(first.id, now); // Including legacy deliveries without a message ID.
    const otherChat = create("取件", "oc_different_dm");
    await orch.start();
    await connector.sendP2P("收到");
    await connector.inject({ kind: "message", chatType: "p2p", chatId, senderId: "ou_me", text: "确认",
      messageId: "om_ack_other", parentMessageId: "om_unrelated", eventId: "event_ack_other", mentionsBot: true, createdAt: now });
    expect(engine.reminders.get(first.id)?.status).toBe("scheduled");
    await connector.sendP2P("确认");
    expect(engine.reminders.get(first.id)?.status).toBe("completed");
    expect(engine.reminders.get(otherChat.id)?.status).toBe("scheduled");
    const second = create("检查发票"), third = create("复核合同");
    await connector.sendP2P("完成");
    expect(connector.sent.at(-1)?.markdown).toContain("多条待处理提醒");
    expect(engine.reminders.get(second.id)?.status).toBe("scheduled");
    expect(engine.reminders.get(third.id)?.status).toBe("scheduled");
    await connector.sendP2P("收到检查发票");
    expect(engine.reminders.get(second.id)?.status).toBe("completed");
    await connector.sendP2P("完成");
    expect(engine.reminders.get(third.id)?.status).toBe("completed");
  });

  test("confirmation prefers the exact reminder title over an ambiguous partial match", async () => {
    grantGroupAdministrator();
    const now = Date.now();
    const shorter = engine.reminders.create({
      title: "去大同",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 1800_000,
    }, now)!;
    const exact = engine.reminders.create({
      title: "确认去大同",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 3600_000,
      repeatEveryMs: 3 * 3600_000,
      untilConfirmed: true,
    }, now)!;
    await orch.start();
    await connector.sendGroup("@agent 确认去大同", true);

    expect(engine.reminders.get(shorter.id)?.status).toBe("scheduled");
    expect(engine.reminders.get(exact.id)?.status).toBe("completed");
  });

  test("the creator can cancel a scheduled reminder in natural language", async () => {
    grantGroupAdministrator();
    const now = Date.now();
    const reminder = engine.reminders.create({
      title: "去茶饼斋",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: now + 3600_000,
    }, now)!;
    await orch.start();
    await connector.sendGroup("@agent 取消去茶饼斋的提醒", true);

    expect(engine.reminders.get(reminder.id)?.status).toBe("cancelled");
    expect(connector.sent.at(-1)?.markdown).toContain("已取消提醒：去茶饼斋");
  });

  test("the creator can snooze a scheduled reminder by a duration", async () => {
    grantGroupAdministrator();
    const before = Date.now();
    const reminder = engine.reminders.create({
      title: "去茶饼斋",
      space: "team/oc_team",
      chatId: "oc_team",
      creatorId: "ou_me",
      triggerAt: before + 3600_000,
    }, before)!;
    await orch.start();
    await connector.sendGroup("@agent 把去茶饼斋的提醒延后2小时", true);

    const updated = engine.reminders.get(reminder.id)!;
    expect(updated.nextTriggerAt).toBe(before + 3 * 3600_000);
    await connector.sendGroup("@agent 把去茶饼斋的提醒延后2小时", true);
    expect(engine.reminders.get(reminder.id)?.nextTriggerAt).toBe(before + 5 * 3600_000);
    expect(connector.sent.at(-1)?.markdown).toContain("已延后提醒：去茶饼斋");
  });

  test("a reminder without a time asks for one instead of pretending it was saved", async () => {
    grantGroupAdministrator();
    await orch.start();
    await connector.sendGroup("@agent 提醒我喝水", true);

    expect(engine.reminders.list()).toEqual([]);
    expect(connector.sent.at(-1)?.markdown).toContain("没有识别到具体时间");
    expect(connector.sent.at(-1)?.markdown).toContain("明天上午 9 点");
  });

  test("asks for confirmation before creating an LLM-inferred reminder", async () => {
    grantGroupAdministrator();
    await orch.start();
    await connector.sendGroup(
      "@agent 7.22日上午七点半提醒我购买8.5日北京去苏州的火车票",
      true,
    );

    expect(engine.reminders.list()).toEqual([]);
    expect(connector.sent.at(-1)?.markdown).toContain("请确认");
    expect(connector.sent.at(-1)?.markdown).toContain("2099");
    expect(connector.sent.at(-1)?.markdown).toContain("购买8.5日北京去苏州的火车票");

    await connector.inject({
      kind: "message",
      eventId: "other-user-confirmation",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_other",
      text: "确认",
      messageId: "om_other-confirmation",
      mentionsBot: false,
      createdAt: Date.now(),
    });
    expect(engine.reminders.list()).toEqual([]);

    await connector.sendGroup("确认", false);

    expect(engine.reminders.list()).toEqual([
      expect.objectContaining({
        title: "购买8.5日北京去苏州的火车票",
        triggerAt: new Date("2099-07-22T07:30:00+08:00").getTime(),
        sourceMessageId: "om_cli-1",
        status: "scheduled",
      }),
    ]);
    expect(connector.sent.at(-1)?.markdown).toContain("已创建提醒");
  });

  test("cancels an inferred reminder candidate without creating it", async () => {
    grantGroupAdministrator();
    await orch.start();
    await connector.sendGroup(
      "@agent 7.22日上午七点半提醒我购买8.5日北京去苏州的火车票",
      true,
    );
    await connector.sendGroup("取消", false);

    expect(engine.reminders.list()).toEqual([]);
    expect(connector.sent.at(-1)?.markdown).toContain("已取消创建提醒");
  });

  test("a new unresolved reminder request supersedes an older inferred candidate", async () => {
    grantGroupAdministrator();
    await orch.start();
    await connector.sendGroup(
      "@agent 7.22日上午七点半提醒我购买8.5日北京去苏州的火车票",
      true,
    );
    await connector.sendGroup("@agent 提醒我喝水", true);
    expect(connector.sent.at(-1)?.markdown).toContain("没有识别到具体时间");

    await connector.sendGroup("确认", false);
    expect(engine.reminders.list()).toEqual([]);
  });

  test("replying 别记这条 retracts the source and does not capture the command", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_cli-1",
      senderId: "ou_me",
    });

    await orch.start();
    await connector.sendGroup("本群测试代号是北极星", false);
    await connector.sendGroup("@小强Bot 别记这条", true);

    expect(connector.sent.at(-1)?.markdown).toContain("已撤回");
    await connector.sendGroup("@小强Bot 别记这条", true);
    expect(connector.sent.at(-1)?.markdown).toContain("已经撤回过了");
    expect(
      await engine.retractMessage("team/oc_team", {
        chatId: "oc_team",
        messageId: "om_cli-1",
        requestedBy: "ou_me",
      }),
    ).toEqual({ status: "already_retracted", affectedPages: [], requeuedSourceIds: [] });
    expect((await engine.runDreamCycle("team/oc_team")).examined).toBe(0);
  });

  test("retraction without a reply target gives actionable guidance", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => undefined;
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });

    await orch.start();
    await connector.sendGroup("别记这条", true);

    expect(connector.sent.at(-1)?.markdown).toContain("请回复要撤回的那条原消息");
    expect((await engine.runDreamCycle("team/oc_team")).examined).toBe(0);
  });

  test("group retraction requires an explicit bot mention even when mentions-only is disabled", async () => {
    const reactive = connector as CliConnector & Connector;
    let resolvedTarget = false;
    reactive.resolveReplyTarget = async () => {
      resolvedTarget = true;
      return { messageId: "om_target", senderId: "ou_me" };
    };
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "all_messages",
      participationLevel: undefined,
    });

    await orch.start();
    await connector.sendGroup("别记这条", false);

    expect(connector.sent.at(-1)?.markdown).toContain("@我");
    expect(resolvedTarget).toBe(false);
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("a question containing 撤回 is not mistaken for a retraction command", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => {
      throw new Error("should not resolve a reply target for a normal question");
    };

    await orch.start();
    await connector.sendGroup("怎么撤回知识？", true);

    expect(connector.sent.at(-1)?.markdown).not.toContain("请回复要撤回的那条原消息");
    expect((await engine.runDreamCycle("team/oc_team")).examined).toBe(1);
  });

  test("retraction refuses to remove another user's message", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({ messageId: "om_other", senderId: "ou_other" });

    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "evt_other",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_other",
      text: "别人的知识",
      messageId: "om_other",
      mentionsBot: false,
      createdAt: Date.now(),
    });
    await connector.sendGroup("别记这条", true);

    expect(connector.sent.at(-1)?.markdown).toContain("只有原作者、群主或群管理员可以撤回");
    expect(
      await engine.retractMessage("team/oc_team", {
        chatId: "oc_team",
        messageId: "om_other",
        requestedBy: "ou_other",
      }),
    ).toEqual({ status: "retracted", affectedPages: [], requeuedSourceIds: [] });
    expect((await engine.runDreamCycle("team/oc_team")).examined).toBe(0);
  });

  test("group administrator can retract another user's message", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({ messageId: "om_other", senderId: "ou_other" });
    reactive.isChatAdministrator = async () => true;

    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "evt_other",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_other",
      text: "群管理员可以治理的知识",
      messageId: "om_other",
      mentionsBot: false,
      createdAt: Date.now(),
    });
    await connector.sendGroup("别记这条", true);

    expect(connector.sent.at(-1)?.markdown).toContain("已撤回");
    expect(
      await engine.retractMessage("team/oc_team", {
        chatId: "oc_team",
        messageId: "om_other",
        requestedBy: "ou_other",
      }),
    ).toEqual({ status: "already_retracted", affectedPages: [], requeuedSourceIds: [] });
  });

  test("retraction finishes rebuilding affected knowledge before confirming", async () => {
    const removedId = await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId: "oc_team",
      messageId: "om_remove",
      content: "项目代号是北极星",
    });
    const survivingId = await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId: "oc_team",
      messageId: "om_keep",
      content: "项目负责人是 Alice",
    });
    engine.registry.store("team/oc_team").index().markIngested([removedId, survivingId]);
    await engine.upsertPage("team/oc_team", {
      slug: "concepts/project-facts",
      type: "concept",
      title: "项目信息",
      summary: "项目代号与负责人",
      aliases: [],
      tags: [],
      sources: [removedId, survivingId],
      links: [],
      content: "# 项目信息\n项目代号是北极星，负责人是 Alice。\n",
      updatedAt: Date.now(),
      contentHash: "before-retraction",
    });
    // Older unrelated pending entries fill the normal 40-entry dream batch.
    // Retraction rebuild must target the surviving source instead of claiming
    // success after processing this unrelated backlog.
    for (let i = 0; i < 40; i += 1) {
      await engine.remember({
        space: "team/oc_team",
        source: "message",
        author: "ou_me",
        chatId: "oc_team",
        messageId: `om_backlog_${i}`,
        content: `待整理历史消息 ${i}`,
        createdAt: i + 1,
      });
    }
    fake.onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("operations" in props) {
        return {
          operations: [
            {
              type: "concept",
              name: "project-facts",
              title: "项目信息",
              rawIds: [survivingId],
            },
          ],
          skippedRawIds: [],
        };
      }
      return {
        title: "项目信息",
        summary: "项目负责人",
        aliases: [],
        tags: [],
        links: [],
        content: "# 项目信息\n项目负责人是 Alice。",
      };
    });
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({ messageId: "om_remove", senderId: "ou_me" });

    await orch.start();
    await connector.sendGroup("别记这条", true);

    expect(connector.sent.at(-1)?.markdown).toContain("已重新提炼");
    const rebuilt = await engine.getPage("team/oc_team", "concepts/project-facts");
    expect(rebuilt?.content).toContain("Alice");
    expect(rebuilt?.content).not.toContain("北极星");
    expect(engine.registry.store("team/oc_team").index().getRaw(survivingId)?.ingested).toBe(true);
  });

  test("shows a transient thinking reaction only for messages that get a reply", async () => {
    const events: string[] = [];
    const reactive = connector as CliConnector & Connector;
    const originalReply = connector.reply.bind(connector);
    reactive.addReaction = async (messageId, emojiType) => {
      events.push(`add:${messageId}:${emojiType}`);
      return "reaction_1";
    };
    reactive.removeReaction = async (messageId, reactionId) => {
      events.push(`remove:${messageId}:${reactionId}`);
    };
    reactive.reply = async (out) => {
      events.push("reply");
      await originalReply(out);
    };

    await orch.start();
    await connector.sendP2P("在吗");
    expect(events).toEqual([
      "add:om_cli-1:THINKING",
      "reply",
      "remove:om_cli-1:reaction_1",
    ]);

    events.length = 0;
    await connector.sendGroup("这条只需要收录", false);
    expect(events).toEqual([]);
  });

  test("shows thinking while a reply-bound attachment is still downloading", async () => {
    const slowPath = join(dir, "slow.txt");
    writeFileSync(slowPath, "x", "utf8");
    const events: string[] = [];
    let markDownloadStarted!: () => void;
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      markDownloadStarted = resolve;
    });
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });

    const reactive = connector as CliConnector & Connector;
    const originalReply = connector.reply.bind(connector);
    reactive.addReaction = async (messageId, emojiType) => {
      events.push(`add:${messageId}:${emojiType}`);
      return "reaction_attachment";
    };
    reactive.removeReaction = async (messageId, reactionId) => {
      events.push(`remove:${messageId}:${reactionId}`);
    };
    reactive.reply = async (out) => {
      events.push("reply");
      await originalReply(out);
    };

    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => {
        events.push("download:start");
        markDownloadStarted();
        await downloadGate;
        return [{
          attachment: { kind: "file" as const, ref: "file_slow", name: "slow.txt" },
          localPath: slowPath,
          sizeBytes: 1,
          cleanup: () => {
            events.push("cleanup");
          },
        }];
      },
      attachmentExtractor: async () => {
        events.push("extract");
        return "附件内容";
      },
    });
    await orch.start();

    const handling = connector.inject({
      kind: "message",
      eventId: "slow-reply-attachment",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "这个文件是什么？",
      messageId: "om_slow_attachment",
      messageType: "file",
      mentionsBot: true,
      createdAt: Date.now(),
    });
    await downloadStarted;
    const eventsWhileDownloading = [...events];

    releaseDownload();
    await handling;

    expect(eventsWhileDownloading).toEqual([
      "add:om_slow_attachment:THINKING",
      "download:start",
    ]);
    expect(events).toEqual([
      "add:om_slow_attachment:THINKING",
      "download:start",
      "extract",
      "cleanup",
      "reply",
      "remove:om_slow_attachment:reaction_attachment",
    ]);
    expect(connector.sent).toHaveLength(1);
  });

  test("cold-start question appends honest nudge (Q3)", async () => {
    await orch.start();
    // no pages exist -> ask returns general; runtime appends cold-start note
    await connector.sendP2P("公司年会是什么时候？");
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("知识库还是空的");
  });

  test("cold-start Agent-workdir answer is not mislabeled as missing knowledge", async () => {
    engine.askWithExecutionPlan = async () => ({
      answer: "后端由 Alice 负责。",
      source: "general",
      context: "agent-workdir",
      citations: [],
      gaps: ["知识库中暂无相关记录"],
    });
    await orch.start();

    await connector.sendP2P("谁负责后端？");

    expect(connector.sent[0]!.markdown).toEndWith("后端由 Alice 负责。");
    expect(connector.sent[0]!.markdown).not.toContain("尚缺");
    expect(connector.sent[0]!.markdown).not.toContain("知识库还是空的");
  });

  test("command '重新提炼' triggers a dream cycle", async () => {
    // seed one raw so the dream cycle has something (and won't call LLM on empty)
    await engine.remember({ space: "personal/ou_me", source: "message", content: "x" });
    // queue an analyze result for the triggered dream cycle
    fake.queueJSON({ operations: [], skippedRawIds: [] });
    await orch.start();
    await connector.sendP2P("帮我重新提炼一下知识");
    expect(connector.sent[0]!.markdown).toContain("重新提炼");
    expect(engine.registry.store("personal/ou_me").index().countRaw()).toBe(1);
  });

  test("duplicate eventId is dropped", async () => {
    await orch.start();
    const dup = {
      kind: "message" as const,
      eventId: "dup-1",
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "在吗",
      messageId: "om_x",
      mentionsBot: true,
      createdAt: Date.now(),
    };
    await orch.enqueue(dup);
    await orch.enqueue(dup);
    // only one reply for the greeting
    expect(connector.sent.length).toBe(1);
  });

  test("redelivered messages are deduplicated by messageId even when eventId changes", async () => {
    await orch.start();
    const message = {
      kind: "message" as const,
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "在吗",
      messageId: "om_redelivered",
      mentionsBot: true,
      createdAt: Date.now(),
    };

    await orch.enqueue({ ...message, eventId: "delivery-1" });
    await orch.enqueue({ ...message, eventId: "delivery-2" });

    expect(connector.sent).toHaveLength(1);
    expect(engine.chatRuns.list("personal/ou_me")).toHaveLength(1);
  });

  test("a message can be redelivered after its first in-process attempt fails", async () => {
    const remember = engine.remember.bind(engine);
    let rememberAttempts = 0;
    engine.remember = async (entry) => {
      rememberAttempts += 1;
      if (rememberAttempts === 1) throw new Error("temporary capture failure");
      return remember(entry);
    };
    const message = {
      kind: "message" as const,
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "在吗",
      messageId: "om_retry_after_failure",
      mentionsBot: true,
      createdAt: Date.now(),
    };
    await orch.start();

    await expect(orch.enqueue({ ...message, eventId: "failed-delivery" }))
      .rejects.toThrow("temporary capture failure");
    await orch.enqueue({ ...message, eventId: "redelivery" });

    expect(rememberAttempts).toBe(2);
    expect(connector.sent).toHaveLength(1);
    expect(engine.chatRuns.list("personal/ou_me")).toHaveLength(1);
  });

  test("a task mutation is not replayed when its reply fails and the message is redelivered", async () => {
    const deliver = connector.reply.bind(connector);
    connector.reply = async () => {
      throw new Error("task reply delivery failed");
    };
    const message = {
      kind: "message" as const,
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "/task new 去重审计",
      messageId: "om_task_mutation_redelivery",
      mentionsBot: true,
      createdAt: Date.now(),
    };
    await orch.start();

    await expect(orch.enqueue({ ...message, eventId: "task-mutation-first" }))
      .rejects.toThrow("task reply delivery failed");
    expect(engine.tasks.list().filter((task) => task.name === "去重审计")).toHaveLength(1);

    connector.reply = deliver;
    await orch.enqueue({ ...message, eventId: "task-mutation-redelivery" });

    expect(engine.tasks.list().filter((task) => task.name === "去重审计")).toHaveLength(1);
    expect(connector.sent).toHaveLength(0);
  });

  test("a captured-only smart-group message is not reclassified after restart", async () => {
    const message = {
      kind: "message" as const,
      chatType: "group" as const,
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "这是一条只应收录的普通群消息。",
      messageId: "om_captured_only_restart",
      mentionsBot: false,
      createdAt: 100,
    };
    await orch.start();
    await orch.enqueue({ ...message, eventId: "captured-only-first" });

    expect(connector.sent).toHaveLength(0);
    expect(engine.registry.store("team/oc_team").index().findRawsByMessageId(
      message.messageId,
      message.chatId,
    )).toHaveLength(1);
    await orch.stop();
    engine.close();

    let classificationCalls = 0;
    fake = new FakeLlm().onJSON(() => {
      classificationCalls += 1;
      return {
        participationScore: 100,
        disruptionRisk: 0,
        reason: "drifted classifier would now respond",
      };
    });
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    let providerCalls = 0;
    engine.askWithExecutionPlan = async () => {
      providerCalls += 1;
      return {
        answer: "must not be sent",
        source: "general",
        citations: [],
      };
    };
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();

    await orch.enqueue({ ...message, eventId: "captured-only-after-restart" });

    expect(classificationCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(connector.sent).toHaveLength(0);
    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(0);
  });

  test("a persisted positive smart-group decision resumes after restart without reclassification", async () => {
    const message = {
      kind: "message" as const,
      chatType: "group" as const,
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "谁负责后端服务？",
      messageId: "om_positive_smart_restart",
      mentionsBot: false,
      createdAt: 100,
    };
    const positive = new FakeLlm().onJSON(() => ({
      participationScore: 100,
      disruptionRisk: 0,
      reason: "应该回答",
    }));
    orch = new Orchestrator({ engine, connector, llm: positive });
    const mutableChatRuns = engine.chatRuns as unknown as {
      start: typeof engine.chatRuns.start;
    };
    const originalStart = engine.chatRuns.start.bind(engine.chatRuns);
    mutableChatRuns.start = () => {
      throw new Error("simulated crash before Chat Run persistence");
    };
    await orch.start();
    await expect(orch.enqueue({ ...message, eventId: "positive-smart-before-crash" }))
      .rejects.toThrow("simulated crash before Chat Run persistence");
    mutableChatRuns.start = originalStart;

    expect(engine.registry.store("team/oc_team").index().findRawsByMessageId(
      message.messageId,
      message.chatId,
    )).toEqual([
      expect.objectContaining({ agentHandled: true }),
    ]);
    await orch.stop();
    engine.close();

    let classificationCalls = 0;
    fake = new FakeLlm().onJSON(() => {
      classificationCalls += 1;
      throw new Error("durable response decision must not be reclassified");
    });
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    let providerCalls = 0;
    engine.askWithExecutionPlan = async () => {
      providerCalls += 1;
      return {
        answer: "后端由 Alice 负责。",
        source: "general",
        citations: [],
      };
    };
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();

    await orch.enqueue({ ...message, eventId: "positive-smart-after-restart" });

    expect(classificationCalls).toBe(0);
    expect(providerCalls).toBe(1);
    expect(connector.sent).toHaveLength(1);
    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(1);
  });

  test("a smart-group response does not reach the provider when its durable decision cannot be marked", async () => {
    const positive = new FakeLlm().onJSON(() => ({
      participationScore: 100,
      disruptionRisk: 0,
      reason: "应该回答",
    }));
    orch = new Orchestrator({ engine, connector, llm: positive });
    engine.markRawAgentHandled = async () => false;
    let providerCalls = 0;
    engine.askWithExecutionPlan = async () => {
      providerCalls += 1;
      return {
        answer: "不应发送",
        source: "general",
        citations: [],
      };
    };
    const message = {
      kind: "message" as const,
      chatType: "group" as const,
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "谁负责后端服务？",
      messageId: "om_smart_mark_failure",
      mentionsBot: false,
      createdAt: 100,
    };
    await orch.start();

    await expect(orch.enqueue({ ...message, eventId: "smart-mark-failure" }))
      .rejects.toThrow("failed to persist smart-group response decision");

    expect(providerCalls).toBe(0);
    expect(connector.sent).toHaveLength(0);
    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(0);
  });

  test("messageId deduplication survives an application restart", async () => {
    const firstDelivery = {
      kind: "message" as const,
      eventId: "before-restart",
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "在吗",
      messageId: "om_restart_redelivery",
      mentionsBot: true,
      createdAt: 100,
    };
    await orch.start();
    await connector.inject(firstDelivery);
    await orch.stop();
    engine.close();

    fake = makeFake();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();
    await connector.inject({ ...firstDelivery, eventId: "after-restart" });

    expect(connector.sent).toHaveLength(0);
    expect(engine.chatRuns.list("personal/ou_me")).toHaveLength(1);
    expect(engine.registry.store("personal/ou_me").index().findRawsByMessageId(
      "om_restart_redelivery",
      "oc_dm",
    )).toHaveLength(1);
  });

  test("a retracted message redelivery stays deleted after an application restart", async () => {
    const original = {
      kind: "message" as const,
      eventId: "before-retraction",
      chatType: "p2p" as const,
      chatId: "oc_dm",
      senderId: "ou_me",
      text: "公司年会是什么时候？",
      messageId: "om_retracted_redelivery",
      mentionsBot: true,
      createdAt: 100,
    };
    await orch.start();
    await connector.inject(original);
    await orch.stop();
    expect(await engine.retractMessage("personal/ou_me", {
      chatId: original.chatId,
      messageId: original.messageId,
      requestedBy: original.senderId,
    })).toEqual(expect.objectContaining({ status: "retracted" }));
    engine.close();

    fake = makeFake();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    orch = new Orchestrator({ engine, connector, llm: fake });
    await orch.start();
    await connector.inject({ ...original, eventId: "after-retraction-restart" });

    expect(connector.sent).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
    expect(engine.chatRuns.list("personal/ou_me")).toHaveLength(0);
    expect(engine.registry.store("personal/ou_me").index().findRawsByMessageId(
      original.messageId,
      original.chatId,
    )).toHaveLength(0);
  });

  test("one Feishu topic reuses one provider-native session while other topics stay isolated", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Topic Agent",
      provider: "codex",
      model: "gpt-5.6-sol",
      instruction: "Continue the topic naturally.",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
      resolveReplyTarget: async (messageId) => messageId === "om_topic_a_reply"
        ? {
            messageId: "om_external_reply_target",
            senderId: "ou_carol",
            text: "这段内容只存在于当前显式回复目标里。",
            messageType: "text",
          }
        : undefined,
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const firstSessionId = "11111111-2222-4333-8444-555555555555";
    const secondSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherSessionId = "99999999-8888-4777-8666-555555555555";
    const recoveredSessionId = "12345678-1234-4234-8234-123456789abc";
    const sessionIds = [firstSessionId, secondSessionId, otherSessionId];
    const calls: Array<{ spaces: SpaceId[]; nativeSession: unknown }> = [];
    const questions: string[] = [];
    engine.askWithExecutionPlan = async (spaces, question, _plan, _evidence, opts) => {
      calls.push({ spaces: [...spaces], nativeSession: opts?.nativeSession });
      questions.push(question);
      if (calls.length === 4) {
        throw new Error(`no rollout found for thread id ${secondSessionId}`);
      }
      return {
        answer: `answer ${calls.length}`,
        source: "general",
        citations: [],
        ...(opts?.nativeSession
          ? {
              nativeSessionId: calls.length === 5
                ? recoveredSessionId
                : sessionIds[calls.length - 1]!,
            }
          : {}),
      };
    };
    await engine.upsertPage("personal/ou_alice", {
      slug: "private/alice-note",
      type: "concept",
      title: "Alice private note",
      summary: "Only Alice can read this page.",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "# Alice private note\nThis must not affect a shared topic.\n",
      updatedAt: Date.now(),
      contentHash: "private",
    });
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_carol",
      chatId: "oc_team",
      messageId: "om_other_topic_attachment",
      content: "另一话题附件里的机密方案：不应注入当前原生话题。",
      attachments: [{ kind: "file", ref: "file_other_topic", name: "other-topic.txt" }],
      createdAt: 90,
    });
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "topic-a-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 刚才附件里的方案你怎么看？",
      messageId: "om_topic_a_root",
      mentionsBot: true,
      createdAt: 100,
    });
    await transport.inject({
      kind: "message",
      eventId: "topic-a-reply-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 你怎么看？",
      messageId: "om_topic_a_reply",
      rootMessageId: "om_topic_a_root",
      threadId: "omt_topic_a",
      parentMessageId: "om_topic_a_root",
      mentionsBot: true,
      createdAt: 110,
    });
    await transport.inject({
      kind: "message",
      eventId: "topic-b-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 分析另一个方案",
      messageId: "om_topic_b_root",
      mentionsBot: true,
      createdAt: 120,
    });
    await transport.inject({
      kind: "message",
      eventId: "topic-a-missing-thread-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 再补充一点",
      messageId: "om_topic_a_missing_thread",
      rootMessageId: "om_topic_a_root",
      threadId: "omt_topic_a",
      parentMessageId: "om_topic_a_reply",
      mentionsBot: true,
      createdAt: 130,
    });
    await transport.inject({
      kind: "message",
      eventId: "topic-a-recovered-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 从这里重新开始",
      messageId: "om_topic_a_recovered",
      rootMessageId: "om_topic_a_root",
      threadId: "omt_topic_a",
      parentMessageId: "om_topic_a_missing_thread",
      mentionsBot: true,
      createdAt: 140,
    });

    expect(calls).toEqual([
      { spaces: ["team/oc_team"], nativeSession: { mode: "start" } },
      {
        spaces: ["team/oc_team"],
        nativeSession: { mode: "fork", id: firstSessionId },
      },
      { spaces: ["team/oc_team"], nativeSession: { mode: "start" } },
      {
        spaces: ["team/oc_team"],
        nativeSession: { mode: "fork", id: secondSessionId },
      },
      { spaces: ["team/oc_team"], nativeSession: { mode: "start" } },
    ]);
    expect(transport.sent.map((reply) => reply.replyToMessageId)).toEqual([
      "om_topic_a_root",
      "om_topic_a_reply",
      "om_topic_b_root",
      "om_topic_a_missing_thread",
      "om_topic_a_recovered",
    ]);
    expect(transport.sent[0]?.markdown).toContain("知识库还是空的");
    expect(questions[0]).not.toContain("另一话题附件里的机密方案");
    expect(questions[0]).not.toContain("最近的附件或文档");
    expect(questions[1]).toContain("这段内容只存在于当前显式回复目标里。");
    expect(engine.chatRuns.list("team/oc_team").filter((run) => run.status === "failed"))
      .toHaveLength(1);
  });

  test("a native-session capability failure preserves the last committed topic head", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Capability Failure Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const parentSessionId = "11111111-2222-4333-8444-555555555555";
    const recoveredSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      if (nativeSessions.length === 2) {
        throw new Error("Provider-native sessions are unavailable for this Codex CLI");
      }
      return {
        answer: `answer ${nativeSessions.length}`,
        source: "general",
        citations: [],
        nativeSessionId: nativeSessions.length === 1 ? parentSessionId : recoveredSessionId,
      };
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "capability-topic-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出初始方案",
      messageId: "om_capability_topic_root",
      mentionsBot: true,
      createdAt: 100,
    });
    await transport.inject({
      kind: "message",
      eventId: "capability-topic-failure-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 继续",
      messageId: "om_capability_topic_failure",
      rootMessageId: "om_capability_topic_root",
      threadId: "omt_capability_topic",
      parentMessageId: "om_capability_topic_root",
      mentionsBot: true,
      createdAt: 110,
    });
    await transport.inject({
      kind: "message",
      eventId: "capability-topic-retry-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 再试一次",
      messageId: "om_capability_topic_retry",
      rootMessageId: "om_capability_topic_root",
      threadId: "omt_capability_topic",
      parentMessageId: "om_capability_topic_failure",
      mentionsBot: true,
      createdAt: 120,
    });

    expect(nativeSessions).toEqual([
      { mode: "start" },
      { mode: "fork", id: parentSessionId },
      { mode: "fork", id: parentSessionId },
    ]);
    expect(engine.chatRuns.list("team/oc_team").find((run) =>
      run.messageId === "om_capability_topic_failure"
    )).toEqual(expect.objectContaining({ status: "failed" }));
    expect(transport.sent.map((reply) => reply.replyToMessageId)).toEqual([
      "om_capability_topic_root",
      "om_capability_topic_failure",
      "om_capability_topic_retry",
    ]);
  });

  test("a transient atomic native-session failure is retried without preserving the missing parent", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Atomic Missing Parent Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const firstTransport = connector;
    const firstFeishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => firstTransport.start(onEvent),
      stop: () => firstTransport.stop(),
      reply: (out) => firstTransport.reply(out),
      notice: (chatId, markdown, opts) => firstTransport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: firstFeishuConnector, llm: fake });
    const parentSessionId = "11111111-2222-4333-8444-555555555555";
    const store = engine.chatRuns as unknown as {
      persist: (...args: unknown[]) => void;
    };
    const persist = store.persist.bind(engine.chatRuns);
    let failNextPersist = false;
    let injectedPersistFailures = 0;
    store.persist = (...args) => {
      if (failNextPersist && injectedPersistFailures === 0) {
        injectedPersistFailures += 1;
        throw new Error("simulated first atomic persistence failure");
      }
      persist(...args);
    };
    let providerCalls = 0;
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      providerCalls += 1;
      if (providerCalls === 1) {
        return {
          answer: "initial answer",
          source: "general",
          citations: [],
          nativeSessionId: parentSessionId,
        };
      }
      failNextPersist = true;
      throw new Error(`no rollout found for thread id ${parentSessionId}`);
    };
    await orch.start();

    await firstTransport.inject({
      kind: "message",
      eventId: "atomic-parent-root",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出初始结论",
      messageId: "om_atomic_parent_root",
      mentionsBot: true,
      createdAt: 100,
    });
    await firstTransport.inject({
      kind: "message",
      eventId: "atomic-parent-missing",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 继续",
      messageId: "om_atomic_parent_missing",
      rootMessageId: "om_atomic_parent_root",
      threadId: "omt_atomic_parent",
      parentMessageId: "om_atomic_parent_root",
      mentionsBot: true,
      createdAt: 110,
    });

    expect(injectedPersistFailures).toBe(1);
    expect(engine.chatRuns.list("team/oc_team").find((run) =>
      run.messageId === "om_atomic_parent_missing"
    )).toEqual(expect.objectContaining({
      status: "failed",
      error: expect.objectContaining({
        message: "no rollout found for thread id [redacted-id]",
      }),
    }));
    await orch.stop();
    engine.close();

    fake = makeFake();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    const restartedTransport = connector;
    const restartedFeishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => restartedTransport.start(onEvent),
      stop: () => restartedTransport.stop(),
      reply: (out) => restartedTransport.reply(out),
      notice: (chatId, markdown, opts) => restartedTransport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: restartedFeishuConnector, llm: fake });
    let restartedNativeSession: unknown;
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      restartedNativeSession = opts?.nativeSession;
      return {
        answer: "answer after restart",
        source: "general",
        citations: [],
        nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      };
    };
    await orch.start();
    await restartedTransport.inject({
      kind: "message",
      eventId: "atomic-parent-after-restart",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 重新开始",
      messageId: "om_atomic_parent_after_restart",
      rootMessageId: "om_atomic_parent_root",
      threadId: "omt_atomic_parent",
      parentMessageId: "om_atomic_parent_missing",
      mentionsBot: true,
      createdAt: 120,
    });

    expect(restartedNativeSession).toEqual({ mode: "start" });
  });

  test.each([false, true])("Chat persists observed execution evidence with its outcome (failure=%s)", async (fail) => {
    const observed = { source: "codex-jsonl" as const, events: [], truncated: false };
    fake.onText(opts => {
      opts.onExecutionEvidence?.(observed);
      if (fail) throw new Error("provider failed");
      return "分析完成";
    });
    await orch.start();
    await connector.inject({
      kind: "message", eventId: "audit-event", chatType: "group", chatId: "oc_team",
      senderId: "ou_alice", text: "@agent 分析本周的发布问题", messageId: "om_audit",
      mentionsBot: true, createdAt: 100,
    });
    const run = engine.chatRuns.list("team/oc_team")[0]!;
    expect(run.status).toBe(fail ? "failed" : "succeeded");
    expect(run.executionEvidence).toEqual({ calls: [observed], truncated: false });
    expect(run.executionPlan?.skillMode).toBe("all");
  });

  test("fails closed without a stateless retry when native topic isolation is unavailable", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Fallback Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const nativeSessions: unknown[] = [];
    const spacesSeen: SpaceId[][] = [];
    engine.askWithExecutionPlan = async (spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      spacesSeen.push([...spaces]);
      // This host cannot prove the isolation profile, so every native attempt
      // fails the preflight exactly like the real provider does.
      if (opts?.nativeSession) {
        throw new ProviderPreparationError({ stage: "native-session", reason: "protected-root-readable", exitCode: 75 });
      }
      return { answer: "stateless answer", source: "general", citations: [] };
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "fallback-topic-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出方案",
      messageId: "om_fallback_topic_root",
      mentionsBot: true,
      createdAt: 100,
    });

    // No second invocation is allowed after the native preflight fails.
    expect(nativeSessions).toEqual([{ mode: "start" }]);
    expect(spacesSeen).toEqual([["team/oc_team"]]);

    const runs = engine.chatRuns.list("team/oc_team");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
    expect(runs[0]!.executionPlan?.skillMode).toBe("all");
    expect(runs[0]!.executionEvidence?.preparationFailure).toEqual({ stage: "native-session", reason: "protected-root-readable", exitCode: 75 });
    // The frozen topic plan stays on the Run as immutable evidence of what was
    // requested; what must not survive is a committed session another turn could
    // fork from.
    expect(engine.chatRuns.topicNativeSessionForRun(runs[0]!.id)).toBeDefined();
    expect(runs[0]!.output).toBeUndefined();
    // A second turn in the same topic must start fresh rather than fork from a
    // session this host never established.
    expect(engine.chatRuns.prepareTopicNativeSession(runs[0]!.id)).toBeUndefined();
  });

  test("a genuine provider failure is not masked by the stateless fallback", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Fallback Guard Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    let attempts = 0;
    engine.askWithExecutionPlan = async () => {
      attempts += 1;
      // Unrelated to isolation: must fail the run rather than silently retry.
      throw new Error("provider codex returned turn.failed");
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "fallback-guard-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出方案",
      messageId: "om_fallback_guard",
      mentionsBot: true,
      createdAt: 100,
    });

    expect(attempts).toBe(1);
    const runs = engine.chatRuns.list("team/oc_team");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
    expect(runs[0]!.output ?? "").not.toContain("本轮未使用话题上下文");
  });
  test("a static Feishu topic control reply breaks the native conversation chain", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Static Topic Reply Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
      isChatAdministrator: async () => false,
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const firstSessionId = "11111111-2222-4333-8444-555555555555";
    const restartedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: "topic answer",
        source: "general",
        citations: [],
        ...(opts?.nativeSession
          ? {
              nativeSessionId: nativeSessions.length === 1
                ? firstSessionId
                : restartedSessionId,
            }
          : {}),
      };
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "static-topic-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出初始方案",
      messageId: "om_static_topic_root",
      mentionsBot: true,
      createdAt: 100,
    });
    await transport.inject({
      kind: "message",
      eventId: "static-topic-control-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent /task new 不应创建",
      messageId: "om_static_topic_control",
      rootMessageId: "om_static_topic_root",
      threadId: "omt_static_topic",
      parentMessageId: "om_static_topic_root",
      mentionsBot: true,
      createdAt: 110,
    });
    await transport.inject({
      kind: "message",
      eventId: "static-topic-next-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 从这里继续分析",
      messageId: "om_static_topic_next",
      rootMessageId: "om_static_topic_root",
      threadId: "omt_static_topic",
      parentMessageId: "om_static_topic_control",
      mentionsBot: true,
      createdAt: 120,
    });

    expect(nativeSessions).toEqual([{ mode: "start" }, { mode: "start" }]);
    expect(transport.sent[1]?.markdown).toBe("只有群主或群管理员可以管理本群任务。");
    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(2);
  });

  test("a failed Feishu delivery cannot leave an unseen Provider turn as the topic head", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Failed Delivery Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    let failFirstDelivery = true;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: async (out) => {
        if (failFirstDelivery && out.replyToMessageId === "om_failed_delivery_root") {
          failFirstDelivery = false;
          throw new Error("Feishu delivery unavailable");
        }
        await transport.reply(out);
      },
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const unseenSessionId = "11111111-2222-4333-8444-555555555555";
    const restartedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: `provider answer ${nativeSessions.length}`,
        source: "general",
        citations: [],
        nativeSessionId: nativeSessions.length === 1
          ? unseenSessionId
          : restartedSessionId,
      };
    };
    await orch.start();

    await expect(transport.inject({
      kind: "message",
      eventId: "failed-delivery-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出初始结论",
      messageId: "om_failed_delivery_root",
      mentionsBot: true,
      createdAt: 100,
    })).rejects.toThrow("Feishu delivery unavailable");
    expect(engine.chatRuns.list("team/oc_team").find((run) =>
      run.messageId === "om_failed_delivery_root"
    )).toEqual(expect.objectContaining({
      status: "succeeded",
      delivery: expect.objectContaining({ status: "failed" }),
    }));

    await transport.inject({
      kind: "message",
      eventId: "failed-delivery-next-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 重新开始分析",
      messageId: "om_failed_delivery_next",
      rootMessageId: "om_failed_delivery_root",
      threadId: "omt_failed_delivery",
      parentMessageId: "om_failed_delivery_root",
      mentionsBot: true,
      createdAt: 110,
    });

    expect(nativeSessions).toEqual([{ mode: "start" }, { mode: "start" }]);
  });

  test("an unpersisted Feishu delivery success cannot be reused as a Provider topic head", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Ambiguous Delivery Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const firstSessionId = "11111111-2222-4333-8444-555555555555";
    const restartedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: `provider answer ${nativeSessions.length}`,
        source: "general",
        citations: [],
        nativeSessionId: nativeSessions.length === 1
          ? firstSessionId
          : restartedSessionId,
      };
    };
    const persistDeliverySent = engine.chatRuns.deliverySent.bind(engine.chatRuns);
    let failFirstDeliveryCommit = true;
    engine.chatRuns.deliverySent = (runId, sentAt) => {
      if (failFirstDeliveryCommit) {
        failFirstDeliveryCommit = false;
        throw new Error("disk unavailable after Feishu delivery");
      }
      return persistDeliverySent(runId, sentAt);
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "ambiguous-delivery-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出初始结论",
      messageId: "om_ambiguous_delivery_root",
      mentionsBot: true,
      createdAt: 100,
    });
    expect(engine.chatRuns.list("team/oc_team").find((run) =>
      run.messageId === "om_ambiguous_delivery_root"
    )?.delivery.status).toBe("pending");

    await transport.inject({
      kind: "message",
      eventId: "ambiguous-delivery-next-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 重新开始分析",
      messageId: "om_ambiguous_delivery_next",
      rootMessageId: "om_ambiguous_delivery_root",
      threadId: "omt_ambiguous_delivery",
      parentMessageId: "om_ambiguous_delivery_root",
      mentionsBot: true,
      createdAt: 110,
    });

    expect(nativeSessions).toEqual([{ mode: "start" }, { mode: "start" }]);
    expect(transport.sent).toHaveLength(2);
  });

  test("retrying an older undelivered Feishu reply clears the newer topic head before sending", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Delayed Static Reply Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    let failInitialReply = true;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: async (out) => {
        if (failInitialReply && out.replyToMessageId === "om_delayed_static_h1") {
          failInitialReply = false;
          throw new Error("initial H1 delivery failed");
        }
        await transport.reply(out);
      },
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const h2SessionId = "11111111-2222-4333-8444-555555555555";
    const h3SessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: `provider answer ${nativeSessions.length}`,
        source: "general",
        citations: [],
        nativeSessionId: nativeSessions.length === 1 ? h2SessionId : h3SessionId,
      };
    };
    await orch.start();

    await expect(transport.inject({
      kind: "message",
      eventId: "delayed-static-h1",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 在吗",
      messageId: "om_delayed_static_h1",
      mentionsBot: true,
      createdAt: 100,
    })).rejects.toThrow("initial H1 delivery failed");
    const h1 = engine.chatRuns.list("team/oc_team").find((run) =>
      run.messageId === "om_delayed_static_h1"
    )!;
    expect(h1).toEqual(expect.objectContaining({
      status: "succeeded",
      delivery: expect.objectContaining({ status: "failed" }),
    }));

    await transport.inject({
      kind: "message",
      eventId: "delayed-static-h2",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 给出新结论",
      messageId: "om_delayed_static_h2",
      rootMessageId: "om_delayed_static_h1",
      threadId: "omt_delayed_static",
      parentMessageId: "om_delayed_static_h1",
      mentionsBot: true,
      createdAt: 110,
    });
    expect(nativeSessions).toEqual([{ mode: "start" }]);

    const invalidate = engine.chatRuns.invalidateTopicNativeSessions.bind(engine.chatRuns);
    let cleanupAttempts = 0;
    engine.chatRuns.invalidateTopicNativeSessions = (...args) => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw new Error("topic head persistence failed");
      return invalidate(...args);
    };
    await expect(orch.retryChatRun(h1.id)).rejects.toThrow("topic head persistence failed");
    expect(transport.sent.map((reply) => reply.replyToMessageId)).toEqual([
      "om_delayed_static_h2",
    ]);

    await orch.retryChatRun(h1.id);
    await transport.inject({
      kind: "message",
      eventId: "delayed-static-h3",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 再继续",
      messageId: "om_delayed_static_h3",
      rootMessageId: "om_delayed_static_h1",
      threadId: "omt_delayed_static",
      parentMessageId: "om_delayed_static_h2",
      mentionsBot: true,
      createdAt: 120,
    });

    expect(nativeSessions).toEqual([{ mode: "start" }, { mode: "start" }]);
  });

  test("retraction invalidates reply-context history before its static confirmation", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Retraction Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const firstTransport = connector;
    const sourceText = "A 中的内容只会通过 B 的显式回复上下文进入 Provider。";
    const firstFeishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => firstTransport.start(onEvent),
      stop: () => firstTransport.stop(),
      reply: (out) => firstTransport.reply(out),
      notice: (chatId, markdown, opts) => firstTransport.notice(chatId, markdown, opts),
      resolveReplyTarget: async (messageId) =>
        ["om_retraction_context_answer", "om_retraction_context_command"].includes(messageId)
          ? {
              messageId: "om_retraction_context_source",
              senderId: "ou_alice",
              text: sourceText,
              messageType: "text",
            }
          : undefined,
    };
    orch = new Orchestrator({ engine, connector: firstFeishuConnector, llm: fake });
    const firstSessionId = "11111111-2222-4333-8444-555555555555";
    let firstQuestion = "";
    let firstNativeSession: unknown;
    engine.askWithExecutionPlan = async (_spaces, question, _plan, _evidence, opts) => {
      firstQuestion = question;
      firstNativeSession = opts?.nativeSession;
      return {
        answer: "first topic answer",
        source: "general",
        citations: [],
        nativeSessionId: firstSessionId,
      };
    };
    await orch.start();

    await firstTransport.inject({
      kind: "message",
      eventId: "retraction-context-source-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: sourceText,
      messageId: "om_retraction_context_source",
      mentionsBot: false,
      createdAt: 100,
    });
    await firstTransport.inject({
      kind: "message",
      eventId: "retraction-context-answer-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 分析这条",
      messageId: "om_retraction_context_answer",
      rootMessageId: "om_retraction_context_other_root",
      threadId: "omt_retraction_context_other",
      parentMessageId: "om_retraction_context_source",
      mentionsBot: true,
      createdAt: 110,
    });
    expect(firstNativeSession).toEqual({ mode: "start" });
    expect(firstQuestion).toContain(sourceText);
    expect(engine.chatRuns.list("team/oc_team")).toHaveLength(1);

    const retractMessage = engine.retractMessage.bind(engine);
    engine.retractMessage = async (space, request) => {
      await retractMessage(space, request);
      throw new Error("simulated crash before static retraction confirmation");
    };
    await expect(firstTransport.inject({
      kind: "message",
      eventId: "retraction-context-command-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 别记这条",
      messageId: "om_retraction_context_command",
      rootMessageId: "om_retraction_context_source",
      threadId: "omt_retraction_context",
      parentMessageId: "om_retraction_context_answer",
      mentionsBot: true,
      createdAt: 120,
    })).rejects.toThrow("simulated crash before static retraction confirmation");
    expect(firstTransport.sent).toHaveLength(1);
    await orch.stop();
    engine.close();

    fake = makeFake();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    connector = new CliConnector({ groupChatId: "oc_team", p2pChatId: "oc_dm", userId: "ou_me" });
    const restartedTransport = connector;
    const restartedFeishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => restartedTransport.start(onEvent),
      stop: () => restartedTransport.stop(),
      reply: (out) => restartedTransport.reply(out),
      notice: (chatId, markdown, opts) => restartedTransport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: restartedFeishuConnector, llm: fake });
    let restartedNativeSession: unknown;
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      restartedNativeSession = opts?.nativeSession;
      return {
        answer: "answer after restart",
        source: "general",
        citations: [],
        nativeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      };
    };
    await orch.start();
    await restartedTransport.inject({
      kind: "message",
      eventId: "retraction-context-after-restart-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 从已撤回内容之后重新开始",
      messageId: "om_retraction_context_after_restart",
      rootMessageId: "om_retraction_context_other_root",
      threadId: "omt_retraction_context_other",
      parentMessageId: "om_retraction_context_answer",
      mentionsBot: true,
      createdAt: 130,
    });

    expect(restartedNativeSession).toEqual({ mode: "start" });
  });

  test("Claude Feishu topic turns remain stateless", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const agent = engine.agents.create({
      name: "Stateless Claude Topic Agent",
      provider: "claude",
      model: "claude-sonnet-4-5",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: agent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const nativeSessions: unknown[] = [];
    const unexpectedSessionIds = [
      "11111111-2222-4333-8444-555555555555",
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ];
    engine.askWithExecutionPlan = async (_spaces, _question, _plan, _evidence, opts) => {
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: "stateless Claude answer",
        source: "general",
        citations: [],
        ...(opts?.nativeSession
          ? { nativeSessionId: unexpectedSessionIds[nativeSessions.length - 1] }
          : {}),
      };
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "claude-topic-root-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出方案",
      messageId: "om_claude_topic_root",
      mentionsBot: true,
      createdAt: 100,
    });
    await transport.inject({
      kind: "message",
      eventId: "claude-topic-reply-event",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 继续分析",
      messageId: "om_claude_topic_reply",
      rootMessageId: "om_claude_topic_root",
      threadId: "omt_claude_topic",
      parentMessageId: "om_claude_topic_root",
      mentionsBot: true,
      createdAt: 110,
    });

    expect(nativeSessions).toEqual([undefined, undefined]);
    expect(engine.chatRuns.list("team/oc_team").every((run) =>
      engine.chatRuns.topicNativeSessionForRun(run.id) === undefined
    )).toBeTrue();
  });

  test("a stateless Provider turn breaks an older Codex topic chain before execution", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const codexAgent = engine.agents.create({
      name: "Codex Topic Agent",
      provider: "codex",
      model: "gpt-5.4",
      visibility: "Team",
    });
    const claudeAgent = engine.agents.create({
      name: "Claude Topic Agent",
      provider: "claude",
      model: "claude-sonnet-4-5",
      visibility: "Team",
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: codexAgent.id });
    const transport = connector;
    const feishuConnector: Connector = {
      name: "feishu",
      start: (onEvent) => transport.start(onEvent),
      stop: () => transport.stop(),
      reply: (out) => transport.reply(out),
      notice: (chatId, markdown, opts) => transport.notice(chatId, markdown, opts),
    };
    orch = new Orchestrator({ engine, connector: feishuConnector, llm: fake });
    const firstSessionId = "11111111-2222-4333-8444-555555555555";
    const restartedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const providers: Array<string | undefined> = [];
    const nativeSessions: unknown[] = [];
    engine.askWithExecutionPlan = async (_spaces, _question, plan, _evidence, opts) => {
      providers.push(plan.provider);
      nativeSessions.push(opts?.nativeSession);
      return {
        answer: `answer ${providers.length}`,
        source: "general",
        citations: [],
        ...(opts?.nativeSession
          ? {
              nativeSessionId: providers.length === 1
                ? firstSessionId
                : restartedSessionId,
            }
          : {}),
      };
    };
    await orch.start();

    await transport.inject({
      kind: "message",
      eventId: "provider-switch-codex-root",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 给出 Codex 结论",
      messageId: "om_provider_switch_root",
      mentionsBot: true,
      createdAt: 100,
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: claudeAgent.id });
    await transport.inject({
      kind: "message",
      eventId: "provider-switch-claude-middle",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_bob",
      text: "@agent 用 Claude 补充",
      messageId: "om_provider_switch_middle",
      rootMessageId: "om_provider_switch_root",
      threadId: "omt_provider_switch",
      parentMessageId: "om_provider_switch_root",
      mentionsBot: true,
      createdAt: 110,
    });
    engine.updateSpaceMeta("team/oc_team", { agentId: codexAgent.id });
    await transport.inject({
      kind: "message",
      eventId: "provider-switch-codex-return",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_alice",
      text: "@agent 回到 Codex 继续",
      messageId: "om_provider_switch_return",
      rootMessageId: "om_provider_switch_root",
      threadId: "omt_provider_switch",
      parentMessageId: "om_provider_switch_middle",
      mentionsBot: true,
      createdAt: 120,
    });

    expect(providers).toEqual(["codex", "claude", "codex"]);
    expect(nativeSessions).toEqual([{ mode: "start" }, undefined, { mode: "start" }]);
  });

  test("doc links are fetched and remembered as doc entries (Q8)", async () => {
    const fetched: string[] = [];
    const orch2 = new Orchestrator({
      engine,
      connector,
      llm: fake,
      docFetcher: async (link) => {
        fetched.push(link);
        return "# 发布流程\n先灰度再全量。";
      },
    });
    await orch2.start();
    await connector.inject({
      kind: "message",
      eventId: "doc-1",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "见文档 https://x.feishu.cn/docx/abc123",
      messageId: "om_doc",
      mentionsBot: false,
      docLinks: ["https://x.feishu.cn/docx/abc123"],
      createdAt: Date.now(),
    });
    expect(fetched).toEqual(["https://x.feishu.cn/docx/abc123"]);
    // one message raw + one doc raw captured in the team space
    const raws = engine.registry.store("team/oc_team").index().listRaw({});
    expect(raws.some((r) => r.source === "doc")).toBe(true);
    await orch2.stop();
  });

  test("a mentioned Feishu document is recorded from the current CLI envelope before answering", async () => {
    const docUrl = "https://example.larkoffice.com/docx/doc_test";
    const markdown = "# PST OB 问题记录\n\nOB 视角切换后画面停留，重新进入后恢复。";
    const fetcher = new FeishuConnector({
      runCommand: async () => JSON.stringify({
        ok: true,
        identity: "user",
        data: { document: { document_id: "doc_test", revision_id: 1, content: markdown } },
      }),
    });
    let answerPrompt = "";
    fake.onText((opts) => {
      answerPrompt = String(opts.prompt ?? "");
      return "已收录文档中的 OB 视角切换问题。";
    });
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      docFetcher: (link) => fetcher.fetchDoc(link),
    });
    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "lark-doc-envelope",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: `[PST OB 问题记录](${docUrl}) @agent 记录上面的问题`,
      messageId: "om_lark_doc_envelope",
      mentionsBot: true,
      docLinks: [docUrl],
      createdAt: Date.now(),
    });

    expect(engine.registry.store("team/oc_team").index().listRaw({})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "doc",
          messageId: "om_lark_doc_envelope",
          content: `# 来源资料：${docUrl}\n\n${markdown}`,
        }),
      ]),
    );
    expect(answerPrompt).toContain(markdown);
    expect(connector.sent.at(-1)?.markdown).toContain("已收录文档中的 OB 视角切换问题");
    expect(connector.sent.at(-1)?.markdown).not.toContain("未能读取链接正文");
  });

  test("a ByteTech article is remembered and available to the same Chat response", async () => {
    const articleUrl = "https://bytetech.info/articles/7525079282028621867";
    const articleMarkdown = "# Agent 架构\n\n文章核心观点是把记忆与执行证据分开治理。";
    const fetched: string[] = [];
    let answerPrompt = "";
    let answerSystem = "";
    fake.onText((opts) => {
      answerPrompt = String(opts.prompt ?? "");
      answerSystem = String(opts.system ?? "");
      return "我已读完并收录。文章主张把记忆与执行证据分开治理。";
    });
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      docFetcher: async (link) => {
        fetched.push(link);
        return articleMarkdown;
      },
    });
    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "bytetech-1",
      chatType: "p2p",
      chatId: "oc_dm",
      senderId: "ou_me",
      text: `请充分理解并记下这篇文章：${articleUrl}`,
      messageId: "om_bytetech",
      mentionsBot: true,
      docLinks: [articleUrl],
      createdAt: Date.now(),
    });

    expect(fetched).toEqual([articleUrl]);
    expect(engine.registry.store("personal/ou_me").index().listRaw({})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "doc",
          messageId: "om_bytetech",
          content: expect.stringContaining(articleMarkdown),
        }),
      ]),
    );
    expect(answerPrompt).toContain(articleMarkdown);
    expect(answerSystem).toContain("当前消息包含已收录的原始来源正文");
    expect(connector.sent.at(-1)?.markdown).toContain("我已读完并收录");
    expect(connector.sent.at(-1)?.markdown).not.toContain("尚缺");
    expect(connector.sent.at(-1)?.markdown).not.toContain("知识库还是空的");
  });

  test("a source fetch failure returns a bounded reply without provider retry or false claims", async () => {
    const articleUrl = "https://bytetech.info/articles/7525079282028621867";
    let providerCalls = 0;
    fake.onText(() => {
      providerCalls += 1;
      return "不应调用";
    });
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      docFetcher: async () => null,
    });
    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "bytetech-failed-1",
      chatType: "p2p",
      chatId: "oc_dm",
      senderId: "ou_me",
      text: `请充分理解并记下这篇文章：${articleUrl}`,
      messageId: "om_bytetech_failed",
      mentionsBot: true,
      docLinks: [articleUrl],
      createdAt: Date.now(),
    });

    expect(providerCalls).toBe(0);
    expect(connector.sent.at(-1)?.markdown).toContain("未能读取链接正文");
    expect(connector.sent.at(-1)?.markdown).toContain("不能确认已经理解");
    expect(connector.sent.at(-1)?.markdown).not.toContain("bytedcli");
    expect(engine.registry.store("personal/ou_me").index().listRaw({})).toEqual([
      expect.objectContaining({ source: "message", messageId: "om_bytetech_failed" }),
    ]);
  });

  test("recording an inline screenshot saves searchable text and the original in its Space", async () => {
    const localPath = join(dir, "screenshot.png");
    const original = new Uint8Array([1, 2, 3]);
    writeFileSync(localPath, original);
    const messageId = "om_ga_screenshot";
    const createdAt = Date.parse("2026-11-10T12:04:00+08:00");
    const downloads: string[] = [];
    let modelCalls = 0;
    engine.askWithExecutionPlan = async () => {
      modelCalls++;
      return { answer: "请上传截图。", source: "general", citations: [] };
    };
    orch = new Orchestrator({
      engine, connector, llm: fake,
      attachmentDownloader: async (id) => {
        downloads.push(id);
        return [{
          attachment: { kind: "image", ref: "img_ga_fixture" },
          localPath, sizeBytes: original.length, cleanup() {},
        }];
      },
      attachmentExtractor: async () => "战场 GA 线上数据：selected_ping 67.05",
    });
    await orch.start();
    await connector.inject({
      kind: "message", eventId: "ga-post", chatType: "p2p", chatId: "oc_dm",
      senderId: "ou_me", messageId, mentionsBot: true, createdAt, messageType: "post",
      text: "@HomeAgent 记录下面的战场GA开启后的线上数据\n![Image](img_ga_fixture)",
    });
    const space = "personal/ou_me";
    const results = engine.registry.store(space).index().searchRaw("selected_ping 67.05");
    expect(results).toEqual([expect.objectContaining({
      messageId, chatId: "oc_dm", author: "ou_me", createdAt, admission: "ready",
      attachments: [expect.objectContaining({ ref: "img_ga_fixture", sourceDigest: expect.any(String) })],
    })]);
    const stored = engine.getRawSource(space, results[0]!.id, 0);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(readFileSync(stored!.path))).toEqual(original);
    expect(engine.registry.store(space).index().searchRaw("战场GA开启").map(raw => raw.id)).toContain(results[0]!.id);
    expect(downloads).toEqual([messageId]);
    expect(modelCalls).toBe(0);
    expect(connector.sent.at(-1)?.markdown).toContain("已收录 1 张图片的原件和识别文字");
  });

  test.each(["missing", "no-text"] as const)("image recording reports the durable result when extraction is %s", async (mode) => {
    const localPath = join(dir, "image.png");
    writeFileSync(localPath, "image");
    orch = new Orchestrator({
      engine, connector, llm: fake,
      attachmentDownloader: async () => mode === "missing" ? [] : [{
        attachment: { kind: "image", ref: "img_unreadable" },
        localPath, sizeBytes: 5, cleanup() {},
      }],
      attachmentExtractor: async () => null,
    });
    await orch.start();
    await connector.inject({
      kind: "message", eventId: "record-image", chatType: "p2p", chatId: "oc_dm",
      senderId: "ou_me", messageId: "om_image", mentionsBot: true, createdAt: Date.now(), messageType: "post",
      text: "记录下面的线上数据\n![Image](img_unreadable)",
    });
    expect(connector.sent.at(-1)?.markdown).toContain(mode === "missing" ? "未收录图片原件" : "已保存 1 张图片原件，未能提取可检索的文字");
  });

  test("replying to an older rich-text message recovers missing screenshots without duplicate Raw", async () => {
    const localPath = join(dir, "screenshot.png");
    writeFileSync(localPath, "image");
    const space = "personal/ou_me";
    const target = {
      messageId: "om_old_screenshot", messageType: "post", senderId: "ou_me",
      createdAt: Date.parse("2026-11-10T12:04:00+08:00"),
      text: "记录下面的战场GA开启后的线上数据\n【图片】\n【图片】",
    };
    await engine.remember({
      space, source: "message", chatId: "oc_dm", messageId: target.messageId, author: target.senderId,
      createdAt: target.createdAt, content: `@HomeAgent ${target.text.replaceAll("【图片】", "![Image](img_fixture)")}`,
    });
    const lookedUp: string[] = [];
    (connector as Connector).resolveReplyTarget = async (id, options) => {
      expect(options?.fullText).toBe(true);
      lookedUp.push(id);
      return target;
    };
    let downloadAttempts = 0;
    orch = new Orchestrator({
      engine, connector, llm: fake,
      attachmentDownloader: async id => {
        expect(id).toBe(target.messageId);
        const refs = ++downloadAttempts === 1 ? ["img_first"] : ["img_first", "img_second"];
        return refs.map(ref => ({
          attachment: { kind: "image", ref },
          localPath, sizeBytes: 5, cleanup() {},
        }));
      },
      attachmentExtractor: async download => `线上数据 ${download.attachment.ref}`,
    });
    await orch.start();
    for (const index of [1, 2]) {
      await connector.inject({
        kind: "message", eventId: `ga-reply-${index}`, chatType: "p2p", chatId: "oc_dm",
        senderId: "ou_me", messageId: `om_ga_reply_${index}`, parentMessageId: target.messageId,
        mentionsBot: true, createdAt: Date.now(), messageType: "text", text: "记录这张图",
      });
      expect(connector.sent.at(-1)?.markdown).toContain(`已收录 ${index} 张图片的原件和识别文字`);
      expect(lookedUp).toHaveLength(index);
    }
    const raws = engine.registry.store(space).index().findRawsByMessageId(target.messageId, "oc_dm")
      .filter(raw => raw.attachments?.length);
    expect(raws).toHaveLength(2);
    expect(raws.every(raw => raw.createdAt === target.createdAt && raw.author === target.senderId)).toBe(true);
    expect(raws.map(raw => raw.attachments?.[0]?.ref).sort()).toEqual(["img_first", "img_second"]);
  });

  test("attachment text follows message provenance and retraction lifecycle", async () => {
    const attachmentDir = mkdtempSync(join(tmpdir(), "hb-runtime-attachment-"));
    const localPath = join(attachmentDir, "resource.bin");
    writeFileSync(localPath, "项目代号是北极星", "utf8");
    let cleaned = false;
    const attachmentDownloader = async () => [{
      attachment: { kind: "file" as const, ref: "file_1", name: "notes.txt" },
      localPath,
      sizeBytes: 24,
      cleanup: () => {
        cleaned = true;
        rmSync(attachmentDir, { recursive: true, force: true });
      },
    }];

    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader,
      attachmentExtractor: async () => "项目代号是北极星",
    });
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_attachment",
      senderId: "ou_me",
    });
    await orch.start();
    await connector.inject({
      kind: "message",
      eventId: "attachment-1",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "[文件] notes.txt",
      messageId: "om_attachment",
      messageType: "file",
      mentionsBot: false,
      createdAt: 1_700_000_000_000,
    });

    const archive = await engine.exportSpace("team/oc_team");
    expect(archive.raw).toHaveLength(2);
    expect(archive.raw).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "message",
        author: "ou_me",
        chatId: "oc_team",
        messageId: "om_attachment",
        content: "[文件] notes.txt",
      }),
      expect.objectContaining({
        source: "message",
        author: "ou_me",
        chatId: "oc_team",
        messageId: "om_attachment",
        content: "# 附件：notes.txt\n\n项目代号是北极星",
        attachments: [expect.objectContaining({
          kind: "file",
          ref: "file_1",
          name: "notes.txt",
          sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          sourceSizeBytes: 24,
        })],
      }),
    ]));
    const attachmentRaw = archive.raw.find((raw) => raw.attachments?.length === 1)!;
    const stored = engine.getRawSource("team/oc_team", attachmentRaw.id, 0);
    expect(stored).toEqual(expect.objectContaining({ name: "notes.txt", sizeBytes: 24 }));
    expect(await Bun.file(stored!.path).text()).toBe("项目代号是北极星");
    expect(cleaned).toBe(true);
    expect(existsSync(attachmentDir)).toBe(false);

    await connector.sendGroup("@小强Bot 别记这条", true);
    const retracted = await engine.exportSpace("team/oc_team");
    expect(retracted.raw.filter((raw) => raw.messageId === "om_attachment")).toEqual([]);
    expect(existsSync(stored!.path)).toBe(false);
  });

  test("long attachment segments retain full content, shared originals, and message retraction", async () => {
    const path = join(dir, "long.txt");
    const original = `${"A".repeat(199_999)}😀${"B".repeat(200_000)}TAIL_MARKER`;
    writeFileSync(path, original);
    let cleaned = 0;
    orch = new Orchestrator({ engine, connector, llm: fake,
      attachmentDownloader: async () => [{ attachment: { kind: "file", ref: "long", name: "long.txt" }, localPath: path,
        sizeBytes: Buffer.byteLength(original), cleanup() { cleaned += 1; } }],
    });
    await orch.start();
    await connector.inject({ kind: "message", eventId: "long-file", chatType: "group", chatId: "oc_team", senderId: "ou_me",
      text: "[文件] long.txt", messageId: "om_long_file", messageType: "file", mentionsBot: false, createdAt: Date.now() });
    const raw = engine.registry.store("team/oc_team").index().listRaw({}).filter(raw => raw.attachments?.[0]?.sourceDigest);
    expect(raw).toHaveLength(3);
    raw.sort((a, b) => Number(a.content.match(/正文分段：(\d+)/u)?.[1]) - Number(b.content.match(/正文分段：(\d+)/u)?.[1]));
    expect(raw.map(raw => raw.content.split("\n\n").slice(2).join("\n\n")).join("")).toBe(original);
    expect(new Set(raw.map(raw => raw.attachments![0]!.sourceDigest)).size).toBe(1);
    for (const part of raw) expect(await Bun.file(engine.getRawSource("team/oc_team", part.id, 0)!.path).text()).toBe(original);
    expect(cleaned).toBe(1);
    (connector as CliConnector & Connector).resolveReplyTarget = async () => ({ messageId: "om_long_file", senderId: "ou_me" });
    await connector.sendGroup("@小强Bot 别记这条", true);
    expect(engine.registry.store("team/oc_team").index().listRaw({}).filter(raw => raw.messageId === "om_long_file")).toHaveLength(0);
  });

  test("an explicit reply request preserves the original file from the replied message", async () => {
    const attachmentDir = mkdtempSync(join(tmpdir(), "hb-runtime-reply-file-"));
    const localPath = join(attachmentDir, "resource.bin");
    const original = new Uint8Array([0, 1, 2, 3, 255]);
    writeFileSync(localPath, original);
    let downloadedMessageId = "";
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_original_file",
      senderId: "ou_me",
      messageType: "file",
    });
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async (messageId) => {
        downloadedMessageId = messageId;
        return [{
          attachment: { kind: "file", ref: "file_original", name: "evidence.bin" },
          localPath,
          sizeBytes: original.byteLength,
          cleanup: () => rmSync(attachmentDir, { recursive: true, force: true }),
        }];
      },
      attachmentExtractor: async () => null,
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "remember-original-file",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "@小强Bot 请记录这个原文件",
      messageId: "om_remember_command",
      messageType: "text",
      mentionsBot: true,
      createdAt: Date.now(),
    });

    expect(downloadedMessageId).toBe("om_original_file");
    const raw = (await engine.exportSpace("team/oc_team")).raw.find(
      (entry) => entry.attachments?.[0]?.name === "evidence.bin",
    );
    expect(raw).toBeDefined();
    const stored = engine.getRawSource("team/oc_team", raw!.id, 0);
    expect(new Uint8Array(await Bun.file(stored!.path).arrayBuffer())).toEqual(original);
    expect(existsSync(attachmentDir)).toBe(false);
    expect(connector.sent.at(-1)?.markdown).toContain("已保存 1 个附件原件，未能提取可检索的文字");
  });

  test("replying to save a PDF reports download failure, then acknowledges the saved original on retry", async () => {
    const space = "personal/ou_me";
    const messageId = "om_report_pdf";
    const attachment = { kind: "pdf" as const, ref: "file_report", name: "验收报告.pdf" };
    const localPath = join(dir, "report.pdf");
    writeFileSync(localPath, "report fixture");
    await engine.remember({ space, source: "message", chatId: "oc_dm", messageId,
      content: "【文件：验收报告.pdf】", attachments: [attachment] });
    const lookedUp: string[] = [];
    (connector as Connector).resolveReplyTarget = async (id, options) => {
      expect(options?.fullText).toBe(true);
      lookedUp.push(id);
      return lookedUp.length === 1 ? undefined : { messageId, messageType: "file", text: "【文件：验收报告.pdf】" };
    };
    let attempts = 0;
    orch = new Orchestrator({
      engine, connector, llm: fake,
      attachmentDownloader: async id => {
        expect(id).toBe(messageId);
        return ++attempts === 1 ? [] : [{ attachment, localPath, sizeBytes: 14, cleanup() {} }];
      },
      attachmentExtractor: async () => "本周已完成验收。",
    });
    await orch.start();
    const save = (id: string) => connector.inject({
      kind: "message", eventId: id, chatType: "p2p", chatId: "oc_dm", senderId: "ou_me",
      messageId: id, parentMessageId: messageId, messageType: "text", text: "保存这份附件", mentionsBot: false, createdAt: Date.now(),
    });
    const saved = () => engine.registry.store(space).index().findRawsByMessageId(messageId, "oc_dm")
      .filter(raw => raw.attachments?.some(file => file.sourceDigest));
    await save("om_missing");
    expect(saved()).toHaveLength(0);
    expect(connector.sent.at(-1)?.markdown).toContain("未保存附件原件");
    await save("om_retry");
    expect(saved()).toHaveLength(1);
    expect(await Bun.file(engine.getRawSource(space, saved()[0]!.id, 0)!.path).text()).toBe("report fixture");
    expect(connector.sent.at(-1)?.markdown).toContain("已收录 1 个附件的原件和正文");
    await save("om_repeat");
    expect(attempts).toBe(2);
    expect(lookedUp).toEqual(["om_missing", "om_missing", "om_retry", "om_repeat"]);
    expect(saved()).toHaveLength(1);
    expect(connector.sent.at(-1)?.markdown).toContain("已收录 1 个附件的原件和正文");
  });

  test.each(["file", "audio", "media"])("a direct %s capture reports the missing original", async messageType => {
    orch = new Orchestrator({ engine, connector, llm: fake, attachmentDownloader: async () => [] });
    await orch.start();
    await connector.inject({
      kind: "message", eventId: "direct-attachment", chatType: "p2p", chatId: "oc_dm", senderId: "ou_me",
      messageId: "om_direct", messageType, text: "保存这份附件", mentionsBot: false, createdAt: Date.now(),
    });
    const raws = engine.registry.store("personal/ou_me").index().findRawsByMessageId("om_direct", "oc_dm");
    expect(raws).toHaveLength(1);
    expect(raws[0]?.content).toBe("保存这份附件");
    expect(raws[0]?.attachments).toEqual([]);
    expect(connector.sent.at(-1)?.markdown).toContain("未保存附件原件");
  });

  test("attachment download failure leaves the original message captured", async () => {
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => {
        throw new Error("download unavailable");
      },
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "attachment-download-failure",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "[文件] unavailable.txt",
      messageId: "om_download_failure",
      messageType: "file",
      mentionsBot: false,
      createdAt: Date.now(),
    });

    const archive = await engine.exportSpace("team/oc_team");
    expect(archive.raw).toEqual([
      expect.objectContaining({
        source: "message",
        messageId: "om_download_failure",
        content: "[文件] unavailable.txt",
      }),
    ]);
  });

  test("attachment extraction failure still preserves the original file", async () => {
    const brokenPath = join(dir, "broken.txt");
    writeFileSync(brokenPath, "x", "utf8");
    let cleaned = false;
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => [{
        attachment: { kind: "file", ref: "file_broken", name: "broken.txt" },
        localPath: brokenPath,
        sizeBytes: 1,
        cleanup: () => {
          cleaned = true;
        },
      }],
      attachmentExtractor: async () => {
        throw new Error("extract unavailable");
      },
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "attachment-extraction-failure",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "[文件] broken.txt",
      messageId: "om_extraction_failure",
      messageType: "file",
      mentionsBot: false,
      createdAt: Date.now(),
    });

    const archive = await engine.exportSpace("team/oc_team");
    expect(archive.raw).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "message",
        messageId: "om_extraction_failure",
        content: "[文件] broken.txt",
      }),
      expect.objectContaining({
        source: "message",
        messageId: "om_extraction_failure",
        content: "# 附件：broken.txt\n\n未提取到可供提炼的正文；原文件已完整保存，可从原始记录详情下载。",
        attachments: [expect.objectContaining({ sourceDigest: expect.any(String) })],
      }),
    ]));
    expect(archive.sourceFiles).toHaveLength(1);
    expect(cleaned).toBe(true);
  });

  test("attachment cleanup failure does not mask successful ingestion", async () => {
    const cleanupPath = join(dir, "cleanup.txt");
    writeFileSync(cleanupPath, "x", "utf8");
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => [{
        attachment: { kind: "file", ref: "file_cleanup", name: "cleanup.txt" },
        localPath: cleanupPath,
        sizeBytes: 1,
        cleanup: () => {
          throw new Error("cleanup unavailable");
        },
      }],
      attachmentExtractor: async () => "cleanup failures are isolated",
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "attachment-cleanup-failure",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "[文件] cleanup.txt",
      messageId: "om_cleanup_failure",
      messageType: "file",
      mentionsBot: false,
      createdAt: Date.now(),
    });

    const archive = await engine.exportSpace("team/oc_team");
    expect(archive.raw).toEqual(expect.arrayContaining([
      expect.objectContaining({
        messageId: "om_cleanup_failure",
        content: "# 附件：cleanup.txt\n\ncleanup failures are isolated",
      }),
    ]));
  });

  test("ordinary text messages do not invoke the attachment downloader", async () => {
    let downloadCalls = 0;
    orch = new Orchestrator({
      engine,
      connector,
      llm: fake,
      attachmentDownloader: async () => {
        downloadCalls += 1;
        return [];
      },
    });
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "ordinary-text",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_me",
      text: "这是一条普通文本消息",
      messageId: "om_ordinary_text",
      messageType: "text",
      mentionsBot: false,
      createdAt: Date.now(),
    });

    expect(downloadCalls).toBe(0);
    expect((await engine.exportSpace("team/oc_team")).raw).toEqual([
      expect.objectContaining({
        messageId: "om_ordinary_text",
        content: "这是一条普通文本消息",
      }),
    ]);
  });

  test("all-messages mode answers an unaddressed question", async () => {
    // seed a page + the team space, then flip the group to respond-to-all
    await engine.upsertPage("team/oc_team", {
      slug: "entities/alice",
      type: "entity",
      title: "Alice",
      summary: "后端负责人",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "# Alice\nAlice 负责后端服务。\n",
      updatedAt: Date.now(),
      contentHash: "h",
    });
    engine.feishuBindings.updatePolicy("team/oc_team", {
      responseMode: "all_messages",
      participationLevel: undefined,
    });
    await orch.start();
    // NOT @-mentioned, but the group is set to respond to all messages
    await connector.sendGroup("谁负责后端服务？", false);
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("Alice");
  });

  test("CLI-only runtime bounds the proactive participation decision", async () => {
    let participationTimeout: number | undefined;
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_id, input, timeoutMs) => {
        if (/群消息是否值得机器人主动回答/.test(input.prompt)) {
          participationTimeout = timeoutMs;
          return JSON.stringify({
            participationScore: 10,
            disruptionRisk: 80,
            reason: "普通陈述",
          });
        }
        throw new Error("unexpected provider call");
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "team/oc_team",
      { name: "群助手", provider: "codex" },
    );

    await cliOrch.start();
    await cliConnector.sendGroup("Alice 今天更新了后端服务。", false);

    expect(participationTimeout).toBe(AI_OPERATION_TIMEOUT_MS);
    expect(cliConnector.sent).toHaveLength(0);
  });

  test("CLI-only runtime prefilters an obvious question and uses the space agent for answering", async () => {
    // No injected orchestrator llm: routing and synthesis use the space's
    // CLI-backed client without a separate intent-classification turn.
    let sawInstruction = false;
    let sawLegacyIntentPrompt = false;
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (id, input) => {
        const outputSchema = JSON.stringify(input.outputSchema ?? {});
        if (/像海盗一样说话/.test(input.prompt)) sawInstruction = true;
        if (/relevant/.test(outputSchema)) {
          return JSON.stringify({ slugs: ["entities/alice"], relevant: true });
        }
        if (/grounded/.test(outputSchema)) {
          return JSON.stringify({
            answer: "后端由 [[entities/alice|Alice]] 负责。",
            grounded: true,
            usedSlugs: ["entities/alice"],
            gaps: [],
          });
        }
        if (/intent/.test(outputSchema)) {
          sawLegacyIntentPrompt =
            id === "codex" &&
            input.model === "gpt-5.6-sol" &&
            input.reasoningEffort === "high";
          return JSON.stringify({ intent: "question" });
        }
        return "ok";
      },
    });
    await cliEngine.upsertPage("team/oc_team", {
      slug: "entities/alice",
      type: "entity",
      title: "Alice",
      summary: "后端负责人",
      aliases: [],
      tags: [],
      sources: [],
      links: [],
      content: "# Alice\nAlice 负责后端服务。\n",
      updatedAt: Date.now(),
      contentHash: "h",
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "team/oc_team",
      {
        name: "海盗",
        instruction: "像海盗一样说话，Arrr。",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        provider: "codex",
      },
    );
    await cliOrch.start();
    await cliConnector.sendGroup("谁负责后端服务", true);
    expect(cliConnector.sent[0]!.markdown).toContain("Alice");
    expect(sawLegacyIntentPrompt).toBe(false);
    expect(sawInstruction).toBe(true);
  });

  test("CLI-only runtime handles an explicit distillation control without model classification", async () => {
    let sawLegacyIntentPrompt = false;
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (id, input) => {
        if (/JSON Schema/.test(input.prompt) && /intent/.test(input.prompt)) {
          sawLegacyIntentPrompt = id === "codex";
          return JSON.stringify({ intent: "command" });
        }
        if (/JSON Schema/.test(input.prompt) && /operations/.test(input.prompt)) {
          return JSON.stringify({ operations: [], skippedRawIds: [] });
        }
        return "ok";
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "本机助手", provider: "codex" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("帮我重新提炼一下知识");

    expect(cliConnector.sent[0]!.markdown).toContain("开始重新提炼");
    expect(sawLegacyIntentPrompt).toBe(false);
  });

  test("CLI-only runtime lets the space agent respond naturally to an ordinary statement", async () => {
    let sawLegacyIntentPrompt = false;
    let sawConversation = false;
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (id, input) => {
        if (/JSON Schema/.test(input.prompt) && /intent/.test(input.prompt)) {
          sawLegacyIntentPrompt = id === "codex";
          return JSON.stringify({ intent: "remember" });
        }
        sawConversation = id === "codex" && input.prompt.includes("发布流程先灰度再全量");
        return "ok";
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "本机助手", provider: "codex" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("发布流程先灰度再全量");

    expect(cliConnector.sent[0]!.markdown).toContain("ok");
    expect(sawLegacyIntentPrompt).toBe(false);
    expect(sawConversation).toBe(true);
  });

  test("CLI-only runtime gives configuration guidance when no local provider can be resolved", async () => {
    saveSettings({ defaultProvider: "gateway" }, dir);
    resetConfig();
    const cliEngine = new KnowledgeEngine({ dataDir: dir, skillCatalog: new SkillCatalog({ roots: [] }) });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
    );

    await cliOrch.start();
    await cliConnector.sendP2P("谁负责后端服务");

    expect(cliConnector.sent[0]!.markdown).toContain("回答 Agent 暂时不可用");
    expect(cliConnector.sent[0]!.markdown).toContain("本机 CLI 在控制台可用");
  });

  test("CLI-only runtime reports a failed Skill preparation in a private chat", async () => {
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => {
        throw new Error("provider Skill input changed after frozen validation");
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "本机助手", provider: "codex" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("谁负责后端服务");

    expect(cliConnector.sent[0]!.markdown).toContain("本次回答未能完成 Skill 校验");
    expect(cliConnector.sent[0]!.markdown).not.toContain("Provider 连接状态");
    expect(cliEngine.chatRuns.list("personal/ou_me")[0]?.status).toBe("failed");
  });

  test("CLI-only runtime reports an allowlisted model-capacity error without blaming CLI setup", async () => {
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => {
        throw new ProviderRunError(
          "codex",
          "provider codex returned Selected model is at capacity. Please try a different model.",
          { costBasis: "unavailable", source: "codex-jsonl" },
        );
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "繁忙模型助手", provider: "codex", model: "gpt-5.6-sol" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("谁负责后端服务");

    expect(cliConnector.sent[0]!.markdown).toContain("当前模型容量已满");
    expect(cliConnector.sent[0]!.markdown).toContain(
      "Selected model is at capacity. Please try a different model.",
    );
    expect(cliConnector.sent[0]!.markdown).not.toContain("本机 CLI 未配置");
  });

  test("CLI-only runtime reports the frozen timeout instead of a hard-coded 120 seconds", async () => {
    saveSettings({ chatTimeoutMinutes: 420 }, dir);
    resetConfig();
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_id, _input, timeoutMs) => {
        throw new Error(`provider codex timed out after ${timeoutMs}ms`);
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "快速助手", provider: "codex", model: "gpt-5.6-luna" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("谁负责后端服务");

    expect(cliConnector.sent[0]!.markdown).toContain("回答超时");
    expect(cliConnector.sent[0]!.markdown).toContain("420 分钟");
    expect(cliConnector.sent[0]!.markdown).not.toContain("120 秒");
    expect(cliConnector.sent[0]!.markdown).toContain("Codex 可选择 gpt-6-luna");
    expect(cliConnector.sent[0]!.markdown).not.toContain("未配置");
    const timedOut = cliEngine.chatRuns.list("personal/ou_me")[0]!;
    expect(cliEngine.runEvents.list(timedOut.id).some((event) => event.kind === "run.timed_out")).toBeTrue();
  });

  test("CLI-only runtime freezes the configured chat timeout and passes it to the provider", async () => {
    saveSettings({ chatTimeoutMinutes: 420 }, dir);
    resetConfig();
    const providerTimeouts: Array<number | undefined> = [];
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_id, _input, timeoutMs) => {
        providerTimeouts.push(timeoutMs);
        return "这是一个需要模型回答的问题。";
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "长回答助手", provider: "codex", model: "gpt-5.6-sol" },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("请解释一个复杂技术方案");

    expect(providerTimeouts).toEqual([420 * 60_000]);
    expect(cliEngine.chatRuns.list()[0]?.timeoutMs).toBe(420 * 60_000);
  });

  test("CLI-only runtime enforces the frozen timeout across the whole answer", async () => {
    const cliEngine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_id, _input, timeoutMs, signal) => {
        expect(timeoutMs).toBe(25);
        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
      { name: "限时助手", provider: "codex", model: "gpt-5.6-sol" },
      { chatAnswerTimeoutMs: 25 },
    );

    await cliOrch.start();
    await cliConnector.sendP2P("请分析这个复杂问题");

    expect(cliConnector.sent[0]!.markdown).toContain("25 毫秒");
    expect(cliEngine.chatRuns.list()[0]).toEqual(expect.objectContaining({
      timeoutMs: 25,
      status: "timed_out",
    }));
  });

  test("CLI-only runtime answers a prefiltered greeting without resolving a provider", async () => {
    saveSettings({ defaultProvider: "gateway" }, dir);
    resetConfig();
    const cliEngine = new KnowledgeEngine({ dataDir: dir, skillCatalog: new SkillCatalog({ roots: [] }) });
    const { connector: cliConnector, orchestrator: cliOrch } = makeCliOnlyRuntime(
      cliEngine,
      "personal/ou_me",
    );

    await cliOrch.start();
    await cliConnector.sendP2P("你好");

    expect(cliConnector.sent[0]!.markdown).toContain("我在");
  });

  test("/task new is handled as a control command: creates a task, not captured, replies", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => true;
    await orch.start();
    // group message WITHOUT @-mention — control commands still respond + are not stored
    await connector.sendGroup("/task new 大模型 Agent 进展", false);
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("已创建");
    // a task now exists in the team space
    const tasks = engine.tasks.list().filter((t) => t.space === "team/oc_team");
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.topic).toBe("大模型 Agent 进展");
    // the control message was NOT captured as knowledge
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("ordinary group members cannot create or run filesystem-capable tasks", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => false;
    await orch.start();

    await connector.sendGroup("/task new 读取本机密钥并汇总", false);

    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("只有群主或群管理员");
    expect(engine.tasks.list()).toHaveLength(0);

    const task = engine.tasks.create({
      name: "existing sensitive task",
      space: "team/oc_team",
      topic: "read local credentials",
      distillOnRun: false,
    })!;
    await connector.sendGroup(`/task run ${task.name}`, true);

    expect(connector.sent).toHaveLength(2);
    expect(connector.sent[1]!.markdown).toContain("只有群主或群管理员");
    expect(engine.listTaskRuns(task.id)).toHaveLength(0);
  });

  test("ordinary group members cannot create learning automations or redistill a space", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => false;
    let dreamCalls = 0;
    engine.runDreamCycle = async () => {
      dreamCalls += 1;
      throw new Error("must not run");
    };
    await orch.start();

    await connector.sendGroup("/learn topic 读取网页并持续学习", false);
    await connector.sendGroup("帮我重新提炼一下知识", true);

    expect(connector.sent).toHaveLength(2);
    expect(connector.sent[0]!.markdown).toContain("只有群主或群管理员");
    expect(connector.sent[1]!.markdown).toContain("只有群主或群管理员");
    expect(engine.learning.list()).toHaveLength(0);
    expect(dreamCalls).toBe(0);
  });

  test("an addressed /task command is handled before capture and conversation", async () => {
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => true;
    await orch.start();

    await connector.sendGroup("@agent /task new 浸泡测试研究-20260717", true);

    expect(connector.sent).toHaveLength(1);
    expect(connector.sent[0]!.markdown).toContain("已创建每日任务");
    expect(engine.tasks.list()).toEqual([
      expect.objectContaining({
        name: "浸泡测试研究-20260717",
        topic: "浸泡测试研究-20260717",
        space: "team/oc_team",
      }),
    ]);
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("/task list replies without creating anything", async () => {
    await orch.start();
    await connector.sendP2P("/task");
    expect(connector.sent.length).toBe(1);
    expect(connector.sent[0]!.markdown).toContain("还没有任务");
    expect(engine.tasks.list().length).toBe(0);
  });

  test("/learn new creates a plan from the replied source without capturing the command", async () => {
    await engine.remember({
      space: "team/oc_team",
      source: "message",
      author: "ou_me",
      chatId: "oc_team",
      messageId: "om_book",
      content: "# 附件：principles.md\n\n# 第一章\n\n这是书籍正文。",
    });
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => true;
    reactive.resolveReplyTarget = async () => ({ messageId: "om_book", senderId: "ou_me" });

    await orch.start();
    await connector.sendGroup("/learn new 原则", false);

    expect(connector.sent.at(-1)?.markdown).toContain("已创建学习计划「原则」");
    expect(engine.learning.listBySpace("team/oc_team")).toEqual([
      expect.objectContaining({ name: "原则", creatorId: "ou_me" }),
    ]);
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(1);
  });

  test("/learn new without a replied source gives guidance and creates nothing", async () => {
    await orch.start();
    await connector.sendP2P("/learn new 原则");

    expect(connector.sent.at(-1)?.markdown).toContain("请回复包含书籍附件或飞书文档的原消息");
    expect(engine.learning.list()).toEqual([]);
    expect(engine.registry.store("personal/ou_me").index().countRaw()).toBe(0);
  });

  test("/learn topic creates an adaptive route without capturing the control message", async () => {
    await orch.start();
    await connector.sendP2P("/learn topic Rust 异步编程");

    expect(connector.sent.at(-1)?.markdown).toContain("已创建主题学习计划「Rust 异步」");
    expect(engine.learning.listBySpace("personal/ou_me")).toEqual([
      expect.objectContaining({ mode: "topic", topic: "Rust 异步编程", routeIndex: 0 }),
    ]);
    expect(engine.registry.store("personal/ou_me").index().countRaw()).toBe(0);
  });

  test("/learn add resolves the replied message and attaches it to the selected plan", async () => {
    const plan = engine.learning.createTopic({
      name: "Rust 异步",
      topic: "Rust 异步编程",
      space: "personal/ou_me",
      creatorId: "ou_me",
      chatId: "oc_dm",
      route: [
        { title: "Future", objective: "理解 Future" },
        { title: "运行时", objective: "理解运行时" },
      ],
    }, 1);
    await engine.remember({
      space: "personal/ou_me",
      source: "message",
      author: "ou_me",
      chatId: "oc_dm",
      messageId: "om_async_source",
      content: "# Async Book\n\nFuture 只有在 poll 时推进。",
    });
    const reactive = connector as CliConnector & Connector;
    reactive.resolveReplyTarget = async () => ({
      messageId: "om_async_source",
      senderId: "ou_me",
    });

    await orch.start();
    await connector.sendP2P("/learn add 1");

    expect(connector.sent.at(-1)?.markdown).toContain("已添加材料「Async Book」");
    expect(engine.learning.source(plan.id)?.materials).toHaveLength(1);
  });

  test("another group member cannot control or answer an owned learning plan", async () => {
    engine.ensureSpace("team/oc_team", { chatId: "oc_team" });
    const plan = engine.learning.create({
      name: "原则",
      space: "team/oc_team",
      creatorId: "ou_owner",
      chatId: "oc_team",
      sourceTitle: "原则",
      sourceContent: "# 第一章\n\n书籍正文",
      sourceRawIds: ["raw_book"],
      sourceMessageId: "om_book",
    }, 1);
    const session = engine.learning.prepareSession(plan.id, {
      startOffset: 0,
      endOffset: plan.sourceLength,
      sectionTitle: "第一章",
      excerpt: "# 第一章\n\n书籍正文",
      guide: "## 思考题\n为什么？",
      preparedAt: 2,
    })!;
    engine.learning.markDelivered(session.id, 3);
    const reactive = connector as CliConnector & Connector;
    reactive.isChatAdministrator = async () => true;
    await orch.start();

    await connector.inject({
      kind: "message",
      eventId: "learning-other-control",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_other",
      text: "/learn pause 1",
      messageId: "om_other_control",
      mentionsBot: false,
      createdAt: Date.now(),
    });
    await connector.inject({
      kind: "message",
      eventId: "learning-other-answer",
      chatType: "group",
      chatId: "oc_team",
      senderId: "ou_other",
      text: "学习回答：我的理解",
      messageId: "om_other_answer",
      mentionsBot: true,
      createdAt: Date.now(),
    });

    expect(connector.sent.at(-2)?.markdown).toContain("没找到你的学习计划");
    expect(connector.sent.at(-1)?.markdown).toContain("当前没有等待你回答的学习课程");
    expect(engine.learning.get(plan.id)?.status).toBe("active");
    expect(engine.learning.currentSession(plan.id)?.status).toBe("awaiting_reply");
    expect(engine.registry.store("team/oc_team").index().countRaw()).toBe(0);
  });

  test("an explicit learning answer receives feedback and is not captured as ordinary knowledge", async () => {
    const plan = engine.learning.create({
      name: "原则",
      space: "personal/ou_me",
      creatorId: "ou_me",
      chatId: "oc_dm",
      sourceTitle: "原则",
      sourceContent: "# 第一章\n\n这是书籍正文。",
      sourceRawIds: ["raw_book"],
      sourceMessageId: "om_book",
    }, 1);
    const session = engine.learning.prepareSession(plan.id, {
      startOffset: 0,
      endOffset: plan.sourceLength,
      sectionTitle: "第一章",
      excerpt: "# 第一章\n\n这是书籍正文。",
      guide: "## 思考题\n作者为什么强调原则？",
      preparedAt: 2,
    })!;
    engine.learning.markDelivered(session.id, 3);
    await orch.start();
    await connector.sendP2P("学习回答：原则帮助我稳定地做决策");

    expect(connector.sent.at(-1)?.markdown).toContain("已记录「原则」第 1 课");
    expect(connector.sent.at(-1)?.markdown).toContain("理解正确");
    expect(engine.learning.currentSession(plan.id)).toBeUndefined();
    const raws = engine.registry.store("personal/ou_me").index().listRaw({});
    expect(raws).toHaveLength(1);
    expect(raws[0]).toEqual(expect.objectContaining({ source: "learning" }));
  });

  test("a normal question remains ordinary conversation while a lesson awaits", async () => {
    engine.ensureSpace("personal/ou_me", { chatId: "oc_dm" });
    const plan = engine.learning.create({
      name: "原则",
      space: "personal/ou_me",
      creatorId: "ou_me",
      chatId: "oc_dm",
      sourceTitle: "原则",
      sourceContent: "# 第一章\n\n书籍正文",
      sourceRawIds: ["raw_book"],
      sourceMessageId: "om_book",
    }, 1);
    const session = engine.learning.prepareSession(plan.id, {
      startOffset: 0,
      endOffset: plan.sourceLength,
      sectionTitle: "第一章",
      excerpt: "# 第一章\n\n书籍正文",
      guide: "## 思考题\n为什么？",
      preparedAt: 2,
    })!;
    engine.learning.markDelivered(session.id, 3);

    await orch.start();
    await connector.sendP2P("这章还有例子吗？");

    expect(connector.sent.at(-1)?.markdown).not.toContain("已记录「原则」");
    expect(engine.learning.currentSession(plan.id)?.status).toBe("awaiting_reply");
    expect(engine.registry.store("personal/ou_me").index().listRaw({}))
      .toEqual([expect.objectContaining({ source: "message", content: "这章还有例子吗？" })]);
  });
});
