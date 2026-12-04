import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import {
  readSettings,
  resetConfig,
  saveSettings,
  type Page,
  type SpaceId,
  type SystemHealthSnapshot,
} from "@homeagent/shared";
import {
  KnowledgeEngine,
  FakeLlm,
  NoProviderError,
  SkillCatalog,
  SPACE_ARCHIVE_VERSION,
  knowledgePageRevision,
  refreshDigest,
} from "@homeagent/core";
import { createWebApp } from "./app.ts";
import { ADMIN_CSS_HREF } from "./ui/styles.ts";
import { FeishuIntegrationService } from "./feishu-integration-service.ts";
import type { LarkSetupPort } from "./integrations.ts";
import { zipFixture } from "../../../test-support/zip.ts";

let dir: string;
let engine: KnowledgeEngine;
let app: Hono;
let fake: FakeLlm;
let skillRoot: string;
const SPACE: SpaceId = "team/oc_web";

function page(slug: string, title: string, content: string): Page {
  return {
    slug,
    type: "entity",
    title,
    summary: content.slice(0, 30),
    aliases: ["爱丽丝"],
    tags: ["team"],
    sources: ["raw-1"],
    links: [],
    content,
    updatedAt: Date.now(),
    contentHash: "h",
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hb-web-"));
  process.env.HOMEAGENT_DATA_DIR = dir;
  resetConfig();
  fake = new FakeLlm();
  skillRoot = join(dir, "skills");
  mkdirSync(skillRoot, { recursive: true });
  engine = new KnowledgeEngine({
    dataDir: dir,
    llm: fake,
    skillCatalog: new SkillCatalog({
      roots: [{
        kind: "shared-agents",
        path: skillRoot,
        providerIds: ["claude", "codex", "trae-cli"],
      }],
    }),
  });
  await engine.upsertPage(SPACE, page("entities/alice", "Alice", "Alice 负责后端服务。"));
  await engine.remember({ space: SPACE, source: "message", content: "一条原始消息" });
  engine.feishuBindings.connect({
    chatId: "oc_web",
    spaceId: SPACE,
    boundAppId: "cli_current",
    responseMode: "smart",
    participationLevel: "balanced",
    replyInThread: true,
  });
  app = createWebApp({
    engine,
    // deterministic + fast: don't spawn real CLIs
    detectProviders: async () => [
      { id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "2.x" },
      { id: "codex", name: "Codex", bin: "codex", available: false, detail: "node not found" },
      { id: "trae-cli", name: "TRAE CLI", bin: "trae-cli", available: true, detail: "0.2" },
    ],
  });
});

afterEach(() => {
  engine.close();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HOMEAGENT_DATA_DIR;
  resetConfig();
});

describe("web backend (read-only)", () => {
  test("Dream task details refresh from the engine without model calls or public-probe metadata exposure", async () => {
    const rawId = await engine.rememberFile({ space: SPACE, source: "manual", content: "PRIVATE_RAW_BODY" }, {
      attachment: { kind: "file", ref: "file", name: "提炼来源.md" }, bytes: new TextEncoder().encode("original"),
    });
    fake.queueJSON({ operations: [], skippedRawIds: [rawId] });
    await engine.runDreamCycle(SPACE, { rawIds: [rawId], trigger: "import", batch: { index: 1, total: 3 } });
    const calls = fake.calls.length;
    const detailApp = createWebApp({ engine, adminToken: "test-admin", agentReadToken: "test-reader" });
    for (const path of ["/health/dream-runs", "/api/dream-runs"]) {
      expect((await detailApp.request(path)).status).toBe(401);
      expect((await detailApp.request(path, { headers: { authorization: "Bearer test-reader" } })).status).toBe(401);
      const response = await detailApp.request(path, { headers: { authorization: "Bearer test-admin" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).toContain("提炼来源.md");
      expect(body).not.toContain("PRIVATE_RAW_BODY");
    }
    const body = await (await detailApp.request("/health", { headers: { authorization: "Bearer test-admin" } })).text();
    expect(body).toContain('id="dream-runs"');
    expect(body).toContain("提炼任务");
    expect(body).toContain("第 1 / 3 批");
    expect(body).toContain("已完成");
    expect(await (await detailApp.request("/readyz")).text()).not.toContain("提炼来源.md");
    expect(fake.calls.length).toBe(calls);
  });

  test("replays durable Chat Run events through snapshot and terminal SSE", async () => {
    const run = engine.chatRuns.start({ space: SPACE, input: "实时查看", trigger: "message", startedAt: 100 });
    engine.runEvents.append({ runId: run.id, at: 100, kind: "run.queued", visibility: "public", title: "请求已进入队列" });
    engine.chatRuns.begin(run.id, 110);
    engine.runEvents.append({ runId: run.id, at: 110, kind: "run.started", visibility: "public", title: "开始执行" });
    engine.chatRuns.succeed(run.id, { finishedAt: 120, output: "完成" });
    engine.runEvents.append({ runId: run.id, at: 120, kind: "run.succeeded", visibility: "public", title: "执行完成", delta: "完成" });

    const snapshot = await app.request(`/api/chats/runs/${encodeURIComponent(run.id)}/snapshot`);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual(expect.objectContaining({
      run: expect.objectContaining({ id: run.id, status: "succeeded" }),
      events: expect.arrayContaining([expect.objectContaining({ seq: 3, kind: "run.succeeded" })]),
    }));

    const stream = await app.request(`/api/chats/runs/${encodeURIComponent(run.id)}/events?after=1`);
    expect(stream.status).toBe(200);
    const body = await stream.text();
    expect(body).toContain("id: 2");
    expect(body).toContain('"kind":"run.succeeded"');
    expect(body).not.toContain("id: 1");

    const detail = await app.request(`/chats/runs/${encodeURIComponent(run.id)}`);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    expect(await detail.text()).toContain("实时执行轨迹");
  });

  test("Chat status exposes cancellation and delivery changes without including answer or diagnostics", async () => {
    const run = engine.chatRuns.start({ space: SPACE, input: "仅详情可见的问题", trigger: "message" });
    const path = `/chats/runs/${run.id}/status`;
    const status = await app.request(path);
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(await status.json()).toEqual({
      status: "queued", delivery: { status: "pending", attempts: 0 }, cancelRequested: false, deliveryActive: false,
    });
    engine.chatRuns.begin(run.id);
    engine.chatRuns.requestCancel(run.id);
    expect(await (await app.request(path)).json()).toEqual({
      status: "running", delivery: { status: "pending", attempts: 0 }, cancelRequested: true, deliveryActive: false,
    });
    expect((await app.request("/chats/runs/missing/status")).status).toBe(404);
    expect((await createWebApp({ engine, adminToken: "private-admin" }).request(path)).status).toBe(401);
  });

  test("a restored reply requiring an unavailable attachment keeps its text visible and cannot be resent as text", async () => {
    const agent = engine.agents.create({ name: "档案中的助手", provider: "claude" });
    const legacyText = {
      id: "chat_archived_text", space: SPACE, agentId: agent.id, input: "请总结会议", output: "原回答正文。",
      priority: "interactive", trigger: "message", status: "succeeded", startedAt: 1, queuedAt: 1, finishedAt: 2,
      delivery: { status: "failed", attempts: 1, error: "连接中断" },
    } as const;
    const withFile = { ...legacyText, id: "chat_archived_attachment", input: "请把总结作为附件发到群里",
      delivery: { ...legacyText.delivery, attachmentUnavailable: true } } as const;
    engine.chatRuns.restore([legacyText, withFile]);
    const retried: string[] = [];
    const retryApp = createWebApp({ engine, onChatRunRetry: async id => {
      retried.push(id);
      return engine.chatRuns.deliverySent(id, 3)!;
    } });
    const filePath = `/chats/runs/${withFile.id}`;
    const textPath = `/chats/runs/${legacyText.id}`;
    const detail = await (await retryApp.request(filePath)).text();
    expect(detail).toContain(withFile.output);
    expect(detail).toContain("原附件未随归档保存");
    expect(detail).not.toContain(`action="${filePath}/retry"`);
    const history = await (await retryApp.request(`/agents/${agent.id}`)).text();
    expect(history).toContain(`href="${filePath}"`);
    expect(history).not.toContain(`action="${filePath}/retry"`);
    expect(history).toContain(`action="${textPath}/retry"`);
    const unavailable = await retryApp.request(`${filePath}/retry`, { method: "POST" });
    expect(decodeURIComponent(unavailable.headers.get("location") ?? "")).toContain("原附件未随归档保存");
    await retryApp.request(`${textPath}/retry`, { method: "POST" });
    expect(retried).toEqual([legacyText.id]);
    expect(engine.chatRuns.get(withFile.id)?.delivery.status).toBe("failed");
  });

  test("a stale retry during the first Chat delivery does not dispatch again", async () => {
    const run = engine.chatRuns.start({ space: SPACE, input: "查看进度", trigger: "message" });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const delivered = engine.runScheduler.schedule({ id: run.id, priority: "interactive", layers: [{ key: "chat-delivery", limit: 1 }],
      execute: async () => {
        engine.chatRuns.begin(run.id);
        engine.chatRuns.succeed(run.id, { output: "已保存的回答", finishedAt: Date.now() });
        engine.chatRuns.startDeliveryAttempt(run.id, Date.now());
        entered.resolve();
        await release.promise;
        engine.chatRuns.deliverySent(run.id, Date.now());
      },
    });
    const retryApp = createWebApp({ engine, onChatRunRetry: async () => { throw new Error("unexpected second delivery"); } });
    const path = `/chats/runs/${run.id}`;
    try {
      await entered.promise;
      expect(await (await retryApp.request(`${path}/status`)).json()).toEqual({
        status: "succeeded", delivery: { status: "pending", attempts: 1 }, cancelRequested: false, deliveryActive: true,
      });
      const early = await retryApp.request(`${path}/retry`, { method: "POST" });
      expect(decodeURIComponent(early.headers.get("location") ?? "")).toContain("正在投递");
    } finally {
      release.resolve();
      await delivered;
    }
    const stale = await retryApp.request(`${path}/retry`, { method: "POST" });
    expect(decodeURIComponent(stale.headers.get("location") ?? "")).toContain("已经发送");
    expect(await (await retryApp.request(`${path}/status`)).json()).toEqual({
      status: "succeeded", delivery: { status: "sent", attempts: 1 }, cancelRequested: false, deliveryActive: false,
    });
  });

  test.each(["pending", "failed"] as const)("duplicate Chat delivery requests share a single attempt on a saved %s result", async (previous) => {
    const run = engine.chatRuns.start({ space: SPACE, input: "不重新计算", trigger: "message" });
    engine.chatRuns.begin(run.id);
    engine.chatRuns.succeed(run.id, { output: "已保存的原回答", finishedAt: Date.now() });
    engine.chatRuns.startDeliveryAttempt(run.id, Date.now());
    if (previous === "failed") engine.chatRuns.deliveryFailed(run.id, "发送失败");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deliveries: string[] = [];
    const retryApp = createWebApp({ engine, onChatRunRetry: async id => {
      deliveries.push(engine.chatRuns.get(id)!.output!);
      engine.chatRuns.startDeliveryAttempt(id, Date.now());
      entered.resolve();
      await release.promise;
      return engine.chatRuns.deliverySent(id, Date.now())!;
    } });
    const path = `/chats/runs/${run.id}`;
    const retry = () => retryApp.request(`${path}/retry`, { method: "POST" });
    const first = retry();
    await entered.promise;
    const second = retry();
    try {
      expect(await (await retryApp.request(`${path}/status`)).json()).toEqual({
        status: "succeeded", delivery: { status: "pending", attempts: 2 }, cancelRequested: false, deliveryActive: true,
      });
    } finally {
      release.resolve();
    }
    for (const response of await Promise.all([first, second])) {
      expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain("已经发送");
    }
    expect(deliveries).toEqual(["已保存的原回答"]);
    expect(engine.chatRuns.list(SPACE)).toHaveLength(1);
    expect(engine.chatRuns.get(run.id)?.delivery.attempts).toBe(2);
  });

  test("serves only the injected HomeAgent Feishu avatar with manual-upload guidance", async () => {
    const avatarPath = join(dir, "homeagent-feishu-avatar-512.png");
    const avatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    writeFileSync(avatarPath, avatarBytes);
    writeFileSync(join(dir, "request-controlled.png"), new Uint8Array([9, 9, 9]));
    const avatarApp = createWebApp({ engine, brandAvatarPath: avatarPath });

    const download = await avatarApp.request(
      "/brand/homeagent-feishu-avatar.png?filename=request-controlled.png",
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("content-disposition")).toBe(
      'attachment; filename="HomeAgent-Feishu-Avatar.png"',
    );
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(avatarBytes);

    const integrations = await (
      await avatarApp.request("/integrations")
    ).text();
    expect(integrations).toContain(
      'href="/brand/homeagent-feishu-avatar.png"',
    );
    expect(integrations).toContain("手动上传");
    expect(integrations).toContain("不会自动修改当前飞书应用");
  });

  test("reports a missing local avatar without leaking its absolute path", async () => {
    const missingPath = join(dir, "missing-private-avatar.png");
    const missingAvatarApp = createWebApp({
      engine,
      brandAvatarPath: missingPath,
    });

    const download = await missingAvatarApp.request(
      "/brand/homeagent-feishu-avatar.png",
    );
    expect(download.status).not.toBe(200);
    const body = await download.text();
    expect(body).toContain("HomeAgent Feishu avatar is unavailable");
    expect(body).not.toContain(missingPath);

    const integrations = await (
      await missingAvatarApp.request("/integrations")
    ).text();
    expect(integrations).toContain("本地头像资源不可用");
    expect(integrations).not.toContain(
      'href="/brand/homeagent-feishu-avatar.png"',
    );
    expect(integrations).not.toContain(missingPath);
  });

  test("public health probes and the current management page distinguish readiness from overall status", async () => {
    const checkedAt = 1_783_932_000_000;
    const snapshots: SystemHealthSnapshot[] = [
      {
        status: "degraded", ready: true, checkedAt,
        components: { service: { status: "degraded", summary: "当前为终端前台运行（PID 7788）" } },
      },
      {
        status: "down", ready: true, checkedAt: checkedAt + 1,
        components: { service: { status: "down", summary: "后台服务状态检查失败" } },
      },
      {
        status: "down", ready: false, checkedAt: checkedAt + 2,
        components: { feishu: { status: "degraded", summary: "未就绪：im.message.receive_v1" } },
      },
    ];
    let current = snapshots[0]!;
    let checks = 0;
    const healthApp = createWebApp({
      engine,
      adminToken: "test-admin",
      health: async () => { checks += 1; return current; },
    });

    const live = await healthApp.request("/healthz");
    expect(live.status).toBe(200);
    expect(live.headers.get("cache-control")).toBe("no-store");
    expect(await live.json()).toEqual(
      expect.objectContaining({ status: "ok", checkedAt: expect.any(Number) }),
    );
    expect((await healthApp.request("/health")).status).toBe(401);
    expect(checks).toBe(0);
    for (const snapshot of snapshots) {
      current = snapshot;
      const ready = await healthApp.request("/readyz");
      expect(ready.status).toBe(snapshot.ready ? 200 : 503);
      expect(ready.headers.get("cache-control")).toBe("no-store");
      expect(await ready.json()).toEqual(snapshot);
      const page = await healthApp.request("/health", { headers: { authorization: "Bearer test-admin" } });
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const body = await page.text();
      expect(body).toContain(`data-ready="${snapshot.ready}"`);
      expect(body).toContain(`data-status="${snapshot.status}"`);
      for (const component of Object.values(snapshot.components)) expect(body).toContain(component.summary);
    }
    expect(checks).toBe(snapshots.length * 2);
  });

  test("fresh installs redirect the dashboard to guided setup", async () => {
    await engine.deleteSpace(SPACE);
    const fresh = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "missing" }),
        configure: async () => { throw new Error("unused"); },
      },
    });

    const response = await fresh.request("/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/setup");
    expect((await fresh.request("/setup")).status).toBe(200);
  });

  test("fresh source installs choose a data location before AI setup", async () => {
    const firstRun = createWebApp({
      engine,
      dataDirectoryWasUninitializedAtStartup: true,
      dataDirectory: {
        status: () => ({
          currentPath: dir,
          available: true,
          lockedByEnvironment: false,
          gitAvailable: true,
          gitRepository: false,
          restartable: false,
        }),
        scheduleMigration: () => {},
      },
      detectProviders: async () => [],
      providerModels: async () => ({}),
    });

    const page = await firstRun.request("/setup");
    const body = await page.text();
    expect(body).toContain("先为记忆选一个家");
    expect(body).toContain(dir);
    expect(body).not.toContain("先连接一个 AI CLI");
    expect(readSettings(dir).onboardingStartedAt).toBeUndefined();

    const keep = await firstRun.request("/setup/data-directory/keep", { method: "POST" });
    expect(keep.headers.get("location")).toBe("/setup");
    expect(readSettings(dir).onboardingStartedAt).toEqual(expect.any(Number));
    expect(await (await firstRun.request("/setup")).text()).toContain(
      "先连接一个 AI CLI",
    );
  });

  test("fresh setup schedules a confirmed data move and waits for a source restart", async () => {
    let scheduled: { destination: string; initializeGit: boolean } | undefined;
    let pending = false;
    const destination = join(dir, "..", "chosen-homeagent-data");
    const firstRun = createWebApp({
      engine,
      dataDirectoryWasUninitializedAtStartup: true,
      dataDirectory: {
        status: () => ({
          currentPath: dir,
          available: true,
          lockedByEnvironment: false,
          gitAvailable: true,
          gitRepository: false,
          restartable: false,
          ...(pending
            ? {
                pendingMigration: {
                  destination,
                  initializeGit: true,
                  requestedAt: 1,
                },
              }
            : {}),
        }),
        scheduleMigration: (input) => {
          scheduled = input;
          pending = true;
        },
      },
      detectProviders: async () => [],
      providerModels: async () => ({}),
    });

    const response = await firstRun.request("/setup/data-directory", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        dataDirectory: destination,
        initializeGit: "on",
        confirmMigration: "on",
      }).toString(),
    });

    expect(response.status).toBe(302);
    expect(scheduled).toEqual({ destination, initializeGit: true });
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain(
      "请停止后重新运行 bun start",
    );
    expect(readSettings(dir).onboardingStartedAt).toBeUndefined();
    const pendingPage = await (await firstRun.request("/setup")).text();
    expect(pendingPage).toContain("新位置已经记下");
    expect(pendingPage).toContain(destination);
  });

  test("fresh bundled setup requires a Provider CLI from the machine PATH", async () => {
    const fresh = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({ codex: ["gpt-5.6-luna"] }),
      codexSetup: {
        isInstalled: () => false,
        startDeviceLogin: async () => ({ state: "idle", message: "尚未连接" }),
        deviceLoginStatus: () => ({ state: "idle", message: "尚未连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const response = await fresh.request("/setup");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("先连接一个 AI CLI");
    expect(body).toContain("npm install -g @openai/codex");
    expect(body).toContain("npm install -g @anthropic-ai/claude-code");
    expect(body).toContain('action="/setup/providers/refresh"');
    expect(body).toContain("Claude Code");
    expect(body).not.toContain('action="/setup/ai/codex/install"');
    expect(body).not.toContain("HomeAgent 专用目录");
  });

  test("installed but disconnected Codex stays on the ChatGPT connection step", async () => {
    let loginStarts = 0;
    const installed = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: false,
        detail: "HomeAgent 尚未连接当前 Codex 账号",
      }],
      providerModels: async () => ({ codex: ["gpt-5.4"] }),
      codexSetup: {
        isInstalled: () => true,
        startDeviceLogin: async () => {
          loginStarts += 1;
          return { state: "waiting_for_user", message: "等待确认" };
        },
        deviceLoginStatus: () => ({ state: "idle", message: "尚未连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const page = await installed.request("/setup");
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain("Codex 已安装，但 HomeAgent 尚未连接当前 Codex 账号");
    expect(body).toContain('action="/setup/ai/codex/login"');
    expect(body).toContain("连接 ChatGPT");
    expect(body).not.toContain('<option value="codex"');
    expect(body).not.toContain("安装并连接 ChatGPT");

    const premature = await installed.request("/setup/ai", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "provider=codex&model=gpt-5.4",
    });
    expect(premature.status).toBe(302);
    expect(decodeURIComponent(premature.headers.get("location") ?? ""))
      .toContain("HomeAgent 尚未连接当前 Codex 账号");
    expect(readSettings(dir).defaultProvider).toBeUndefined();

    const connect = await installed.request("/setup/ai/codex/login", { method: "POST" });
    expect(connect.status).toBe(302);
    expect(loginStarts).toBe(1);
  });

  test("Agent recovery reuses the console Codex identity before starting login", async () => {
    const selected = engine.agents.create({ name: "恢复助手", provider: "codex" });
    let preparations = 0;
    let loginStarts = 0;
    const recovering = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: preparations > 0,
        detail: preparations > 0 ? "0.152.1" : "HomeAgent 尚未连接当前 Codex 账号",
      }],
      providerModels: async () => ({ codex: ["gpt-5.6-sol"] }),
      codexSetup: {
        isInstalled: () => true,
        prepareLocalAuthentication: () => {
          preparations += 1;
        },
        startDeviceLogin: async () => {
          loginStarts += 1;
          return { state: "waiting_for_user", message: "等待确认" };
        },
        deviceLoginStatus: () => ({ state: "idle", message: "尚未连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const response = await recovering.request(
      `/agents/${encodeURIComponent(selected.id)}/provider/recover`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(preparations).toBe(1);
    expect(loginStarts).toBe(0);
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain(
      "Provider 已恢复，可以继续使用",
    );
  });

  test("Agent re-detection never calls a failed native boundary fully recovered", async () => {
    const selected = engine.agents.create({ name: "隔离助手", provider: "codex" });
    const recovering = createWebApp({ engine, detectProviders: async () => [{
      id: "codex", name: "Codex", bin: "codex", available: true, nativeSessions: false,
      nativeSessionIssue: "protected-root-readable", detail: "受保护数据目录仍可读取",
    }] });
    const response = await recovering.request(`/agents/${selected.id}/provider/recover`, { method: "POST" });
    const location = decodeURIComponent(response.headers.get("location") ?? "");
    expect(location).toContain("原生话题隔离仍未通过");
    expect(location).not.toContain("Provider 已恢复");
  });

  test("Agent recovery falls back to official Codex authorization", async () => {
    const selected = engine.agents.create({ name: "重新授权助手", provider: "codex" });
    let loginStarts = 0;
    const disconnected = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: false,
        detail: "HomeAgent 尚未连接当前 Codex 账号",
      }],
      providerModels: async () => ({ codex: ["gpt-5.6-sol"] }),
      codexSetup: {
        isInstalled: () => true,
        prepareLocalAuthentication: () => {},
        startDeviceLogin: async () => {
          loginStarts += 1;
          return { state: "waiting_for_user", message: "等待确认" };
        },
        deviceLoginStatus: () => ({ state: "idle", message: "尚未连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const response = await disconnected.request(
      `/agents/${encodeURIComponent(selected.id)}/provider/recover`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(loginStarts).toBe(1);
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toBe(
      "/setup?ok=正在打开 ChatGPT 登录",
    );
  });

  test("Agent recovery completes Windows sandbox setup in-page and verifies native sessions", async () => {
    const selected = engine.agents.create({ name: "原生会话助手", provider: "codex" });
    let nativeReady = false;
    let starts = 0;
    let sandboxSession: import("@homeagent/llm").CodexWindowsSandboxSetupSession = {
      state: "idle",
      message: "Windows 安全沙箱尚未设置",
    };
    const recovering = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        nativeSessions: nativeReady,
        ...(nativeReady
          ? {}
          : { nativeSessionIssue: "windows-elevated-sandbox-required" as const }),
        detail: nativeReady
          ? "codex-cli 0.153.2"
          : "codex-cli 0.153.2；Codex 原生会话能力不可用",
      }],
      providerModels: async () => ({ codex: ["gpt-5.6-sol"] }),
      codexSetup: {
        isInstalled: () => true,
        startDeviceLogin: async () => ({ state: "idle", message: "unused" }),
        deviceLoginStatus: () => ({ state: "ready", message: "ChatGPT 已连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
        startWindowsSandboxSetup: async () => {
          starts += 1;
          sandboxSession = {
            state: "waiting_for_user",
            message: "请在 Windows 系统窗口中批准 Codex 安全沙箱设置",
          };
          return sandboxSession;
        },
        windowsSandboxSetupStatus: () => sandboxSession,
        cancelWindowsSandboxSetup: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const page = await recovering.request(`/agents/${encodeURIComponent(selected.id)}?edit=1`);
    expect(await page.text()).toContain(
      `action="/agents/${encodeURIComponent(selected.id)}/provider/windows-sandbox?edit=1"`,
    );

    const start = await recovering.request(
      `/agents/${encodeURIComponent(selected.id)}/provider/windows-sandbox?edit=1`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(start.status);
    expect(starts).toBe(1);
    expect(start.headers.get("location")).toStartWith(`/agents/${selected.id}?edit=1&ok=`);
    expect(decodeURIComponent(start.headers.get("location") ?? "")).toContain(
      "请在 Windows 系统窗口中批准管理员授权",
    );

    sandboxSession = { state: "ready", message: "Windows 安全沙箱设置已完成" };
    nativeReady = true;
    const verified = await recovering.request(
      `/agents/${encodeURIComponent(selected.id)}/provider/windows-sandbox/session`,
    );
    expect(verified.headers.get("cache-control")).toContain("no-store");
    expect(await verified.json()).toEqual({
      state: "ready",
      message: "机器隔离探测已通过；实际运行仍检查 Workdir、Skill 和模型调用",
    });
  });

  test("edits and resets space rules from the knowledge governance page", async () => {
    const initial = await app.request(`/spaces/${encodeURIComponent(SPACE)}/governance`);
    expect(initial.status).toBe(200);
    expect(await initial.text()).toContain("空间规则与治理记录");

    const update = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/governance/rules`,
      {
        method: "POST",
        body: new URLSearchParams({
          purpose: "# 产品空间\n\n只沉淀产品决策。",
          schema: "# 产品规则\n\n- analysis: 产品决策",
        }),
      },
    );
    expect([302, 303]).toContain(update.status);

    const updated = await app.request(`/spaces/${encodeURIComponent(SPACE)}/governance`);
    const updatedBody = await updated.text();
    expect(updatedBody).toContain("只沉淀产品决策");
    expect(updatedBody).toContain("更新空间规则");

    const reset = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/governance/rules/reset`,
      {
        method: "POST",
        body: new URLSearchParams({ target: "purpose" }),
      },
    );
    expect([302, 303]).toContain(reset.status);
    expect((await engine.getSpaceGovernance(SPACE)).purpose).toContain(
      "这是一个 homeagent 知识空间",
    );
  });

  test("shows generated maps separately and prevents manual governance", async () => {
    refreshDigest(engine.registry.store(SPACE));

    const detail = await app.request(`/spaces/${encodeURIComponent(SPACE)}`);
    const detailBody = await detail.text();
    expect(detailBody).toContain("知识地图（1）");
    expect(detailBody).toContain("知识页（1）");
    expect(detailBody).toContain("maps/team");

    const mapPage = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("maps/team")}`,
    );
    const mapBody = await mapPage.text();
    expect(mapBody).toContain("系统自动生成的导航页");
    expect(mapBody).not.toContain("证据链与时效性");
    expect(mapBody).not.toContain("重新生成知识页");
    expect(mapBody).not.toContain("提交人工纠错");

    const removal = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/delete`,
      {
        method: "POST",
        body: new URLSearchParams({ slug: "maps/team" }),
      },
    );
    expect([302, 303]).toContain(removal.status);
    expect(decodeURIComponent(removal.headers.get("location") ?? ""))
      .toContain("自动生成的导航页不能人工删除或重新生成");
    expect(await engine.getPage(SPACE, "maps/team")).not.toBeNull();
  });

  test("shows the full raw record and its derived knowledge pages", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "doc",
      author: "ou_owner",
      content: "完整原始内容：Alice 负责结算系统，并维护值班手册。",
      attachments: [{ kind: "file", ref: "file-key", name: "值班手册.md" }],
    });
    await engine.upsertPage(SPACE, {
      ...page("entities/alice-settlement", "Alice 与结算系统", "Alice 负责结算系统。"),
      sources: [rawId],
    });

    const listing = await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw`);
    const listingBody = await listing.text();
    expect(listingBody).toContain(`/raw/${rawId}`);

    const detail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    expect(detail.status).toBe(200);
    const detailBody = await detail.text();
    expect(detailBody).toContain("完整原始内容：Alice 负责结算系统");
    expect(detailBody).toContain("值班手册.md");
    expect(detailBody).toContain("Alice 与结算系统");
    expect(detailBody).toContain("状态：待提炼");
    expect(detailBody).toContain("重新提炼这条记录");

    engine.registry.store(SPACE).index().markIngested([rawId]);
    const ingestedDetail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    const ingestedDetailBody = await ingestedDetail.text();
    expect(ingestedDetailBody).toContain("状态：已提炼");
    expect(ingestedDetailBody).toContain("重新提炼这条记录");
  });

  test("shows each Raw admission state in the Raw list", async () => {
    const readyPendingId = await engine.remember({
      space: SPACE,
      source: "manual",
      content: "列表状态：普通待提炼",
    });
    const readyIngestedId = await engine.remember({
      space: SPACE,
      source: "manual",
      content: "列表状态：普通已提炼",
    });
    engine.registry.store(SPACE).index().markIngested([readyIngestedId]);
    const heldId = await engine.remember({
      space: SPACE,
      source: "task",
      admission: "held",
      workActionId: "wa_web_held",
      content: "列表状态：动作待验收",
    });
    const excludedId = await engine.remember({
      space: SPACE,
      source: "task",
      admission: "held",
      workActionId: "wa_web_excluded",
      content: "列表状态：动作已排除",
    });
    engine.registry.store(SPACE).index().excludeRawAdmission(
      excludedId,
      "wa_web_excluded",
    );

    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw`);
    const body = await response.text();
    const rowFor = (rawId: string) => {
      const linkAt = body.indexOf(`/raw/${rawId}`);
      expect(linkAt).toBeGreaterThan(-1);
      return body.slice(body.lastIndexOf("<tr", linkAt), body.indexOf("</tr>", linkAt));
    };

    expect(rowFor(readyIngestedId)).toContain("已提炼");
    expect(rowFor(readyPendingId)).toContain("待提炼");
    expect(rowFor(heldId)).toContain("待动作验收");
    expect(rowFor(excludedId)).toContain("已排除");
  });

  test("shows a held WorkAction Raw as awaiting acceptance and refuses redistillation", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "task",
      admission: "held",
      workActionId: "wa_web_detail_held",
      content: "候选动作产物，尚未验收。",
    });

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("状态：待动作验收");
    expect(body).not.toContain("重新提炼这条记录");
    expect(body).not.toContain(`/raw/${rawId}/redistill`);

    const redistill = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}/redistill`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(redistill.status);
    const location = decodeURIComponent(redistill.headers.get("location") ?? "");
    expect(location).toContain("重新提炼失败");
    expect(location).toContain("尚未通过动作验收");
  });

  test("shows an excluded WorkAction Raw as excluded and refuses a direct redistill post", async () => {
    const actionId = "wa_web_detail_excluded";
    const rawId = await engine.remember({
      space: SPACE,
      source: "task",
      admission: "held",
      workActionId: actionId,
      content: "已拒绝的动作产物。",
    });
    engine.registry.store(SPACE).index().excludeRawAdmission(rawId, actionId);

    const detail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    const body = await detail.text();
    expect(body).toContain("状态：已排除");
    expect(body).not.toContain("重新提炼这条记录");
    expect(body).not.toContain(`/raw/${rawId}/redistill`);

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}/redistill`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(response.status);
    const location = decodeURIComponent(response.headers.get("location") ?? "");
    expect(location).toContain("重新提炼失败");
    expect(location).toContain("已被动作验收排除");
    expect((await engine.getSpaceGovernance(SPACE)).audit).not.toContainEqual(
      expect.objectContaining({ action: "raw_redistilled", target: rawId }),
    );
  });

  test("shows the Agent response associated with a raw Chat message", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      agentId: "agent_chat",
      chatId: "oc_product",
      messageId: "om_agent_response",
      content: "请总结一下发布状态",
    });
    await engine.recordAgentResponse(SPACE, {
      chatId: "oc_product",
      messageId: "om_agent_response",
      response: "发布已完成，当前没有阻塞项。",
      respondedAt: 1_785_414_242_024,
    });

    const detail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    const detailBody = await detail.text();

    expect(detailBody).toContain("Agent 回复");
    expect(detailBody).toContain("发布已完成，当前没有阻塞项。");
    expect(detailBody).toContain("回复时间");
  });

  test("explains why a legacy raw Chat message has no Agent response", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      agentHandled: true,
      chatId: "oc_product",
      messageId: "om_legacy_chat",
      content: "hi",
    });

    const detail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
    const detailBody = await detail.text();

    expect(detailBody).toContain("Agent 回复");
    expect(detailBody).toContain("旧记录的历史回复无法从本地补回");
  });

  test("redistills one raw record from its detail page", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "manual",
      content: "结算系统负责人是 Bob。",
    });
    fake.queueJSON({
      operations: [
        {
          type: "concept",
          name: "settlement-owner",
          title: "结算系统负责人",
          rawIds: [rawId],
        },
      ],
      skippedRawIds: [],
    });
    fake.queueJSON({
      title: "结算系统负责人",
      summary: "Bob 负责结算系统",
      aliases: [],
      tags: [],
      links: [],
      content: "# 结算系统负责人\n\nBob 负责结算系统。",
    });

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}/redistill`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(await engine.getPage(SPACE, "concepts/settlement-owner")).not.toBeNull();
    expect((await engine.getSpaceGovernance(SPACE)).audit.at(-1)).toEqual(
      expect.objectContaining({ action: "raw_redistilled", rawIds: [rawId] }),
    );
  });

  test("regenerates a knowledge page from its detail screen", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      content: "值班负责人是 Alice。",
    });
    engine.registry.store(SPACE).index().markIngested([rawId]);
    await engine.upsertPage(SPACE, {
      ...page("concepts/oncall-owner", "值班负责人", "旧内容"),
      sources: [rawId],
    });

    const detail = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("concepts/oncall-owner")}`,
    );
    const detailBody = await detail.text();
    expect(detailBody).toContain("重新生成知识页");
    expect(detailBody).toContain("提交人工纠错");
    expect(detailBody).toContain(`/raw/${rawId}`);

    fake.queueJSON({
      title: "值班负责人",
      summary: "Alice 负责值班",
      aliases: [],
      tags: [],
      links: [],
      content: "# 值班负责人\n\nAlice 负责值班。",
    });
    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/regenerate`,
      {
        method: "POST",
        body: new URLSearchParams({ slug: "concepts/oncall-owner" }),
      },
    );

    expect([302, 303]).toContain(response.status);
    expect((await engine.getPage(SPACE, "concepts/oncall-owner"))?.content).toContain(
      "Alice 负责值班",
    );
  });

  test("submits an auditable correction from the knowledge page", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      content: "支付负责人是 Alice。",
    });
    engine.registry.store(SPACE).index().markIngested([rawId]);
    await engine.upsertPage(SPACE, {
      ...page("concepts/payment-owner", "支付负责人", "Alice 负责支付。"),
      sources: [rawId],
    });
    fake.queueJSON({
      title: "支付负责人",
      summary: "Bob 负责支付",
      aliases: [],
      tags: [],
      links: [],
      content: "# 支付负责人\n\nBob 负责支付。",
    });

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/correct`,
      {
        method: "POST",
        body: new URLSearchParams({
          slug: "concepts/payment-owner",
          correction: "支付负责人已经改为 Bob。",
        }),
      },
    );

    expect([302, 303]).toContain(response.status);
    expect((await engine.getPage(SPACE, "concepts/payment-owner"))?.content).toContain(
      "Bob 负责支付",
    );
    expect(
      engine.registry.store(SPACE).index().listRaw({}).some(
        (raw) => raw.source === "manual" && raw.content.includes("已经改为 Bob"),
      ),
    ).toBe(true);
    expect((await engine.getSpaceGovernance(SPACE)).audit.at(-1)?.action).toBe(
      "correction_submitted",
    );
  });

  test("deletes a knowledge page while preserving its raw source", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      content: "临时项目代号是 Atlas。",
    });
    await engine.upsertPage(SPACE, {
      ...page("concepts/temporary-code", "临时代号", "Atlas"),
      sources: [rawId],
    });

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/delete`,
      {
        method: "POST",
        body: new URLSearchParams({ slug: "concepts/temporary-code" }),
      },
    );

    expect([302, 303]).toContain(response.status);
    expect(await engine.getPage(SPACE, "concepts/temporary-code")).toBeNull();
    expect(engine.registry.store(SPACE).index().getRaw(rawId)).not.toBeNull();
    expect((await engine.getSpaceGovernance(SPACE)).audit.at(-1)?.action).toBe(
      "page_deleted",
    );
  });

  test("an imported space does not hide an unconfigured production connection", async () => {
    const unconfigured = createWebApp({
      engine,
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "missing" }),
        configure: async () => { throw new Error("unused"); },
      },
    });
    const response = await unconfigured.request("/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/setup");
  });

  test("starts automatic Feishu setup and exposes a pollable safe session", async () => {
    let starts = 0;
    const session = {
      state: "waiting_for_user" as const,
      brand: "feishu" as const,
      verificationUrl: "https://open.feishu.cn/page/cli?user_code=x",
      message: "等待确认",
    };
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "missing" }),
        configure: async () => { throw new Error("unused"); },
        startAutomatic: async () => { starts += 1; return session; },
        provisioningStatus: () => session,
      },
    });

    const start = await setupApp.request("/setup/feishu/automatic", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "brand=feishu",
    });
    expect(start.status).toBe(302);
    expect(starts).toBe(1);
    const poll = await setupApp.request("/setup/feishu/session");
    expect(await poll.json()).toEqual(session);
  });

  test("starts official one-click Feishu creation from Integrations", async () => {
    let starts = 0;
    const session = {
      state: "waiting_for_user" as const,
      brand: "feishu" as const,
      verificationUrl: "https://open.feishu.cn/page/cli?user_code=SAFE",
      message: "请在飞书页面完成授权",
    };
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "never-render-this-secret" }),
        configure: async () => { throw new Error("unused"); },
        startAutomatic: async () => { starts += 1; return session; },
        provisioningStatus: () => session,
      },
    });

    const response = await setupApp.request("/setup/feishu/automatic", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "brand=feishu&returnTo=%2Fintegrations",
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toStartWith("/integrations?ok=");
    expect(starts).toBe(1);
    const page = await (await setupApp.request("/integrations")).text();
    expect(page).toContain("请在飞书页面完成授权");
    expect(page).toContain("打开飞书并确认");
    expect(page).toContain("SAFE");
    expect(page).toContain("首次确认会申请完整权限");
    expect(page).toContain("/setup/feishu/session");
    expect(page).not.toContain("never-render-this-secret");
  });

  test("recovers the verified bot identity after an automatic session is lost on restart", async () => {
    const idleSession = {
      state: "idle" as const,
      brand: "feishu" as const,
      message: "尚未开始",
    };
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          brand: "feishu",
          appId: "cli_ready",
          botName: "HomeAgent",
          botOpenId: "ou_ready",
          message: "ready",
        }),
        configure: async () => { throw new Error("unused"); },
        provisioningStatus: () => idleSession,
      },
    });

    const response = await setupApp.request("/setup");
    expect(response.status).toBe(200);
    expect(readSettings(dir)).toEqual(expect.objectContaining({
      feishuBotName: "HomeAgent",
      feishuBotOpenId: "ou_ready",
    }));
  });

  test("rejects a model that belongs to a different AI provider", async () => {
    const response = await app.request("/setup/ai", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "provider=claude&model=gpt-5.4",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("%E6%89%80%E9%80%89%E6%A8%A1%E5%9E%8B");
    expect(readSettings(dir).defaultModel).toBeUndefined();
  });

  test("accepts Codex as the ordinary setup AI", async () => {
    const codexSetup = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        detail: "ready",
      }],
    });

    const response = await codexSetup.request("/setup/ai", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "provider=codex&model=gpt-6.2-sol",
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/setup");
    expect(readSettings(dir)).toEqual(expect.objectContaining({
      defaultProvider: "codex",
      defaultModel: "gpt-6.2-sol",
    }));
  });

  test("connects machine Codex without changing the default until the user selects it", async () => {
    let loginStarts = 0;
    let session: import("@homeagent/llm").CodexLoginSession = {
      state: "idle",
      message: "尚未连接",
    };
    const machine = createWebApp({
      engine,
      detectProviders: async () => [
        {
          id: "codex",
          name: "Codex",
          bin: "codex",
          available: session.state === "ready",
          detail: session.state === "ready" ? "ready" : "HomeAgent 尚未连接当前 Codex 账号",
        },
      ],
      providerModels: async () => ({ codex: ["gpt-5.4"] }),
      codexSetup: {
        isInstalled: () => true,
        startDeviceLogin: async () => {
          loginStarts += 1;
          session = {
            state: "waiting_for_user",
            verificationUrl: "https://auth.openai.com/device",
            userCode: "SAFE-CODE",
            message: "等待确认",
          };
          return session;
        },
        deviceLoginStatus: () => session,
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    const response = await machine.request("/setup/ai/codex/login", {
      method: "POST",
    });
    await Bun.sleep(0);
    expect(response.status).toBe(302);
    expect(loginStarts).toBe(1);
    expect(await (await machine.request("/setup/ai/codex/session")).json()).toEqual(session);

    session = { state: "ready", message: "ChatGPT 已连接" };
    expect((await machine.request("/setup/ai/codex/session")).status).toBe(200);
    expect(readSettings(dir).defaultProvider).not.toBe("codex");
  });

  test("sanitizes machine Codex login failures", async () => {
    const secret = "raw provider output and token";
    const broken = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      codexSetup: {
        isInstalled: () => true,
        startDeviceLogin: async () => { throw new Error(secret); },
        deviceLoginStatus: () => ({ state: "idle", message: "尚未连接" }),
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });
    await broken.request("/setup/ai/codex/login", {
      method: "POST",
    });
    await Bun.sleep(0);
    const result = JSON.stringify(await (await broken.request("/setup/ai/codex/session")).json());
    expect(result).toContain("ChatGPT 登录未完成");
    expect(result).not.toContain(secret);
  });

  test("does not finish setup before AI, bot identity, and runtime are ready", async () => {
    const response = await app.request("/setup/finish", { method: "POST" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/setup?ok=");
    expect(readSettings(dir).onboardingCompletedAt).toBeUndefined();
  });

  test("allows setup to finish as soon as the Bot runtime is ready", async () => {
    saveSettings({ defaultProvider: "claude", onboardingStartedAt: Date.now() + 1_000 });
    const ready = createWebApp({
      engine,
      detectProviders: async () => [
        { id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "ready" },
      ],
      providerModels: async () => ({ claude: ["sonnet"] }),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          botName: "HomeAgent",
          botOpenId: "ou_ready",
          message: "ready",
        }),
        configure: async () => { throw new Error("unused"); },
      },
      activeFeishuIdentity: { botName: "HomeAgent", botOpenId: "ou_ready" },
      feishuRuntime: () => ({ ready: true, consumers: [] }),
    });
    const response = await ready.request("/setup/finish", { method: "POST" });
    expect(response.headers.get("location")).toBe("/");
    expect(readSettings(dir).onboardingCompletedAt).toEqual(expect.any(Number));
  });

  test("shows setup as ready without requiring an active group binding", async () => {
    const startedAt = Date.now() + 1_000;
    saveSettings({
      onboardingStartedAt: startedAt,
      feishuBotName: "HomeAgent",
      feishuBotOpenId: "ou_ready",
    });
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [
        { id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "ready" },
      ],
      providerModels: async () => ({ claude: ["sonnet"] }),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          botName: "HomeAgent",
          botOpenId: "ou_ready",
          message: "ready",
        }),
        configure: async () => { throw new Error("unused"); },
      },
      activeFeishuIdentity: { botName: "HomeAgent", botOpenId: "ou_ready" },
      feishuRuntime: () => ({ ready: true, consumers: [] }),
    });

    engine.feishuBindings.disconnect(SPACE);
    expect(await (await setupApp.request("/setup")).text()).toContain("一切就绪");
    await engine.remember({
      space: SPACE,
      source: "task",
      content: "不是飞书消息",
      createdAt: startedAt + 1,
    });
    expect(await (await setupApp.request("/setup")).text()).toContain("一切就绪");
    await engine.remember({
      space: SPACE,
      source: "message",
      content: "来自本次设置的飞书消息",
      createdAt: startedAt + 2,
    });
    expect(await (await setupApp.request("/setup")).text()).toContain("一切就绪");
    engine.feishuBindings.connect({
      chatId: "oc_web",
      spaceId: SPACE,
      boundAppId: "cli_current",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    expect(await (await setupApp.request("/setup")).text()).toContain("一切就绪");
  });

  test("keeps external sharing optional in Integrations and verifies a real external group", async () => {
    saveSettings({ defaultProvider: "claude" });
    const checkedChats: string[] = [];
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [
        { id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "ready" },
      ],
      providerModels: async () => ({ claude: ["sonnet"] }),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          appId: "cli_external",
          brand: "feishu",
          botName: "HomeAgent",
          botOpenId: "ou_ready",
          message: "ready",
        }),
        configure: async () => { throw new Error("unused"); },
        chatIsExternal: async (chatId) => {
          checkedChats.push(chatId);
          return chatId === "oc_external";
        },
      },
      activeFeishuIdentity: { botName: "HomeAgent", botOpenId: "ou_ready" },
      feishuRuntime: () => ({ ready: true, consumers: [] }),
    });

    const onboarding = await (await setupApp.request("/setup")).text();
    expect(onboarding).not.toContain("发布对外共享版本");
    const guide = await (await setupApp.request("/integrations")).text();
    expect(guide).toContain("开始对外共享验证");
    expect(guide).toContain("https://open.feishu.cn/app/cli_external");

    const start = await setupApp.request("/setup/feishu/external-sharing/start", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "returnTo=%2Fsetup",
    });
    expect(start.headers.get("location")).toStartWith("/setup?ok=");
    const started = readSettings(dir);
    expect(started.feishuExternalSharingAppId).toBe("cli_external");
    expect(started.feishuExternalSharingStartedAt).toEqual(expect.any(Number));

    await engine.remember({
      space: SPACE,
      source: "message",
      chatId: "oc_external",
      content: "@HomeAgent 对外共享测试",
      createdAt: started.feishuExternalSharingStartedAt! + 1,
    });
    await setupApp.request("/integrations");

    expect(checkedChats).toContain("oc_external");
    expect(readSettings(dir)).toEqual(expect.objectContaining({
      feishuExternalSharingVerifiedAt: expect.any(Number),
      feishuExternalSharingVerifiedChatId: "oc_external",
    }));
    const integrations = await (await setupApp.request("/integrations")).text();
    expect(integrations).toContain("对外共享已验证");
  });

  test("can explicitly keep the current Feishu app internal-only", async () => {
    const setupApp = createWebApp({
      engine,
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          appId: "cli_internal",
          brand: "feishu",
          botName: "HomeAgent",
          botOpenId: "ou_ready",
          message: "ready",
        }),
        configure: async () => { throw new Error("unused"); },
      },
    });

    const response = await setupApp.request("/setup/feishu/external-sharing/skip", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "returnTo=%2Fintegrations",
    });
    expect(response.headers.get("location")).toStartWith("/integrations?ok=");
    expect(readSettings(dir).feishuExternalSharingSkippedAppId).toBe("cli_internal");
    const integrations = await (await setupApp.request("/integrations")).text();
    expect(integrations).toContain("https://open.feishu.cn/app/cli_internal");
    expect(integrations).toContain("允许机器人被添加到外部群中使用");
    expect(integrations).toContain("允许外部用户与机器人单聊");
  });

  test("admin token protects management routes but leaves probes public", async () => {
    const secureApp = createWebApp({ engine, adminToken: "admin-secret" });

    expect((await secureApp.request("/healthz")).status).toBe(200);
    expect((await secureApp.request("/readyz")).status).toBe(200);

    const denied = await secureApp.request("/");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("Basic");

    const basic = Buffer.from("homeagent:admin-secret").toString("base64");
    expect((await secureApp.request("/", { headers: { authorization: `Basic ${basic}` } })).status).toBe(200);
    expect((await secureApp.request("/governance", {
      headers: { authorization: "Bearer admin-secret" },
    })).status).toBe(200);
    expect((await secureApp.request("/", {
      headers: { authorization: "Bearer wrong" },
    })).status).toBe(401);

    expect((await secureApp.request("/governance/prune", {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
      },
    })).status).toBe(403);
    expect((await secureApp.request("/governance/prune", {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        origin: "http://localhost",
        "sec-fetch-site": "same-origin",
      },
    })).status).toBe(302);

    expect((await app.request("/governance/prune", {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
      },
    })).status).toBe(403);
    expect((await app.request("/", {
      headers: { host: "attacker.example" },
    })).status).toBe(403);
  });

  test("health routes degrade safely when the reporter itself fails", async () => {
    const healthApp = createWebApp({
      engine,
      health: async () => {
        throw new Error("health aggregation failed");
      },
    });

    const live = await healthApp.request("/healthz");
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual(
      expect.objectContaining({ status: "ok", checkedAt: expect.any(Number) }),
    );

    expect((await healthApp.request("/readyz")).status).toBe(503);
    expect((await healthApp.request("/health")).status).toBe(200);
  });

  test("liveness does not wait for readiness aggregation", async () => {
    const healthApp = createWebApp({
      engine,
      health: () => new Promise<SystemHealthSnapshot>(() => {}),
    });

    const live = await Promise.race([
      healthApp.request("/healthz"),
      Bun.sleep(50).then(() => {
        throw new Error("liveness timed out");
      }),
    ]);
    expect(live.status).toBe(200);
  });

  test("management pages link their readiness warning to health without repeating the probe on the health page", async () => {
    const snapshot: SystemHealthSnapshot = {
      status: "down",
      ready: false,
      checkedAt: 1_783_932_000_000,
      components: {
        feishu: {
          status: "down",
          summary: "消息消费者未就绪",
          details: { lastEventAt: 1_783_931_000_000 },
        },
      },
    };
    const healthApp = createWebApp({ engine, health: async () => snapshot });

    const page = await healthApp.request("/health");
    expect(page.status).toBe(200);
    const healthBody = await page.text();
    expect(healthBody).toContain("运行状态");
    expect(healthBody).toContain("消息消费者未就绪");
    expect(healthBody).not.toContain('id="runtime-health-alert"');
    expect(healthBody).not.toMatch(/fetch\(["']\/readyz["']/);

    const homeBody = await (await healthApp.request("/")).text();
    expect(homeBody).toMatch(/id="runtime-health-alert"[^>]*>[\s\S]*?<a\b[^>]*href="\/health"/);
    expect(homeBody).toMatch(/fetch\(["']\/readyz["']/);
  });

  test("health distinguishes a running recovery from the previous completed failure", async () => {
    const snapshot: SystemHealthSnapshot = {
      status: "down", ready: false, checkedAt: 1_783_932_000_000,
      components: { dreamScheduler: { status: "degraded", summary: "Dream Cycle 调度器运行中；上次完成失败，本轮结果待定",
        details: { started: true, running: true, lastStatus: "error", lastFailureAt: 1_783_931_000_000 } } },
    };
    const app = createWebApp({ engine, health: async () => snapshot });
    const body = await (await app.request("/health")).text();
    expect(body).toContain("当前：运行中");
    expect(body).toContain("上次完成：失败");
    expect(body).toContain("本轮结果待定，就绪检查将在完成后更新");
    expect((await app.request("/readyz")).status).toBe(503);
  });

  test("managed service status exposes a guarded restart action", async () => {
    let restarts = 0;
    const snapshot: SystemHealthSnapshot = {
      status: "ok",
      ready: true,
      checkedAt: 1_783_932_000_000,
      components: {
        service: {
          status: "ok",
          summary: "LaunchAgent 托管运行（PID 7788）",
          details: { managed: true, pid: 7788, startedAt: 1_783_931_000_000 },
        },
      },
    };
    let managed = true;
    const managedApp = createWebApp({
      engine,
      health: async () => managed ? snapshot : {
        ...snapshot,
        status: "degraded",
        components: { service: { status: "degraded", summary: "终端前台运行", details: { managed: false, pid: 7788 } } },
      },
      onServiceRestart: () => { restarts += 1; },
    });

    const page = await managedApp.request("/health");
    const body = await page.text();
    expect(body).toContain("后台服务");
    expect(body).toContain("PID 7788");
    expect(body).toContain('action="/service/restart"');

    const restart = await managedApp.request("/service/restart", { method: "POST" });
    expect(restart.status).toBe(302);
    expect(decodeURIComponent(restart.headers.get("location") ?? "")).toBe("/health?ok=已请求后台服务安全重启");
    expect(restarts).toBe(1);

    managed = false;
    expect((await managedApp.request("/service/restart", { method: "POST" })).status).toBe(409);
    expect(restarts).toBe(1);
    expect(await (await managedApp.request("/health")).text()).not.toContain('action="/service/restart"');

    const withoutRestart = createWebApp({ engine, health: async () => snapshot });
    expect(await (await withoutRestart.request("/health")).text()).not.toContain('action="/service/restart"');
    expect((await withoutRestart.request("/service/restart", { method: "POST" })).status).toBe(409);
  });

  test("home lists spaces", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("team/oc_web");
    expect(body).toContain("homeagent");
  });

  test("space detail shows knowledge pages", async () => {
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Alice");
    expect(body).toContain("知识页");
  });

  test("space detail offers an accessible local-material import workflow", async () => {
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}`);
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain("导入本地资料");
    expect(body).toContain(`action="/spaces/${encodeURIComponent(SPACE)}/materials"`);
    expect(body).toContain('enctype="multipart/form-data"');
    expect(body).toContain('name="material"');
    expect(body).not.toContain('accept=".txt,.md,.markdown,.csv,.json,.log"');
    expect(body).toContain("multiple required");
    expect(body).toContain('name="distillNow"');
    expect(body).toContain("单个文件不超过 20 MiB");
    expect(body).toContain("未勾选时由夜间提炼兜底");
  });

  test("page view shows full content and metadata", async () => {
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("entities/alice")}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Alice 负责后端服务");
    expect(body).toContain("爱丽丝"); // alias
    expect(body).toContain("raw-1"); // provenance
  });

  test("page view shows a dated Page-to-Raw evidence chain and freshness", async () => {
    const sourceCreatedAt = Date.UTC(2024, 0, 2);
    const rawId = await engine.remember({
      space: SPACE,
      source: "manual",
      author: "ou_owner",
      content: "历史发布窗口约定。",
      createdAt: sourceCreatedAt,
    });
    await engine.upsertPage(SPACE, {
      ...page("concepts/release-window", "发布窗口", "发布窗口在周二。"),
      type: "concept",
      sources: [rawId],
    });

    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("concepts/release-window")}`,
    );
    const body = await response.text();

    expect(body).toContain("证据链与时效性");
    expect(body).toContain("证据陈旧");
    expect(body).toContain("2024");
    expect(body).toContain("manual");
    expect(body).toContain(`/raw/${rawId}`);
    expect(body).toContain("ou_owner");
  });

  test("raw list shows captured entries", async () => {
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("一条原始消息");
  });

  test("raw history links reach entries beyond 300 and keep the cursor when new records arrive", async () => {
    engine.registry.updateMeta(SPACE, { name: "交付团队" });
    const index = engine.registry.store(SPACE).index();
    for (let i = 1; i <= 301; i++) {
      const id = "raw-" + String(i).padStart(3, "0");
      index.restoreRaw({ space: SPACE, source: "message", id, createdAt: 1000, content: id, ingested: false, admission: "ready" });
    }
    const other = "team/oc_other_history";
    await engine.remember({ space: other, source: "manual", content: "另一空间的记录" });
    const path = `/spaces/${encodeURIComponent(SPACE)}/raw`;
    const link = (body: string, rel: "prev" | "next") =>
      body.match(new RegExp(`rel="${rel}" href="([^"]+)"`, "u"))?.[1]?.replaceAll("&amp;", "&");
    const entries = (body: string) => [...body.matchAll(/class="raw-title" href="[^"]+\/raw\/([^"]+)"/gu)].map(match => match[1]!);
    let body = await (await app.request(path)).text();
    expect(body).toContain("原始条目 · 交付团队");
    expect(body).not.toContain("另一空间的记录");
    const first = entries(body);
    expect(first).toHaveLength(50);
    expect(first[1]).toBe("raw-301");
    expect(link(body, "prev")).toBeUndefined();
    const added = await engine.remember({ space: SPACE, source: "manual", content: "翻页时新增", createdAt: 2000 });
    const seen = [...first];
    while (link(body, "next")) {
      body = await (await app.request(link(body, "next")!)).text();
      const page = entries(body);
      expect(page.length).toBeGreaterThan(0);
      expect(page.some(id => seen.includes(id))).toBe(false);
      if (seen.length === 50) {
        const previous = await (await app.request(link(body, "prev")!)).text();
        expect(entries(previous).slice(1)).toEqual(first.slice(1));
        expect(entries(previous)[0]).toBe(added);
      }
      seen.push(...page);
    }
    expect(seen).toHaveLength(302);
    expect(seen.at(-1)).toBe("raw-001");
    expect(entries(await (await app.request(path)).text())).toContain(added);
    for (const query of ["before=NaN&id=x", "after=1000", "before=5&after=10&id=x", "id=x"]) {
      expect((await app.request(`${path}?${query}`)).status).toBe(400);
    }
    const pastEnd = await (await app.request(`${path}?before=0&id=x`)).text();
    expect(pastEnd).toContain("这个位置没有更多原始条目。");
    expect(pastEnd).toContain(`href="${path}">返回最新`);
  }, 30_000);

  test("ask box renders a knowledge answer", async () => {
    // script routing + synthesis
    fake.onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["entities/alice"], relevant: true };
      if ("grounded" in props)
        return { answer: "后端由 Alice 负责。", grounded: true, usedSlugs: ["entities/alice"], gaps: [] };
      return {};
    });
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}/ask?q=${encodeURIComponent("谁负责后端？")}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("后端由 Alice 负责");
    expect(body).toContain("知识库"); // source badge
    expect(body).toContain("证据时间未知");
    expect(body).toContain("证据链不完整");
    expect(body).toContain('value="helpful"');
    expect(body).toContain('value="unhelpful"');
    expect(body).toContain('value="citation_error"');
  });

  test("duplicate Space question submissions share a provider call and reopen the same answer after restart", async () => {
    const space = "team/oc_submission";
    const path = `/spaces/${encodeURIComponent(space)}/ask`;
    engine.ensureSpace(space);
    fake.onText(() => "交接已安排。");
    const formId = async (url: string) => {
      const html = await (await app.request(url)).text();
      const id = html.match(/name="submissionId" value="([^"]+)"/u)?.[1];
      expect(id).toBeDefined();
      return id!;
    };
    const post = (submissionId: string, q = "几点交接？") => app.request(path, {
      method: "POST", body: new URLSearchParams({ q, submissionId }),
    });
    const id = await formId(path);
    const [first, duplicate] = await Promise.all([post(id), post(id)]);
    expect(first.status).toBe(303);
    const location = first.headers.get("location")!;
    expect(duplicate.headers.get("location")).toBe(location);
    expect(fake.calls).toHaveLength(1);

    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    app = createWebApp({ engine });
    expect((await post(id)).headers.get("location")).toBe(location);
    expect(fake.calls).toHaveLength(1);
    expect((await post(id, "换个问题？")).headers.get("location")).not.toBe(location);
    const next = await formId(location);
    expect(next).not.toBe(id);
    expect((await post(next)).headers.get("location")).not.toBe(location);
    expect(fake.calls).toHaveLength(3);
    engine.ensureSpace("team/oc_different");
    const other = await app.request("/spaces/team%2Foc_different/ask", {
      method: "POST", body: new URLSearchParams({ q: "几点交接？", submissionId: id }),
    });
    expect(other.headers.get("location")).toStartWith("/spaces/team%2Foc_different/ask?traceId=answer_");
    expect(fake.calls).toHaveLength(4);
  });

  test("duplicate failed submissions reopen the same failure and a fresh form can retry", async () => {
    const space = "team/oc_submission_failure";
    const path = `/spaces/${encodeURIComponent(space)}/ask`;
    engine.ensureSpace(space);
    fake.onText(() => { throw new Error("HTTP 429"); });
    const post = (submissionId?: string) => app.request(path, {
      method: "POST", body: new URLSearchParams({ q: "几点交接？", ...(submissionId ? { submissionId } : {}) }),
    });
    const id = crypto.randomUUID();
    const failed = await post(id);
    const location = failed.headers.get("location")!;
    expect((await post(id)).headers.get("location")).toBe(location);
    const page = await (await app.request(location)).text();
    expect(page).toContain("当前模型繁忙");
    expect(fake.calls).toHaveLength(1);
    const retryId = page.match(/name="submissionId" value="([^"]+)"/u)![1]!;
    fake.onText(() => "已完成");
    expect((await post(retryId)).headers.get("location")).not.toBe(location);
    // Older forms omit the token. Concurrent sends share work, a later explicit send still works.
    const [one, two] = await Promise.all([post(), post()]);
    expect(one.headers.get("location")).toBe(two.headers.get("location"));
    expect(fake.calls).toHaveLength(3);
    expect((await post()).headers.get("location")).not.toBe(one.headers.get("location"));
    expect(fake.calls).toHaveLength(4);
  });

  test("a busy configured Agent keeps the question for reopening and retry without exposing the provider diagnostic", async () => {
    const space = "team/oc_busy";
    engine.ensureSpace(space);
    const agent = engine.agents.create({ name: "问答", provider: "claude", visibility: "Team" });
    engine.updateSpaceMeta(space, { agentId: agent.id });
    const path = `/spaces/${encodeURIComponent(space)}/ask`;
    const q = "周五几点交接？";
    fake.onText(() => { throw new Error("Selected model is at capacity. private-diagnostic"); });
    const post = () => app.request(path, { method: "POST", body: new URLSearchParams({ q }) });
    const response = await post();
    expect(response.status).toBe(303);
    const location = response.headers.get("location")!;
    expect(location).toStartWith(path + "?traceId=answer_");
    const calls = fake.calls.length;
    expect(calls).toBeGreaterThan(0);
    for (const view of [await app.request(location), await app.request(location)]) {
      const body = await view.text();
      expect(body).toContain("当前模型繁忙");
      expect(body).toContain(`value="${q}"`);
      expect(body).toContain("重试这个问题");
      expect(body).not.toContain("缺少可用的回答 Agent");
      expect(body).not.toContain("private-diagnostic");
    }
    expect(fake.calls.length).toBe(calls);
    expect((await app.request(location.replace(encodeURIComponent(space), encodeURIComponent(SPACE)))).status).toBe(404);
    fake.onText(() => "交接安排已更新。");
    const retried = await post();
    expect(retried.status).toBe(303);
    expect(fake.calls.length).toBeGreaterThan(calls);
  });

  test("space ask errors direct only known configuration failures to settings", async () => {
    const ask = spyOn(engine, "ask");
    const path = `/spaces/${encodeURIComponent(SPACE)}/ask`;
    try {
      for (const [error, message] of [
        [new Error("401 Unauthorized private-diagnostic"), "需要重新登录"],
        [new Error("HTTP 429 private-diagnostic"), "当前模型繁忙"],
        [new Error("provider codex authentication is unavailable"), "codex login"],
        [new Error("provider timed out after 9000ms"), "本次回答超时"],
        [new Error("unexpected private-diagnostic"), "这次提问未能完成"],
        [new NoProviderError(SPACE), "本空间缺少可用的回答 Agent"],
      ] as const) {
        ask.mockRejectedValueOnce(error);
        const submitted = await app.request(path, { method: "POST", body: new URLSearchParams({ q: "交接时间？" }) });
        expect(submitted.status).toBe(303);
        const body = await (await app.request(submitted.headers.get("location")!)).text();
        expect(body).toContain('value="交接时间？"');
        expect(body).toContain(message);
        expect(body.includes("打开设置</a>")).toBe(error instanceof NoProviderError);
        expect(body).not.toContain("private-diagnostic");
      }
    } finally { ask.mockRestore(); }
  });

  test("a question remains editable if the failed attempt cannot be saved", async () => {
    const ask = spyOn(engine, "ask").mockRejectedValue(new Error("HTTP 429"));
    const save = spyOn(engine.quality, "recordTrace").mockImplementation(() => { throw new Error("unavailable"); });
    try {
      const path = `/spaces/${encodeURIComponent(SPACE)}/ask`;
      const response = await app.request(path, { method: "POST", body: new URLSearchParams({ q: "这周怎么交接？" }) });
      const body = await response.text();
      expect(body).toContain("当前模型繁忙");
      expect(body).toContain('value="这周怎么交接？"');
      expect(body).toContain("本次问题未保存");
      const reopened = await app.request(response.headers.get("content-location")!);
      expect(await reopened.text()).toContain("没有可重开的回答记录");
      expect(ask).toHaveBeenCalledTimes(1);
    } finally { save.mockRestore(); ask.mockRestore(); }
  });

  test("space question submissions redirect to a saved answer; only an explicit new submission asks again", async () => {
    const path = `/spaces/${encodeURIComponent(SPACE)}/ask`;
    const question = "谁负责后端？";
    fake.onJSON(call => "relevant" in (call.schema as { properties: object }).properties
      ? { relevant: true, slugs: ["entities/alice"] }
      : { answer: "后端由 Alice 负责。", grounded: true, usedSlugs: ["entities/alice"], gaps: [] });
    const post = () => app.request(path, { method: "POST", body: new URLSearchParams({ q: question }) });
    const response = await post();
    expect(response.status).toBe(303);
    const location = response.headers.get("location")!;
    expect(location).toStartWith(`${path}?traceId=answer_`);
    const calls = fake.calls.length;
    expect(calls).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++) {
      const reopened = await app.request(location);
      const body = await reopened.text();
      expect(body).toContain("后端由 Alice 负责。");
      expect(body).toContain("证据链不完整");
      expect(body).toContain("entities%2Falice");
      expect(body).toContain(`<form method="post" action="${path}"`);
      expect(body).toContain("重新提问");
    }
    const other = "team/oc_other";
    engine.ensureSpace(other);
    expect((await app.request(location.replace(encodeURIComponent(SPACE), encodeURIComponent(other)))).status).toBe(404);
    expect((await app.request(`${path}?traceId=unknown&q=question`)).status).toBe(404);
    expect(fake.calls.length).toBe(calls);
    expect((await post()).headers.get("location")).not.toBe(location);
    expect(fake.calls.length).toBeGreaterThan(calls);
  });

  test("space questions show the entire first answer and disclose a saved excerpt on reopening", async () => {
    const path = `/spaces/${encodeURIComponent(SPACE)}/ask`;
    const q = "谁负责后端？" + "问题".repeat(2100) + "问题尾标";
    const answer = "后端由 Alice 负责。".repeat(1500) + "回答尾标";
    fake.onJSON(call => "relevant" in (call.schema as { properties: object }).properties
      ? { relevant: true, slugs: ["entities/alice"] }
      : { answer, grounded: true, usedSlugs: ["entities/alice"], gaps: [] });
    const original = await app.request(path, { method: "POST", body: new URLSearchParams({ q }) });
    const originalBody = await original.text();
    expect(originalBody).toContain("问题尾标");
    expect(originalBody).toContain("回答尾标");
    expect(originalBody).toContain("已显示本次完整回答");
    const location = original.headers.get("content-location")!;
    expect(originalBody).toContain(`data-result-url="${location}"`);
    const calls = fake.calls.length;
    const reopened = await app.request(location);
    const body = await reopened.text();
    expect(body).toContain("本机保存的节选");
    expect(body).not.toContain("回答尾标");
    expect(body).not.toContain("问题尾标");
    expect(body).toContain("entities%2Falice");
    expect(fake.calls.length).toBe(calls);
  });

  test("a trace write failure keeps the answer visible and its reopen address never calls the provider", async () => {
    const path = `/spaces/${encodeURIComponent(SPACE)}/ask`;
    const spy = spyOn(engine.quality, "recordTrace").mockImplementation(() => { throw new Error("unavailable"); });
    try {
      fake.onJSON(call => "relevant" in (call.schema as { properties: object }).properties
        ? { relevant: true, slugs: ["entities/alice"] }
        : { answer: "这次回答仍然完整。", grounded: true, usedSlugs: ["entities/alice"], gaps: [] });
      const submissionId = crypto.randomUUID();
      const post = () => app.request(path, { method: "POST", body: new URLSearchParams({ q: "谁负责后端？", submissionId }) });
      const response = await post();
      const body = await response.text();
      expect(body).toContain("这次回答仍然完整。");
      expect(body).toContain("本次回答未保存");
      expect(body).not.toContain('name="traceId"');
      const calls = fake.calls.length;
      expect(await (await post()).text()).toContain("这次提问已处理");
      const reopened = await app.request(response.headers.get("content-location")!);
      expect(await reopened.text()).toContain("没有可重开的回答记录");
      expect(fake.calls.length).toBe(calls);
    } finally { spy.mockRestore(); }
  });

  test("all ask feedback kinds are recorded and return to the rated answer", async () => {
    fake.onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["entities/alice"], relevant: true };
      return {
        answer: "后端由 Alice 负责。",
        grounded: true,
        usedSlugs: ["entities/alice"],
        gaps: [],
      };
    });
    for (const kind of ["helpful", "unhelpful", "citation_error"] as const) {
      const question = `谁负责后端？${kind}`;
      const ask = await app.request(
        `/spaces/${encodeURIComponent(SPACE)}/ask?q=${encodeURIComponent(question)}`,
      );
      const body = await ask.text();
      const traceId = body.match(/name="traceId" value="([^"]+)"/)?.[1];
      expect(traceId).toStartWith("answer_");
      const callsAfterAsk = fake.calls.length;

      const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/ask/feedback`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ traceId: traceId!, kind }),
      });
      expect(response.status).toBe(302);
      const location = response.headers.get("location")!;
      expect(location).toContain(`traceId=${encodeURIComponent(traceId!)}`);
      expect(engine.quality.feedbackFor(traceId!)).toEqual(
        expect.objectContaining({ kind }),
      );

      const returned = await app.request(location);
      const returnedBody = await returned.text();
      expect(returnedBody).toContain("后端由 Alice 负责");
      expect(returnedBody).toContain("本回答的反馈已记录");
      expect(fake.calls.length).toBe(callsAfterAsk);
    }
  });

  test("ask feedback rejects invalid, unknown, and cross-space traces", async () => {
    const invalid = await app.request(`/spaces/${encodeURIComponent(SPACE)}/ask/feedback`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ traceId: "answer_missing", kind: "invalid" }),
    });
    expect(invalid.status).toBe(400);

    const unknown = await app.request(`/spaces/${encodeURIComponent(SPACE)}/ask/feedback`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ traceId: "answer_missing", kind: "helpful" }),
    });
    expect(unknown.status).toBe(404);

    const trace = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "cross space",
      outcome: "succeeded",
      source: "general",
      answer: "answer",
      citations: [],
      latencyMs: 1,
    });
    const other = "team/oc_other" as const;
    engine.ensureSpace(other);
    const crossSpace = await app.request(`/spaces/${encodeURIComponent(other)}/ask/feedback`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ traceId: trace.id, kind: "helpful" }),
    });
    expect(crossSpace.status).toBe(404);
  });

  test("quality workbench lists negative feedback with answer and citation context", async () => {
    const negative = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "线上故障该找谁？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请联系 Alice。",
      citations: [{ slug: "entities/alice", title: "Alice" }],
      latencyMs: 80,
      createdAt: 1000,
    });
    engine.recordAnswerFeedback(
      negative.id,
      SPACE,
      "citation_error",
      "引用页面没有值班信息",
    );
    const helpful = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "这条回答很好吗？",
      outcome: "succeeded",
      source: "general",
      answer: "很好。",
      citations: [],
      latencyMs: 20,
      createdAt: 2000,
    });
    engine.recordAnswerFeedback(helpful.id, SPACE, "helpful");

    const response = await app.request("/quality");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("AI 质量反馈");
    expect(body).toContain("线上故障该找谁？");
    expect(body).toContain("请联系 Alice。");
    expect(body).toContain("引用有误");
    expect(body).toContain("引用页面没有值班信息");
    expect(body).toContain(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("entities/alice")}`,
    );
    expect(body).not.toContain("这条回答很好吗？");
  });

  test("Agent feedback workbench verifies a page change before closing the report", async () => {
    const original = (await engine.getPage(SPACE, "entities/alice"))!;
    const feedback = await engine.submitAgentKnowledgeFeedback(SPACE, {
      idempotencyKey: "web-agent-run-1:feedback-1",
      consumer: "external-codex",
      kind: "incorrect",
      target: {
        kind: "page",
        slug: original.slug,
        revision: knowledgePageRevision(original),
      },
      note: "Alice 已经不再负责后端服务。",
    });

    const before = await (await app.request("/quality/agent-feedback")).text();
    expect(before).toContain("Agent 知识反馈");
    expect(before).toContain("external-codex");
    expect(before).toContain("内容不正确");
    expect(before).toContain("Alice 已经不再负责后端服务。");
    expect(before).toContain(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent(original.slug)}`,
    );

    const unchanged = await app.request(
      `/quality/agent-feedback/${encodeURIComponent(SPACE)}/${encodeURIComponent(feedback.id)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          kind: "knowledge_changed",
          note: "已经更新知识页。",
        }),
      },
    );
    expect(unchanged.status).toBe(409);
    expect(engine.listAgentKnowledgeFeedback(SPACE, { status: "open" })).toHaveLength(1);

    await engine.upsertPage(SPACE, {
      ...original,
      content: "Alice 已转岗，后端服务负责人待确认。",
      updatedAt: original.updatedAt + 1,
      contentHash: "h2",
    });
    const resolved = await app.request(
      `/quality/agent-feedback/${encodeURIComponent(SPACE)}/${encodeURIComponent(feedback.id)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          kind: "knowledge_changed",
          note: "已更新负责人状态。",
        }),
      },
    );

    expect(resolved.status).toBe(302);
    const history = await (await app.request("/quality/agent-feedback?status=resolved")).text();
    expect(history).toContain("已解决");
    expect(history).toContain("已更新负责人状态。");
    expect(history).toContain("知识页已变更");
  });

  test("quality workbench promotes one negative feedback into a calibration case", async () => {
    const trace = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "谁负责线上值班？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请联系 Alice。",
      citations: [{ slug: "entities/alice", title: "Alice" }],
      latencyMs: 80,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "unhelpful", "缺少值班范围");

    const before = await (await app.request("/quality")).text();
    expect(before).toContain(`action="/quality/${encodeURIComponent(trace.id)}/promote"`);
    expect(before).toContain("加入待校准评测集");

    const invalid = await app.request(`/quality/${encodeURIComponent(trace.id)}/promote`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ curatorNote: "   " }),
    });
    expect(invalid.status).toBe(400);
    expect(engine.qualityEvaluationCases()).toEqual([]);

    const promoted = await app.request(`/quality/${encodeURIComponent(trace.id)}/promote`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ curatorNote: "补充值班范围后重跑" }),
    });
    expect(promoted.status).toBe(302);
    expect(engine.qualityEvaluationCases()).toEqual([
      expect.objectContaining({
        traceId: trace.id,
        curatorNote: "补充值班范围后重跑",
      }),
    ]);

    const after = await (await app.request(promoted.headers.get("location")!)).text();
    expect(after).toContain("已加入待校准评测集");
    expect(after).toContain("补充值班范围后重跑");
    const duplicate = await app.request(`/quality/${encodeURIComponent(trace.id)}/promote`, {
      method: "POST",
      body: new URLSearchParams({ curatorNote: "重复加入" }),
    });
    expect(duplicate.status).toBe(409);
  });

  test("quality workbench resolves feedback and keeps it in review history", async () => {
    const trace = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "发布失败后重试几次？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "重试一次。",
      citations: [{ slug: "entities/alice", title: "Alice" }],
      latencyMs: 50,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "unhelpful", "次数错误");

    const before = await (await app.request("/quality")).text();
    expect(before).toContain(`action="/quality/${encodeURIComponent(trace.id)}/resolve"`);

    const invalid = await app.request(`/quality/${encodeURIComponent(trace.id)}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ resolutionNote: "   " }),
    });
    expect(invalid.status).toBe(400);
    expect(engine.answerFeedbackReviews({ status: "open" })).toHaveLength(1);

    const resolved = await app.request(`/quality/${encodeURIComponent(trace.id)}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ resolutionNote: "发布策略页已改为重试两次" }),
    });
    expect(resolved.status).toBe(302);
    expect(engine.answerFeedbackReviews({ status: "resolved" })).toEqual([
      expect.objectContaining({
        trace: expect.objectContaining({ id: trace.id }),
        feedback: expect.objectContaining({ resolutionNote: "发布策略页已改为重试两次" }),
      }),
    ]);

    const openPage = await (await app.request(resolved.headers.get("location")!)).text();
    expect(openPage).not.toContain("发布失败后重试几次？");
    const history = await (await app.request("/quality?status=resolved")).text();
    expect(history).toContain("发布失败后重试几次？");
    expect(history).toContain("已解决");
    expect(history).toContain("发布策略页已改为重试两次");
    expect(history).not.toContain(`action="/quality/${encodeURIComponent(trace.id)}/resolve"`);

    const duplicate = await app.request(`/quality/${encodeURIComponent(trace.id)}/resolve`, {
      method: "POST",
      body: new URLSearchParams({ resolutionNote: "重复处理" }),
    });
    expect(duplicate.status).toBe(409);
  });

  test("quality workbench links citations to the space that owns the page", async () => {
    const personal = "personal/ou_quality" as const;
    await engine.upsertPage(
      personal,
      page("entities/bob", "Bob", "Bob 负责线上值班。"),
    );
    const trace = engine.quality.recordTrace({
      spaces: [SPACE, personal],
      question: "线上值班找谁？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请联系 Bob。",
      citations: [{ slug: "entities/bob", title: "Bob" }],
      latencyMs: 60,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "citation_error", "核对引用");

    const body = await (await app.request("/quality")).text();
    expect(body).toContain(
      `/spaces/${encodeURIComponent(personal)}/pages/${encodeURIComponent("entities/bob")}`,
    );
    expect(body).not.toContain(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("entities/bob")}`,
    );
  });

  test("quality workbench shows every candidate space for an ambiguous legacy citation", async () => {
    const personal = "personal/ou_quality" as const;
    await engine.upsertPage(
      personal,
      page("entities/alice", "Alice（个人）", "个人空间中的 Alice。"),
    );
    const trace = engine.quality.recordTrace({
      spaces: [SPACE, personal],
      question: "这里的 Alice 是谁？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请查看 Alice。",
      citations: [{ slug: "entities/alice", title: "Alice" }],
      latencyMs: 60,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "citation_error", "同名页面需人工确认");

    const body = await (await app.request("/quality")).text();
    expect(body).toContain(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("entities/alice")}`,
    );
    expect(body).toContain(
      `/spaces/${encodeURIComponent(personal)}/pages/${encodeURIComponent("entities/alice")}`,
    );
    expect(body).toContain("同名引用，候选空间");
  });

  test("quality workbench prefers exact retrieval provenance for an ambiguous slug", async () => {
    const personal = "personal/ou_quality" as const;
    await engine.upsertPage(
      personal,
      page("entities/alice", "Alice（个人）", "个人空间中的 Alice。"),
    );
    const trace = engine.quality.recordTrace({
      spaces: [SPACE, personal],
      question: "这里的 Alice 是谁？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请查看个人空间中的 Alice。",
      citations: [{ slug: "entities/alice", title: "Alice", space: personal }],
      retrievalPages: [{
        space: personal,
        slug: "entities/alice",
        contentHash: "personal-alice-hash",
      }],
      latencyMs: 60,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "citation_error", "核对精确来源");

    const body = await (await app.request("/quality")).text();
    expect(body).toContain(
      `/spaces/${encodeURIComponent(personal)}/pages/${encodeURIComponent("entities/alice")}`,
    );
    expect(body).not.toContain(
      `/spaces/${encodeURIComponent(SPACE)}/pages/${encodeURIComponent("entities/alice")}`,
    );
    expect(body).not.toContain("同名引用，候选空间");
  });

  test("quality workbench exports calibration cases as local JSON", async () => {
    const trace = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "线上故障该找谁？",
      outcome: "succeeded",
      source: "knowledge",
      answer: "请联系 Alice。",
      citations: [{ slug: "entities/alice", title: "Alice" }],
      latencyMs: 80,
    });
    engine.recordAnswerFeedback(trace.id, SPACE, "citation_error", "页面缺少值班依据");
    engine.promoteAnswerFeedback(trace.id, "确认正确引用后加入固定集");

    const page = await (await app.request("/quality")).text();
    expect(page).toContain("1 条待校准评测案例");
    expect(page).toContain('href="/quality/evaluation-cases.json"');

    const response = await app.request("/quality/evaluation-cases.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain(
      "homeagent-quality-evaluation-candidates.json",
    );
    expect(await response.json()).toEqual({
      version: "homeagent.quality-evaluation-candidates.v1",
      exportedAt: expect.any(Number),
      cases: [
        expect.objectContaining({
          traceId: trace.id,
          question: "线上故障该找谁？",
          feedbackKind: "citation_error",
          curatorNote: "确认正确引用后加入固定集",
        }),
      ],
    });
  });

  test("dream POST triggers a cycle and redirects", async () => {
    fake.queueJSON({ operations: [], skippedRawIds: [] });
    const res = await app.request(`/spaces/${encodeURIComponent(SPACE)}/dream`, { method: "POST" });
    expect([302, 303]).toContain(res.status);
  });

  test("Wiki Maintenance POST runs an independent read-only cycle", async () => {
    const res = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/maintenance`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(res.status);
    expect(res.headers.get("location")).toContain("Wiki+Maintenance");
    expect(engine.registry.get(SPACE)?.lastMaintenanceAt).toEqual(expect.any(Number));

    const page = await app.request(`/spaces/${encodeURIComponent(SPACE)}`);
    expect(await page.text()).toContain("运行 Wiki 维护检查");
  });

  test("opens a project wikilink at its matching entity in the same Space", async () => {
    const article = {
      ...page("sources/project-notes", "Project Notes", "See [[projects/atlas-service]]."),
      type: "source" as const,
      links: ["projects/atlas-service", "projects/missing", "projects/unrelated"],
    };
    const otherSpace = "team/oc_project_alias_elsewhere";
    await engine.upsertPage(SPACE, article);
    await engine.upsertPage(SPACE, {
      ...page("entities/atlas-service", "Atlas", "Atlas service overview."),
      aliases: ["Atlas Service"],
    });
    await engine.upsertPage(SPACE, page("entities/unrelated", "Different Project", "A separate project."));
    await engine.upsertPage(otherSpace, page("entities/missing", "Missing", "An entity in a different Space."));

    const base = `/spaces/${encodeURIComponent(SPACE)}/pages`;
    const alias = await app.request(`${base}/projects%2Fatlas-service`);
    expect(alias.status).toBe(302);
    expect(alias.headers.get("location")).toBe(`${base}/entities%2Fatlas-service`);
    expect((await app.request(`${base}/entities%2Fatlas-service`)).status).toBe(200);
    expect((await app.request(`${base}/projects%2Fmissing`)).status).toBe(404);
    expect((await app.request(`${base}/projects%2Funrelated`)).status).toBe(404);

    const report = await engine.runWikiMaintenanceCycle(SPACE);
    expect(report.issues.filter(issue => issue.kind === "broken_link").map(issue => issue.targetSlug))
      .toEqual(["projects/missing", "projects/unrelated"]);
    expect(report.issues.filter(issue => issue.kind === "orphan_page").map(issue => issue.pageSlug))
      .not.toContain("entities/atlas-service");
    expect((await engine.getPage(SPACE, article.slug))?.links).toEqual(article.links);
  });

  test("quarantine page lists a failure and retries only its sources", async () => {
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      content: "后台恢复测试",
    });
    fake.queueJSON({
      operations: [{ type: "concept", name: "web-retry", title: "Web Retry", rawIds: [rawId] }],
      skippedRawIds: [],
    });
    fake.queueJSON({ title: "Web Retry", summary: "", content: "" });
    await engine.runDreamCycle(SPACE, { rawIds: [rawId] });
    const record = (await engine.listQuarantines(SPACE))[0]!;

    const spacePage = await app.request(`/spaces/${encodeURIComponent(SPACE)}`);
    expect(await spacePage.text()).toContain("提炼失败（1）");

    const page = await app.request(`/spaces/${encodeURIComponent(SPACE)}/quarantine`);
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain("提炼失败恢复");
    expect(body).toContain("concepts/web-retry");
    expect(body).toContain("generated page has empty content");
    expect(body).toContain("1 条原始来源");

    fake.queueJSON({
      title: "Web Retry",
      summary: "后台恢复成功",
      aliases: [],
      tags: [],
      links: [],
      content: "# Web Retry\n\n后台恢复成功。\n",
    });
    const retry = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/quarantine/${encodeURIComponent(record.id)}/retry`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(retry.status);
    expect(decodeURIComponent(retry.headers.get("location") ?? "")).toContain("恢复成功");
    expect(await engine.listQuarantines(SPACE)).toEqual([]);
    expect(await engine.getPage(SPACE, "concepts/web-retry")).not.toBeNull();
  });

  test("quarantine page retries the current failure snapshot in one batch", async () => {
    const first = await engine.remember({ space: SPACE, source: "message", content: "批量失败一" });
    const second = await engine.remember({ space: SPACE, source: "message", content: "批量失败二" });
    fake.queueJSON({
      operations: [
        { type: "concept", name: "web-batch-one", title: "Batch One", rawIds: [first] },
        { type: "concept", name: "web-batch-two", title: "Batch Two", rawIds: [second] },
      ],
      skippedRawIds: [],
    });
    fake.queueJSON({ title: "Batch One", summary: "", content: "" });
    fake.queueJSON({ title: "Batch Two", summary: "", content: "" });
    await engine.runDreamCycle(SPACE, { rawIds: [first, second] });
    expect(await engine.listQuarantines(SPACE)).toHaveLength(2);

    fake.onJSON((options) => {
      const isFirst = options.prompt?.includes(first) ?? false;
      const title = isFirst ? "Batch One" : "Batch Two";
      return {
        title,
        summary: "后台批量恢复成功",
        aliases: [],
        tags: [],
        links: [],
        content: `# ${title}\n\n后台批量恢复成功。\n`,
      };
    });
    const retry = await app.request(`/spaces/${encodeURIComponent(SPACE)}/quarantine/retry-all`, {
      method: "POST",
    });

    expect([302, 303]).toContain(retry.status);
    expect(decodeURIComponent(retry.headers.get("location") ?? "")).toContain(
      "已重试 2 条：恢复成功 2 条，仍失败 0 条",
    );
    expect(await engine.listQuarantines(SPACE)).toEqual([]);
  });

  test("quarantine retry rejects an unsafe or unknown record id", async () => {
    const response = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/quarantine/${encodeURIComponent("../../settings.json")}/retry`,
      { method: "POST" },
    );
    expect(response.status).toBe(404);

    const malformedEncoding = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/quarantine/%25/retry`,
      { method: "POST" },
    );
    expect(malformedEncoding.status).toBe(404);
  });

  test("unknown space is 404", async () => {
    const res = await app.request(`/spaces/${encodeURIComponent("team/nope")}`);
    expect(res.status).toBe(404);
  });

  test("logs page renders", async () => {
    const res = await app.request("/logs");
    expect(res.status).toBe(200);
  });
});

describe("management backend (read-write)", () => {
  test("uploads ZIP members, distills their actual contents, and preserves source downloads after reopen", async () => {
    const first = "发布必须完成双人复核。";
    const second = "线上故障由小王负责恢复。";
    const original = zipFixture([
      { name: "发布/notes.md", content: first },
      { name: "值班/notes.md", content: second, stored: true },
      { name: "image.png", content: new Uint8Array([0xff, 0x00]) },
    ]);
    let sourceIds: string[] = [];
    fake.onJSON((opts) => {
      expect(opts.prompt).not.toContain("一条原始消息");
      expect(opts.prompt).toContain(first);
      expect(opts.prompt).toContain(second);
      sourceIds = engine.registry.store(SPACE).index().listRaw({})
        .filter((raw) => raw.content.includes("包内路径：")).map((raw) => raw.id);
      const props = (opts.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("operations" in props) {
        return {
          operations: [{ type: "concept", name: "zip-knowledge", title: "发布与值班", rawIds: sourceIds }],
          skippedRawIds: engine.registry.store(SPACE).index().listRaw({})
            .filter((raw) => raw.content.includes("ZIP 已展开")).map((raw) => raw.id),
        };
      }
      return { title: "发布与值班", summary: first, aliases: [], tags: [], links: [], content: `${first}\n${second}` };
    });
    const form = new FormData();
    form.set("material", new File([original], "archive.zip"));
    form.set("distillNow", "on");
    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    expect(response.status).toBe(302);
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("可查看后台提炼进度");
    await engine.waitForMaterialDreams();
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("2 个文本文件");
    const receipt = await (await app.request(response.headers.get("location")!)).text();
    const links = /aria-label="本次导入的关联知识页">([\s\S]*?)<\/section>/u.exec(receipt)?.[1];
    expect(links).toContain("archive.zip");
    expect(links?.match(/\/pages\/concepts%2Fzip-knowledge/gu)).toHaveLength(1);
    expect(sourceIds).toHaveLength(2);
    expect((await engine.getPage(SPACE, "concepts/zip-knowledge"))?.sources).toEqual(sourceIds);
    const imported = engine.registry.store(SPACE).index().listRaw({}).filter((raw) => raw.source === "manual");
    expect(imported).toHaveLength(3);
    const zipRaw = imported.find((raw) => raw.content.includes("ZIP 已展开"))!;
    const firstRaw = imported.find((raw) => raw.content.includes("包内路径：发布/notes.md"))!;
    expect(firstRaw.space).toBe(SPACE);
    const downloadPath = `/spaces/${encodeURIComponent(SPACE)}/raw/${zipRaw.id}/attachments/0`;
    expect(new Uint8Array(await (await app.request(downloadPath)).arrayBuffer())).toEqual(original);
    const memberDownload = `/spaces/${encodeURIComponent(SPACE)}/raw/${firstRaw.id}/attachments/0`;
    expect(await (await app.request(memberDownload)).text()).toBe(first);
    const other = "team/oc_zip_other" as const;
    engine.ensureSpace(other);
    expect((await app.request(`/spaces/${encodeURIComponent(other)}/raw/${firstRaw.id}/attachments/0`)).status).toBe(404);
    expect(engine.registry.store(other).index().countRaw()).toBe(0);

    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    app = createWebApp({ engine });
    expect(new Uint8Array(await (await app.request(downloadPath)).arrayBuffer())).toEqual(original);
    expect(await (await app.request(memberDownload)).text()).toBe(first);
    expect((await engine.getPage(SPACE, "concepts/zip-knowledge"))?.sources).toEqual(sourceIds);
  });

  test("immediate ZIP distillation processes every imported member in batches of at most 40", async () => {
    const batchSizes: number[] = [];
    fake.onJSON((opts) => {
      expect(opts.prompt).not.toContain("一条原始消息");
      const ids = [...(opts.prompt ?? "").matchAll(/<entry id="([^"]+)"/gu)].map((match) => match[1]!);
      batchSizes.push(ids.length);
      return { operations: [], skippedRawIds: ids };
    });
    const form = new FormData();
    form.set("material", new File([zipFixture(Array.from({ length: 45 }, (_, index) => ({
      name: `threads/${index}.jsonl`, content: JSON.stringify({ message: `消息 ${index}` }),
    })))], "threads.zip"));
    form.set("distillNow", "on");
    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("可查看后台提炼进度");
    await engine.waitForMaterialDreams();
    expect(batchSizes).toEqual([40, 6]);
    const pending = engine.registry.store(SPACE).index().listRaw({ onlyPending: true });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toBe("一条原始消息");
  });

  test("ZIP long text reaches Dream through its final segment and shares the exact original member", async () => {
    const original = `${"甲".repeat(200_000)}末尾必须执行回归检查`;
    const form = new FormData();
    form.set("material", new File([zipFixture([{ name: "long.txt", content: original }])], "long.zip"));
    await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    const members = engine.registry.store(SPACE).index().listRaw({})
      .filter((raw) => raw.content.includes("包内路径：long.txt"));
    expect(members).toHaveLength(2);
    const tail = members.find((raw) => raw.content.includes("末尾必须执行回归检查"))!;
    expect(tail).toBeDefined();
    fake.onJSON((opts) => {
      expect(opts.prompt).toContain("末尾必须执行回归检查");
      return { operations: [], skippedRawIds: [tail.id] };
    });
    await engine.runDreamCycle(SPACE, { rawIds: [tail.id] });
    for (const member of members) {
      const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw/${member.id}/attachments/0`);
      expect(await response.text()).toBe(original);
    }
  });

  test("imports a local UTF-8 material into the selected space as pending Raw", async () => {
    const form = new FormData();
    form.set(
      "material",
      new File(
        ["# 架构说明\n\n项目代号是北极星，发布前必须完成双人复核。"],
        "architecture.md",
        { type: "text/markdown" },
      ),
    );

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    const location = imported.headers.get("location") ?? "";
    expect(decodeURIComponent(location)).toContain("资料已导入，等待提炼");
    expect(location).toContain(`/spaces/${encodeURIComponent(SPACE)}/raw/`);

    const detail = await app.request(location);
    expect(detail.status).toBe(200);
    const body = await detail.text();
    expect(body).toContain("architecture.md");
    expect(body).toContain("项目代号是北极星");
    expect(body).toContain("状态：待提炼");
  });

  test("preserves an unsupported local material without pretending it has extractable text", async () => {
    const original = new Uint8Array([0x4d, 0x5a, 0x00, 0xff]);
    const form = new FormData();
    form.set(
      "material",
      new File([original], "payload.exe", {
        type: "application/octet-stream",
      }),
    );

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    const detailLocation = imported.headers.get("location") ?? "";
    const detail = await app.request(detailLocation);
    const detailBody = await detail.text();
    expect(detailBody).toContain("payload.exe");
    expect(detailBody).toContain("没有可供提炼的文本");
    const location = new URL(detailLocation, "http://localhost");
    const download = await app.request(`${location.pathname}/attachments/0`);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(original);
  });

  test("preserves a non-UTF-8 local material without creating replacement text", async () => {
    const original = new Uint8Array([0xff, 0xfe, 0xfd]);
    const form = new FormData();
    form.set(
      "material",
      new File([original], "broken.txt", {
        type: "text/plain",
      }),
    );

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    const location = new URL(imported.headers.get("location") ?? "", "http://localhost");
    const detail = await app.request(location.pathname);
    expect(await detail.text()).toContain("没有可供提炼的文本");
    const download = await app.request(`${location.pathname}/attachments/0`);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(original);
  });

  test("rejects a local material larger than 20 MiB before creating Raw", async () => {
    const form = new FormData();
    form.set(
      "material",
      new File([new Uint8Array(20 * 1024 * 1024 + 1)], "oversized.txt", {
        type: "text/plain",
      }),
    );

    const rejected = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(rejected.status);
    expect(decodeURIComponent(rejected.headers.get("location") ?? ""))
      .toContain("导入失败：单个文件不能超过 20 MiB");
    const after = await (await app.request(`/spaces/${encodeURIComponent(SPACE)}`)).text();
    expect(after).toContain("原始条目（1）");
  });

  test("immediately distills only the material imported by that request", async () => {
    let importedRawId = "";
    fake.onJSON((opts) => {
      expect(opts.prompt).not.toContain("一条原始消息");
      importedRawId = engine.registry.store(SPACE).index().listRaw({})
        .find((raw) => raw.content.includes("release-notes.md"))?.id ?? "";
      expect(importedRawId).not.toBe("");
      const jsonCall = fake.calls.filter((call) => call.kind === "json").length;
      if (jsonCall === 1) {
        return {
          operations: [{
            type: "concept",
            name: "release-gate",
            title: "发布门禁",
            rawIds: [importedRawId],
          }],
          skippedRawIds: [],
        };
      }
      return {
        title: "发布门禁",
        summary: "发布必须通过回归测试",
        aliases: [],
        tags: ["release"],
        links: [],
        content: "# 发布门禁\n\n发布必须通过回归测试。",
      };
    });
    const form = new FormData();
    form.set(
      "material",
      new File(["发布必须通过回归测试。"], "release-notes.md", {
        type: "text/markdown",
      }),
    );
    form.set("distillNow", "on");

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    expect(decodeURIComponent(imported.headers.get("location") ?? ""))
      .toContain("资料已导入，可查看后台提炼进度");
    await engine.waitForMaterialDreams();
    expect(await engine.getPage(SPACE, "concepts/release-gate")).toEqual(
      expect.objectContaining({ sources: [importedRawId] }),
    );
    expect(engine.registry.store(SPACE).index().countRaw(true)).toBe(1);
  });

  test("imports multiple local materials in one request", async () => {
    const form = new FormData();
    form.append("material", new File(["Alpha 决策"], "alpha.md", { type: "text/markdown" }));
    form.append("material", new File(["Beta 纪要"], "beta.txt", { type: "text/plain" }));

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    expect(decodeURIComponent(imported.headers.get("location") ?? ""))
      .toContain("已导入 2 份资料，等待提炼");
    const rawList = await (await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw`)).text();
    expect(rawList).toContain("alpha.md");
    expect(rawList).toContain("beta.txt");
  });

  test("local material receipts retry only a partially written ZIP after a projection failure and restart", async () => {
    const path = `/spaces/${encodeURIComponent(SPACE)}/materials`;
    const pageHtml = await (await app.request(`/spaces/${encodeURIComponent(SPACE)}`)).text();
    const batch = pageHtml.match(/name="materialBatch" value="([^"]+)"/u)![1]!;
    const originalWork = engine.workItems.create({ space: SPACE, title: "第一次上传时的事项" });
    const archive = new File([zipFixture([{ name: "long.txt", content: "a".repeat(200_000) + "END" }])], "research.zip");
    const form = new FormData();
    form.set("materialBatch", batch);
    form.append("material", new File(["before"], "memo.txt"));
    form.append("material", archive);
    form.append("material", new File(["after"], "memo.txt"));
    const request = (body: FormData) => app.request(path, { method: "POST", body });
    const db = new Database(join(engine.registry.store(SPACE).root, ".index.db"));
    let receipt: string;
    try {
      db.exec("CREATE TRIGGER fail_zip_tail BEFORE INSERT ON raw WHEN NEW.content LIKE '%正文分段：2/2%' BEGIN SELECT RAISE(FAIL, 'private fixture details'); END");
      const response = await request(form);
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      receipt = await response.text();
      expect(receipt).toContain("已导入 2 份资料");
      expect(receipt.match(/data-complete="true"/gu)).toHaveLength(2);
      expect(receipt.match(/data-complete="false"/gu)).toHaveLength(1);
      expect(receipt).toContain("已确认 2/3 条原始记录");
      expect(receipt).not.toContain("private fixture details");
      expect(receipt.match(/<form data-material-retry/gu)).toHaveLength(1);
      expect(receipt).toContain('name="materialSlot" value="1"');
      db.exec("DROP TRIGGER fail_zip_tail");
    } finally { db.close(); }
    const retryForm = (file: File) => {
      const body = new FormData();
      for (const [, key, value] of receipt.matchAll(/name="(materialBatch|materialSlot|materialIdentity|materialBudget)" value="([^"]+)"/gu)) body.set(key!, value!);
      body.set("material", file);
      return body;
    };
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    app = createWebApp({ engine });
    const newWork = engine.workItems.create({ space: SPACE, title: "重试前切换的事项" });
    expect((await request(retryForm(new File(["changed"], "research.zip")))).status).toBe(400);
    const completed = await request(retryForm(archive));
    expect(await completed.text()).toContain("research.zip</strong> · 已导入");
    const repeated = await request(retryForm(archive));
    expect(await repeated.text()).not.toContain("重试此文件");
    const records = () => engine.registry.store(SPACE).index().listRaw({}).filter(raw => raw.source === "manual");
    expect(records()).toHaveLength(5);
    expect(engine.workItems.get(originalWork.id)?.rawIds.toSorted()).toEqual(records().map(raw => raw.id).toSorted());
    expect(engine.workItems.get(newWork.id)?.rawIds).toEqual([]);
    expect(records().filter(raw => raw.attachments?.[0]?.name === "memo.txt")).toHaveLength(2);
    const tail = records().find(raw => raw.content.includes("正文分段：2/2"))!;
    expect(await (await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw/${tail.id}/attachments/0`)).text()).toBe("a".repeat(200_000) + "END");
    const fresh = new FormData();
    fresh.set("materialBatch", crypto.randomUUID());
    fresh.set("material", archive);
    expect((await request(fresh)).status).toBe(302);
    expect(records()).toHaveLength(8);
    expect(engine.workItems.get(newWork.id)?.rawIds).toHaveLength(3);
  });

  test("preserves an empty local material as an original file", async () => {
    const form = new FormData();
    form.set("material", new File([], "empty.md", { type: "text/markdown" }));

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(imported.status);
    const location = new URL(imported.headers.get("location") ?? "", "http://localhost");
    const detail = await app.request(location.pathname);
    expect(await detail.text()).toContain("没有可供提炼的文本");
    const download = await app.request(`${location.pathname}/attachments/0`);
    expect(download.status).toBe(200);
    expect((await download.arrayBuffer()).byteLength).toBe(0);
  });

  test("keeps every standalone text segment and the exact original file after reopen", async () => {
    const original = `${"甲".repeat(200_000)}TAIL_MARKER`;
    const form = new FormData();
    form.set(
      "material",
      new File([original], "long-notes.md", {
        type: "text/markdown",
      }),
    );

    const imported = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect(decodeURIComponent(imported.headers.get("location")!)).toContain("资料已导入，等待提炼");
    expect(decodeURIComponent(imported.headers.get("location")!)).toContain("完整分为 2 段");
    const parts = engine.registry.store(SPACE).index().listRaw({}).filter(raw => raw.source === "manual");
    expect(parts).toHaveLength(2);
    expect(parts.some(raw => raw.content.includes("TAIL_MARKER"))).toBeTrue();
    expect(parts.map(raw => raw.attachments?.[0]?.sourceDigest)).toEqual([parts[0]!.attachments![0]!.sourceDigest, parts[0]!.attachments![0]!.sourceDigest]);
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    app = createWebApp({ engine });
    expect(engine.registry.store(SPACE).index().searchRaw("TAIL_MARKER")).toHaveLength(1);
    for (const part of parts) {
      const download = await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw/${part.id}/attachments/0`);
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toContain("long-notes.md");
      expect(await download.text()).toBe(original);
    }
  });

  test("standalone long material reaches Dream planning and generation through its middle and tail", async () => {
    const markers = ["BEGIN_MARKER", "MIDDLE_MARKER", "TAIL_MARKER"];
    const original = `${markers[0]}${"A".repeat(100_000)}${markers[1]}${"B".repeat(110_000)}${markers[2]}`;
    const planned = new Set<string>();
    const generated = new Set<string>();
    fake.onJSON(opts => {
      expect(opts.prompt).not.toContain("一条原始消息");
      const prompt = opts.prompt ?? "";
      const planning = prompt.includes("## 待提炼的原始条目");
      for (const marker of markers) if (prompt.includes(marker)) (planning ? planned : generated).add(marker);
      if (planning) return {
        operations: [{ type: "source", name: "complete-material", title: "完整资料", rawIds: [...new Set([...prompt.matchAll(/<entry id="([^"]+)"/gu)].map(match => match[1]!))] }],
        skippedRawIds: [],
      };
      return { title: "完整资料", summary: "完整提炼", aliases: [], tags: [], links: [], content: [...generated].join("\n") };
    });
    const form = new FormData();
    form.set("material", new File([original], "complete.txt"));
    form.set("distillNow", "on");
    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("资料已导入，可查看后台提炼进度");
    await engine.waitForMaterialDreams();
    expect([...planned]).toEqual(markers);
    expect([...generated]).toEqual(markers);
    const page = await engine.getPage(SPACE, "sources/complete-material");
    expect(page?.sources).toHaveLength(2);
    expect(page?.content).toContain("TAIL_MARKER");
    expect(engine.registry.store(SPACE).index().listRaw({ onlyPending: true }).map(raw => raw.content)).toEqual(["一条原始消息"]);
  });

  test("web PDF uploads use the injected native parser and keep all extracted segments", async () => {
    let calls = 0;
    const bytes = new Uint8Array([37, 80, 68, 70]);
    app = createWebApp({ engine, materialTextExtractor: async (name, input) => {
      calls += 1;
      expect(name).toBe("paper.pdf");
      expect(input).toEqual(bytes);
      return `${"A".repeat(200_001)}PDF_LAST_PAGE`;
    } });
    const form = new FormData();
    form.set("material", new File([bytes], "paper.pdf"));
    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    expect(response.status).toBe(302);
    expect(calls).toBe(1);
    const raws = engine.registry.store(SPACE).index().listRaw({}).filter(raw => raw.source === "manual");
    expect(raws).toHaveLength(2);
    expect(raws.some(raw => raw.content.includes("PDF_LAST_PAGE"))).toBeTrue();
    expect(new Uint8Array(await (await app.request(`/spaces/${encodeURIComponent(SPACE)}/raw/${raws[1]!.id}/attachments/0`)).arrayBuffer())).toEqual(bytes);
  });

  test("counts files rather than long-text segments in a mixed upload", async () => {
    const form = new FormData();
    form.append("material", new File(["A".repeat(200_001)], "long.txt"));
    form.append("material", new File(["short"], "short.txt"));
    const response = await app.request(`/spaces/${encodeURIComponent(SPACE)}/materials`, { method: "POST", body: form });
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("已导入 2 份资料");
    expect(engine.registry.store(SPACE).index().listRaw({}).filter(raw => raw.source === "manual")).toHaveLength(3);
  });

  test("rejects more than 20 local materials in one request", async () => {
    const form = new FormData();
    for (let i = 0; i < 21; i += 1) {
      form.append("material", new File([`资料 ${i}`], `note-${i}.md`, {
        type: "text/markdown",
      }));
    }

    const rejected = await app.request(
      `/spaces/${encodeURIComponent(SPACE)}/materials`,
      { method: "POST", body: form },
    );

    expect([302, 303]).toContain(rejected.status);
    expect(decodeURIComponent(rejected.headers.get("location") ?? ""))
      .toContain("导入失败：一次最多选择 20 份资料");
    const after = await (await app.request(`/spaces/${encodeURIComponent(SPACE)}`)).text();
    expect(after).toContain("原始条目（1）");
  });

  test("data governance exports, deletes, and restores a complete space", async () => {
    const governance = await app.request("/governance");
    expect(governance.status).toBe(200);
    const governanceBody = await governance.text();
    expect(governanceBody).toContain("数据治理");
    expect(governanceBody).toContain("原始消息保留");
    expect(governanceBody).toContain(`homeagent.space v1–v${SPACE_ARCHIVE_VERSION}`);
    expect(governanceBody).toContain('<details class="governance-versions">');
    expect(governanceBody).toContain("v24 保留工作委派");
    expect(governanceBody).toContain("v25 标记未随归档保存的待投递回答附件");
    expect(governanceBody).toContain("v17 包含系统生成的分层知识地图");
    expect(governanceBody).toContain("v18 包含本地 Agent 知识消费反馈及处置记录");
    expect(governanceBody).toContain("v19 包含按 SHA-256 校验的完整原文件");
    expect(governanceBody).toContain("v20 保留 Agent 执行模式意图但不包含本机完全访问确认");
    expect(governanceBody).toContain("v21 保留多事项及默认焦点");

    const exported = await app.request(`/spaces/${encodeURIComponent(SPACE)}/export`);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    const archiveText = await exported.text();
    expect(JSON.parse(archiveText)).toEqual(
      expect.objectContaining({
        format: "homeagent.space",
        version: SPACE_ARCHIVE_VERSION,
        sourceFiles: [],
        agentKnowledgeFeedback: [],
        agentRevisions: [],
        learning: { plans: [], sources: [], sessions: [] },
        governanceAudit: [],
        taskRuns: [],
        chatRuns: [],
        workItems: [],
      }),
    );

    const deleted = await app.request(`/spaces/${encodeURIComponent(SPACE)}/delete`, {
      method: "POST",
    });
    expect([302, 303]).toContain(deleted.status);
    expect(engine.registry.has(SPACE)).toBe(false);

    const form = new FormData();
    form.set("archive", new File([archiveText], "space.json", { type: "application/json" }));
    const restored = await app.request("/governance/restore", { method: "POST", body: form });
    expect([302, 303]).toContain(restored.status);
    expect(engine.registry.has(SPACE)).toBe(true);
    expect(await engine.getPage(SPACE, "entities/alice")).not.toBeNull();

    const pruned = await app.request("/governance/prune", { method: "POST" });
    expect([302, 303]).toContain(pruned.status);
  });

  test("data governance rejects an unsafe archive without changing spaces", async () => {
    const form = new FormData();
    form.set(
      "archive",
      new File(
        [
          JSON.stringify({
            format: "homeagent.space",
            version: 1,
            exportedAt: 1,
            space: { id: "team/unsafe", createdAt: 1 },
            purpose: "x",
            schema: "x",
            pages: [{ slug: "../../outside", type: "concept" }],
            raw: [],
            retractions: [],
            tasks: [],
          }),
        ],
        "unsafe.json",
        { type: "application/json" },
      ),
    );

    const res = await app.request("/governance/restore", { method: "POST", body: form });
    expect([302, 303]).toContain(res.status);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("恢复失败");
    expect(engine.registry.has("team/unsafe")).toBe(false);
  });

  test("navigation consolidates 13 routes into 7 sidebar sections with section tabs and preserves every URL", async () => {
    const body = await (await app.request("/")).text();
    const nav = body.match(/<nav class="rail"[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? "";
    expect(nav).toContain('role="separator"');
    expect(nav).toContain("data-nav-health");
    expect([...nav.matchAll(/<a href="([^"]+)"[^>]*class="nav-link/gu)].map((link) => link[1])).toEqual([
      "/", "/work", "/learning", "/agents", "/integrations", "/health", "/settings",
    ]);
    expect(nav.match(/<svg class="ico" aria-hidden="true" focusable="false"/gu)).toHaveLength(7);
    expect(nav).toMatch(/<a href="\/"[^>]*class="nav-link active"[^>]*aria-current="true"/u);

    const routeExpectations: Array<{ url: string; sectionHref: string; tabHref?: string }> = [
      { url: "/", sectionHref: "/" },
      { url: "/work", sectionHref: "/work", tabHref: "/work" },
      { url: "/tasks", sectionHref: "/work", tabHref: "/tasks" },
      { url: "/reminders", sectionHref: "/work", tabHref: "/reminders" },
      { url: "/learning", sectionHref: "/learning" },
      { url: "/agents", sectionHref: "/agents", tabHref: "/agents" },
      { url: "/skills", sectionHref: "/agents", tabHref: "/skills" },
      { url: "/integrations", sectionHref: "/integrations" },
      { url: "/health", sectionHref: "/health", tabHref: "/health" },
      { url: "/quality", sectionHref: "/health", tabHref: "/quality" },
      { url: "/logs", sectionHref: "/health", tabHref: "/logs" },
      { url: "/settings", sectionHref: "/settings", tabHref: "/settings" },
      { url: "/governance", sectionHref: "/settings", tabHref: "/governance" },
    ];
    for (const entry of routeExpectations) {
      const response = await app.request(entry.url);
      expect(response.status).toBe(200);
      const htmlText = await response.text();
      const rail = htmlText.match(/<nav class="rail"[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? "";
      const escapedSection = entry.sectionHref.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      expect(rail).toMatch(new RegExp(`<a href="${escapedSection}"[^>]*class="nav-link active"[^>]*aria-current="true"`, "u"));
      const tabNav = htmlText.match(/<nav class="ui-tabs ui-section-tabs"[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? "";
      if (entry.tabHref) {
        const escapedTab = entry.tabHref.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        expect(tabNav).toMatch(new RegExp(`<a href="${escapedTab}" class="ui-tab active" aria-current="page"`, "u"));
      } else {
        expect(tabNav).toBe("");
      }
    }
  });

  test("Skills inventory shows local metadata and reverse Agent usage without leaking files", async () => {
    mkdirSync(join(skillRoot, "review"), { recursive: true });
    writeFileSync(
      join(skillRoot, "review", "SKILL.md"),
      [
        "---",
        "name: review",
        "description: Review important changes.",
        "---",
        "PRIVATE_SKILL_BODY",
      ].join("\n"),
      "utf8",
    );
    engine.skillCatalog.refresh();
    const agent = engine.agents.create({
      name: "Review Agent",
      provider: "claude",
      visibility: "Team",
      skills: [{
        kind: "source",
        sourceKey: "shared-agents:review",
        name: "review",
      }],
    });

    const response = await app.request("/skills");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("共享 Skills");
    expect(body).toContain("Provider 自带能力不重复展示");
    expect(body).toContain("review");
    expect(body).toContain("共享 · review");
    expect(body).toContain("Review Agent");
    expect(body).toContain(`/agents/${encodeURIComponent(agent.id)}`);
    expect(body).not.toContain(skillRoot);
    expect(body).not.toContain("PRIVATE_SKILL_BODY");
  });

  test("creating an agent via POST persists and opens its published overview", async () => {
    const form = new URLSearchParams({ name: "知识助手", instruction: "简洁作答", model: "", provider: "claude", visibility: "Team" });
    const res = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const agents = engine.agents.list();
    expect(agents.length).toBe(1);
    expect(agents[0]!.name).toBe("知识助手");
    expect(res.headers.get("location")).toStartWith(`/agents/${agents[0]!.id}?ok=`);
    const view = await (await app.request(res.headers.get("location")!)).text();
    expect(view).toContain("简洁作答");
    expect(view).toContain(`href="/agents/${agents[0]!.id}?edit=1"`);
  });

  test.each([
    ["gpt-6.2-sol", "high"],
    ["gpt-6.2-sol", "ultra"],
    ["gpt-6.2-astra", "ultra"],
    ["gpt-6.1-terra", "ultra"],
    ["gpt-6-astra", "ultra"],
    ["gpt-6.1-sol", "ultra"],
    ["gpt-6-luna", "max"],
  ] as const)(
    "creating a Codex agent persists model %s and reasoning %s",
    async (model, reasoningEffort) => {
      const form = new URLSearchParams({
        name: "深度助手",
        provider: "codex",
        model,
        reasoningEffort,
      });
      const response = await app.request("/agents", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });

      expect([302, 303]).toContain(response.status);
      const agent = engine.agents.list().find((item) => item.name === "深度助手");
      expect(agent?.model).toBe(model);
      expect(agent?.reasoningEffort).toBe(reasoningEffort);

      const view = await (await app.request(`/agents/${encodeURIComponent(agent!.id)}?edit=1`)).text();
      expect(view).toContain('name="reasoningEffort"');
      expect(view).toContain(`value="${model}" selected`);
      expect(view).toContain(`value="${reasoningEffort}" selected`);
      expect(view).toContain("仅 Codex");
    },
  );

  test("Agent editor saves drafts, publishes explicitly, and rolls back as a new revision", async () => {
    const created = engine.agents.create({
      name: "Lifecycle Agent",
      instruction: "release one",
      provider: "claude",
    });
    const releaseOne = created.publishedRevisionId!;
    const editorBody = new URLSearchParams({
      name: created.name,
      instruction: "release two",
      provider: "codex",
      model: "gpt-6.2-astra",
      visibility: "Team",
      permission: "read-only",
      expectedHeadRevisionId: releaseOne,
    });
    editorBody.set("agentAction", "draft");

    const savedDraft = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: editorBody.toString(),
    });
    expect([302, 303]).toContain(savedDraft.status);
    expect(engine.agents.get(created.id)).toEqual(expect.objectContaining({
      instruction: "release one",
      provider: "claude",
      publishedRevisionId: releaseOne,
    }));
    expect(engine.agents.getDraft(created.id)?.snapshot).toEqual(expect.objectContaining({
      instruction: "release two",
      provider: "codex",
    }));

    expect(savedDraft.headers.get("location")).toStartWith(`/agents/${created.id}?edit=1&ok=`);
    const overview = await (await app.request(`/agents/${created.id}`)).text();
    expect(overview).toContain("release one");
    expect(overview).not.toContain("release two");
    expect(overview).not.toContain('<form id="agent-editor-form"');
    const draftPage = await (await app.request(savedDraft.headers.get("location")!)).text();
    expect(draftPage).toContain("release two");
    expect(draftPage).toContain("有未发布草稿");
    expect(draftPage).toContain('name="agentAction" value="draft"');
    expect(draftPage).toContain('name="agentAction"');
    expect(draftPage).toContain('value="publish"');
    const firstDraft = engine.agents.getDraft(created.id)!;
    expect(draftPage).toContain(`name="expectedHeadRevisionId" value="${firstDraft.id}"`);

    editorBody.set("agentAction", "publish");
    editorBody.set("expectedHeadRevisionId", firstDraft.id);
    const published = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: editorBody.toString(),
    });
    expect([302, 303]).toContain(published.status);
    expect(published.headers.get("location")).toStartWith(`/agents/${created.id}?ok=`);
    expect(engine.agents.get(created.id)).toEqual(expect.objectContaining({
      instruction: "release two",
      provider: "codex",
    }));

    const publishedHead = engine.agents.listRevisions(created.id)[0]!.id;
    const publishedPage = await (
      await app.request(`/agents/${encodeURIComponent(created.id)}?edit=1`)
    ).text();
    for (const historicalDraft of engine.agents.listRevisions(created.id)
      .filter((revision) => revision.source === "draft")) {
      expect(publishedPage).not.toContain(
        `/revisions/${encodeURIComponent(historicalDraft.id)}/rollback`,
      );
    }
    const staleRollback = await app.request(
      `/agents/${encodeURIComponent(created.id)}/revisions/${encodeURIComponent(releaseOne)}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ expectedHeadRevisionId: firstDraft.id }).toString(),
      },
    );
    expect(staleRollback.status).toBe(409);
    const staleRollbackPage = await staleRollback.text();
    expect(staleRollbackPage).toContain("Agent 版本已变化");
    expect(staleRollbackPage).toContain(
      `name="expectedHeadRevisionId" value="${firstDraft.id}"`,
    );
    expect(engine.agents.get(created.id)?.publishedRevisionId).toBe(publishedHead);

    const rollback = await app.request(
      `/agents/${encodeURIComponent(created.id)}/revisions/${encodeURIComponent(releaseOne)}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ expectedHeadRevisionId: publishedHead }).toString(),
      },
    );
    expect([302, 303]).toContain(rollback.status);
    const rolledBack = engine.agents.get(created.id)!;
    expect(rolledBack).toEqual(expect.objectContaining({
      instruction: "release one",
      provider: "claude",
    }));
    expect(engine.agents.listRevisions(created.id)[0]).toMatchObject({
      source: "rollback",
      basedOnRevisionId: releaseOne,
      id: rolledBack.publishedRevisionId,
    });
  });

  test("Agent lifecycle rejects stale browser mutations and draft rollback", async () => {
    const created = engine.agents.create({
      name: "Concurrent Agent",
      instruction: "release one",
    });
    const releaseOne = created.publishedRevisionId!;
    const bypass = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: created.name,
        instruction: "direct publish bypass",
        provider: created.provider,
        visibility: created.visibility,
        permission: created.permission,
        expectedHeadRevisionId: releaseOne,
      }).toString(),
    });
    expect(bypass.status).toBe(409);
    expect(engine.agents.get(created.id)?.instruction).toBe("release one");

    const first = new URLSearchParams({
      name: created.name,
      instruction: "draft A",
      provider: created.provider,
      visibility: created.visibility,
      permission: created.permission,
      agentAction: "draft",
      expectedHeadRevisionId: releaseOne,
    });
    const saved = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: first.toString(),
    });
    expect([302, 303]).toContain(saved.status);
    const draft = engine.agents.getDraft(created.id)!;

    const stale = new URLSearchParams(first);
    stale.set("instruction", "stale draft B");
    const staleResponse = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: stale.toString(),
    });
    expect(staleResponse.status).toBe(409);
    const stalePage = await staleResponse.text();
    expect(stalePage).toContain("Agent 版本已变化");
    expect(stalePage).toContain(
      `name="expectedHeadRevisionId" value="${releaseOne}"`,
    );
    expect(stalePage).not.toContain(
      `name="expectedHeadRevisionId" value="${draft.id}"`,
    );
    expect(engine.agents.getDraft(created.id)?.snapshot.instruction).toBe("draft A");

    const draftRollback = await app.request(
      `/agents/${encodeURIComponent(created.id)}/revisions/${encodeURIComponent(draft.id)}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ expectedHeadRevisionId: draft.id }).toString(),
      },
    );
    expect(draftRollback.status).toBe(404);
    expect(engine.agents.get(created.id)?.publishedRevisionId).toBe(releaseOne);
  });

  test("switching away from Codex clears the disabled reasoning field", async () => {
    const created = engine.agents.create({
      name: "切换 Provider",
      provider: "codex",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    });

    const response = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: created.name,
        provider: "claude",
        model: "sonnet",
        visibility: "Team",
        permission: "read-only",
        agentAction: "publish",
        expectedHeadRevisionId: created.publishedRevisionId!,
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(engine.agents.get(created.id)).toEqual(expect.objectContaining({
      provider: "claude",
      model: "sonnet",
      reasoningEffort: "",
    }));
  });

  test("rejects a reasoning effort unsupported by the selected Codex model", async () => {
    const form = new URLSearchParams({
      name: "Luna 助手",
      provider: "codex",
      model: "gpt-6-luna",
      reasoningEffort: "ultra",
    });
    const response = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    expect(response.status).toBe(422);
    expect(engine.agents.list().find((item) => item.name === "Luna 助手")).toBeUndefined();
    const body = await response.text();
    expect(body).toContain("模型 gpt-6-luna 不支持该推理强度");
    expect(body).toContain("Luna 助手");
  });

  test("uses the inherited global Codex model to offer reasoning efforts", async () => {
    saveSettings({ defaultProvider: "codex", defaultModel: "gpt-5.6-sol" }, dir);
    const form = new URLSearchParams({
      name: "继承 Sol",
      provider: "codex",
      model: "",
      reasoningEffort: "max",
    });
    const response = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    expect([302, 303]).toContain(response.status);
    const agent = engine.agents.list().find((item) => item.name === "继承 Sol");
    expect(agent?.reasoningEffort).toBe("max");
    const view = await (await app.request(`/agents/${encodeURIComponent(agent!.id)}?edit=1`)).text();
    expect(view).toContain('value="max" selected');
  });

  test("does not offer inherited reasoning efforts to an unknown custom model", async () => {
    saveSettings({ defaultProvider: "codex", defaultModel: "gpt-5.6-sol" }, dir);
    const response = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "自定义模型",
        provider: "codex",
        model: "gpt-5.6-custom",
        reasoningEffort: "max",
      }).toString(),
    });

    expect(response.status).toBe(422);
    expect(engine.agents.list().find((item) => item.name === "自定义模型")).toBeUndefined();
    const view = await response.text();
    expect(view).toContain("模型 gpt-5.6-custom 不支持该推理强度");
    expect(view).toContain('"gpt-5.6-custom":[]');
  });

  test("an existing custom model survives an unrelated edit", async () => {
    const created = engine.agents.create({
      name: "旧自定义模型",
      provider: "codex",
      model: "codex-custom",
    });
    const response = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "旧自定义模型（已改名）",
        provider: "codex",
        model: "codex-custom",
        visibility: "Team",
        permission: "read-only",
        agentAction: "publish",
        expectedHeadRevisionId: created.publishedRevisionId!,
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(engine.agents.get(created.id)).toEqual(expect.objectContaining({
      name: "旧自定义模型（已改名）",
      model: "codex-custom",
    }));
  });

  test("a saved draft can still publish its legacy Codex model after the picker changes", async () => {
    const agent = engine.agents.create({ name: "旧草稿", provider: "codex", model: "gpt-6-astra" });
    const model = "gpt-5.6-terra";
    const draft = engine.saveAgentDraft(agent.id, { model, reasoningEffort: "ultra" }, agent.publishedRevisionId)!;
    const path = `/agents/${agent.id}`;
    const view = await (await app.request(`${path}?edit=1`)).text();
    expect(view).toContain(`value="${model}" selected`);
    const form = { name: "已发布草稿", provider: "codex", model, reasoningEffort: "ultra" };
    const post = (url: string, fields: Record<string, string>) => app.request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
    const rejected = await post("/agents", form);
    expect(rejected.status).toBe(422);
    expect(await rejected.text()).not.toContain(`value="${model}" selected`);
    const action = { agentAction: "publish", expectedHeadRevisionId: draft.id };
    expect((await post(path, { ...form, ...action, model: "gpt-5.6-sol" })).status).toBe(422);
    const response = await post(path, { ...form, ...action });
    expect(response.status).toBe(302);
    expect(engine.agents.get(agent.id)).toMatchObject(form);
  });

  test("new Agent page suggests the next provider-specific name without persisting it", async () => {
    engine.agents.create({ name: "Claude Code Agent", provider: "claude" });
    engine.agents.create({ name: "Claude Code Agent (2)", provider: "claude" });

    const response = await app.request("/agents/new");
    expect(response.status).toBe(200);
    const body = await response.text();

    expect(body).toContain('class="agent-workbench has-editor is-create"');
    expect(body).toContain('value="Claude Code Agent (3)"');
    expect(body).toContain('data-name-mode="automatic"');
    expect(body).not.toContain('data-pane="agent-inspector"');
    expect(engine.agents.list()).toHaveLength(2);
  });

  test("agents page shows detected providers; unavailable ones are disabled", async () => {
    const body = await (await app.request("/agents/new")).text();
    expect(body).toContain("Claude Code");
    expect(body).toContain("TRAE CLI");
    // codex is unavailable in the stub -> rendered disabled with reason
    expect(body).toContain("不可用");
    expect(body).toContain("node not found");
  });

  test("agents page embeds a per-provider model catalog for the Model dropdown", async () => {
    const body = await (await app.request("/agents/new")).text();
    // the client-side catalog carries each provider's models (mew: model list
    // changes with provider)
    expect(body).toContain("openrouter-3o"); // trae-cli
    expect(body).toContain("gpt-6.2-sol"); // codex
    expect(body).toContain("sonnet"); // claude
    expect(body).toContain("agent-provider"); // the wired <select> ids
    expect(body).toContain("agent-model");
  });

  test("Skill catalog refresh degrades to a safe Agent-page warning", async () => {
    engine.skillCatalog.currentAsync = async () => {
      throw new Error("C:\\private\\skill-root failed");
    };

    const response = await app.request("/agent-skills/refresh", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ returnTo: "/agents/new" }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain(
      "Skill 目录刷新失败",
    );
    expect(response.headers.get("location")).not.toContain("private");
  });

  test("Skill catalog refresh returns to the standalone inventory", async () => {
    const response = await app.request("/agent-skills/refresh", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ returnTo: "/skills" }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location")).toStartWith("/skills?ok=");
    const page = await app.request(response.headers.get("location")!);
    expect(await page.text()).toContain("Skill 目录已刷新");
  });

  test("agent editor explains shared Chat and Task execution boundaries", async () => {
    const body = await (await app.request("/agents/new")).text();
    expect(body).toContain("工作目录");
    expect(body).toContain('name="workdir"');
    expect(body).toContain("执行权限");
    expect(body).toContain("Skills");
    expect(body).toContain("Permission 同时影响普通聊天和任务");
    expect(body).toContain("提炼和后台学习不启用 Skills");
    expect(body).toContain("可写与完全访问权限必填");
    expect(body).not.toContain("Device");
    expect(body).not.toContain("Repositories");
  });

  test("the published overview defers editor catalogs while retaining provider status", async () => {
    const agent = engine.agents.create({ name: "已发布助手", provider: "claude" });
    let detections = 0;
    let modelCatalogs = 0;
    let skillCatalogs = 0;
    const currentSkills = engine.skillCatalog.currentAsync.bind(engine.skillCatalog);
    engine.skillCatalog.currentAsync = async (...args) => {
      skillCatalogs++;
      return currentSkills(...args);
    };
    const overviewApp = createWebApp({
      engine,
      detectProviders: async () => {
        detections++;
        return [{ id: "claude", name: "Claude Code", bin: "claude", available: true, detail: "2.x" }];
      },
      providerModels: async () => { modelCatalogs++; return { claude: ["sonnet"] }; },
    });
    const home = await overviewApp.request(`/agents/${agent.id}`);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Claude Code");
    expect([detections, modelCatalogs, skillCatalogs]).toEqual([1, 0, 0]);
    const editor = await overviewApp.request(`/agents/${agent.id}?edit=1`);
    expect(editor.status).toBe(200);
    expect(await editor.text()).toContain('id="agent-provider"');
    expect([detections, modelCatalogs, skillCatalogs]).toEqual([1, 1, 1]);
  });

  test("overview and editor retain the published version number beyond the visible history of drafts", async () => {
    const agent = engine.agents.create({ name: "版本助手", instruction: "当前线上职责", provider: "claude" });
    for (let i = 1; i <= 21; i++) {
      engine.saveAgentDraft(agent.id, { instruction: `草稿职责 ${i}` });
    }
    expect(engine.agents.listRevisions(agent.id).slice(0, 20).every((revision) => revision.source === "draft")).toBe(true);
    const path = `/agents/${agent.id}`;
    const overview = await (await app.request(path)).text();
    expect(overview).toContain("已发布 · v1");
    expect(overview).toContain("当前线上职责");
    expect(overview).not.toContain("草稿职责 21");
    const editor = await (await app.request(`${path}?edit=1`)).text();
    expect(editor).toContain("线上 v1");
    expect(editor).toContain("草稿职责 21");
  });

  test("agents index selects a published overview before opening the editor or returning to the list", async () => {
    const first = engine.agents.create({ name: "首选助手", provider: "claude" });
    engine.updateSpaceMeta(SPACE, { agentId: first.id, name: "产品讨论群" });

    const index = await app.request("/agents");
    expect([302, 303]).toContain(index.status);
    expect(index.headers.get("location")).toBe(`/agents/${encodeURIComponent(first.id)}`);

    const overview = await (await app.request(index.headers.get("location")!)).text();
    expect(overview).toContain("产品讨论群");
    expect(overview).toContain(`href="/agents/${first.id}?edit=1"`);
    expect(overview).not.toContain('id="agent-provider"');
    const body = await (await app.request(`/agents/${first.id}?edit=1`)).text();
    expect(body).toContain('data-pane="agent-list"');
    expect(body).toContain('data-pane="agent-editor"');
    expect(body).toContain('data-pane="agent-inspector"');
    expect(body).toContain("产品讨论群");
    expect(body).toContain("CLI 就绪");
    const editorBody = body.slice(
      body.indexOf('data-pane="agent-editor"'),
      body.indexOf('data-pane="agent-inspector"'),
    );
    const inspectorBody = body.slice(body.indexOf('data-pane="agent-inspector"'));
    expect(editorBody).toContain("最近运行");
    expect(inspectorBody).toContain(">Agent 设置<");
    expect(inspectorBody).toContain('id="agent-provider"');
    expect(inspectorBody).toContain('form="agent-editor-form"');

    const mobileList = await app.request("/agents?view=list");
    expect(mobileList.status).toBe(200);
    const mobileListBody = await mobileList.text();
    expect(mobileListBody).toContain("首选助手");
    expect(mobileListBody).toContain("选择一个 Agent");
  });

  test("Agent activity includes unassigned private Chats and tracks named Chat and Task runs without model calls", async () => {
    const selected = engine.agents.create({ name: "群聊助手", provider: "claude" });
    const other = engine.agents.create({ name: "另一位助手", provider: "claude" });
    const personal: SpaceId = "personal/ou_activity";
    engine.ensureSpace(personal);
    const unassigned = engine.chatRuns.start({
      space: personal, input: "私聊任务 <script>private()</script>", trigger: "message", startedAt: 100,
      provider: "claude", model: "sonnet",
    });
    engine.chatRuns.begin(unassigned.id, 101);
    const named = engine.chatRuns.start({
      space: SPACE, input: "另一个 Agent 的聊天", trigger: "message", startedAt: 200,
      agentId: other.id, provider: "claude",
    });
    const task = engine.tasks.create({ name: "研究任务", space: SPACE, topic: "研究进展", distillOnRun: false })!;
    const taskRun = engine.taskRuns.start({ task, trigger: "manual", agentId: selected.id, distill: false });
    const calls = fake.calls.length;
    const read = async () => {
      const response = await app.request(`/agents/activity?agent=${encodeURIComponent(selected.id)}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response.json();
    };
    const initial = await read();
    expect(initial).toHaveProperty("activeCount", 3);
    for (const text of [`/chats/runs/${unassigned.id}`, "默认（全局）", personal, "另一位助手", `/tasks/runs/${taskRun.id}`]) {
      expect(initial).toHaveProperty("overviewHtml", expect.stringContaining(text));
    }
    expect(initial).toHaveProperty("overviewHtml", expect.not.stringContaining("<script>private()</script>"));
    expect(initial).toHaveProperty("recentHtml", expect.stringContaining(`/tasks/runs/${taskRun.id}`));
    expect(initial).toHaveProperty("recentHtml", expect.not.stringContaining(unassigned.id));
    expect(initial).toHaveProperty("recentHtml", expect.not.stringContaining(named.id));
    expect(initial).toHaveProperty("agents", expect.arrayContaining([
      expect.objectContaining({ id: selected.id, running: false, queued: true }),
      expect.objectContaining({ id: other.id, running: false, queued: true }),
    ]));

    engine.chatRuns.begin(named.id, 201);
    engine.taskRuns.begin(taskRun.id);
    const running = await read();
    expect(running).toHaveProperty("agents", expect.arrayContaining([
      expect.objectContaining({ id: selected.id, running: true, queued: false }),
      expect.objectContaining({ id: other.id, running: true, queued: false }),
    ]));
    const page = await (await app.request(`/agents/${selected.id}`)).text();
    expect(page).toContain('id="agent-activity"');
    expect(page).toContain('data-agent-activity-url=');
    expect(page).toContain(`/chats/runs/${unassigned.id}`);
    const otherItem = page.match(new RegExp(`data-agent-id="${other.id}"[\\s\\S]*?</a>`))?.[0];
    expect(otherItem).toContain("任务运行中");

    engine.chatRuns.succeed(unassigned.id, { output: "私聊已完成", finishedAt: 300 });
    engine.chatRuns.succeed(named.id, { output: "聊天已完成", finishedAt: 301 });
    engine.taskRuns.succeed(taskRun.id, { output: "研究已完成", finishedAt: Date.now() });
    const completed = await read();
    expect(completed).toHaveProperty("activeCount", 0);
    expect(completed).toHaveProperty("summary", "当前没有运行或排队的任务");
    expect(completed).toHaveProperty("overviewHtml", expect.stringContaining("默认 Agent 最近记录"));
    expect(completed).toHaveProperty("overviewHtml", expect.stringContaining(`/chats/runs/${unassigned.id}`));
    expect(completed).toHaveProperty("agents", [
      { id: selected.id, running: false, queued: false }, { id: other.id, running: false, queued: false },
    ]);
    expect(engine.chatRuns.get(unassigned.id)?.agentId).toBeUndefined();
    expect(fake.calls.length).toBe(calls);
  });

  test("refreshing recent Agent runs retains the current overview or editor pagination link", async () => {
    const agent = engine.agents.create({ name: "分页助手", provider: "claude" });
    for (let i = 0; i < 21; i++) {
      engine.chatRuns.start({ space: SPACE, trigger: "message", input: `对话 ${i}`, agentId: agent.id });
    }
    const url = `/agents/activity?agent=${agent.id}&runs=20`;
    const overview = await (await app.request(url)).json();
    expect(overview).toHaveProperty("recentHtml", expect.stringContaining(`href="/agents/${agent.id}?runs=40"`));
    const editor = await (await app.request(`${url}&edit=1`)).json();
    expect(editor).toHaveProperty("recentHtml", expect.stringContaining(`href="/agents/${agent.id}?edit=1&amp;runs=40"`));
  });

  test("Agent activity uses management authorization and works without configured Agents", async () => {
    const run = engine.chatRuns.start({ space: SPACE, input: "默认任务", trigger: "message" });
    const secured = createWebApp({ engine, adminToken: "activity-admin", agentReadToken: "activity-reader",
      detectProviders: async () => { throw new Error("activity must not probe Providers"); },
    });
    expect((await secured.request("/agents/activity")).status).toBe(401);
    expect((await secured.request("/agents/activity", { headers: { authorization: "Bearer activity-reader" } })).status).toBe(401);
    const response = await secured.request("/agents/activity", { headers: { authorization: "Bearer activity-admin" } });
    expect(response.status).toBe(200);
    const activity = await response.json();
    expect(activity).toHaveProperty("activeCount", 1);
    expect(activity).toHaveProperty("overviewHtml", expect.stringContaining(`/chats/runs/${run.id}`));
    expect(activity).toHaveProperty("recentHtml", null);
    const page = await (await app.request("/agents")).text();
    expect(page).toContain('id="agent-activity"');
    expect(page).toContain(`/chats/runs/${run.id}`);
    expect((await app.request("/agents/activity?agent=missing")).status).toBe(404);
  });

  test("agent Recent runs includes durable Chat records attributed to that Agent", async () => {
    const selected = engine.agents.create({ name: "Chat Agent", provider: "claude" });
    engine.updateSpaceMeta(SPACE, { agentId: selected.id, name: "Product chat" });
    const rawId = await engine.remember({
      space: SPACE,
      source: "message",
      author: "ou_product",
      chatId: "oc_web",
      messageId: "om_agent_chat",
      content: "@HomeAgent summarize the release status",
      agentId: selected.id,
      createdAt: 1_785_414_241_024,
    });

    const body = await (
      await app.request(`/agents/${encodeURIComponent(selected.id)}`)
    ).text();
    expect(body).toContain("最近运行");
    expect(body).toContain("Chat");
    expect(body).toContain("summarize the release status");
    expect(body).toContain(
      `/spaces/${encodeURIComponent(SPACE)}/raw/${encodeURIComponent(rawId)}`,
    );
  });

  test("shows Chat Run diagnostics and delegates a text retry", async () => {
    const selected = engine.agents.create({ name: "Retry Chat Agent", provider: "claude" });
    engine.updateSpaceMeta(SPACE, { agentId: selected.id });
    const run = engine.chatRuns.start({
      space: SPACE,
      chatId: "oc_web",
      messageId: "om_retry",
      author: "ou_retry",
      input: "请继续分析",
      trigger: "message",
      agentId: selected.id,
      provider: "claude",
      model: "sonnet",
    });
    engine.chatRuns.fail(run.id, {
      finishedAt: run.startedAt,
      error: {
        kind: "authentication",
        message: "Provider authentication expired",
      },
    });
    let retriedRunId: string | undefined;
    const retryApp = createWebApp({
      engine,
      onChatRunRetry: async (runId) => {
        retriedRunId = runId;
        return engine.chatRuns.get(runId)!;
      },
    });

    const detail = await retryApp.request(`/chats/runs/${encodeURIComponent(run.id)}`);
    const body = await detail.text();
    expect(detail.status).toBe(200);
    expect(body).toContain("<h1>对话详情</h1>");
    expect(body).toContain("鉴权失败");
    expect(body).toContain("Provider authentication expired");
    expect(body).toContain(`/chats/runs/${encodeURIComponent(run.id)}/retry`);

    const retry = await retryApp.request(
      `/chats/runs/${encodeURIComponent(run.id)}/retry`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(retry.status);
    expect(retriedRunId).toBe(run.id);
  });

  test("shows honest Chat usage and creates a durable evaluation rerun", async () => {
    const sourceTrace = engine.quality.recordTrace({
      spaces: [SPACE],
      question: "What changed?",
      outcome: "succeeded",
      source: "general",
      answer: "Original answer",
      citations: [],
      latencyMs: 10,
    });
    const run = engine.chatRuns.start({
      space: SPACE,
      chatId: "oc_web",
      messageId: "om_evaluate",
      author: "ou_evaluate",
      input: "What changed?",
      trigger: "message",
      provider: "claude",
      model: "sonnet",
      skillEvidence: { requested: [], resolved: [], skipped: [] },
      executionPlan: {
        version: 1,
        instruction: "Use the frozen evaluator persona.",
        provider: "claude",
        model: "sonnet",
      },
    });
    engine.chatRuns.begin(run.id, run.startedAt);
    engine.chatRuns.succeed(run.id, {
      finishedAt: run.startedAt,
      output: "Original answer",
      traceId: sourceTrace.id,
      usage: {
        calls: 1,
        knownTokenCalls: 1,
        unknownTokenCalls: 0,
        knownCostCalls: 1,
        unknownCostCalls: 0,
        inputTokens: 41,
        outputTokens: 7,
        costUsd: 0.006,
        costBasis: "reported",
        sources: ["claude-json"],
      },
    });
    fake.onJSON(() => ({ slugs: [], relevant: false }));
    fake.queueText("Candidate answer");

    const detail = await app.request(`/chats/runs/${encodeURIComponent(run.id)}`);
    const body = await detail.text();
    expect(body).toContain("调用 1 次");
    expect(body).toContain("$0.006000");
    expect(body).toContain(`/chats/runs/${encodeURIComponent(run.id)}/evaluate`);

    const response = await app.request(
      `/chats/runs/${encodeURIComponent(run.id)}/evaluate`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(engine.quality.rerunsForChatRun(run.id)).toEqual([
      expect.objectContaining({ status: "completed", candidateTraceId: expect.any(String) }),
    ]);
    expect(engine.chatRuns.list(SPACE)).toHaveLength(1);
  });

  test("shows queued Chat position and delegates cancellation", async () => {
    const run = engine.chatRuns.start({
      space: SPACE,
      chatId: "oc_web",
      messageId: "om_queued",
      author: "ou_queued",
      input: "queued request",
      trigger: "message",
    });
    let release!: () => void;
    const blocker = engine.runScheduler.schedule({
      id: "blocking_run",
      priority: "manual",
      layers: [{ key: "test:global", limit: 1 }],
      execute: () => new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const queued = engine.runScheduler.schedule({
      id: run.id,
      priority: "interactive",
      layers: [{ key: "test:global", limit: 1 }],
      execute: async () => undefined,
    });
    void queued.catch(() => undefined);
    const queuedApp = createWebApp({
      engine,
      onChatRunCancel: (runId) => {
        const cancelled = engine.runScheduler.cancel(runId);
        if (cancelled) {
          engine.chatRuns.cancel(runId, {
            finishedAt: Date.now(),
            error: { kind: "cancelled", message: "cancelled by test" },
          });
        }
        return cancelled;
      },
    });

    const detail = await queuedApp.request(`/chats/runs/${encodeURIComponent(run.id)}`);
    const body = await detail.text();
    expect(body).toContain("排队中");
    expect(body).toContain("第 1 位");
    expect(body).toContain(`/chats/runs/${encodeURIComponent(run.id)}/cancel`);

    const cancelled = await queuedApp.request(
      `/chats/runs/${encodeURIComponent(run.id)}/cancel`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(cancelled.status);
    expect(engine.chatRuns.get(run.id)?.status).toBe("cancelled");

    release();
    await blocker;
  });

  test("Chat history remains with the Agent that handled it after a space is rebound", async () => {
    const original = engine.agents.create({ name: "Original Agent", provider: "claude" });
    const replacement = engine.agents.create({ name: "Replacement Agent", provider: "claude" });
    engine.updateSpaceMeta(SPACE, { agentId: original.id, name: "Product chat" });
    await engine.remember({
      space: SPACE,
      source: "message",
      chatId: "oc_web",
      messageId: "om_before_rebind",
      content: "@HomeAgent keep this with the original Agent",
      agentId: original.id,
      createdAt: 1_785_414_241_024,
    });
    engine.updateSpaceMeta(SPACE, { agentId: replacement.id });

    const originalBody = await (
      await app.request(`/agents/${encodeURIComponent(original.id)}`)
    ).text();
    const replacementBody = await (
      await app.request(`/agents/${encodeURIComponent(replacement.id)}`)
    ).text();

    expect(originalBody).toContain("keep this with the original Agent");
    expect(replacementBody).not.toContain("keep this with the original Agent");
  });

  test("an incompatible visibility change is rejected with preserved field values", async () => {
    const created = engine.agents.create({
      name: "团队助手",
      provider: "claude",
      visibility: "Team",
    });
    engine.updateSpaceMeta(SPACE, { agentId: created.id });

    const response = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "团队助手（改名）",
        provider: "claude",
        visibility: "Personal",
        permission: "read-only",
        agentAction: "publish",
        expectedHeadRevisionId: created.publishedRevisionId!,
      }).toString(),
    });

    expect(response.status).toBe(409);
    expect(engine.agents.get(created.id)?.visibility).toBe("Team");
    const body = await response.text();
    expect(body).toContain("当前绑定与新的 Visibility 不兼容");
    expect(body).toContain("团队助手（改名）");
    expect(body).toContain('value="Personal" selected');
  });

  test("creating an agent persists task execution fields (workdir/permission/skills)", async () => {
    const form = new URLSearchParams({
      name: "任务助手",
      provider: "claude",
      permission: "write",
      workdir: dir,
      skills: "code-review, summarize",
    });
    const res = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const created = engine.agents.list().find((a) => a.name === "任务助手");
    expect(created?.permission).toBe("write");
    expect(created?.workdir).toBe(dir);
    expect(created?.skills).toEqual([
      { kind: "legacy-name", name: "code-review" },
      { kind: "legacy-name", name: "summarize" },
    ]);
  });

  test("creating an Agent persists the exact Skill source selected by the catalog form", async () => {
    mkdirSync(join(skillRoot, "review"), { recursive: true });
    writeFileSync(
      join(skillRoot, "review", "SKILL.md"),
      ["---", "name: review", "description: Review.", "---"].join("\n"),
      "utf8",
    );
    engine.skillCatalog.refresh();
    const form = new URLSearchParams({
      name: "Skill Agent",
      provider: "claude",
      permission: "read-only",
      skillSelectorPresent: "1",
      skillSourceKeys: "shared-agents:review",
    });

    const response = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(engine.agents.list().find((item) => item.name === "Skill Agent")?.skills).toEqual([{
      kind: "source",
      sourceKey: "shared-agents:review",
      name: "review",
    }]);
  });

  test("agent validation rejects a missing Workdir before persistence", async () => {
    const missing = join(dir, "missing-workdir");
    const response = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "无效目录助手",
        provider: "claude",
        permission: "write",
        workdir: missing,
      }).toString(),
    });

    expect(response.status).toBe(422);
    expect(engine.agents.list().find((item) => item.name === "无效目录助手"))
      .toBeUndefined();
    const body = await response.text();
    expect(body).toContain("Workdir 不存在");
    expect(body).toContain('value="无效目录助手"');
    expect(body).toContain(`value="${missing}"`);
    expect(body).toContain('data-name-mode="manual"');
    expect(body).toContain('<details class="agent-task-execution" open>');
  });

  test("creating an agent with a local CLI provider persists that provider", async () => {
    const form = new URLSearchParams({ name: "海盗", instruction: "Arrr", model: "", provider: "claude", visibility: "Team" });
    const res = await app.request("/agents", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const created = engine.agents.list().find((a) => a.name === "海盗");
    expect(created?.provider).toBe("claude");
  });

  test("editing then deleting an agent works", async () => {
    const created = engine.agents.create({ name: "Temp", model: "" });
    const edit = new URLSearchParams({
      name: "Renamed",
      instruction: "x",
      model: "sonnet",
      visibility: "Team",
      agentAction: "publish",
      expectedHeadRevisionId: created.publishedRevisionId!,
    });
    const r1 = await app.request(`/agents/${encodeURIComponent(created.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: edit.toString(),
    });
    expect([302, 303]).toContain(r1.status);
    expect(engine.agents.get(created.id)?.name).toBe("Renamed");

    const r2 = await app.request(`/agents/${encodeURIComponent(created.id)}/delete`, { method: "POST" });
    expect([302, 303]).toContain(r2.status);
    expect(engine.agents.has(created.id)).toBe(false);
  });

  test("deleting an Agent clears its bindings before falling back to the default AI", async () => {
    const created = engine.agents.create({ name: "待删除", provider: "claude" });
    engine.updateSpaceMeta(SPACE, { agentId: created.id });

    const response = await app.request(
      `/agents/${encodeURIComponent(created.id)}/delete`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(engine.agents.has(created.id)).toBe(false);
    expect(engine.registry.get(SPACE)?.agentId).toBeUndefined();
    expect(decodeURIComponent(response.headers.get("location") ?? ""))
      .toContain("已解除 1 个空间绑定");
  });

  test("integrations lists team groups and binds per-group settings", async () => {
    const agent = engine.agents.create({ name: "群助手", model: "" });
    engine.agents.create({ name: "仅个人可见助手", model: "", visibility: "Personal" });
    const listing = await (await app.request("/integrations")).text();
    expect(listing).toContain("飞书连接");
    expect(listing).toContain('action="/setup/feishu/automatic"');
    expect(listing).toContain("已连接群聊");
    expect(listing).toContain(SPACE); // the seeded team space
    expect(listing).toContain('action="/integrations/groups/team%2Foc_web"');
    expect(listing).toContain("群助手");
    expect(listing).not.toContain("仅个人可见助手");
    expect(listing).toContain('name="participationLevel"');
    expect(listing).toContain("稳重");
    expect(listing).toContain("均衡");
    expect(listing).toContain("积极");
    expect(listing).toContain("活跃度越高");
    expect(listing).toContain("敏感权限已在创建时申请");
    expect(listing).toContain("若企业尚未批准");

    const form = new URLSearchParams({
      name: "研发群",
      agentId: agent.id,
      participationLevel: "active",
    });
    form.append("replyInThread", "on");
    const res = await app.request(`/integrations/groups/${encodeURIComponent(SPACE)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const meta = engine.registry.get(SPACE);
    expect(meta?.name).toBe("研发群");
    expect(meta?.agentId).toBe(agent.id);
    expect(meta?.replyInThread).toBe(true);
    expect(meta?.participationLevel).toBe("active");
    expect(meta?.mentionsOnly).toBe(true);
  });

  test("integration discovery requests in-group confirmation without activating locally", async () => {
    const larkSetup = {
      status: async () => ({
        state: "ready" as const,
        verified: true,
        appId: "cli_current",
        brand: "feishu" as const,
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      listBotChats: async () => [
        { chatId: "oc_web", name: "Already connected" },
        { chatId: "oc_new", name: "New product group" },
      ],
      getBotChat: async (chatId: string) => ({
        chatId,
        name: "New product group",
      }),
      fullGroupMessageCapability: async () => "available" as const,
    };
    const prompts: string[] = [];
    const service = new FeishuIntegrationService({
      engine,
      larkSetup,
      sendConfirmationPrompt: async (chatId) => {
        prompts.push(chatId);
      },
    });
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: service,
      detectProviders: async () => [],
      providerModels: async () => ({}),
    });

    const page = await (await integrationApp.request(
      "/integrations/groups/connect",
    )).text();
    expect(page).toContain("请求群管理员确认");
    expect(page).toContain("New product group");
    expect(page).not.toContain("Already connected");
    expect(page).not.toContain('name="responseMode"');

    const response = await integrationApp.request(
      "/integrations/groups/connect",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          chatId: "oc_new",
        }).toString(),
      },
    );

    expect([302, 303]).toContain(response.status);
    expect(engine.feishuBindings.getByChatId("oc_new")).toMatchObject({
      state: "pending_confirmation",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    expect(engine.registry.has("team/oc_new")).toBeFalse();
    expect(prompts).toEqual(["oc_new"]);

    const pending = await (await integrationApp.request("/integrations")).text();
    expect(pending).toContain("data-feishu-progress-root");
    expect(pending).toContain("请求群确认");
    expect(pending).toContain("New product group");
    expect(pending).toContain("等待群管理员确认");
    expect(pending).toContain("@HomeAgent 启用群聊");
    expect(pending).toContain(
      'action="/integrations/groups/team%2Foc_new/confirmation"',
    );
    expect(pending).toContain(
      'action="/integrations/groups/team%2Foc_new/ignore"',
    );
    expect(pending).toContain('data-space-id="team/oc_new"');
    expect(pending).toContain('data-feishu-stage="waiting_confirmation"');
    expect(pending).toContain("data-feishu-closure");

    const resend = await integrationApp.request(
      `/integrations/groups/${encodeURIComponent("team/oc_new")}/confirmation`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(resend.status);
    expect(prompts).toEqual(["oc_new", "oc_new"]);

    const ignore = await integrationApp.request(
      `/integrations/groups/${encodeURIComponent("team/oc_new")}/ignore`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(ignore.status);
    expect(engine.feishuBindings.getByChatId("oc_new")?.state)
      .toBe("disconnected");

    engine.ensureSpace("team/oc_new", { chatId: "oc_new" });
    engine.updateSpaceMeta("team/oc_new", { name: "New product group" });
    engine.feishuBindings.connect({
      chatId: "oc_new",
      spaceId: "team/oc_new",
      boundAppId: "cli_current",
      responseMode: "mentions_only",
      replyInThread: true,
    });
    const integrations = await (await integrationApp.request("/integrations")).text();
    expect(integrations).toContain('name="responseMode"');
    expect(integrations).toContain(
      'formaction="/integrations/groups/team%2Foc_new/disconnect"',
    );

    const update = await integrationApp.request(
      `/integrations/groups/${encodeURIComponent("team/oc_new")}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Renamed group",
          responseMode: "all_messages",
          participationLevel: "balanced",
        }).toString(),
      },
    );
    expect([302, 303]).toContain(update.status);
    expect(engine.feishuBindings.activeByChatId("oc_new")).toMatchObject({
      responseMode: "all_messages",
      replyInThread: false,
    });
    expect(engine.registry.get("team/oc_new")?.name).toBe("Renamed group");

    const disconnect = await integrationApp.request(
      `/integrations/groups/${encodeURIComponent("team/oc_new")}/disconnect`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(disconnect.status);
    expect(engine.feishuBindings.getByChatId("oc_new")?.state)
      .toBe("disconnected");
    expect(engine.registry.has("team/oc_new")).toBeTrue();
  });

  test("failed confirmation delivery returns to the pending integration card", async () => {
    const larkSetup = {
      status: async () => ({
        state: "ready" as const,
        verified: true,
        appId: "cli_current",
        brand: "feishu" as const,
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      getBotChat: async (chatId: string) => ({
        chatId,
        name: "Prompt failure group",
      }),
    };
    const service = new FeishuIntegrationService({
      engine,
      larkSetup,
      sendConfirmationPrompt: async () => {
        throw new Error("raw transport detail");
      },
    });
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: service,
      detectProviders: async () => [],
      providerModels: async () => ({}),
    });

    const response = await integrationApp.request(
      "/integrations/groups/connect",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ chatId: "oc_prompt_failed" }).toString(),
      },
    );

    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location")).toStartWith("/integrations?ok=");
    expect(response.headers.get("location")).not.toContain(
      "raw%20transport%20detail",
    );
    expect(engine.feishuBindings.getByChatId("oc_prompt_failed")).toMatchObject({
      state: "pending_confirmation",
      confirmationPrompt: {
        status: "failed",
        lastError: "Confirmation prompt delivery failed",
      },
    });
    expect(engine.registry.has("team/oc_prompt_failed")).toBeFalse();
  });

  test("integration control center explains missing group permission and offers safe recovery", async () => {
    const larkSetup = {
      status: async () => ({
        state: "ready" as const,
        verified: true,
        appId: "cli_current",
        brand: "feishu" as const,
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unavailable" as const,
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain("缺少完整群消息权限");
    expect(page).toContain("打开飞书应用并检查权限");
    expect(page).toContain('href="https://open.feishu.cn/app/cli_current"');
    expect(page).toContain("重新检查权限");
  });

  test("integration control center manual setup can switch between Feishu and Lark", async () => {
    const configured: Array<{
      appId: string;
      appSecret: string;
      brand: "feishu" | "lark";
    }> = [];
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async (input) => {
        configured.push(input);
        return {
          state: "ready",
          verified: true,
          appId: input.appId,
          brand: input.brand,
          botName: "Lark Agent",
          botOpenId: "ou_lark",
          message: "ready",
        };
      },
      fullGroupMessageCapability: async () => "available",
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();
    expect(page).toContain('<select name="brand">');
    expect(page).toContain('<option value="feishu" selected>飞书</option>');
    expect(page).toContain('<option value="lark">Lark</option>');

    const response = await integrationApp.request("/integrations/bot/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        appId: "cli_lark",
        appSecret: "lark-secret",
        brand: "lark",
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(configured).toEqual([{
      appId: "cli_lark",
      appSecret: "lark-secret",
      brand: "lark",
    }]);
  });

  test("integration control center explains unknown permission and failed consumers without leaking errors", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "private status detail",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unknown",
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({
          ready: false,
          consumers: [{
            key: "im.message.receive_v1",
            state: "failed",
            lastError: "private consumer error",
          }],
        }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain("权限检测失败");
    expect(page).toContain("重新检查权限");
    expect(page).toContain("消息监听异常");
    expect(page).toContain("前往运行状态恢复");
    expect(page).not.toContain("private status detail");
    expect(page).not.toContain("private consumer error");
  });

  test("integration control center links a changed Bot identity to runtime restart", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "New Bot",
        botOpenId: "ou_new",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "Old Bot",
          botOpenId: "ou_old",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain("需要重启");
    expect(page).toContain("前往运行状态重启");
    expect(page).toContain('href="/health"');
  });

  test("integration progress endpoint returns bounded uncached closure state", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const response = await integrationApp.request("/integrations/progress");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      version: 1,
      bot: { stage: "ready" },
      groups: [{
        spaceId: SPACE,
        stage: "ready_to_test",
      }],
      nextAction: {
        kind: "test_group",
        spaceId: SPACE,
      },
    });
  });

  test("explicit Bot verification invalidates cached integration progress probes", async () => {
    let botOpenId = "ou_old";
    let statusReads = 0;
    const larkSetup: LarkSetupPort = {
      status: async () => {
        statusReads += 1;
        return {
          state: "ready",
          verified: true,
          appId: "cli_current",
          brand: "feishu",
          botName: "HomeAgent",
          botOpenId,
          message: "ready",
        };
      },
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
    };
    const service = new FeishuIntegrationService({
      engine,
      larkSetup,
      activeIdentity: () => ({
        botName: "HomeAgent",
        botOpenId,
      }),
      runtimeStatus: () => ({ ready: true, consumers: [] }),
    });
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: service,
    });

    expect(
      ((await (await integrationApp.request("/integrations/progress")).json()) as {
        bot: { stage: string };
      }).bot.stage,
    ).toBe("ready");
    botOpenId = "ou_new";

    const verification = await integrationApp.request(
      "/integrations/bot/verify",
      { method: "POST" },
    );
    expect([302, 303]).toContain(verification.status);

    const refreshed = (await (
      await integrationApp.request("/integrations/progress")
    ).json()) as { bot: { stage: string } };
    expect(refreshed.bot.stage).toBe("ready");
    expect(statusReads).toBe(3);
  });

  test("integration progress is protected and returns a fixed unavailable response", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => {
        throw new Error("private CLI output TOKEN");
      },
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unknown",
    };
    const secureApp = createWebApp({
      engine,
      adminToken: "admin-secret",
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
      }),
    });

    expect(
      (await secureApp.request("/integrations/progress")).status,
    ).toBe(401);
    const response = await secureApp.request("/integrations/progress", {
      headers: { authorization: "Bearer admin-secret" },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      error: "temporarily_unavailable",
      retryAfterMs: 10_000,
    });
    expect(text).not.toContain("private");
    expect(text).not.toContain("TOKEN");
  });

  test("connection closure prioritizes an unconfigured Bot before group work", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "unconfigured",
        verified: false,
        brand: "feishu",
        message: "not configured",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unknown",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="connect_bot"');
    expect(page).toContain("连接飞书 Bot");
    expect(page).toContain('href="#feishu-bot"');
    expect(page).toContain('id="feishu-bot"');
  });

  test("connection closure offers explicit verification for an invalid Bot", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "invalid",
        verified: false,
        appId: "cli_current",
        brand: "feishu",
        message: "invalid",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unknown",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="verify_bot"');
    expect(page).toContain("验证飞书 Bot");
    expect(page).toContain(
      '<form method="post" action="/integrations/bot/verify"',
    );
  });

  test("connection closure routes a changed Bot identity through restart", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_new",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_old",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="restart_runtime"');
    expect(page).toContain("重启并加载新 Bot");
    expect(page).toContain('data-feishu-action="restart_runtime"');
    expect(page).toContain('href="/health"');
  });

  test("connection closure points an active untested group to its explicit test action", async () => {
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page.match(/data-feishu-progress-root\r?\n/g)?.length).toBe(1);
    expect(page).toContain('data-feishu-next-action="test_group"');
    expect(page).toContain(`data-next-space="${SPACE}"`);
    expect(page).toContain(`data-space-id="${SPACE}"`);
    expect(page).toContain("data-feishu-revision=");
    expect(page).toContain('data-poll-after="5000"');
    expect(page).toContain("data-feishu-title");
    expect(page).toContain("data-feishu-description");
    expect(page).toContain("data-feishu-refresh-warning");
    expect(page).toContain("发送测试消息");
    expect(page).toContain('data-feishu-action="test_group"');
    expect(page).toContain(
      'data-feishu-action="test_group" data-feishu-scroll-group',
    );
    expect(page).not.toContain('href="#feishu-group-');
    for (const action of [
      "connect_bot",
      "verify_bot",
      "restart_runtime",
      "recover_runtime",
      "connect_group",
      "reconnect_group",
      "wait_for_confirmation",
      "none",
    ]) {
      expect(page).toContain(`data-feishu-action="${action}"`);
    }
    expect(page).toContain('fetch("/integrations/progress"');
    expect(page).toContain(
      `formaction="/integrations/groups/${encodeURIComponent(SPACE)}/test"`,
    );
  });

  test("connection closure waits for administrator confirmation without auto-testing", async () => {
    engine.feishuBindings.disconnect(SPACE);
    engine.feishuBindings.requestConfirmation({
      chatId: "oc_web",
      spaceId: SPACE,
      boundAppId: "cli_current",
    });
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain(
      'data-feishu-next-action="wait_for_confirmation"',
    );
    expect(page).toContain("等待群管理员确认");
    expect(page).toContain(
      'data-feishu-action="wait_for_confirmation"',
    );
    expect(page).toContain('data-feishu-stage="waiting_confirmation"');
    expect(page).toContain("data-feishu-group-stage");
    expect(page).toContain("data-feishu-group-completed");
    expect(page).toContain("data-feishu-group-health");
    expect(page).toContain("data-feishu-group-test");
    expect(page).not.toContain("发送一条测试消息，成功后该群即完成连接");
  });

  test("connection closure points a stale group binding to reconnection", async () => {
    engine.feishuBindings.markAppNeedsReconnect("cli_current");
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="reconnect_group"');
    expect(page).toContain("重新连接");
    expect(page).toContain('data-feishu-action="reconnect_group"');
    expect(page).toContain('data-feishu-stage="needs_reconnect"');
  });

  test("connection closure asks for a group after the Bot is ready", async () => {
    engine.feishuBindings.disconnect(SPACE);
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="connect_group"');
    expect(page).toContain("连接一个群聊");
    expect(page).toContain('data-feishu-action="connect_group"');
    expect(page).toContain('href="/integrations/groups/connect"');
  });

  test("connection closure preserves group completion while runtime is currently unhealthy", async () => {
    engine.feishuBindings.recordTest(SPACE, {
      status: "succeeded",
      at: 1_785_420_000_000,
    });
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({
          ready: false,
          consumers: [{
            key: "im.message.receive_v1",
            state: "failed",
            lastError: "private runtime detail",
          }],
        }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();

    expect(page).toContain('data-feishu-next-action="recover_runtime"');
    expect(page).toContain("恢复飞书消息监听");
    expect(page).toContain('data-feishu-action="recover_runtime"');
    expect(page).toContain('href="/health"');
    expect(page).toContain('data-feishu-stage="complete"');
    expect(page).toContain('data-completed-at="1785420000000"');
    expect(page).toContain("连接已验证");
    expect(page).toContain("当前运行异常");
    expect(page).not.toContain("private runtime detail");
  });

  test("connection closure completes a mention-only group without full-message permission", async () => {
    engine.feishuBindings.updatePolicy(SPACE, {
      responseMode: "mentions_only",
    });
    engine.feishuBindings.recordTest(SPACE, {
      status: "succeeded",
      at: 1_785_420_100_000,
    });
    const larkSetup: LarkSetupPort = {
      status: async () => ({
        state: "ready",
        verified: true,
        appId: "cli_current",
        brand: "feishu",
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "unavailable",
      listBotChats: async () => [],
    };
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: new FeishuIntegrationService({
        engine,
        larkSetup,
        activeIdentity: () => ({
          botName: "HomeAgent",
          botOpenId: "ou_bot",
        }),
        runtimeStatus: () => ({ ready: true, consumers: [] }),
      }),
    });

    const page = await (await integrationApp.request("/integrations")).text();
    const groupStart = page.indexOf(`data-space-id="${SPACE}"`);
    const groupCard = page.slice(
      groupStart,
      page.indexOf("</article>", groupStart),
    );

    expect(page).toContain('data-feishu-next-action="none"');
    expect(page).toContain("飞书连接已完成");
    expect(page).toContain('data-feishu-stage="complete"');
    expect(page).toContain("仅 @ 消息可用");
    expect(groupCard).not.toContain("当前能力受限");
  });

  test("Bot disconnect is local and verification clears the disable marker", async () => {
    const larkSetup = {
      status: async () => ({
        state: "ready" as const,
        verified: true,
        appId: "cli_current",
        brand: "feishu" as const,
        botName: "HomeAgent",
        botOpenId: "ou_bot",
        message: "ready",
      }),
      configure: async () => {
        throw new Error("not used");
      },
      fullGroupMessageCapability: async () => "available" as const,
    };
    let disabled = 0;
    const service = new FeishuIntegrationService({
      engine,
      larkSetup,
      persistConnectionDisabledAppId: (appId) => {
        saveSettings({ feishuConnectionDisabledAppId: appId }, dir);
      },
      disableRuntime: () => {
        disabled += 1;
      },
    });
    const integrationApp = createWebApp({
      engine,
      larkSetup,
      feishuIntegration: service,
    });

    const disconnect = await integrationApp.request(
      "/integrations/bot/disconnect",
      { method: "POST" },
    );
    expect([302, 303]).toContain(disconnect.status);
    expect(disabled).toBe(1);
    expect(readSettings(dir).feishuConnectionDisabledAppId)
      .toBe("cli_current");
    expect(engine.feishuBindings.getByChatId("oc_web")?.state)
      .toBe("needs_reconnect");

    const verify = await integrationApp.request(
      "/integrations/bot/verify",
      { method: "POST" },
    );
    expect([302, 303]).toContain(verify.status);
    expect(readSettings(dir).feishuConnectionDisabledAppId).toBe("");
    expect(readSettings(dir)).toMatchObject({
      feishuBotName: "HomeAgent",
      feishuBotOpenId: "ou_bot",
    });
  });

  test("a Personal Agent cannot be bound to a team integration", async () => {
    const personal = engine.agents.create({
      name: "个人助手",
      visibility: "Personal",
    });

    const response = await app.request(`/integrations/groups/${encodeURIComponent(SPACE)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "研发群",
        agentId: personal.id,
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location")).toContain("Agent%20Visibility");
    expect(engine.registry.get(SPACE)?.agentId).toBeUndefined();
  });

  test("a personal space can bind only a Personal Agent from its detail page", async () => {
    const personalSpace = "personal/ou_web" as const;
    engine.ensureSpace(personalSpace);
    const team = engine.agents.create({ name: "仅群可见助手", visibility: "Team" });
    const personal = engine.agents.create({ name: "仅个人可见助手", visibility: "Personal" });

    const detail = await (await app.request(`/spaces/${encodeURIComponent(personalSpace)}`)).text();
    expect(detail).toContain("个人空间 Agent");
    expect(detail).toContain(personal.name);
    expect(detail).not.toContain(team.name);

    const bound = await app.request(`/spaces/${encodeURIComponent(personalSpace)}/agent`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ agentId: personal.id }).toString(),
    });
    expect([302, 303]).toContain(bound.status);
    expect(engine.agentForSpace(personalSpace)?.id).toBe(personal.id);

    const rejected = await app.request(`/spaces/${encodeURIComponent(personalSpace)}/agent`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ agentId: team.id }).toString(),
    });
    expect([302, 303]).toContain(rejected.status);
    expect(rejected.headers.get("location")).toContain("Visibility");
    expect(engine.agentForSpace(personalSpace)?.id).toBe(personal.id);
  });

  test("integration page makes official one-click creation the primary bot action", async () => {
    const idle = {
      state: "idle" as const,
      brand: "feishu" as const,
      message: "尚未开始创建飞书应用",
    };
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "missing" }),
        configure: async () => { throw new Error("unused"); },
        startAutomatic: async () => idle,
        provisioningStatus: () => idle,
      },
    });

    const page = await (await setupApp.request("/integrations")).text();
    expect(page).toContain("飞书机器人");
    expect(page).toContain("一键创建并连接");
    expect(page).toContain('action="/setup/feishu/automatic"');
    expect(page).toContain('name="returnTo" value="/integrations"');
    expect(page.indexOf("一键创建并连接")).toBeLessThan(page.indexOf("手动连接已有应用"));
    expect(page).toContain("飞书群聊");
    expect(page).toContain("首次确认会申请完整权限");
    expect(page).toContain("群消息读取、附件、表情");
    expect(page).toContain("两条事件订阅");
    expect(page).toContain("无需事后进入开放平台补配置");
    expect(page).toContain("企业管理员可能需要在这次确认中批准敏感权限");
  });

  test("manual existing-app setup offers Lark and preserves that brand when configuring", async () => {
    const configured: { appId: string; appSecret: string; brand: string }[] = [];
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, brand: "lark", message: "missing" }),
        configure: async (input) => {
          configured.push(input);
          return {
            state: "ready",
            verified: true,
            appId: input.appId,
            brand: input.brand,
            botName: "Lark Bot",
            botOpenId: "ou_lark",
            message: "Bot identity: ready",
          };
        },
      },
    });

    const page = await (await setupApp.request("/integrations")).text();
    expect(page).toContain('<select name="brand">');
    expect(page).toContain('<option value="feishu">飞书</option>');
    expect(page).toContain('<option value="lark" selected>Lark</option>');

    const response = await setupApp.request("/integrations/bot/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        appId: "cli_lark",
        appSecret: "lark-secret",
        brand: "lark",
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(configured).toEqual([
      { appId: "cli_lark", appSecret: "lark-secret", brand: "lark" },
    ]);
  });

  test("integration page shows a safe retry after Feishu creation fails", async () => {
    const failed = {
      state: "failed" as const,
      brand: "feishu" as const,
      verificationUrl: "https://attacker.example/page/launcher?user_code=LEAK",
      message: "创建失败，请重试",
    };
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "raw-status-secret" }),
        configure: async () => { throw new Error("unused"); },
        startAutomatic: async () => failed,
        provisioningStatus: () => failed,
      },
    });

    const page = await (await setupApp.request("/integrations")).text();
    expect(page).toContain("创建失败，请重试");
    expect(page).toContain("一键创建并连接");
    expect(page).not.toContain("attacker.example");
    expect(page).not.toContain("LEAK");
    expect(page).not.toContain("raw-status-secret");
  });

  test("integration setup verifies app credentials and discovers the bot identity", async () => {
    const configured: { appId: string; appSecret: string; brand: string }[] = [];
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          appId: "cli_new",
          brand: "feishu",
          botName: "新机器人",
          botOpenId: "ou_new",
          message: "Bot identity: ready",
        }),
        configure: async (input) => {
          configured.push(input);
          return {
            state: "ready",
            verified: true,
            appId: input.appId,
            brand: input.brand,
            botName: "新机器人",
            botOpenId: "ou_new",
            message: "Bot identity: ready",
          };
        },
      },
    });

    const form = new URLSearchParams({
      appId: "cli_new",
      appSecret: "top-secret-value",
      brand: "feishu",
    });
    const response = await setupApp.request("/integrations/bot/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(configured).toEqual([
      { appId: "cli_new", appSecret: "top-secret-value", brand: "feishu" },
    ]);
    expect(readSettings(dir)).toEqual(
      expect.objectContaining({ feishuAppId: "cli_new", feishuBotName: "新机器人", feishuBotOpenId: "ou_new" }),
    );
    expect(JSON.stringify(readSettings(dir))).not.toContain("top-secret-value");

    const page = await (await setupApp.request("/integrations")).text();
    expect(page).toContain("创建并切换机器人");
    expect(page).toContain("新机器人");
    expect(page).toContain("ou_new");
    expect(page).toContain("lark-cli --profile cli_new auth login --domain docs --domain wiki --domain sheets");
    expect(page).toContain('<span class="muted">待启用</span>');
    expect(page).not.toContain("⌄");
    expect(page).not.toContain("top-secret-value");
  });

  test("integration setup sends a real test message to a bound group", async () => {
    const sent: { chatId: string; text: string }[] = [];
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      onIntegrationTest: async (chatId, text) => {
        sent.push({ chatId, text });
      },
    });

    const response = await setupApp.request(
      `/integrations/groups/${encodeURIComponent(SPACE)}/test`,
      { method: "POST" },
    );

    expect([302, 303]).toContain(response.status);
    expect(sent).toEqual([
      {
        chatId: "oc_web",
        text: expect.stringContaining("配置测试成功"),
      },
    ]);
    expect(response.headers.get("location")).toContain(encodeURIComponent("测试消息已发送"));
  });

  test("integration setup can re-verify an existing lark-cli profile without a secret", async () => {
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          appId: "cli_existing",
          brand: "feishu",
          botName: "现有机器人",
          botOpenId: "ou_existing",
          message: "Bot identity: ready",
        }),
        configure: async () => {
          throw new Error("not expected");
        },
      },
    });

    const response = await setupApp.request("/integrations/bot/verify", { method: "POST" });

    expect([302, 303]).toContain(response.status);
    expect(readSettings(dir)).toEqual(
      expect.objectContaining({
        feishuBotName: "现有机器人",
        feishuBotOpenId: "ou_existing",
      }),
    );
    expect(response.headers.get("location")).toContain(encodeURIComponent("Bot 身份已同步"));
  });

  test("integration setup shows whether required Feishu event consumers are ready", async () => {
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      feishuRuntime: () => ({
        ready: true,
        consumers: [
          { key: "im.message.receive_v1", state: "ready" },
          { key: "im.chat.member.bot.added_v1", state: "ready" },
        ],
      }),
    });

    const page = await (await setupApp.request("/integrations")).text();

    expect(page).toContain("消息监听已就绪");
    expect(page).toContain("首次确认会申请完整权限");
    expect(page).toContain("手动连接已有应用时仍需自行确认权限");
    expect(page).toContain("若一键创建未完成，请回到上方重试");
    expect(page).toContain("只有手动应用缺少配置时，才需要在对应开发者后台补齐权限和事件订阅");
    expect(page).not.toContain("权限和事件订阅会由飞书自动配置");
    expect(page).not.toContain("im.message.receive_v1");
    expect(page).not.toContain("im.chat.member.bot.added_v1");
  });

  test("integration setup surfaces failed Feishu consumers with a recovery action", async () => {
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      feishuRuntime: () => ({
        ready: true,
        consumers: [
          { key: "im.message.receive_v1", state: "failed", lastError: "raw secret" },
          { key: "im.chat.member.bot.added_v1", state: "ready" },
        ],
      }),
    });

    const page = await (await setupApp.request("/integrations")).text();

    expect(page).toContain("消息监听异常");
    expect(page).toContain('href="/health"');
    expect(page).toContain("前往运行状态恢复");
    expect(page).not.toContain("等待连接");
    expect(page).not.toContain("raw secret");
  });

  test("integration setup keeps a restart warning until the active connector uses the new identity", async () => {
    const setupApp = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      activeFeishuIdentity: { botName: "旧机器人", botOpenId: "ou_old" },
      larkSetup: {
        status: async () => ({
          state: "ready",
          verified: true,
          appId: "cli_new",
          brand: "feishu",
          botName: "新机器人",
          botOpenId: "ou_new",
          message: "Bot identity: ready",
        }),
        configure: async () => {
          throw new Error("not expected");
        },
      },
      feishuRuntime: () => ({
        ready: true,
        consumers: [
          { key: "im.message.receive_v1", state: "ready" },
          { key: "im.chat.member.bot.added_v1", state: "ready" },
        ],
      }),
    });

    const page = await (await setupApp.request("/integrations")).text();

    expect(page).toContain('<span class="muted">待启用</span>');
    expect(page).not.toContain('<span class="muted">当前</span>');
    expect(page).toContain("需要重启");
    expect(page).toContain('href="/health"');
    expect(page).toContain("前往运行状态重启");
    expect(page).toContain("创建并切换机器人");
    expect(page).not.toContain("消息监听已就绪");
  });

  test("settings page groups fields and exposes an accessible save workflow", async () => {
    const response = await app.request("/settings?ok=已保存设置");
    expect(response.status).toBe(200);
    const view = await response.text();

    expect(view).toContain("<legend>默认 Agent</legend>");
    expect(view).toContain("<legend>运行策略</legend>");
    expect(view).toContain("<legend>数据与系统</legend>");
    expect(view).toContain('<label for="default-provider">默认 Provider</label>');
    expect(view).toContain('aria-describedby="default-provider-help"');
    expect(view).toContain('<label for="dream-hour">提炼时刻</label>');
    expect(view).toContain('<option value="3" selected>03:00</option>');
    expect(view).toContain('<label for="chat-timeout-minutes">聊天最长回答时间</label>');
    expect(view).toContain('name="chatTimeoutMinutes" value="360"');
    expect(view).toContain('<label for="daily-budget">每日成本参考线</label>');
    expect(view).toContain("只用于成本观察，不会暂停或拒绝任何 Provider 调用");
    expect(view).toContain('data-settings-form');
    expect(view).toContain('type="reset"');
    expect(view).toContain("取消");
    expect(view).toContain("保存更改");
    expect(view).toContain("<legend>数据目录</legend>");
    expect(view).toContain("<code>.obsidian</code>");
    expect(view).toContain("<code>AGENTS.md</code>");
    expect(view).toContain("若目标已有 <code>.git</code>，则直接沿用");
    expect(view).toContain('role="status"');
    expect(view).toContain('aria-live="polite"');
  });

  test("settings keeps task-only providers out of the ordinary default", async () => {
    const view = await (await app.request("/settings")).text();
    expect(view).toContain('value="trae-cli"  disabled');
    expect(view).toContain("仅用于显式任务");

    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "trae-cli",
        defaultModel: "openrouter-3o",
        dailyBudgetUsd: "5",
        dreamHour: "3",
        webPort: "3000",
        rawRetentionDays: "90",
      }).toString(),
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("默认 Provider 必须支持安全的普通对话");
    expect(readSettings(dir)).toEqual({});
  });

  test("settings persist independent Dream models, preserve omitted fields, and clear an explicit empty value", async () => {
    const form = { defaultProvider: "claude", defaultModel: "", dailyBudgetUsd: "5", dreamHour: "3", webPort: "3000", rawRetentionDays: "90" };
    const post = (body: Record<string, string>) => app.request("/settings", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
    expect((await post({ ...form, dreamPlanningModel: "plan-model", dreamExtractionModel: "extraction-model", dreamMergeModel: "merge-model" })).status).toBe(302);
    expect(readSettings(dir)).toMatchObject({ dreamPlanningModel: "plan-model", dreamExtractionModel: "extraction-model", dreamMergeModel: "merge-model" });
    const view = await (await app.request("/settings")).text();
    expect(view).toContain("提炼阶段模型");
    expect(view).toContain('type="text" name="dreamPlanningModel" value="plan-model"');
    expect(view).toContain('type="text" name="dreamExtractionModel" value="extraction-model"');
    expect(view).toContain('type="text" name="dreamMergeModel" value="merge-model"');
    expect((await post(form)).status).toBe(302);
    expect(readSettings(dir).dreamExtractionModel).toBe("extraction-model");
    expect((await post({ ...form, dreamMergeModel: "" })).status).toBe(302);
    expect(readSettings(dir).dreamMergeModel).toBe("");
  });

  test("invalid Dream model settings retain the current configuration and show bounded-field errors", async () => {
    saveSettings({ dreamExtractionModel: "existing" }, dir);
    for (const invalid of ["x".repeat(241), "model\nnext"]) {
      const response = await app.request("/settings", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ defaultProvider: "codex", defaultModel: "", dailyBudgetUsd: "5", dreamHour: "3", webPort: "3000", rawRetentionDays: "90", dreamExtractionModel: invalid }).toString() });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("不超过 240 字符");
      expect(readSettings(dir).dreamExtractionModel).toBe("existing");
    }
  });

  test("management shell exposes accessible narrow-screen navigation controls", async () => {
    const response = await app.request("/settings");
    expect(response.status).toBe(200);
    const view = await response.text();

    expect(view).toContain('aria-controls="primary-navigation"');
    expect(view).toContain('aria-expanded="false"');
    expect(view).toContain('id="primary-navigation"');
    expect(view).toContain('aria-label="主导航"');
    expect(view).toContain('data-nav-scrim');
    expect(view).toContain("Escape");
  });

  test("settings POST rejects an invalid cost reference without persisting other fields", async () => {
    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "trae-cli",
        defaultModel: "openrouter-3o",
        dailyBudgetUsd: "-1",
        dreamHour: "5",
        webPort: "4000",
        rawRetentionDays: "30",
      }).toString(),
    });

    expect(response.status).toBe(400);
    const view = await response.text();
    expect(view).toContain("每日成本参考线不能小于 0");
    expect(view).toContain('value="-1"');
    expect(view).toContain('aria-invalid="true"');
    expect(view).toContain('value="trae-cli" selected');
    expect(view).toContain('value="4000"');
    expect(readSettings(dir)).toEqual({});
  });

  test("settings POST rejects a distillation hour outside 0 through 23", async () => {
    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "claude",
        defaultModel: "sonnet",
        dailyBudgetUsd: "5",
        dreamHour: "24",
        webPort: "3000",
        rawRetentionDays: "90",
      }).toString(),
    });

    expect(response.status).toBe(400);
    const view = await response.text();
    expect(view).toContain("提炼时刻必须是 0 到 23 的整数");
    expect(view).toContain('<option value="24" selected>24（无效值）</option>');
    expect(readSettings(dir)).toEqual({});
  });

  test("settings POST rejects retention above 36500 days", async () => {
    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "claude",
        defaultModel: "",
        dailyBudgetUsd: "5",
        dreamHour: "3",
        webPort: "3000",
        rawRetentionDays: "36501",
      }).toString(),
    });

    expect(response.status).toBe(400);
    const view = await response.text();
    expect(view).toContain("保留天数必须是 0 到 36500 的整数");
    expect(view).toContain('value="36501"');
    expect(readSettings(dir)).toEqual({});
  });

  test("settings POST rejects a port outside 1 through 65535", async () => {
    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "claude",
        defaultModel: "",
        dailyBudgetUsd: "5",
        dreamHour: "3",
        webPort: "65536",
        rawRetentionDays: "90",
      }).toString(),
    });

    expect(response.status).toBe(400);
    const view = await response.text();
    expect(view).toContain("后台端口必须是 1 到 65535 的整数");
    expect(view).toContain('value="65536"');
    expect(readSettings(dir)).toEqual({});
  });

  test("settings POST rejects a chat timeout outside 360 through 1440 minutes", async () => {
    const response = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        defaultProvider: "claude",
        defaultModel: "",
        dailyBudgetUsd: "5",
        chatTimeoutMinutes: "359",
        dreamHour: "3",
        webPort: "3000",
        rawRetentionDays: "90",
      }).toString(),
    });

    expect(response.status).toBe(400);
    const view = await response.text();
    expect(view).toContain("聊天最长回答时间必须是 360 到 1440 的整数");
    expect(view).toContain('name="chatTimeoutMinutes" value="359"');
    expect(readSettings(dir)).toEqual({});
  });

  test("settings POST persists default provider/model + config and reflects it back", async () => {
    const form = new URLSearchParams({
      defaultProvider: "claude",
      defaultModel: "sonnet",
      dailyBudgetUsd: "12",
      chatTimeoutMinutes: "420",
      dreamHour: "5",
      webPort: "3000",
      rawRetentionDays: "30",
    });
    const res = await app.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const view = await (await app.request("/settings")).text();
    // the saved default provider is selected and its model shows
    expect(view).toContain("sonnet");
    expect(view).toContain('value="claude" selected');
    // dreamHour value is rendered in the number input
    expect(view).toContain('value="5"');
    expect(view).toContain('name="rawRetentionDays"');
    expect(view).toContain('value="30"');
    expect(view).toContain('name="chatTimeoutMinutes" value="420"');
    expect(readSettings(dir).chatTimeoutMinutes).toBe(420);
  });

  test("settings keep a saved legacy Codex default alongside current choices", async () => {
    saveSettings({ defaultProvider: "codex", defaultModel: "gpt-6-sol" }, dir);
    const view = await (await app.request("/settings")).text();
    const picker = view.match(/<select name="defaultModel"[\s\S]*?<\/select>/u)?.[0] ?? "";
    expect(picker).toContain('value="gpt-6-sol" selected');
    for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]) {
      expect(picker).toContain(`value="${model}"`);
    }
    expect(picker).not.toContain("gpt-5.6-");
    expect(readSettings(dir).defaultModel).toBe("gpt-6-sol");
  });

  test("settings schedules a confirmed external data-directory migration", async () => {
    let scheduled: { destination: string; initializeGit: boolean } | undefined;
    const migrationApp = createWebApp({
      engine,
      dataDirectory: {
        status: () => ({
          currentPath: dir,
          available: true,
          lockedByEnvironment: false,
          gitAvailable: true,
          gitRepository: false,
          restartable: false,
        }),
        scheduleMigration: (input) => {
          scheduled = input;
        },
      },
    });
    const destination = join(dir, "..", "external-homeagent-data");
    const response = await migrationApp.request("/settings/data-directory", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        dataDirectory: destination,
        initializeGit: "on",
        confirmMigration: "on",
      }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(scheduled).toEqual({ destination, initializeGit: true });
    expect(response.headers.get("location")).toContain("%E8%BF%81%E7%A7%BB%E5%B7%B2%E5%AE%89%E6%8E%92");
  });

  test("settings refuses an unconfirmed data-directory migration", async () => {
    let scheduled = false;
    const migrationApp = createWebApp({
      engine,
      dataDirectory: {
        status: () => ({
          currentPath: dir,
          available: true,
          lockedByEnvironment: false,
          gitAvailable: true,
          gitRepository: false,
          restartable: false,
        }),
        scheduleMigration: () => {
          scheduled = true;
        },
      },
    });
    const response = await migrationApp.request("/settings/data-directory", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ dataDirectory: join(dir, "next") }).toString(),
    });

    expect([302, 303]).toContain(response.status);
    expect(scheduled).toBeFalse();
  });

  test("work context: create, edit, and render the current item", async () => {
    const emptyWork = await (await app.request("/work")).text();
    expect(emptyWork).toContain('data-empty-state="work"');
    expect(emptyWork).toContain('href="/work?new=1"');
    expect(emptyWork).not.toContain('name="brief"');
    const emptyCreate = await (await app.request("/work?new=1")).text();
    expect(emptyCreate).toContain('name="brief"');
    expect(emptyCreate).not.toContain('class="listcol"');

    const create = new URLSearchParams({
      title: "推进知识治理",
      space: SPACE,
      brief: "把验收证据集中到一个工作上下文。",
      runbook: "1. 跑回归\n2. 检查归档",
      summary: "已准备初稿", blockers: "等待访谈\n等待样本", nextActions: "整理方案\n评审",
    });
    const createdResponse = await app.request("/work", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: create.toString(),
    });

    expect([302, 303]).toContain(createdResponse.status);
    const item = engine.workItems.list(SPACE)[0]!;
    expect(item.active).toBe(true);
    expect(item).toMatchObject({ summary: "已准备初稿", blockers: ["等待访谈", "等待样本"], nextActions: ["整理方案", "评审"] });
    const index = await (await app.request("/work")).text();
    expect(index).toContain(`href="/work/${item.id}"`);
    expect(index).toContain('href="/work?new=1"');
    expect(index).not.toContain('name="brief"');
    expect(await (await app.request("/work?new=1")).text()).toContain('name="brief"');

    const update = new URLSearchParams({
      title: item.title,
      brief: item.brief,
      runbook: item.runbook,
      phase: "blocked",
      summary: "回归完成，等待审批。",
      blockers: "生产审批",
      nextActions: "申请审批\n准备灰度",
    });
    const updatedResponse = await app.request(`/work/${encodeURIComponent(item.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: update.toString(),
    });
    expect([302, 303]).toContain(updatedResponse.status);

    const view = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(view).toContain("回归完成，等待审批");
    expect(view).toContain("生产审批");
    expect(view).toContain("当前工作项");
  });

  test("work plan editing preserves multiline steps and records a visible revision", async () => {
    const item = engine.workItems.create({ space: SPACE, title: "计划编辑" });
    engine.commitWorkPlanRevision(engine.prepareWorkPlanRevision(item.id, { kind: "manual", id: "manual-test" }), [
      { instruction: "汇总进展", doneWhen: "包含来源" }, { instruction: "生成周报", doneWhen: "包含阻塞" },
    ]);
    const original = engine.getWorkPlanView(item.id)!;
    const current = engine.workItems.get(item.id)!;
    const response = await app.request(`/work/${item.id}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title: current.title, brief: current.brief, phase: current.phase, summary: current.summary,
        blockers: "", runbook: "手工补充的执行说明", nextActions: `${current.nextActions[0]}\n\n生成摘要\n完成标准：100字以内`,
        planRevision: String(current.planRef!.revision), planProgress: original.progressToken }).toString() });
    expect(response.status).toBe(302);
    const revised = engine.getWorkPlanView(item.id)!;
    expect(revised.current.revision).toBe(2);
    expect(revised.remaining).toHaveLength(2);
    expect(revised.remaining[0]?.id).toBe(original.remaining[0]?.id);
    expect(engine.workItems.get(item.id)?.runbook).toBe("手工补充的执行说明");
    const html = await (await app.request(`/work/${item.id}`)).text();
    expect(html).toContain("计划版本 2");
    expect(html).toContain("人工修订");
  });

  test("work editor retains the draft and checks the reviewed version on every conflict retry", async () => {
    const item = engine.workItems.create({ space: SPACE, title: "协调计划" });
    const savePlan = (source: string, instruction: string) =>
      engine.commitWorkPlanRevision(engine.prepareWorkPlanRevision(item.id, { kind: "manual", id: source }), [{ instruction, doneWhen: "可供核对" }]);
    savePlan("first", "起始步骤");
    const first = engine.getWorkPlanView(item.id)!;
    const form = new URLSearchParams({ title: "保留的标题", brief: "目标", phase: "active", summary: "草稿当前进展", blockers: "",
      nextActions: "先审稿\n完成标准：可分享", runbook: "草稿执行手册", planRevision: "1", planProgress: first.progressToken });
    const submit = () => app.request(`/work/${item.id}`, { method: "POST", body: form });
    savePlan("second", "另一标签页已写入的步骤");
    const conflict = await submit();
    expect(conflict.status).toBe(409);
    const draft = await conflict.text();
    expect(draft).toContain("另一标签页已写入的步骤");
    expect(draft).toContain("先审稿\n完成标准：可分享");
    expect(draft).toContain("草稿当前进展");
    expect(draft).toContain('name="planRevision" value="1"');
    expect(draft).toContain('name="reviewedPlanRevision" value="2"');
    expect((await submit()).status).toBe(409);
    const reviewed = engine.getWorkPlanView(item.id)!;
    expect(draft).toContain(`name="reviewedPlanProgress" value="${reviewed.progressToken}"`);
    form.set("reviewedPlanRevision", "2");
    form.set("reviewedPlanProgress", reviewed.progressToken);
    savePlan("third", "最新步骤");
    expect((await submit()).status).toBe(409);
    expect(engine.workItems.get(item.id)?.summary).toBe("");
    const latest = engine.getWorkPlanView(item.id)!;
    form.set("reviewedPlanRevision", String(latest.current.revision));
    form.set("reviewedPlanProgress", "outdated-progress");
    expect((await submit()).status).toBe(409);
    form.set("reviewedPlanProgress", latest.progressToken);
    form.set("nextActions", "最新步骤\n\n先审稿\n完成标准：可分享");
    expect((await submit()).status).toBe(302);
    expect(engine.workItems.get(item.id)).toMatchObject({ title: "保留的标题", summary: "草稿当前进展", runbook: "草稿执行手册" });
  });

  test("a work form keeps unsaved text and identifies the invalid field for create and edit", async () => {
    const form = new URLSearchParams({ title: "起始草稿", space: "team/oc_missing", phase: "active", brief: "<资料>",
      summary: "当前进度", blockers: "等待反馈", nextActions: "第一步\n第二步", runbook: "操作草稿" });
    const invalid = await app.request("/work", { method: "POST", body: form });
    expect(invalid.status).toBe(422);
    const page = await invalid.text();
    expect(page).toContain('id="work-space" name="space" required aria-invalid="true"');
    expect(page).toContain("第一步\n第二步");
    expect(page).toContain("&lt;资料&gt;");
    form.set("space", SPACE);
    expect((await app.request("/work", { method: "POST", body: form })).status).toBe(302);
    const item = engine.workItems.list(SPACE)[0]!;
    form.set("title", " ");
    form.set("runbook", "编辑后的草稿");
    const edit = await app.request(`/work/${item.id}`, { method: "POST", body: form });
    expect(edit.status).toBe(422);
    const editPage = await edit.text();
    expect(editPage).toContain("请输入事项标题");
    expect(editPage).toContain("编辑后的草稿");
    expect(engine.workItems.get(item.id)?.runbook).toBe("操作草稿");
  });

  test("work attention links to owned live runs and retains chat history without a reverse link", async () => {
    const item = engine.workItems.create({ space: SPACE, title: "核对对话回复" });
    const other = "team/oc_elsewhere";
    engine.ensureSpace(other);
    const foreignTask = engine.tasks.create({ space: other, name: "其他空间的任务", topic: "其他空间" })!;
    const foreignRun = engine.taskRuns.start({ task: foreignTask, trigger: "manual", distill: false });
    engine.workItems.attachTaskRun(item.id, foreignRun.id);
    const sibling = engine.workItems.create({ space: SPACE, title: "同一空间的另一事项", nextActions: ["另一事项的步骤"] });
    const siblingAction = engine.workContinuations.claimNext(sibling);
    const conflictingRun = engine.taskRuns.start({ task: { ...foreignTask, space: SPACE, id: siblingAction.id },
      workItemId: item.id, workActionId: siblingAction.id, trigger: "manual", distill: false });
    engine.workItems.attachTaskRun(item.id, conflictingRun.id);
    const foreignChat = engine.chatRuns.start({ space: other, workItemId: item.id, input: "其他空间私有正文", trigger: "message" });
    engine.workItems.attachChatRun(item.id, foreignChat.id);
    const chat = engine.chatRuns.start({ space: SPACE, workItemId: item.id, input: "本事项的进度", trigger: "message" });
    const view = async (path: string) => {
      const response = await app.request(path);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response.text();
    };
    let index = await view("/work");
    expect(index).toContain(`data-work-item="${item.id}" data-work-state="queued"`);
    expect(index).toContain(`href="/chats/runs/${chat.id}"`);
    engine.chatRuns.begin(chat.id);
    const detail = await view(`/work/${item.id}`);
    expect(detail).toContain('data-work-attention="running"');
    expect(detail).toContain("本事项的进度");
    expect(detail).toContain(`href="/chats/runs/${chat.id}"`);
    expect(detail).not.toContain(foreignRun.id);
    expect(detail).not.toContain(conflictingRun.id);
    expect(detail).not.toContain(foreignChat.id);
    expect(detail).not.toContain("其他空间私有正文");
    index = await view("/work");
    expect(index).toContain(`data-work-item="${item.id}" data-work-state="running"`);
    expect(index).not.toContain(foreignRun.id);
    expect(index).not.toContain(conflictingRun.id);
    expect(index).not.toContain(foreignChat.id);
  });

  test("work plan shows professional workers, child goals and pending dependencies", async () => {
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, skillCatalog: new SkillCatalog({ roots: [] }), runProvider: async () =>
      JSON.stringify({ version: 1, outcome: "completed", result: "已整理调研来源", blockers: [], checks: [{ name: "来源核对", status: "passed" }] }) });
    app = createWebApp({ engine });
    const worker = engine.agents.create({ name: "研究专员", visibility: "Team", provider: "codex" });
    const parent = engine.workItems.create({ space: SPACE, title: "独立研究后汇总" });
    engine.commitWorkPlanRevision(engine.prepareWorkPlanRevision(parent.id, { kind: "manual", id: "m3-view" }), [
      { instruction: "汇总", doneWhen: "引用子事项成果", dependsOn: ["a"] },
      { instruction: "复查", doneWhen: "补齐独立复核", dependsOn: ["b"] },
    ], { children: [
      { key: "a", title: "研究A", goal: "完成调研", steps: [{ instruction: "调研A", doneWhen: "注明来源", agentId: worker.id }] },
      { key: "b", title: "研究B", goal: "独立复核", steps: [{ instruction: "调研B", doneWhen: "注明来源" }] },
    ] });
    const child = engine.getWorkPlanView(parent.id)!.children[0]!;
    const planWait = "下一步等待依赖事项「研究A」完成验收。";
    const editorPlan = spyOn(engine, "getWorkPlanView");
    const index = await (await app.request("/work")).text();
    expect(editorPlan).not.toHaveBeenCalled();
    editorPlan.mockRestore();
    expect(index).toContain(`data-work-item="${parent.id}" data-work-state="blocked"`);
    expect(index).toContain(planWait);
    expect(index).not.toContain("下一步等待依赖事项「研究B」");
    const parentHtml = await (await app.request(`/work/${parent.id}`)).text();
    expect(parentHtml).toContain('data-work-attention="blocked"');
    expect(parentHtml).toContain(planWait);
    expect(parentHtml).toContain("独立子事项"); expect(parentHtml).toContain("等待验收"); expect(parentHtml).toContain(`/work/${child.workItemId}`);
    expect(parentHtml).not.toContain(`action="/work/${parent.id}/continue"`);
    const childHtml = await (await app.request(`/work/${child.workItemId}`)).text();
    expect(childHtml).toContain("父目标"); expect(childHtml).toContain("研究专员"); expect(childHtml).toContain("执行 Agent");

    engine.workItems.update(parent.id, { active: false });
    const paused = "父目标「独立研究后汇总」已暂停";
    const childPage = `/work/${child.workItemId}`;
    expect(await (await app.request("/work")).text()).toContain(paused);
    expect(await (await app.request(childPage)).text()).toContain(paused);
    engine.workItems.update(parent.id, { active: true });
    expect(await (await app.request(childPage)).text()).toContain(`action="${childPage}/continue"`);
    const finished = await (await engine.startWorkContinuationAsync(child.workItemId)).completion;
    expect(finished.ok).toBe(true);
    const released = await (await app.request("/work")).text();
    expect(released).toContain(`data-work-item="${child.workItemId}" data-work-state="completed"`);
    expect(released).toContain(`data-work-item="${parent.id}" data-work-state="normal"`);
    expect(released).not.toContain(planWait);
    const ready = await (await app.request(`/work/${parent.id}`)).text();
    expect(ready).toContain('data-work-attention="normal"');
    expect(ready).toContain(`action="/work/${parent.id}/continue"`);
  });

  test("an active research Task remains visible on its own Work item when the reverse reference is missing", async () => {
    const item = engine.workItems.create({ space: SPACE, title: "周报里的研究任务" });
    const sibling = engine.workItems.create({ space: SPACE, title: "独立事项" });
    const research = engine.tasks.create({ space: SPACE, name: "核对周报材料", topic: "周报调研" })!;
    const run = engine.taskRuns.start({ task: research, workItemId: item.id, trigger: "manual", distill: false });
    engine.taskRuns.begin(run.id);
    const other = engine.workItems.create({ space: SPACE, title: "另一个动作", nextActions: ["生成摘要"] });
    const action = engine.workContinuations.claimNext(other);
    const conflicting = engine.taskRuns.start({ task: { ...research, id: action.id }, workItemId: sibling.id, trigger: "manual", distill: false });
    expect(engine.workItems.get(item.id)?.taskRunIds).toEqual([]);
    const index = await (await app.request("/work")).text();
    expect(index).toContain(`data-work-item="${item.id}" data-work-state="running"`);
    expect(index).toContain(`data-work-item="${sibling.id}" data-work-state="normal"`);
    expect(index).toContain(`href="/tasks/runs/${run.id}"`);
    expect(index).not.toContain(conflicting.id);
    const detail = await (await app.request(`/work/${item.id}`)).text();
    expect(detail).toContain('data-work-attention="running"');
    expect(detail).toContain(`href="/tasks/runs/${run.id}"`);
    const siblingDetail = await (await app.request(`/work/${sibling.id}`)).text();
    expect(siblingDetail).not.toContain(run.id);
    expect(siblingDetail).not.toContain(conflicting.id);
  });

  test("work context: focus selection does not pause another item and pending inputs remain visible", async () => {
    const first = engine.workItems.create({ space: SPACE, title: "调研方案" });
    const second = engine.workItems.create({ space: SPACE, title: "项目周报" });
    const accepted = engine.workDispatch.accept({ connector: "cli", space: SPACE, message: {
      kind: "message", eventId: "event", chatType: "group", chatId: "chat", senderId: "user",
      messageId: "message", text: "补充国内方案", mentionsBot: true, createdAt: 1,
    } });
    engine.workDispatch.update(accepted.id, accepted.revision, { state: "waiting", workItemId: first.id });
    await app.request(`/work/${first.id}/activate`, { method: "POST" });
    expect(engine.workItems.currentForSpace(SPACE)?.id).toBe(first.id);
    expect(engine.workItems.get(second.id)?.active).toBe(true);
    const response = await app.request(`/work/${first.id}/activity`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "active=false" });
    expect([302, 303]).toContain(response.status);
    const view = await (await app.request(`/work/${first.id}`)).text();
    expect(view).toContain("补充国内方案");
    expect(view).toContain("后续执行已暂停");
    expect(view).toContain("继续后续执行");
    expect(engine.workItems.get(second.id)?.active).toBe(true);
  });

  test("work context: opt in, continue, cancel, and retry controls are rendered", async () => {
    const agent = engine.agents.create({
      name: "工作续跑助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const created = await app.request("/work", { method: "POST", body: new URLSearchParams({
      space: SPACE, title: "推进灰度发布", nextActions: "更新灰度环境配置",
    }) });
    const item = engine.workItems.list(SPACE)[0]!;
    expect(created.headers.get("location")).toStartWith(`/work/${item.id}?ok=`);
    expect(await (await app.request(`/work/${item.id}`)).text()).toContain(`action="/work/${item.id}/continue"`);

    const policyResponse = await app.request(`/work/${encodeURIComponent(item.id)}/continuation`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ autoContinue: "on" }).toString(),
    });
    expect([302, 303]).toContain(policyResponse.status);
    expect(engine.workContinuations.policyFor(item.id, SPACE).autoContinue).toBe(true);

    const continueResponse = await app.request(`/work/${encodeURIComponent(item.id)}/continue`, {
      method: "POST",
    });
    expect([302, 303]).toContain(continueResponse.status);
    const action = engine.workContinuations.list(item.id)[0]!;
    const approvalIndex = await (await app.request("/work")).text();
    expect(approvalIndex).toContain(`data-work-item="${item.id}" data-work-state="awaiting_approval"`);
    expect(approvalIndex).toContain(`href="/tasks/runs/${action.taskRunIds.at(-1)}"`);
    let view = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(view).toContain("更新灰度环境配置");
    expect(view).toContain("等待审批");
    expect(view).toContain(`/work/actions/${encodeURIComponent(action.id)}/cancel`);
    expect(view).toContain(`name="runId" value="${action.taskRunIds.at(-1)}"`);
    expect(view).toContain(`name="attempt" value="${action.attempt}"`);
    expect(view).toContain('name="autoContinue" checked');

    const cancelResponse = await app.request(`/work/actions/${encodeURIComponent(action.id)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        runId: action.taskRunIds.at(-1)!,
        attempt: String(action.attempt),
      }).toString(),
    });
    expect([302, 303]).toContain(cancelResponse.status);
    view = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(view).toContain("已取消");
    expect(await (await app.request("/work")).text()).not.toContain(`href="/tasks/runs/${action.taskRunIds.at(-1)}"`);
    expect(view).toContain(`/work/actions/${encodeURIComponent(action.id)}/retry`);
    expect(view).toContain(`name="runId" value="${action.taskRunIds.at(-1)}"`);
    expect(view).toContain(`name="attempt" value="${action.attempt}"`);
  });

  test("work context: stale retry and cancel forms cannot mutate a newer attempt", async () => {
    const agent = engine.agents.create({
      name: "旧表单防重放助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const item = engine.workItems.create({
      space: SPACE,
      title: "拒绝旧动作表单",
      nextActions: ["更新灰度环境配置"],
    });
    const first = engine.startWorkContinuation(item.id);
    const actionId = first.run.workActionId!;
    const firstAction = engine.workContinuations.get(actionId)!;
    const staleState = {
      runId: first.run.id,
      attempt: String(firstAction.attempt),
    };

    const firstView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(firstView).toContain(`name="runId" value="${staleState.runId}"`);
    expect(firstView).toContain(`name="attempt" value="${staleState.attempt}"`);
    await app.request(`/work/actions/${encodeURIComponent(actionId)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleState).toString(),
    });

    const retryView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(retryView).toContain(`/work/actions/${encodeURIComponent(actionId)}/retry`);
    expect(retryView).toContain(`name="runId" value="${staleState.runId}"`);
    expect(retryView).toContain(`name="attempt" value="${staleState.attempt}"`);
    await app.request(`/work/actions/${encodeURIComponent(actionId)}/retry`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleState).toString(),
    });
    const secondAction = engine.workContinuations.get(actionId)!;
    const secondRunId = secondAction.taskRunIds.at(-1)!;
    expect(secondAction).toEqual(expect.objectContaining({
      status: "awaiting_approval",
      attempt: 2,
      taskRunIds: [first.run.id, secondRunId],
    }));

    const staleCancel = await app.request(`/work/actions/${encodeURIComponent(actionId)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleState).toString(),
    });
    expect(decodeURIComponent(staleCancel.headers.get("location") ?? "")).toContain("取消失败");
    expect(engine.workContinuations.get(actionId)).toEqual(expect.objectContaining({
      status: "awaiting_approval",
      attempt: 2,
      taskRunIds: [first.run.id, secondRunId],
    }));
    expect(engine.getTaskRun(secondRunId)?.status).toBe("awaiting_approval");

    engine.rejectTaskRun(secondRunId, "operator", "结束第二次尝试");
    expect(engine.workContinuations.get(actionId)?.status).toBe("cancelled");
    const staleRetry = await app.request(`/work/actions/${encodeURIComponent(actionId)}/retry`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleState).toString(),
    });
    expect(decodeURIComponent(staleRetry.headers.get("location") ?? "")).toContain("重试失败");
    expect(engine.workContinuations.get(actionId)).toEqual(expect.objectContaining({
      status: "cancelled",
      attempt: 2,
      taskRunIds: [first.run.id, secondRunId],
    }));
  });

  test("work action acceptance is visible on Work and Run pages and rejects stale forms", async () => {
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => "配置已更新，并完成核对",
    });
    engine.ensureSpace(SPACE);
    const agent = engine.agents.create({
      name: "工作验收助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const item = engine.workItems.create({
      space: SPACE,
      title: "验收灰度变更",
      nextActions: ["更新灰度环境配置"],
    });
    app = createWebApp({ engine });
    const pending = engine.startWorkContinuation(item.id);
    const homeBeforeApproval = await (await app.request("/")).text();
    expect(homeBeforeApproval.split(`href="/tasks/runs/${pending.run.id}"`)).toHaveLength(2);
    const report = await engine.approveTaskRun(pending.run.id, "operator").completion;
    const actionId = pending.run.workActionId!;

    const home = await (await app.request("/")).text();
    const acceptanceLink = `href="/work/${item.id}#acceptance-${actionId}-${pending.run.id}"`;
    expect(home).toContain(acceptanceLink);
    expect(home).toContain("查看报告");
    const index = await (await app.request("/work")).text();
    expect(index).toContain(`data-work-item="${item.id}" data-work-state="awaiting_acceptance"`);
    expect(index).toContain(`href="/work/${item.id}#acceptance-${actionId}-${pending.run.id}"`);
    const workView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(workView).toContain("工作动作验收 · 待验收");
    expect(workView).toContain("配置已更新，并完成核对");
    expect(workView).toContain("执行输出已归档");
    expect(workView).toContain(`/work/actions/${encodeURIComponent(actionId)}/accept`);
    expect(workView).toContain(`/work/actions/${encodeURIComponent(actionId)}/reject`);
    expect(workView).toContain(`name="runId" value="${pending.run.id}"`);
    expect(workView).toContain("接受后会保存这一步的成果");

    const runView = await (await app.request(`/tasks/runs/${encodeURIComponent(pending.run.id)}`)).text();
    expect(runView).toContain("工作动作验收 · 待验收");
    expect(runView).toContain(`/work/${encodeURIComponent(item.id)}`);
    expect(runView).not.toContain(`href="/tasks/${encodeURIComponent(actionId)}"`);

    const stale = await app.request(`/work/actions/${encodeURIComponent(actionId)}/accept`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ runId: "run_stale" }).toString(),
    });
    expect([302, 303]).toContain(stale.status);
    expect(engine.workContinuations.get(actionId)?.status).toBe("awaiting_acceptance");

    const accepted = await app.request(`/work/actions/${encodeURIComponent(actionId)}/accept`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ runId: pending.run.id }).toString(),
    });
    expect([302, 303]).toContain(accepted.status);
    expect(engine.workContinuations.get(actionId)).toEqual(expect.objectContaining({
      status: "succeeded",
      checkpoint: expect.objectContaining({ rawId: report.rawId, taskRunId: pending.run.id }),
    }));
    expect(engine.workItems.get(item.id)?.nextActions).toEqual([]);
    expect(await (await app.request("/")).text()).not.toContain(acceptanceLink);
    const acceptedView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(acceptedView).toContain("工作动作验收 · 已接受");
    expect(acceptedView).toContain("local-admin");
    const done = await (await app.request("/work")).text();
    expect(done).toContain(`data-work-item="${item.id}" data-work-state="normal"`);
    expect(done).not.toContain(`#acceptance-${actionId}-${pending.run.id}`);
  });

  test("a historical WorkAction Run without the reverse item link retains its report and return route", async () => {
    const item = engine.workItems.create({ space: SPACE, title: "历史工作事项", nextActions: ["历史步骤"] });
    const action = engine.workContinuations.claimNext(item);
    const baseTask = engine.tasks.create({ name: "历史任务", topic: "历史步骤", space: SPACE })!;
    const run = engine.taskRuns.start({ task: { ...baseTask, id: action.id }, trigger: "manual", workActionId: action.id,
      workItemId: item.id, distill: false });
    engine.workContinuations.attachRun(action.id, run.id, "queued");
    engine.taskRuns.begin(run.id);
    const finishedAt = Date.now();
    engine.taskRuns.succeed(run.id, { finishedAt, output: "历史验收的结果", summary: "历史验收的结果" });
    engine.workContinuations.submitForAcceptance(action.id, {
      runId: run.id, permission: "unknown", finishedAt, summary: "历史验收的结果",
    });
    engine.workContinuations.accept(action.id, { runId: run.id, mode: "human", decidedAt: finishedAt, decidedBy: "operator" });
    const history = await (await app.request(`/tasks/runs/${run.id}`)).text();
    expect(history).toContain(`href="/work/${item.id}"`);
    expect(history).toContain("工作动作验收 · 已接受");
    expect(history).not.toContain(`href="/tasks/${action.id}"`);
    const detail = await (await app.request(`/work/${item.id}`)).text();
    expect(detail).toContain("历史验收的结果");
    expect(detail).toContain(`href="/tasks/runs/${run.id}"`);
    expect(await (await app.request("/work")).text()).not.toContain(`#acceptance-${action.id}-${run.id}`);
  });

  test("work action rejection requires a reason and exposes the retry boundary", async () => {
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => "变更命令执行完成",
    });
    engine.ensureSpace(SPACE);
    const agent = engine.agents.create({
      name: "工作驳回助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const item = engine.workItems.create({
      space: SPACE,
      title: "复核灰度变更",
      nextActions: ["更新灰度环境配置"],
    });
    app = createWebApp({ engine });
    const pending = engine.startWorkContinuation(item.id);
    await engine.approveTaskRun(pending.run.id, "operator").completion;
    const actionId = pending.run.workActionId!;

    await app.request(`/work/actions/${encodeURIComponent(actionId)}/reject`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ runId: pending.run.id, reason: "" }).toString(),
    });
    expect(engine.workContinuations.get(actionId)?.status).toBe("awaiting_acceptance");

    await app.request(`/work/actions/${encodeURIComponent(actionId)}/reject`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        runId: pending.run.id,
        reason: "缺少变更后的环境截图",
      }).toString(),
    });
    const view = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(view).toContain("工作动作验收 · 已驳回");
    expect(view).toContain("缺少变更后的环境截图");
    const blocked = await (await app.request("/work")).text();
    expect(blocked).toContain(`data-work-item="${item.id}" data-work-state="blocked"`);
    expect(blocked).toContain("缺少变更后的环境截图");
    expect(view).toContain(`/work/actions/${encodeURIComponent(actionId)}/retry`);
    expect(engine.workItems.get(item.id)?.nextActions).toEqual(["更新灰度环境配置"]);
  });

  test("abandoning a stale blocked action exposes Continue and starts the new WorkItem head", async () => {
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => "旧发布动作已经执行",
    });
    engine.ensureSpace(SPACE);
    const agent = engine.agents.create({
      name: "动作放弃表单助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const item = engine.workItems.create({
      space: SPACE,
      title: "放弃受阻发布动作",
      nextActions: ["更新灰度环境配置"],
    });
    app = createWebApp({ engine });
    const pending = engine.startWorkContinuation(item.id);
    await engine.approveTaskRun(pending.run.id, "operator").completion;
    const actionId = pending.run.workActionId!;
    const blocked = engine.rejectWorkAction(
      actionId,
      pending.run.id,
      "local-admin",
      "旧发布方案不再适用",
    );
    const staleToken = {
      runId: pending.run.id,
      attempt: String(blocked.attempt),
    };
    engine.workItems.update(item.id, { nextActions: ["执行新的发布步骤"] });

    const blockedView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(blockedView).toContain(`/work/actions/${encodeURIComponent(actionId)}/abandon`);
    expect(blockedView).toContain("放弃受阻动作");
    expect(blockedView).toContain(`name="runId" value="${staleToken.runId}"`);
    expect(blockedView).toContain(`name="attempt" value="${staleToken.attempt}"`);
    expect(blockedView).not.toContain(`/work/actions/${encodeURIComponent(actionId)}/retry`);

    const abandoned = await app.request(`/work/actions/${encodeURIComponent(actionId)}/abandon`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleToken).toString(),
    });
    expect([302, 303]).toContain(abandoned.status);
    expect(decodeURIComponent(abandoned.headers.get("location") ?? "")).toContain("已放弃受阻动作");
    expect(engine.workContinuations.get(actionId)?.status).toBe("cancelled");
    expect(engine.workItems.get(item.id)).toEqual(expect.objectContaining({
      phase: "active",
      blockers: [],
      actionBlockers: {},
      nextActions: ["执行新的发布步骤"],
    }));

    const releasedView = await (await app.request(`/work/${encodeURIComponent(item.id)}`)).text();
    expect(releasedView).toContain("继续一次");
    expect(releasedView).toContain(`/work/${encodeURIComponent(item.id)}/continue`);
    expect(releasedView).not.toContain(`/work/actions/${encodeURIComponent(actionId)}/retry`);

    const continued = await app.request(`/work/${encodeURIComponent(item.id)}/continue`, {
      method: "POST",
    });
    expect([302, 303]).toContain(continued.status);
    const nextAction = engine.workContinuations.list(item.id)
      .find((candidate) => candidate.id !== actionId)!;
    expect(nextAction).toEqual(expect.objectContaining({
      instruction: "执行新的发布步骤",
      status: "awaiting_approval",
    }));

    const staleAbandon = await app.request(`/work/actions/${encodeURIComponent(actionId)}/abandon`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleToken).toString(),
    });
    expect(decodeURIComponent(staleAbandon.headers.get("location") ?? "")).toContain("放弃失败");
    expect(engine.workContinuations.get(actionId)?.status).toBe("cancelled");
    expect(engine.workContinuations.get(nextAction.id)).toEqual(expect.objectContaining({
      status: "awaiting_approval",
      instruction: "执行新的发布步骤",
    }));
    expect(engine.getTaskRun(nextAction.taskRunIds.at(-1)!)?.status).toBe("awaiting_approval");
  });

  test("a stale abandon token cannot mutate a newer attempt of the same WorkAction", async () => {
    engine.close();
    engine = new KnowledgeEngine({
      dataDir: dir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => "待复核的动作结果",
    });
    engine.ensureSpace(SPACE);
    const agent = engine.agents.create({
      name: "放弃防重放助手",
      permission: "write",
      workdir: dir,
    });
    engine.registry.updateMeta(SPACE, { agentId: agent.id });
    const item = engine.workItems.create({
      space: SPACE,
      title: "拒绝旧放弃表单",
      nextActions: ["更新灰度环境配置"],
    });
    app = createWebApp({ engine });
    const first = engine.startWorkContinuation(item.id);
    await engine.approveTaskRun(first.run.id, "operator").completion;
    const actionId = first.run.workActionId!;
    const rejected = engine.rejectWorkAction(
      actionId,
      first.run.id,
      "local-admin",
      "需要修正后重试",
    );
    const staleToken = {
      runId: first.run.id,
      attempt: String(rejected.attempt),
    };
    const retried = engine.retryWorkAction(actionId, {
      runId: staleToken.runId,
      attempt: Number(staleToken.attempt),
    });

    const index = await (await app.request("/work")).text();
    expect(index).toContain(`data-work-item="${item.id}" data-work-state="awaiting_approval"`);
    expect(index).toContain(`href="/tasks/runs/${retried.run.id}"`);
    expect(index).not.toContain(first.run.id);
    const detail = await (await app.request(`/work/${item.id}`)).text();
    expect(detail).toContain('data-work-attention="awaiting_approval"');
    expect(detail).toContain(`href="/tasks/runs/${retried.run.id}"`);
    const previous = await (await app.request(`/tasks/runs/${first.run.id}`)).text();
    expect(previous).toContain("工作动作验收 · 已驳回");
    expect(previous).not.toContain(`action="/tasks/runs/${retried.run.id}/approve"`);

    const staleAbandon = await app.request(`/work/actions/${encodeURIComponent(actionId)}/abandon`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(staleToken).toString(),
    });

    expect(decodeURIComponent(staleAbandon.headers.get("location") ?? "")).toContain("放弃失败");
    expect(engine.workContinuations.get(actionId)).toEqual(expect.objectContaining({
      status: "awaiting_approval",
      attempt: 2,
      taskRunIds: [first.run.id, retried.run.id],
    }));
    expect(engine.getTaskRun(retried.run.id)?.status).toBe("awaiting_approval");
  });

  test("tasks: nav + create + edit + list rendering", async () => {
    const home = await (await app.request("/tasks")).text();
    expect(home).toContain("任务");
    expect(home).toContain('data-empty-state="tasks"');
    expect(home).toContain('href="/tasks?new=1"');
    expect(home).toContain("新建任务");
    expect(home).not.toContain('name="topic"');

    const initialCreatePage = await (await app.request("/tasks?new=1")).text();
    expect(initialCreatePage).toContain('name="timeoutMinutes" value="360"');
    expect(initialCreatePage).toContain('<option value="weekly"');
    expect(initialCreatePage).toContain('name="dayOfWeek"');
    expect(initialCreatePage).not.toContain('class="listcol"');

    const form = new URLSearchParams({
      name: "每日AI",
      space: SPACE,
      topic: "大模型进展",
      cadence: "daily",
      hour: "9",
      timeoutMinutes: "420",
    });
    form.append("enabled", "on");
    form.append("notify", "on");
    // distillOnRun checkbox omitted => unchecked => false
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);
    const created = engine.tasks.list().find((t) => t.name === "每日AI");
    expect(created?.space).toBe(SPACE);
    expect(created?.cadence).toBe("daily");
    expect(created?.hour).toBe(9);
    expect(created?.enabled).toBe(true);
    expect(created?.distillOnRun).toBe(false); // omitted checkbox
    expect(created?.timeoutMinutes).toBe(420);
    const index = await (await app.request("/tasks")).text();
    expect(index).toContain(`href="/tasks/${created!.id}"`);
    expect(index).toContain('href="/tasks?new=1"');
    expect(index).not.toContain('name="topic"');
    const createPage = await (await app.request("/tasks?new=1")).text();
    expect(createPage).toContain('name="topic"');
    expect(createPage).toContain("data-first-run");
    const hourlyPreview = await app.request("/tasks/first-run?cadence=hourly&hour=8&day=1");
    expect(await hourlyPreview.text()).toBe("下次调度检查时");
    const dailyPreview = await app.request("/tasks/first-run?cadence=daily&hour=20&day=1");
    expect(await dailyPreview.text()).toContain("20:00");
    expect((await app.request("/tasks/first-run?cadence=daily&hour=24&day=1")).status).toBe(400);

    const path = `/tasks/${encodeURIComponent(created!.id)}`;
    expect(res.headers.get("location")).toStartWith(`${path}?ok=`);
    const overview = await (await app.request(res.headers.get("location")!)).text();
    expect(overview).toContain("大模型进展");
    expect(overview).toContain("首次预计运行");
    expect(overview).toContain('name="expectedTaskPreview"');
    expect(overview).toContain(`href="${path}?edit=1"`);
    expect(overview).not.toContain('name="topic"');
    const editor = await (await app.request(`${path}?edit=1`)).text();
    expect(editor).toContain("大模型进展");
    expect(editor).not.toContain(`formaction="${path}/run"`);
    expect(editor).toContain("完成后立即提炼");
    expect(editor).toContain('name="timeoutMinutes"');
    expect(editor).toContain('value="420"');
  });

  test("tasks: create and render a weekly schedule", async () => {
    const form = new URLSearchParams({
      name: "每周AI",
      space: SPACE,
      topic: "总结本周 AI 进展",
      cadence: "weekly",
      dayOfWeek: "5",
      hour: "17",
      timeoutMinutes: "12",
    });
    form.append("enabled", "on");
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([302, 303]).toContain(res.status);

    const created = engine.tasks.list().find((task) => task.name === "每周AI");
    expect(created).toEqual(expect.objectContaining({
      cadence: "weekly",
      dayOfWeek: 5,
      hour: 17,
    }));

    const path = `/tasks/${encodeURIComponent(created!.id)}`;
    const overview = await (await app.request(path)).text();
    expect(overview).toContain("每周五 17:00");
    const editor = await (await app.request(`${path}?edit=1`)).text();
    expect(editor).toContain('<option value="5" selected>周五</option>');
  });

  test("tasks: invalid space keeps the draft, field error, and submitted checkbox states", async () => {
    const form = new URLSearchParams({ name: "草稿名称", space: "not-a-space", topic: "第一行\n<保留原文>", cadence: "weekly",
      dayOfWeek: "5", hour: "17", timeoutMinutes: "420", notify: "on" });
    const res = await app.request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(res.status).toBe(422);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="task-space" name="space" aria-invalid="true"');
    expect(html).toContain('name="name" value="草稿名称"');
    expect(html).toContain("第一行\n&lt;保留原文&gt;");
    expect(html).toContain('<option value="5" selected>');
    for (const key of ["enabled", "notify", "distillOnRun"]) {
      expect(html).toContain(`class="toggle-row task-switch-row" for="task-${key}"`);
      const toggle = html.match(new RegExp(`<input id="task-${key}"[^>]+>`, "u"))?.[0];
      expect(toggle).toContain(`aria-labelledby="task-${key}-label"`);
      expect(toggle?.includes("checked")).toBe(key === "notify");
    }
    expect(engine.tasks.list().length).toBe(0);
  });

  test("tasks: create rejects a well-formed space missing from the registry", async () => {
    const response = await app.request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "orphan-space-task",
        space: "team/oc_missing_registry",
        topic: "must not be scheduled",
      }).toString(),
    });

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("请选择有效空间");
    const tasksPage = await (await app.request("/tasks")).text();
    expect(tasksPage).not.toContain("orphan-space-task");
  });

  test("tasks: a rejected space change keeps the edited topic until the original space is selected", async () => {
    const other = "team/oc_another_editor";
    engine.ensureSpace(other);
    const task = engine.tasks.create({ space: SPACE, name: "版本回顾", topic: "原研究主题" })!;
    const run = engine.taskRuns.start({ task, trigger: "manual", distill: false });
    engine.taskRuns.begin(run.id);
    engine.taskRuns.succeed(run.id, { finishedAt: Date.now(), output: "已完成" });
    const topic = "核对本周验收情况\n" + "保留完整研究步骤。".repeat(120);
    const form = new URLSearchParams({ space: other, name: task.name, topic, enabled: "on" });
    const save = () => app.request(`/tasks/${task.id}`, { method: "POST", body: form });

    const refused = await save();
    expect(refused.status).toBe(409);
    const page = await refused.text();
    expect(page).toContain("已有运行历史的任务不能更换空间");
    expect(page).toContain('id="task-space" name="space" aria-invalid="true"');
    expect(page).toContain(`value="${other}" selected`);
    expect(page).toContain(topic);
    expect(engine.tasks.get(task.id)).toMatchObject({ space: SPACE, topic: task.topic });

    form.set("space", SPACE);
    expect((await save()).status).toBe(302);
    expect(engine.tasks.get(task.id)).toMatchObject({ space: SPACE, topic });
  });

  test("tasks: manual run redirects to a durable run detail and fires onTaskRun", async () => {
    // make the fake client return research text
    fake.onText(() => "研究结果：要点若干");
    mkdirSync(join(skillRoot, "review"), { recursive: true });
    writeFileSync(
      join(skillRoot, "review", "SKILL.md"),
      ["---", "name: review", "description: Review.", "---"].join("\n"),
      "utf8",
    );
    engine.skillCatalog.refresh();
    const agent = engine.agents.create({
      name: "Task Agent",
      provider: "claude",
      visibility: "Team",
      skills: [{
        kind: "source",
        sourceKey: "shared-agents:review",
        name: "review",
      }],
    });
    engine.updateSpaceMeta(SPACE, { agentId: agent.id });
    let ranId: string | undefined;
    const app2 = createWebApp({
      engine,
      detectProviders: async () => [],
      providerModels: async () => ({}),
      onTaskRun: (id) => { ranId = id; },
    });
    const task = engine.tasks.create({ name: "run-me", space: SPACE, topic: "x" })!;
    const res = await app2.request(`/tasks/${encodeURIComponent(task.id)}/run`, {
      method: "POST", body: new URLSearchParams({ topic: "未保存的研究主题" }),
    });
    expect([302, 303]).toContain(res.status);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^\/tasks\/runs\/run_/);
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.tasks.get(task.id)?.lastStatus).toBe("ok");
    expect(ranId).toBe(task.id);
    const run = engine.listTaskRuns(task.id)[0]!;
    expect(run.topic).toBe("x");
    expect(engine.tasks.get(task.id)?.topic).toBe("x");
    expect(location).toContain(run.id);
    const detail = await (await app2.request(location)).text();
    expect(detail).toContain("运行详情");
    expect(detail).toContain("研究结果：要点若干");
    expect(detail).toContain("Skill 解析");
    expect(detail).toContain("review");
    expect(detail).toContain("shared-agents:review");
    // captured into the space as a task raw entry
    expect(engine.registry.store(SPACE).index().listRaw({}).some((r) => r.source === "task")).toBe(true);
  });

  test("a second tab saving a new topic invalidates the first tab's preview and allows a fresh run", async () => {
    const task = engine.tasks.create({ name: "汇总进展", space: SPACE, topic: "主题 X", distillOnRun: false })!;
    const path = `/tasks/${task.id}`;
    const first = await (await app.request(path)).text();
    const preview = first.match(/name="expectedTaskPreview" value="([a-f0-9]{64})"/u)?.[1];
    expect(preview).toBeDefined();
    const saved = await app.request(path, {
      method: "POST", body: new URLSearchParams({ name: task.name, space: SPACE, topic: "主题 Y", notify: "on" }),
    });
    expect(saved.headers.get("location")).toStartWith(`${path}?ok=`);
    const calls = fake.calls.length;
    const stale = await app.request(`${path}/run`, {
      method: "POST", body: new URLSearchParams({ expectedTaskPreview: preview! }),
    });
    const staleLocation = stale.headers.get("location")!;
    expect(staleLocation).toStartWith(`${path}?ok=`);
    const refreshed = await (await app.request(staleLocation)).text();
    expect(refreshed).toContain("任务主题或空间已变化，请核对后再运行");
    expect(refreshed).toContain("主题 Y");
    expect(engine.listTaskRuns(task.id)).toHaveLength(0);
    expect(fake.calls).toHaveLength(calls);
    const currentPreview = refreshed.match(/name="expectedTaskPreview" value="([a-f0-9]{64})"/u)?.[1];
    expect(currentPreview).toBeDefined();
    const completed = Promise.withResolvers<void>();
    const runner = createWebApp({ engine, onTaskRun: () => completed.resolve() });
    fake.onText(() => "新主题的研究结果");
    const started = await runner.request(`${path}/run`, {
      method: "POST", body: new URLSearchParams({ expectedTaskPreview: currentPreview!, topic: "伪造主题" }),
    });
    expect(started.headers.get("location")).toStartWith("/tasks/runs/");
    await completed.promise;
    expect(engine.listTaskRuns(task.id)[0]?.topic).toBe("主题 Y");
  });

  test.each([false, true])("a changed destination during Skill preparation creates no Run (preparation failure %s)", async (failPreparation) => {
    const task = engine.tasks.create({ name: "准备中变更", topic: "已显示的主题", space: SPACE })!;
    const other = "team/oc_preparation_changed";
    engine.ensureSpace(other);
    const path = `/tasks/${task.id}`;
    const html = await (await app.request(path)).text();
    const preview = html.match(/name="expectedTaskPreview" value="([a-f0-9]{64})"/u)?.[1];
    expect(preview).toBeDefined();
    const prepare = engine.skillCatalog.withResolution.bind(engine.skillCatalog);
    engine.skillCatalog.withResolution = async (request, run) => {
      await Promise.resolve();
      engine.updateTask(task.id, { space: other });
      if (failPreparation) throw new Error("injected preparation failure");
      return prepare(request, run);
    };
    const calls = fake.calls.length;
    const response = await app.request(`${path}/run`, {
      method: "POST", body: new URLSearchParams({ expectedTaskPreview: preview! }),
    });
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toBe(
      `${path}?ok=任务主题或空间已变化，请核对后再运行`,
    );
    expect(engine.listTaskRuns(task.id)).toHaveLength(0);
    expect(fake.calls).toHaveLength(calls);
  });

  test("tasks: write execution shows its frozen approval request and runs once after approval", async () => {
    let providerCalls = 0;
    const isolatedDir = join(dir, "web-approval");
    const isolatedEngine = new KnowledgeEngine({
      dataDir: isolatedDir,
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_provider, input) => {
        providerCalls += 1;
        expect(input.prompt).toContain("dangerous original topic");
        expect(input.prompt).not.toContain("保留 <研究问题>");
        return "approved web output";
      },
    });
    isolatedEngine.ensureSpace(SPACE);
    const agent = isolatedEngine.agents.create({
      name: "Web Writer",
      instruction: "frozen admin instruction",
      provider: "claude",
      permission: "write",
      workdir: isolatedDir,
    });
    isolatedEngine.updateSpaceMeta(SPACE, { agentId: agent.id });
    const task = isolatedEngine.tasks.create({
      name: "approve-me",
      space: SPACE,
      topic: "dangerous original topic",
      distillOnRun: false,
    })!;
    const isolatedApp = createWebApp({ engine: isolatedEngine });

    const startResponse = await isolatedApp.request(
      `/tasks/${encodeURIComponent(task.id)}/run`,
      { method: "POST" },
    );
    const run = isolatedEngine.listTaskRuns(task.id)[0]!;
    expect(run.status).toBe("awaiting_approval");
    const statusUrl = `/tasks/runs/${encodeURIComponent(run.id)}/status`;
    const pendingStatus = await isolatedApp.request(statusUrl);
    expect(pendingStatus.headers.get("cache-control")).toBe("no-store");
    expect(await pendingStatus.json()).toEqual({ status: "awaiting_approval" });
    expect(providerCalls).toBe(0);
    const index = await (await isolatedApp.request("/tasks")).text();
    expect(index).toContain(`href="/tasks/runs/${run.id}"`);
    expect(index).toContain("待审批");
    expect(decodeURIComponent(startResponse.headers.get("location") ?? ""))
      .toContain("已提交审批");
    const otherSpace: SpaceId = "team/oc_web_approval_other";
    isolatedEngine.ensureSpace(otherSpace);
    const moveResponse = await isolatedApp.request(
      `/tasks/${encodeURIComponent(task.id)}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: task.name,
          space: otherSpace,
          topic: "保留 <研究问题>\n以及待核实的长段落",
          cadence: task.cadence,
          hour: String(task.hour),
          timeoutMinutes: String(task.timeoutMinutes),
        }).toString(),
      },
    );
    expect(moveResponse.status).toBe(409);
    const draft = await moveResponse.text();
    expect(draft).toContain("已有运行历史");
    expect(draft).toContain("保留 &lt;研究问题&gt;\n以及待核实的长段落");
    expect(draft).toContain(`<option value="${otherSpace}" selected>`);
    expect(draft).toContain('id="task-space" name="space" aria-invalid="true"');
    expect(isolatedEngine.tasks.get(task.id)?.space).toBe(SPACE);
    expect(isolatedEngine.tasks.get(task.id)?.topic).toBe("dangerous original topic");
    const corrected = await isolatedApp.request(`/tasks/${task.id}`, { method: "POST", body: new URLSearchParams({
      space: SPACE, name: task.name, topic: "保留 <研究问题>\n以及待核实的长段落", notify: "on",
    }) });
    expect(corrected.status).toBe(302);
    expect(isolatedEngine.tasks.get(task.id)?.topic).toBe("保留 <研究问题>\n以及待核实的长段落");

    const detail = await (
      await isolatedApp.request(`/tasks/runs/${encodeURIComponent(run.id)}`)
    ).text();
    expect(detail).toContain("待审批");
    expect(detail).toContain("高权限执行审批");
    expect(detail).toContain("write");
    expect(detail).toContain(realpathSync(isolatedDir));
    expect(detail).toContain("冻结任务主题");
    expect(detail).toContain("dangerous original topic");
    expect(detail).toContain("frozen admin instruction");
    expect(detail).toContain("审批截止");
    expect(detail).toContain(`/tasks/runs/${encodeURIComponent(run.id)}/approve`);
    expect(detail).toContain(`/tasks/runs/${encodeURIComponent(run.id)}/reject`);

    const approved = await isolatedApp.request(
      `/tasks/runs/${encodeURIComponent(run.id)}/approve`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(approved.status);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (isolatedEngine.getTaskRun(run.id)?.status === "succeeded") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(providerCalls).toBe(1);
    expect(await (await isolatedApp.request(statusUrl)).json()).toEqual({
      status: "succeeded", notification: { status: "pending", attempts: 0 },
    });
    expect(isolatedEngine.getTaskRun(run.id)).toEqual(expect.objectContaining({
      status: "succeeded",
      approval: expect.objectContaining({
        status: "approved",
        decidedBy: "local-admin",
      }),
    }));

    await isolatedApp.request(
      `/tasks/runs/${encodeURIComponent(run.id)}/approve`,
      { method: "POST" },
    );
    expect(providerCalls).toBe(1);
    isolatedEngine.close();
  });

  test("tasks: expired approval is explicit and no longer actionable", async () => {
    engine.ensureSpace(SPACE);
    const task = engine.tasks.create({
      name: "expired web approval",
      space: SPACE,
      topic: "show the closed approval window",
      distillOnRun: false,
    })!;
    const run = engine.taskRuns.start({
      task,
      trigger: "manual",
      distill: false,
      startedAt: 100,
      approvalRequired: true,
      executionPlan: {
        version: 1,
        instruction: "Expired request.",
        provider: "codex",
        execution: { permission: "write", workdir: dir, skills: [] },
      },
    });
    engine.expireTaskRunApprovals(run.approval!.expiresAt!);

    const body = await (
      await app.request(`/tasks/runs/${encodeURIComponent(run.id)}`)
    ).text();
    expect(body).toContain("审批已过期");
    expect(body).toContain("审批截止");
    expect(body).not.toContain(`/tasks/runs/${encodeURIComponent(run.id)}/approve`);
    expect(body).not.toContain(`/tasks/runs/${encodeURIComponent(run.id)}/reject`);
  });

  test("tasks: failed run is visible in history and can be retried", async () => {
    let attempts = 0;
    fake.onText(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary task failure");
      return "重试成功后的完整输出";
    });
    const task = engine.tasks.create({
      name: "retry-me",
      space: SPACE,
      topic: "x",
      distillOnRun: false,
    })!;

    const failedResponse = await app.request(`/tasks/${encodeURIComponent(task.id)}/run`, { method: "POST" });
    const failedLocation = failedResponse.headers.get("location")!;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const taskPage = await (await app.request(`/tasks/${encodeURIComponent(task.id)}`)).text();
    const failedRun = engine.listTaskRuns(task.id)[0]!;
    expect(taskPage).toContain("运行历史");
    expect(taskPage).toContain(failedRun.id);

    const failedPage = await (await app.request(failedLocation)).text();
    expect(failedPage).toContain("temporary task failure");
    expect(failedPage).toContain("重新运行");

    const retryResponse = await app.request(`/tasks/runs/${encodeURIComponent(failedRun.id)}/retry`, { method: "POST" });
    const retryLocation = retryResponse.headers.get("location")!;
    expect(retryLocation).toMatch(/^\/tasks\/runs\/run_/);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const runs = engine.listTaskRuns(task.id);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual(expect.objectContaining({
      status: "succeeded",
      trigger: "retry",
      retryOf: failedRun.id,
    }));
    const retryPage = await (await app.request(retryLocation)).text();
    expect(retryPage).toContain("重试成功后的完整输出");
    expect(retryPage).toContain(failedRun.id);
  });

  test("tasks: automatic retry state is visible and can be cancelled", async () => {
    const isolatedEngine = new KnowledgeEngine({
      dataDir: join(dir, "automatic-retry-view"),
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => {
        throw new Error("provider overloaded (503)");
      },
    });
    isolatedEngine.ensureSpace(SPACE);
    const task = isolatedEngine.tasks.create({
      name: "visible automatic retry",
      space: SPACE,
      topic: "show the retry state",
      distillOnRun: false,
    })!;
    const report = await isolatedEngine.runTask(task.id, { trigger: "scheduled" });
    const run = isolatedEngine.getTaskRun(report.runId)!;
    const isolatedApp = createWebApp({ engine: isolatedEngine });

    const body = await (
      await isolatedApp.request(`/tasks/runs/${encodeURIComponent(run.id)}`)
    ).text();
    expect(body).toContain("等待自动重试");
    expect(body).toContain("Provider · overloaded");
    expect(body).toContain("取消自动重试");
    expect(body).toContain(`/tasks/runs/${encodeURIComponent(run.id)}/cancel`);

    const cancelled = await isolatedApp.request(
      `/tasks/runs/${encodeURIComponent(run.id)}/cancel`,
      { method: "POST" },
    );
    expect([302, 303]).toContain(cancelled.status);
    expect(decodeURIComponent(cancelled.headers.get("location") ?? ""))
      .toContain("已取消自动重试");
    expect(isolatedEngine.getTaskRun(run.id)?.retry?.status).toBe("exhausted");
    isolatedEngine.close();
  });

  test("tasks: a duplicate manual run redirects to the active run", async () => {
    const providerStarted = Promise.withResolvers<void>();
    let finish: ((value: string) => void) | undefined;
    const isolatedEngine = new KnowledgeEngine({
      dataDir: join(dir, "duplicate-run"),
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async () => new Promise<string>((resolve) => {
        finish = resolve;
        providerStarted.resolve();
      }),
    });
    isolatedEngine.ensureSpace(SPACE);
    const task = isolatedEngine.tasks.create({
      name: "single-flight",
      space: SPACE,
      topic: "x",
      distillOnRun: false,
    })!;
    const active = isolatedEngine.startTaskRun(task.id);
    const isolatedApp = createWebApp({ engine: isolatedEngine });

    const response = await isolatedApp.request(`/tasks/${encodeURIComponent(task.id)}/run`, { method: "POST" });

    expect(response.headers.get("location")).toContain(`/tasks/runs/${active.run.id}`);
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("任务正在运行");
    expect(isolatedEngine.listTaskRuns(task.id)).toHaveLength(1);
    await providerStarted.promise;
    finish!("完成");
    await active.completion;
    isolatedEngine.close();
  });

  test("tasks: a running task can be cancelled from its detail page", async () => {
    const isolatedEngine = new KnowledgeEngine({
      dataDir: join(dir, "cancel-run"),
      skillCatalog: new SkillCatalog({ roots: [] }),
      runProvider: async (_provider, _input, _timeoutMs, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    isolatedEngine.ensureSpace(SPACE);
    const task = isolatedEngine.tasks.create({
      name: "cancel-me",
      space: SPACE,
      topic: "x",
      distillOnRun: false,
    })!;
    const started = isolatedEngine.startTaskRun(task.id);
    const isolatedApp = createWebApp({ engine: isolatedEngine });

    const runningPage = await (
      await isolatedApp.request(`/tasks/runs/${encodeURIComponent(started.run.id)}`)
    ).text();
    expect(runningPage).toContain("取消运行");

    const response = await isolatedApp.request(
      `/tasks/runs/${encodeURIComponent(started.run.id)}/cancel`,
      { method: "POST" },
    );
    expect(response.headers.get("location")).toContain(`/tasks/runs/${started.run.id}`);
    expect((await started.completion).status).toBe("cancelled");

    const cancelledPage = await (
      await isolatedApp.request(`/tasks/runs/${encodeURIComponent(started.run.id)}`)
    ).text();
    expect(cancelledPage).toContain("已取消");
    expect(cancelledPage).not.toContain("取消运行");
    isolatedEngine.close();
  });

  test("tasks: a failed Feishu notification is visible and manually retryable", async () => {
    fake.onText(() => "等待通知的任务结果");
    let attempts = 0;
    const failingApp = createWebApp({
      engine,
      onTaskRun: async () => {
        attempts += 1;
        throw new Error("Feishu delivery failed");
      },
    });
    const task = engine.tasks.create({
      name: "notify-me",
      space: SPACE,
      topic: "x",
      notify: true,
      distillOnRun: false,
    })!;

    await failingApp.request(`/tasks/${encodeURIComponent(task.id)}/run`, { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const run = engine.listTaskRuns(task.id)[0]!;
    expect(run.notification).toEqual(expect.objectContaining({
      status: "failed",
      attempts: 1,
      error: "Error: Feishu delivery failed",
    }));
    const runPath = `/tasks/runs/${encodeURIComponent(run.id)}`;
    const failedDetail = await failingApp.request(runPath);
    expect(failedDetail.headers.get("cache-control")).toBe("no-store");
    const failedPage = await failedDetail.text();
    expect(failedPage).toContain("通知失败");
    expect(failedPage).toContain("重试通知");
    expect(await (await failingApp.request(runPath + "/status")).json()).toMatchObject({
      status: "succeeded", notification: { status: "failed", attempts: 1 },
    });

    const retryApp = createWebApp({
      engine,
      onTaskRun: async () => {
        attempts += 1;
      },
    });
    const retryResponse = await retryApp.request(
      `/tasks/runs/${encodeURIComponent(run.id)}/notification/retry`,
      { method: "POST" },
    );

    expect(retryResponse.headers.get("location")).toContain(`/tasks/runs/${run.id}`);
    expect(attempts).toBe(2);
    expect(engine.getTaskRun(run.id)?.notification).toEqual(expect.objectContaining({
      status: "sent",
      attempts: 2,
    }));
    expect(await (await retryApp.request(runPath + "/status")).json()).toMatchObject({
      status: "succeeded", notification: { status: "sent", attempts: 2 },
    });
  });

  test("tasks: delete removes it", async () => {
    fake.onText(() => "删除前运行");
    const task = engine.tasks.create({ name: "del", space: SPACE, topic: "x" })!;
    await engine.runTask(task.id, { distill: false });
    expect(engine.listTaskRuns(task.id)).toHaveLength(1);
    const res = await app.request(`/tasks/${encodeURIComponent(task.id)}/delete`, { method: "POST" });
    expect([302, 303]).toContain(res.status);
    expect(engine.tasks.has(task.id)).toBe(false);
    expect(engine.listTaskRuns(task.id)).toEqual([]);
  });

  test("learning: nav, list, detail, and administrative controls reflect durable state", async () => {
    const empty = await (await app.request("/learning")).text();
    expect(empty).toContain("发送 /learn topic &lt;主题&gt;");
    const plan = engine.learning.create({
      name: "读《原则》",
      space: SPACE,
      creatorId: "ou_reader",
      chatId: "oc_web",
      sourceTitle: "principles.md",
      sourceContent: "# 第一章\n\n书籍正文",
      sourceRawIds: ["raw_book"],
      sourceMessageId: "om_book",
      hour: 8,
      dailyCharacters: 800,
    }, 1);
    const session = engine.learning.prepareSession(plan.id, {
      startOffset: 0,
      endOffset: plan.sourceLength,
      sectionTitle: "第一章",
      excerpt: "# 第一章\n\n书籍正文",
      guide: [
        "## 今日目标",
        "理解这节课的 **核心原则**。",
        "",
        "- 原则一",
        "- 原则二",
        "",
        "## 思考题",
        "<script>alert('lesson')</script>",
        "[危险链接](javascript:alert(1))",
      ].join("\n"),
      preparedAt: 2,
    })!;
    engine.learning.markDelivered(session.id, 3);

    const list = await (await app.request("/learning")).text();
    expect(list).toContain("学习计划");
    expect(list).toContain("读《原则》");
    expect(list).toContain("principles.md");
    expect(list).toContain("0%");
    expect(list).toContain('href="/learning"');

    const detail = await (await app.request(`/learning/${encodeURIComponent(plan.id)}`)).text();
    expect(detail).toContain("principles.md");
    expect(detail).toContain("ou_reader");
    expect(detail).toContain("oc_web");
    expect(detail).toContain("等待回答");
    expect(detail).toContain('class="lesson-sheet"');
    expect(detail).toContain("<h2>今日目标</h2>");
    expect(detail).toContain("<strong>核心原则</strong>");
    expect(detail).toContain("<li>原则一</li>");
    expect(detail).toContain("&lt;script&gt;alert(&#39;lesson&#39;)&lt;/script&gt;");
    expect(detail).not.toContain("<script>alert('lesson')</script>");
    expect(detail).not.toContain('href="javascript:');
    expect(detail).toContain('name="dailyCharacters"');
    expect(detail).not.toContain('name="actorId"');

    const updated = await app.request(`/learning/${encodeURIComponent(plan.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ hour: "10", dailyCharacters: "1200" }).toString(),
    });
    expect([302, 303]).toContain(updated.status);
    expect(engine.learning.get(plan.id)).toEqual(expect.objectContaining({
      hour: 10,
      dailyCharacters: 1200,
    }));

    const malformed = await app.request(`/learning/${encodeURIComponent(plan.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ hour: "not-a-number", dailyCharacters: "1200" }).toString(),
    });
    expect(malformed.headers.get("location")).toContain("%E4%BF%9D%E5%AD%98%E5%A4%B1%E8%B4%A5");
    expect(engine.learning.get(plan.id)?.hour).toBe(10);

    const path = `/learning/${encodeURIComponent(plan.id)}`;
    const post = (action: string) => app.request(`${path}/${action}`, { method: "POST" });
    const formFields: string[] = [];
    await new HTMLRewriter()
      .on(`form[action="${path}"] input[required]`, {
        element: el => { formFields.push(el.getAttribute("name")!); },
      })
      .on(`form[action="${path}/pause"] button`, { element: () => { formFields.push("pause"); } })
      .transform(new Response(detail)).text();
    expect(formFields).toEqual(["hour", "dailyCharacters", "pause"]);
    const paused = await post("pause");
    expect(decodeURIComponent(paused.headers.get("location")!)).toBe(`${path}?ok=已暂停`);
    expect(engine.learning.get(plan.id)?.status).toBe("paused");
    const resumed = await post("resume");
    expect(decodeURIComponent(resumed.headers.get("location")!)).toBe(`${path}?ok=已恢复`);
    expect(engine.learning.get(plan.id)?.status).toBe("active");
    // The last lesson finishes after the browser rendered its pause control.
    engine.learning.skipCurrent(plan.id, plan.creatorId);
    expect(engine.learning.get(plan.id)?.status).toBe("completed");
    for (const action of ["pause", "resume"]) {
      const stale = await post(action);
      expect(stale.status).toBe(302);
      const current = await (await app.request(stale.headers.get("location")!)).text();
      expect(current).toContain("计划当前状态为「已完成」");
      expect(current).not.toMatch(/>(已暂停|已恢复)<\/div>/u);
      expect(engine.learning.get(plan.id)?.status).toBe("completed");
    }
    const removed = await app.request(`/learning/${encodeURIComponent(plan.id)}/delete`, {
      method: "POST",
    });
    expect([302, 303]).toContain(removed.status);
    expect(engine.learning.has(plan.id)).toBe(false);
  });

  test("learning: topic detail shows its route, materials, and adaptive focus", async () => {
    const plan = engine.learning.createTopic({
      name: "Rust 异步",
      topic: "Rust 异步编程",
      space: SPACE,
      creatorId: "ou_reader",
      chatId: "oc_web",
      assessmentQuestions: [
        "做过哪些异步项目？",
        "如何解释 Future？",
        "每天能投入多久？",
      ],
      route: [
        { title: "Future", objective: "理解 Future" },
        { title: "运行时", objective: "理解运行时" },
      ],
    }, 1);
    const assessingBody = await (await app.request(
      `/learning/${encodeURIComponent(plan.id)}`,
    )).text();
    expect(assessingBody).toContain("先画出你的知识地形");
    expect(assessingBody).toContain("做过哪些异步项目？");
    const assessed = engine.learning.completeAssessment(plan.id, "ou_reader", {
      answers: "写过简单 async/await；知道 Future 需要 poll；每天 40 分钟。",
      profile: {
        level: "intermediate",
        levelRationale: "能解释 Future 的推进机制，但缺少运行时诊断经验",
        goals: ["独立排查异步程序问题"],
        strengths: ["Future 心智模型"],
        gaps: ["Waker", "运行时诊断"],
        preferences: ["代码实验"],
        pace: "intensive",
        dailyMinutes: 40,
        evidence: ["明确说明 Future 需要 poll"],
      },
      route: [
        { title: "Waker", objective: "理解任务唤醒机制" },
        { title: "运行时", objective: "理解运行时调度" },
      ],
      adjustment: "跳过 Future 入门，直接补齐 Waker。",
    }, 2)!;
    engine.learning.addMaterial(plan.id, "ou_reader", {
      title: "async-book.md",
      content: "Future 只有在 poll 时推进。",
      rawIds: ["raw_async"],
      messageId: "om_async",
    }, 3);
    const session = engine.learning.prepareSession(plan.id, {
      startOffset: 0,
      endOffset: 1,
      routeStepId: assessed.route[0]!.id,
      sectionTitle: "Waker",
      excerpt: "[材料1：async-book.md]",
      guide: "## 思考题\nWaker 如何触发重新调度？",
      preparedAt: 4,
    })!;
    engine.learning.markDelivered(session.id, 5);
    engine.learning.completeSession(session.id, {
      learnerReply: "Waker 会通知 executor 任务可以再次 poll",
      feedback: "## 回应点评\n你已理解 **唤醒通知**，还需要补强实际 poll。",
      mastery: "review",
      nextFocus: "区分唤醒通知和实际 poll",
      adjustNextLesson: true,
      nextLessonRequest: "下一课请区分唤醒通知和实际 poll",
      completedAt: 6,
    });
    engine.learning.replaceOnlineResources(plan.id, 2, {
      query: "Rust Waker official documentation",
      resources: [{
        title: "Async Book: Wakeups",
        url: "https://rust-lang.github.io/async-book/02_execution/03_wakeups.html",
        publisher: "Rust Project",
        summary: "解释任务唤醒机制。",
        relevance: "补足 Waker 与 executor 协作知识。",
        kind: "documentation",
      }],
    }, 7);

    const body = await (await app.request(`/learning/${encodeURIComponent(plan.id)}`)).text();
    expect(body).toContain("learning-map");
    expect(body).toContain("学习者画像");
    expect(body).toContain("当前判断");
    expect(body).toContain("知识优势");
    expect(body).toContain("待补齐");
    expect(body).toContain("学习使命与成功标准");
    expect(body).toContain("已验证学习记录");
    expect(body).toContain("<h2>回应点评</h2>");
    expect(body).toContain("<strong>唤醒通知</strong>");
    expect(body).not.toContain("## 回应点评");
    expect(body).toContain("需复习");
    expect(body).toContain("路线已迭代");
    expect(body).toContain("主题学习");
    expect(body).toContain("Rust 异步编程");
    expect(body).toContain("async-book.md");
    expect(body).toContain("Waker");
    expect(body).toContain("理解运行时");
    expect(body).toContain("下一课重点：区分唤醒通知和实际 poll");
    expect(body).toContain("联网推荐资料");
    expect(body).toContain("Async Book: Wakeups");
    expect(body).toContain("https://rust-lang.github.io/async-book/02_execution/03_wakeups.html");
    expect(body).toContain('rel="noreferrer noopener"');

    const updated = await app.request(`/learning/${encodeURIComponent(plan.id)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ hour: "11" }).toString(),
    });
    expect([302, 303]).toContain(updated.status);
    expect(engine.learning.get(plan.id)?.hour).toBe(11);
  });

  test("reminders: list and administrative controls reflect durable reminder state", async () => {
    const reminder = engine.reminders.create({
      title: "去茶饼斋",
      space: SPACE,
      chatId: "oc_web",
      creatorId: "ou_me",
      triggerAt: Date.now() + 3600_000,
    })!;

    const page = await (await app.request("/reminders")).text();
    expect(page).toContain("提醒");
    expect(page).toContain("去茶饼斋");
    expect(page).toContain("标记完成");
    expect(page).toContain("取消提醒");

    const response = await app.request(`/reminders/${encodeURIComponent(reminder.id)}/complete`, {
      method: "POST",
    });
    expect([302, 303]).toContain(response.status);
    expect(engine.reminders.get(reminder.id)?.status).toBe("completed");
    const staleCancel = await app.request(`/reminders/${reminder.id}/cancel`, { method: "POST" });
    expect(decodeURIComponent(staleCancel.headers.get("location")!)).toContain("这条提醒已经完成");
    expect(engine.reminders.get(reminder.id)?.cancelledAt).toBeUndefined();
    expect((await app.request("/reminders/unknown/complete", { method: "POST" })).status).toBe(404);
  });

  test("reminders: both administrative actions report a failed save and allow a fresh attempt", async () => {
    const reminder = engine.reminders.create({ title: "跟进排期", space: SPACE, chatId: "oc_web", creatorId: "ou_me", triggerAt: Date.now() })!;
    // Fail the store's persistence step after it builds the detached candidate.
    Object.defineProperty(engine.reminders, "persist", { configurable: true, value: () => { throw new Error("private disk path"); } });
    try {
      for (const action of ["complete", "cancel"]) {
        const result = await app.request(`/reminders/${reminder.id}/${action}`, { method: "POST" });
        const location = result.headers.get("location")!;
        expect(location).toBe("/reminders?error=save");
        const page = await (await app.request(location)).text();
        expect(page).toContain('role="alert">提醒保存失败');
        expect(page).not.toContain("private disk path");
        expect(page).toContain(`action="/reminders/${reminder.id}/${action}"`);
        expect(engine.reminders.get(reminder.id)?.status).toBe("scheduled");
      }
    } finally {
      Reflect.deleteProperty(engine.reminders, "persist");
    }
    const cancelled = await app.request(`/reminders/${reminder.id}/cancel`, { method: "POST" });
    expect(decodeURIComponent(cancelled.headers.get("location")!)).toContain("已取消");
    const staleComplete = await app.request(`/reminders/${reminder.id}/complete`, { method: "POST" });
    expect(decodeURIComponent(staleComplete.headers.get("location")!)).toContain("这条提醒已经取消");
    expect(engine.reminders.get(reminder.id)?.completedAt).toBeUndefined();
  });

  test("reminders: repeated notifications stay upcoming until confirmation and history survives a restart", async () => {
    const time = Date.UTC(2025, 10, 10, 2);
    const hour = 3_600_000;
    const scope = { space: SPACE, chatId: "oc_web", creatorId: "ou_me" };
    const repeat = engine.reminders.create({ ...scope, title: "重复确认一次", triggerAt: time, repeatEveryMs: 2 * hour, untilConfirmed: true }, time)!;
    const next = engine.reminders.create({ ...scope, title: "另一条待办", triggerAt: time + hour }, time)!;
    const once = engine.reminders.create({ ...scope, title: "已送达的一次性提醒", triggerAt: time - 2 * hour }, time)!;
    await expect(engine.deliverReminder(repeat.id, time, () => { throw new Error("simulated send failure"); })).rejects.toThrow();
    expect(engine.reminders.get(repeat.id)?.nextTriggerAt).toBe(time);
    await engine.deliverReminder(repeat.id, time, () => {});
    await engine.deliverReminder(once.id, time - hour, () => {});
    engine.reminders.restore([{ ...once, id: "legacy_missing_time", title: "旧版已取消提醒", status: "cancelled" }]);
    const row = (page: string, id: string) => {
      const start = page.indexOf(`data-reminder-id="${id}"`);
      expect(start).toBeGreaterThanOrEqual(0);
      return page.slice(page.lastIndexOf("<li", start), page.indexOf("</li>", start));
    };
    const before = await app.request("/reminders");
    expect(before.headers.get("cache-control")).toBe("no-store");
    const pending = await before.text();
    expect(pending.indexOf(next.title)).toBeLessThan(pending.indexOf(repeat.title));
    expect(row(pending, repeat.id)).toContain(`datetime="${new Date(time + 2 * hour).toISOString()}"`);
    expect(row(pending, repeat.id)).toContain(`action="/reminders/${repeat.id}/complete"`);
    const confirmed = await app.request(`/reminders/${repeat.id}/complete`, { method: "POST" });
    const completedAt = engine.reminders.get(repeat.id)!.completedAt!;
    engine.close();
    engine = new KnowledgeEngine({ dataDir: dir, llm: fake, skillCatalog: new SkillCatalog({ roots: [] }) });
    app = createWebApp({ engine });
    const refreshed = await (await app.request(confirmed.headers.get("location")!)).text();
    const historyStart = refreshed.indexOf('id="reminders-history"');
    expect(refreshed.indexOf(next.title)).toBeLessThan(historyStart);
    expect(refreshed.indexOf(repeat.title)).toBeGreaterThan(historyStart);
    expect(row(refreshed, repeat.id)).toContain(`datetime="${new Date(completedAt).toISOString()}"`);
    expect(row(refreshed, repeat.id)).not.toContain("<form");
    expect(row(refreshed, once.id)).toContain(`datetime="${new Date(time - hour).toISOString()}"`);
    expect(row(refreshed, "legacy_missing_time")).toContain('data-reminder-time="cancelled">未记录');
  });

  test("settings escapes embedded model JSON, avoids duplicate data-directory labels, and refreshes modelCache on recheck", async () => {
    let modelCalls = 0;
    const customApp = createWebApp({
      engine,
      detectProviders: async () => [{
        id: "codex",
        name: "Codex",
        bin: "codex",
        available: true,
        detail: "codex 1.0",
      }],
      providerModels: async () => {
        modelCalls += 1;
        return { codex: modelCalls === 1 ? ["</script><img src=x>", "gpt-6-sol"] : ["gpt-6-astra"] };
      },
    });

    const first = await (await customApp.request("/settings")).text();
    expect(first).not.toContain('</script><img src=x>');
    expect(first).toContain('\\u003c/script>\\u003cimg src=x>');
    expect(first.match(/for="data-directory"/gu)).toHaveLength(1);
    expect(modelCalls).toBe(1);

    await customApp.request("/setup/providers/refresh", { method: "POST" });
    const second = await (await customApp.request("/settings")).text();
    expect(modelCalls).toBe(2);
    expect(second).toContain("gpt-6-astra");
  });

  test("cancelling Codex login clears a previous codexLoginError", async () => {
    let shouldFail = true;
    const customApp = createWebApp({
      engine,
      codexSetup: {
        isInstalled: () => true,
        deviceLoginStatus: () => ({ state: "idle", message: "未登录" }),
        startDeviceLogin: async () => {
          if (shouldFail) throw new Error("login start failed");
          return { state: "waiting_for_user", message: "等待登录" };
        },
        cancelDeviceLogin: () => ({ state: "cancelled", message: "已取消" }),
      },
    });

    await customApp.request("/setup/ai/codex/login", { method: "POST" });
    await Bun.sleep(10);
    const failed = await (await customApp.request("/setup/ai/codex/session")).json() as { state: string };
    expect(failed.state).toBe("failed");

    shouldFail = false;
    await customApp.request("/setup/ai/codex/cancel", { method: "POST" });
    const cleared = await (await customApp.request("/setup/ai/codex/session")).json() as { state: string };
    expect(cleared.state).toBe("idle");
  });

  test("local-only setup skip, GET space search, dream flash feedback, ask markdown, and settings MCP snippet work cleanly", async () => {
    const customApp = createWebApp({
      engine,
      detectProviders: async () => [
        { id: "codex", name: "Codex", bin: "codex", available: true, detail: "0.169.1" },
      ],
      providerModels: async () => ({ codex: ["gpt-6.2-sol"] }),
      larkSetup: {
        status: async () => ({ state: "unconfigured", verified: false, message: "未配置" }),
        configure: async () => ({ state: "unconfigured", verified: false, message: "未配置" }),
      },
    });
    saveSettings({ defaultProvider: "codex", onboardingCompletedAt: undefined });

    const setupPage = await (await customApp.request("/setup")).text();
    expect(setupPage).toContain('action="/setup/feishu/skip"');
    const skipped = await customApp.request("/setup/feishu/skip", { method: "POST" });
    expect([302, 303]).toContain(skipped.status);
    expect(skipped.headers.get("location")).toStartWith("/?ok=");
    expect(readSettings(dir).onboardingCompletedAt).toEqual(expect.any(Number));

    const getSearch = await customApp.request(
      `/spaces/${encodeURIComponent(SPACE)}/search?q=${encodeURIComponent("后端")}`,
    );
    expect(getSearch.status).toBe(200);
    expect(await getSearch.text()).toContain("后端服务");

    fake.queueJSON({ relevant: true, slugs: ["entities/alice"] });
    fake.queueJSON({
      answer: "结论：**Alice** 负责后端。\n\n- 熟悉发布流程\n- 维护核心服务",
      grounded: true,
      usedSlugs: ["entities/alice"],
      gaps: [],
    });
    const askRes = await customApp.request(
      `/spaces/${encodeURIComponent(SPACE)}/ask?q=${encodeURIComponent("后端谁负责")}`,
    );
    expect(askRes.status).toBe(200);
    const askHtml = await askRes.text();
    expect(askHtml).toContain("<strong>Alice</strong>");
    expect(askHtml).toContain("<li>熟悉发布流程</li>");

    fake.queueJSON({ operations: [], skippedRawIds: [] });
    const dream = await customApp.request(`/spaces/${encodeURIComponent(SPACE)}/dream`, { method: "POST" });
    expect([302, 303]).toContain(dream.status);
    expect(dream.headers.get("location")).toContain("ok=");

    const settingsHtml = await (await customApp.request("/settings")).text();
    expect(settingsHtml).toContain("homeagent-knowledge");
    expect(settingsHtml).toContain("homeagent mcp config");

    const createAgentHtml = await (await customApp.request("/agents/new")).text();
    expect(createAgentHtml).toContain('name="returnTo" value="/agents/new"');
  });

  test("shared stylesheet, design tokens, and P0 layout/readability regressions stay fixed", async () => {
    const logsHtml = await (await app.request("/logs")).text();
    expect(logsHtml).toContain(`<link rel="stylesheet" href="${ADMIN_CSS_HREF}" />`);
    expect(logsHtml).not.toContain(":root {");

    const versionedCss = await app.request(ADMIN_CSS_HREF);
    expect(versionedCss.status).toBe(200);
    expect(versionedCss.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(versionedCss.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(versionedCss.headers.get("x-content-type-options")).toBe("nosniff");
    const css = await versionedCss.text();

    const unversionedCss = await app.request("/assets/admin.css");
    expect(unversionedCss.status).toBe(200);
    expect(unversionedCss.headers.get("cache-control")).toBe("no-cache");

    // P1 design tokens: terracotta accent + light sidebar
    expect(css).toContain("--accent:#A94E36;");
    expect(css).toContain("--sidebar:#ECEBE7;");
    expect(css).toContain("[hidden] { display:none !important; }");
    // B1: sticky viewport-height scrollable sidebar without pinning body height to 100%
    expect(css).not.toContain("html, body { height: 100%; }");
    expect(css).toMatch(/nav\.rail\s*\{[^}]*position:sticky;[^}]*overflow-y:auto;/s);
    // B2: inline form buttons in .actions do not wrap while text inputs flex cleanly
    expect(css).toContain(".actions > button, .actions > .btn { flex:0 0 auto; white-space:nowrap; }");
    // B3: generic text-like inputs styled even if type is omitted
    expect(css).toContain("input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden])");
    // B4: fieldset legends render cleanly inside settings cards
    expect(css).toMatch(/\.settings-section legend\s*\{[^}]*float:left;\s*width:100%;/);
    // B6: .contentbox sets foreground color so <pre class="contentbox"> remains readable
    expect(css).toMatch(/\.contentbox\s*\{[^}]*color:var\(--ink\);/);

    const settingsHtml = await (await app.request("/settings")).text();
    expect(settingsHtml).toContain('<input id="dream-planning-model" type="text" name="dreamPlanningModel"');
    expect(settingsHtml).toContain('<input id="dream-extraction-model" type="text" name="dreamExtractionModel"');
    expect(settingsHtml).toContain('<input id="dream-merge-model" type="text" name="dreamMergeModel"');
    expect(settingsHtml).toContain('<pre class="contentbox mt-2" id="mcp-client-config"');
  });
});
