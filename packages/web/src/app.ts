/**
 * The management web backend. A Hono app over the same KnowledgeEngine the
 * orchestrator uses. Structured like mew: Spaces/Knowledge, Agents,
 * Integrations, Logs, Settings. Unlike the previous read-only viewer this app
 * mutates state — it creates/edits Agents, binds per-group settings, and edits
 * global settings — via POST forms. It shares one engine instance in production
 * so edits are seen immediately by the orchestrator and scheduler.
 *
 * Authentication is optional for loopback-only use and mandatory at the
 * production entrypoint for non-local binding. All dynamic values render
 * through hono/html (auto-escaped); redirects use the PRG pattern with a ?ok=
 * flash so a refresh doesn't re-POST.
 */
import { Hono, type Context } from "hono";
import { html } from "hono/html";
import { streamSSE } from "hono/streaming";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  existsSync,
  statSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  config,
  logger,
  saveSettings,
  DREAM_MODEL_KEYS,
  normalizeDreamModel,
  MAX_CHAT_TIMEOUT_MINUTES,
  MIN_CHAT_TIMEOUT_MINUTES,
  isSpaceId,
  isLoopbackHost,
  type LarkBotIdentity,
  type LarkProvisioningSession,
  type LarkSetupStatus,
  type SpaceId,
  type AskResult,
  type PersistedSettings,
  type SystemHealthSnapshot,
} from "@homeagent/shared";
import {
  detectProviders,
  providerSupportsOrdinaryCompletion,
  providerModels,
  type CodexLoginSession,
  type CodexWindowsSandboxSetupSession,
  type DetectedProvider,
  type ProviderDetectionOptions,
} from "@homeagent/llm";
import {
  isGroupParticipationLevel,
  isAnswerFeedbackKind,
  isAgentKnowledgeFeedbackManualResolutionKind,
  isKnowledgeContentRef,
  isLocalAgentKnowledgeToolName,
  AgentKnowledgeFeedbackError,
  LocalAgentKnowledge,
  LocalAgentKnowledgeError,
  NEGATIVE_ANSWER_FEEDBACK_KINDS,
  TaskAlreadyRunningError,
  TaskPreviewChangedError,
  type FeishuResponseMode,
  type GroupParticipationLevel,
  type Agent,
  type ChatRun,
  type KnowledgeEngine,
  type SubmitAgentKnowledgeFeedbackInput,
  type TaskRun,
  type WorkItemPhase,
} from "@homeagent/core";
import { layout } from "./layout.ts";
import { ADMIN_CSS, ADMIN_CSS_HASH } from "./ui/styles.ts";
import { agentRecentRunsView, agentWorkbenchView } from "./agent-workbench-view.ts";
import { buildAgentActivity } from "./agent-activity.ts";
import { agentActivityOverview } from "./agent-activity-view.ts";
import { localExecutionConfirmationUrl, localExecutionRunStatus, localExecutionWorkbenchState, registerAgentLocalExecutionRoutes } from "./agent-local-execution.ts";
import { buildSkillInventory, skillInventoryView } from "./skill-inventory-view.ts";
import {
  agentDetailUrl,
  agentInputForEditor,
  buildAgentWorkbench,
  editorValuesFor,
  validateAgentEditor,
  type AgentEditorValues,
  type AgentFieldErrors,
  type AgentWorkbenchMode,
} from "./agent-workbench.ts";
import type { CodexSetupPort, FeishuRuntimeStatus, LarkSetupPort } from "./integrations.ts";
import type { FeishuIntegrationService } from "./feishu-integration-service.ts";
import { FeishuIntegrationError } from "./feishu-integration-service.ts";
import {
  buildSetupSnapshot,
  type SetupDataDirectoryStatus,
} from "./setup.ts";
import { localMaterialRawContent, prepareLocalMaterialGroups, type PreparedLocalMaterial } from "./local-materials.ts";
import { materialReceiptView, type MaterialReceipt } from "./material-import-view.ts";
import { materialProgressView, materialProgressScript } from "./material-progress.ts";
import { importedPagesView, localImportRawId, materialBatchPattern, materialSourcesQuery, readMaterialSources, type MaterialSources } from "./material-citations.ts";
import { dreamRunsFragment } from "./dream-progress-view.ts";
import { taskOverviewView, taskPreviewKey } from "./task-overview-view.ts";
import { taskScheduleTime } from "./task-schedule-preview.ts";
import { askFailure, type AskFailure } from "./ask-failure.ts";
import { SpaceAskSubmissions } from "./ask-submission.ts";
import { taskRunRefreshState } from "./task-run-refresh.ts";
import { homeDecisions, workAttentionDetail, workAttentionIndex } from "./work-attention.ts";
import { restartingView, setupLayout, setupView } from "./setup-view.ts";
import {
  resolveExternalSharingState,
  type FeishuExternalSharingStatus,
} from "./external-sharing.ts";
import {
  askView,
  agentKnowledgeFeedbackView,
  integrationsView,
  learningView,
  LEARNING_STATUS_LABELS,
  healthView,
  feishuGroupConnectView,
  governanceView,
  logsView,
  pageView,
  qualityView,
  quarantineView,
  rawGovernanceDetailView,
  rawListView,
  remindersView,
  settingsView,
  type SettingsFieldErrors,
  type SettingsFormValues,
  spaceDetailView,
  SPACE_SEARCH_QUERY_LIMIT,
  spaceSearchView,
  spaceGovernanceView,
  spaceListView,
  chatRunView,
  taskRunView,
  tasksView,
  tasksIndexView,
  workItemsView,
  type EditorSubmission,
  workIndexView,
} from "./views.ts";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOCAL_GOVERNANCE_ACTOR = "local-admin";
const MAX_LOCAL_AGENT_API_REQUEST_BYTES = 64 * 1024;
const CODEX_AUTH_UNAVAILABLE_DETAIL = "HomeAgent 尚未连接当前 Codex 账号";
const log = logger.child("web");

async function readBoundedRequestBody(request: Request, maximumBytes: number): Promise<string | undefined> {
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    throw new SyntaxError("invalid UTF-8");
  }
}

export interface WebOptions {
  engine: KnowledgeEngine;
  /** Production supplies the same native PDF/image extractor as inbound attachments. */
  materialTextExtractor?: import("@homeagent/shared").MaterialTextExtractor;
  /** Fixed local HomeAgent avatar file; request data never selects this path. */
  brandAvatarPath?: string;
  /** protects all management routes; liveness/readiness probes remain public */
  adminToken?: string;
  /** Optional env-only credential limited to the local Agent read API. */
  agentReadToken?: string;
  /** Optional env-only credential limited to local Agent feedback submission. */
  agentFeedbackToken?: string;
  /** process-level health reporter; production wires all runtime components */
  health?: () => Promise<SystemHealthSnapshot>;
  /** injected for tests; defaults to probing local CLIs. */
  detectProviders?: (options?: ProviderDetectionOptions) => Promise<DetectedProvider[]>;
  /** injected for tests; defaults to the live gateway + curated CLI catalog. */
  providerModels?: () => Promise<Record<string, string[]>>;
  /** Configure and verify the local lark-cli application without persisting its secret. */
  larkSetup?: LarkSetupPort;
  feishuIntegration?: FeishuIntegrationService;
  /** Machine Codex ChatGPT authorization. */
  codexSetup?: CodexSetupPort;
  /** Send the setup wizard's explicit test message to a Feishu chat. */
  onIntegrationTest?: (chatId: string, text: string) => Promise<void>;
  /** Current event-consumer readiness, used to verify event subscriptions. */
  feishuRuntime?: () => FeishuRuntimeStatus;
  /** Bot identity snapshotted by the currently running connector. */
  activeFeishuIdentity?: LarkBotIdentity;
  /**
   * Optional hook invoked after a manual task run (backend "立即运行"), so the
   * app can push a summary to feishu. main.ts wires this to connector.notice;
   * unset (tests / no connector) => run still writes to the KB, just no push.
   */
  onTaskRun?: (taskId: string, run: TaskRun) => void | Promise<void>;
  /** Retry a durable text Chat Run through the live orchestrator/connector. */
  onChatRunRetry?: (runId: string) => Promise<ChatRun>;
  /** Cancel a queued or running Chat Run through the live orchestrator. */
  onChatRunCancel?: (runId: string) => boolean;
  /** Gracefully terminate a launchd-managed process so KeepAlive can restart it. */
  onServiceRestart?: () => void;
  /** Persistent bootstrap storage used to move the data root on a safe restart. */
  dataDirectory?: DataDirectoryPort;
  /** The selected data root had no durable HomeAgent state before startup. */
  dataDirectoryWasUninitializedAtStartup?: boolean;
}

export interface DataDirectoryStatus extends SetupDataDirectoryStatus {
  lastMigration?: {
    source: string;
    destination: string;
    completedAt: number;
    gitInitialized: boolean;
  };
}

export interface DataDirectoryPort {
  status: () => DataDirectoryStatus | Promise<DataDirectoryStatus>;
  scheduleMigration: (input: {
    destination: string;
    initializeGit: boolean;
  }) => void | Promise<void>;
}

/** Read a checkbox from a parsed form body (present => true). */
function checkbox(body: Record<string, unknown>, name: string): boolean {
  const v = body[name];
  return v === "on" || v === "true" || v === "1";
}

function str(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  return typeof v === "string" ? v : "";
}

function parseSettingsForm(body: Record<string, unknown>): {
  values: SettingsFormValues;
  errors: SettingsFieldErrors;
  patch?: PersistedSettings;
} {
  const values: SettingsFormValues = {
    defaultProvider: str(body, "defaultProvider"),
    defaultModel: str(body, "defaultModel"),
    dreamPlanningModel: body.dreamPlanningModel === undefined ? config().dreamPlanningModel : str(body, "dreamPlanningModel"),
    dreamExtractionModel: body.dreamExtractionModel === undefined ? config().dreamExtractionModel : str(body, "dreamExtractionModel"),
    dreamMergeModel: body.dreamMergeModel === undefined ? config().dreamMergeModel : str(body, "dreamMergeModel"),
    dailyBudgetUsd: str(body, "dailyBudgetUsd"),
    chatTimeoutMinutes:
      str(body, "chatTimeoutMinutes") || String(config().chatTimeoutMinutes),
    dreamHour: str(body, "dreamHour"),
    rawRetentionDays: str(body, "rawRetentionDays"),
    webPort: str(body, "webPort"),
  };
  const errors: SettingsFieldErrors = {};
  for (const key of DREAM_MODEL_KEYS) {
    try { values[key] = normalizeDreamModel(values[key]); }
    catch { errors[key] = "请输入不超过 240 字符的单行模型 ID，留空则继承当前模型"; }
  }
  const budget = Number(values.dailyBudgetUsd);
  if (values.dailyBudgetUsd.trim() === "" || !Number.isFinite(budget)) {
    errors.dailyBudgetUsd = "每日成本参考线必须是有效数字";
  } else if (budget < 0) {
    errors.dailyBudgetUsd = "每日成本参考线不能小于 0";
  }
  const chatTimeoutMinutes = Number(values.chatTimeoutMinutes);
  if (
    values.chatTimeoutMinutes.trim() === ""
    || !Number.isInteger(chatTimeoutMinutes)
    || chatTimeoutMinutes < MIN_CHAT_TIMEOUT_MINUTES
    || chatTimeoutMinutes > MAX_CHAT_TIMEOUT_MINUTES
  ) {
    errors.chatTimeoutMinutes = `聊天最长回答时间必须是 ${MIN_CHAT_TIMEOUT_MINUTES} 到 ${MAX_CHAT_TIMEOUT_MINUTES} 的整数`;
  }
  const hour = Number(values.dreamHour);
  if (
    values.dreamHour.trim() === ""
    || !Number.isInteger(hour)
    || hour < 0
    || hour > 23
  ) {
    errors.dreamHour = "提炼时刻必须是 0 到 23 的整数";
  }
  const retentionDays = Number(values.rawRetentionDays);
  if (
    values.rawRetentionDays.trim() === ""
    || !Number.isInteger(retentionDays)
    || retentionDays < 0
    || retentionDays > 36_500
  ) {
    errors.rawRetentionDays = "保留天数必须是 0 到 36500 的整数";
  }
  const port = Number(values.webPort);
  if (
    values.webPort.trim() === ""
    || !Number.isInteger(port)
    || port < 1
    || port > 65_535
  ) {
    errors.webPort = "后台端口必须是 1 到 65535 的整数";
  }
  if (Object.keys(errors).length > 0) return { values, errors };

  const patch: PersistedSettings = {
    defaultProvider: values.defaultProvider,
    defaultModel: values.defaultModel,
    dailyBudgetUsd: budget,
    chatTimeoutMinutes,
    dreamHour: hour,
    rawRetentionDays: retentionDays,
    webPort: port,
  };
  for (const key of DREAM_MODEL_KEYS) if (body[key] !== undefined) patch[key] = values[key];
  return { values, errors, patch };
}

function parseGroupParticipationLevel(body: Record<string, unknown>): GroupParticipationLevel {
  const value = str(body, "participationLevel");
  return isGroupParticipationLevel(value) ? value : "balanced";
}

function agentRunLimit(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 20;
  return Math.min(100, Math.max(20, Math.ceil(parsed / 20) * 20));
}

function parseFeishuResponseMode(
  body: Record<string, unknown>,
): FeishuResponseMode {
  const value = str(body, "responseMode");
  return value === "smart" || value === "all_messages"
    ? value
    : "mentions_only";
}

function feishuIntegrationMessage(error: unknown): string {
  if (!(error instanceof FeishuIntegrationError)) {
    return "操作失败：飞书连接暂时不可用";
  }
  switch (error.code) {
    case "bot_not_ready":
      return "操作失败：请先连接并验证飞书 Bot";
    case "chat_not_visible":
      return "连接失败：Bot 已不在该群，或无权读取群信息";
    case "capability_required":
      return "保存失败：当前应用缺少完整群消息权限，请改用仅 @ 回复或补齐权限";
    case "binding_not_found":
      return "操作失败：没有找到该群连接";
    case "test_failed":
      return "测试失败：请检查发送权限、Bot 群成员状态和运行状态";
    case "prompt_failed":
      return "确认提示发送失败：待确认状态已保留，请稍后重试";
    case "storage_conflict":
      return "连接失败：群空间路径与现有空间冲突";
    case "invalid_input":
      return "保存失败：群配置无效";
    case "operation_unavailable":
    default:
      return "操作失败：当前运行方式不支持此操作";
  }
}

function equalSecret(candidate: string, expected: string): boolean {
  const candidateHash = createHash("sha256").update(candidate).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const separator = header.indexOf(" ");
  if (separator <= 0) return false;
  const scheme = header.slice(0, separator).toLowerCase();
  const credential = header.slice(separator + 1).trim();
  if (scheme === "bearer") return equalSecret(credential, token);
  if (scheme !== "basic") return false;
  try {
    const decoded = Buffer.from(credential, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon >= 0 && equalSecret(decoded.slice(colon + 1), token);
  } catch {
    return false;
  }
}

function isCrossSiteMutation(request: Request): boolean {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) {
    return false;
  }
  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return true;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const expectedHost = request.headers.get("x-forwarded-host")
      ?? request.headers.get("host")
      ?? new URL(request.url).host;
    return new URL(origin).host !== expectedHost.split(",", 1)[0]!.trim();
  } catch {
    return true;
  }
}

function requestHostname(request: Request): string {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return "";
  }
}

function isReadableBrandAvatar(path?: string): boolean {
  if (!path || !isAbsolute(path)) return false;
  try {
    accessSync(path, fsConstants.R_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function createWebApp(opts: WebOptions): Hono {
  const { engine } = opts;
  const app = new Hono();
  const instanceId = randomUUID();
  const localExecutionCsrfToken = randomUUID();
  const localAgentKnowledge = new LocalAgentKnowledge(engine);
  const spaceAskSubmissions = new SpaceAskSubmissions(engine);

  if (opts.adminToken) {
    const token = opts.adminToken;
    const agentReadToken = opts.agentReadToken;
    const agentFeedbackToken = opts.agentFeedbackToken;
    if (
      agentFeedbackToken
      && (
        equalSecret(agentFeedbackToken, token)
        || (agentReadToken && equalSecret(agentFeedbackToken, agentReadToken))
      )
    ) {
      throw new Error("local Agent feedback token must be distinct from other web credentials");
    }
    app.use("*", async (c, next) => {
      if (c.req.path === "/healthz" || c.req.path === "/readyz") return next();
      if (isAuthorized(c.req.header("authorization"), token)) return next();
      if (
        c.req.path === "/api/agent/v1/query"
        && agentReadToken
        && isAuthorized(c.req.header("authorization"), agentReadToken)
      ) return next();
      if (
        c.req.path === "/api/agent/v1/feedback"
        && agentFeedbackToken
        && isAuthorized(c.req.header("authorization"), agentFeedbackToken)
      ) return next();
      c.header("www-authenticate", 'Basic realm="homeagent", charset="UTF-8"');
      return c.text("Unauthorized", 401);
    });
  } else {
    app.use("*", async (c, next) => {
      if (!isLoopbackHost(requestHostname(c.req.raw))) return c.text("Forbidden", 403);
      return next();
    });
  }
  app.use("*", async (c, next) => {
    if (isCrossSiteMutation(c.req.raw)) return c.text("Forbidden", 403);
    return next();
  });

  app.post("/api/agent/v1/query", async (c) => {
    c.header("cache-control", "no-store");
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      return c.json({ ok: false, error: { code: "invalid_input", message: "JSON body required" } }, 415);
    }
    const declaredLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_LOCAL_AGENT_API_REQUEST_BYTES) {
      return c.json({ ok: false, error: { code: "invalid_input", message: "request is too large" } }, 413);
    }
    try {
      const bodyText = await readBoundedRequestBody(
        c.req.raw,
        MAX_LOCAL_AGENT_API_REQUEST_BYTES,
      );
      if (bodyText === undefined) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "request is too large" } }, 413);
      }
      const parsed = JSON.parse(bodyText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid query request" } }, 400);
      }
      const request = parsed as Record<string, unknown>;
      const keys = Object.keys(request);
      if (
        keys.some((key) => key !== "tool" && key !== "arguments")
        || !isLocalAgentKnowledgeToolName(request.tool)
        || (request.arguments !== undefined && (
          !request.arguments
          || typeof request.arguments !== "object"
          || Array.isArray(request.arguments)
        ))
      ) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid query request" } }, 400);
      }
      const result = await localAgentKnowledge.call(
        request.tool,
        (request.arguments ?? {}) as Record<string, unknown>,
      );
      return c.json({ ok: true, result });
    } catch (error) {
      if (error instanceof LocalAgentKnowledgeError) {
        const status = error.code === "not_found" ? 404 : 400;
        return c.json({ ok: false, error: { code: error.code, message: error.message } }, status);
      }
      if (error instanceof SyntaxError) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid JSON" } }, 400);
      }
      log.warn("local Agent knowledge query failed", {
        err: String(error).slice(0, 500),
      });
      return c.json({ ok: false, error: { code: "unavailable", message: "knowledge query unavailable" } }, 503);
    }
  });

  app.post("/api/agent/v1/feedback", async (c) => {
    c.header("cache-control", "no-store");
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      return c.json({ ok: false, error: { code: "invalid_input", message: "JSON body required" } }, 415);
    }
    const declaredLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_LOCAL_AGENT_API_REQUEST_BYTES) {
      return c.json({ ok: false, error: { code: "invalid_input", message: "request is too large" } }, 413);
    }
    try {
      const bodyText = await readBoundedRequestBody(
        c.req.raw,
        MAX_LOCAL_AGENT_API_REQUEST_BYTES,
      );
      if (bodyText === undefined) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "request is too large" } }, 413);
      }
      const parsed = JSON.parse(bodyText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid feedback request" } }, 400);
      }
      const request = parsed as Record<string, unknown>;
      const allowed = ["space", "idempotencyKey", "consumer", "kind", "target", "note"];
      if (
        Object.keys(request).some((key) => !allowed.includes(key))
        || typeof request.space !== "string"
        || request.space.length > 256
        || !isSpaceId(request.space)
      ) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid feedback request" } }, 400);
      }
      const feedback = await engine.submitAgentKnowledgeFeedback(request.space, {
        idempotencyKey: request.idempotencyKey,
        consumer: request.consumer,
        kind: request.kind,
        target: request.target,
        ...(request.note === undefined ? {} : { note: request.note }),
      } as SubmitAgentKnowledgeFeedbackInput);
      return c.json({ ok: true, feedback });
    } catch (error) {
      if (error instanceof AgentKnowledgeFeedbackError) {
        if (error.code === "corrupt_state") {
          log.warn("local Agent feedback persistence is unavailable", {
            err: error.message.slice(0, 500),
          });
          return c.json({ ok: false, error: { code: "unavailable", message: "feedback unavailable" } }, 503);
        }
        const status = error.code === "not_found"
          ? 404
          : error.code === "conflict"
            ? 409
            : error.code === "capacity"
              ? 429
              : 400;
        return c.json({ ok: false, error: { code: error.code, message: error.message } }, status);
      }
      if (error instanceof SyntaxError) {
        return c.json({ ok: false, error: { code: "invalid_input", message: "invalid JSON" } }, 400);
      }
      log.warn("local Agent feedback submission failed", {
        err: String(error).slice(0, 500),
      });
      return c.json({ ok: false, error: { code: "unavailable", message: "feedback unavailable" } }, 503);
    }
  });

  app.get("/assets/admin.css", (c) => {
    const versioned = c.req.query("v") === ADMIN_CSS_HASH;
    return new Response(ADMIN_CSS, {
      headers: {
        "content-type": "text/css; charset=utf-8",
        "cache-control": versioned ? "public, max-age=31536000, immutable" : "no-cache",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.get("/brand/homeagent-feishu-avatar.png", (c) => {
    if (!isReadableBrandAvatar(opts.brandAvatarPath)) {
      return c.text("HomeAgent Feishu avatar is unavailable.", 404);
    }
    try {
      const bytes = readFileSync(opts.brandAvatarPath!);
      return new Response(bytes, {
        headers: {
          "cache-control": "no-store",
          "content-disposition":
            'attachment; filename="HomeAgent-Feishu-Avatar.png"',
          "content-type": "image/png",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return c.text("HomeAgent Feishu avatar is unavailable.", 404);
    }
  });

  // Detect local agent CLIs once, lazily, then cache (probing spawns processes).
  const detect = opts.detectProviders ?? ((options?: ProviderDetectionOptions) => detectProviders(undefined, options));
  const listModels = opts.providerModels ?? providerModels;
  const reportHealth =
    opts.health ??
    (async (): Promise<SystemHealthSnapshot> => {
      const core = await engine.health();
      return {
        status: core.ok ? "ok" : "down",
        ready: core.ok,
        checkedAt: Date.now(),
        components: {
          knowledge: {
            status: core.ok ? "ok" : "down",
            summary: core.ok ? "知识引擎可用" : "知识引擎不可用",
            details: core.details,
          },
        },
      };
    });
  const getHealth = async (): Promise<SystemHealthSnapshot> => {
    try {
      return await reportHealth();
    } catch (err) {
      return {
        status: "down",
        ready: false,
        checkedAt: Date.now(),
        components: {
          healthReporter: {
            status: "down",
            summary: "运行状态聚合失败",
            details: { error: String(err) },
          },
        },
      };
    }
  };
  let providerCache: DetectedProvider[] | null = null;
  let isolatedCodexCache: DetectedProvider | undefined;
  let modelCache: Record<string, string[]> | null = null;
  const resetProviderDiagnostics = () => {
    providerCache = null;
    isolatedCodexCache = undefined;
    modelCache = null;
    engine.agentReadiness.invalidate();
  };
  let codexLoginError: string | undefined;
  const getProviders = async (): Promise<DetectedProvider[]> => {
    if (!providerCache) providerCache = await detect();
    return providerCache;
  };
  const probeCodexIsolation = async (): Promise<DetectedProvider | undefined> => {
    isolatedCodexCache = (await detect({ codexNativeIsolation: true })).find(provider => provider.id === "codex");
    return isolatedCodexCache;
  };
  // Model catalog: gateway list is fetched live from /v1/models (cached here so
  // we don't hit it on every render); CLI lists are curated.
  const getModels = async (): Promise<Record<string, string[]>> => {
    if (!modelCache) modelCache = await listModels();
    return modelCache;
  };
  const idleCodexWindowsSandbox = (): CodexWindowsSandboxSetupSession => ({
    state: "idle",
    message: "Windows 安全沙箱尚未设置",
  });
  const getCodexWindowsSandbox = (): CodexWindowsSandboxSetupSession => {
    try {
      return opts.codexSetup?.windowsSandboxSetupStatus?.() ?? idleCodexWindowsSandbox();
    } catch {
      return { state: "failed", message: "无法读取 Windows 安全沙箱状态，请重试" };
    }
  };
  const agentValuesFromBody = (
    body: Record<string, unknown>,
    fallback: AgentEditorValues,
  ): AgentEditorValues => {
    type TextField = Exclude<
      keyof AgentEditorValues,
      "skillSourceKeys" | "legacySkillNames"
    >;
    const value = (name: TextField): string => (
      typeof body[name] === "string" ? body[name] : fallback[name] ?? ""
    );
    const list = (name: "skillSourceKeys" | "legacySkillNames"): string[] => {
      const raw = body[name];
      return (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [])
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
    };
    const catalogSelector = body.skillSelectorPresent === "1";
    return {
      name: value("name"),
      instruction: value("instruction"),
      provider: value("provider"),
      model: value("model"),
      // Non-Codex editors disable this select, so browsers intentionally omit it.
      reasoningEffort: typeof body.reasoningEffort === "string"
        ? body.reasoningEffort
        : "",
      visibility: value("visibility"),
      permission: value("permission"),
      executionMode: typeof body.executionMode === "string" ? body.executionMode : "",
      workdir: value("workdir"),
      skills: value("skills"),
      ...(catalogSelector
        ? {
            skillSourceKeys: list("skillSourceKeys"),
            legacySkillNames: list("legacySkillNames"),
          }
        : {}),
    };
  };
  const renderAgentWorkbench = async (input: {
    mode: AgentWorkbenchMode;
    selected?: Agent | null;
    values?: AgentEditorValues;
    errors?: AgentFieldErrors;
    flash?: string;
    formError?: string;
    runLimit?: number;
    expectedHeadRevisionId?: string;
  }) => {
    const agents = engine.agents.list();
    const selected = input.selected ?? null;
    const commonProviders = await getProviders();
    const providers = selected?.executionMode !== "local-full-access" && isolatedCodexCache
      ? commonProviders.map(provider => provider.id === "codex" ? isolatedCodexCache! : provider)
      : commonProviders;
    const needsEditor = input.mode === "edit" || input.mode === "create";
    const models = needsEditor ? await getModels() : {};
    let catalog;
    try {
      if (needsEditor) catalog = await engine.skillCatalog.currentAsync();
    } catch {
      catalog = undefined;
    }
    const cfg = config();
    const runLimit = input.runLimit ?? 20;
    const activityRuns = selected
      ? engine.listAgentActivityRuns(selected.id, 100)
      : [];
    return agentWorkbenchView(buildAgentWorkbench({
      activity: buildAgentActivity(agents, engine.listTaskRuns(), engine.chatRuns.list()),
      agents,
      mode: input.mode,
      selected,
      providers,
      models,
      defaults: { provider: cfg.defaultProvider, model: cfg.defaultModel },
      bindings: selected ? engine.agentBindings(selected.id) : [],
      runs: [],
      activityRuns,
      runTotal: activityRuns.length,
      runLimit,
      values: input.values,
      errors: input.errors,
      flash: input.flash,
      formError: input.formError,
      catalog,
      codexWindowsSandboxSetup: selected?.provider === "codex"
        ? getCodexWindowsSandbox()
        : undefined,
      revisions: selected ? engine.agents.listRevisions(selected.id) : [],
      draft: selected ? engine.agents.getDraft(selected.id) : undefined,
      expectedHeadRevisionId: input.expectedHeadRevisionId,
      localExecution: selected && (needsEditor || selected.executionMode === "local-full-access")
        ? localExecutionWorkbenchState(engine, selected.id, localExecutionCsrfToken)
        : undefined,
      readiness: selected?.provider === "codex" ? {
        csrfToken: localExecutionCsrfToken, snapshot: engine.agentReadiness.status(selected.id)!,
      } : undefined,
    }));
  };
  registerAgentLocalExecutionRoutes(app, { engine, csrfToken: localExecutionCsrfToken, authenticated: Boolean(opts.adminToken), providers: getProviders });
  const idleCodexLogin = (): CodexLoginSession => ({
    state: "idle",
    message: "HomeAgent 尚未连接当前 Codex 账号",
  });
  const getCodexLogin = (): CodexLoginSession => {
    try {
      return opts.codexSetup?.deviceLoginStatus() ?? idleCodexLogin();
    } catch {
      return { state: "failed", message: "无法读取 ChatGPT 登录状态，请重试" };
    }
  };
  const isCodexInstalled = (): boolean => {
    try {
      return opts.codexSetup?.isInstalled() ?? false;
    } catch {
      return false;
    }
  };
  const persistReadyCodex = (session: CodexLoginSession): void => {
    if (session.state !== "ready") return;
    // Refresh provider discovery so first-run setup can offer the newly logged-in
    // Codex for ordinary conversations and explicit Agent tasks.
    resetProviderDiagnostics();
  };
  const startCodexLogin = (): void => {
    if (!opts.codexSetup) return;
    codexLoginError = undefined;
    void opts.codexSetup.startDeviceLogin().then(persistReadyCodex).catch(() => {
      codexLoginError = "ChatGPT 登录未完成，请重试";
    });
  };
  const getLarkStatus = async (): Promise<LarkSetupStatus> => {
    if (!opts.larkSetup) {
      return {
        state: "unavailable",
        verified: false,
        message: "当前运行方式未接入 lark-cli 配置服务",
      };
    }
    try {
      return await opts.larkSetup.status();
    } catch {
      return {
        state: "invalid",
        verified: false,
        message: "无法读取 lark-cli 连接状态",
      };
    }
  };
  const getFeishuRuntime = (): FeishuRuntimeStatus | undefined => {
    try {
      return opts.feishuRuntime?.();
    } catch {
      return { ready: false, consumers: [] };
    }
  };
  const persistVerifiedBot = (status: LarkSetupStatus): boolean => {
    const identity = verifiedBotIdentity(status);
    if (!identity) return false;
    saveSettings({
      feishuBotName: identity.botName,
      feishuBotOpenId: identity.botOpenId,
      feishuAppId: status.appId,
      feishuConnectionDisabledAppId: "",
    });
    return true;
  };
  const idleProvisioning = (): LarkProvisioningSession => ({
    state: "idle",
    brand: "feishu",
    message: opts.larkSetup ? "尚未开始创建飞书应用" : "未检测到飞书配置组件",
  });
  const getProvisioning = (): LarkProvisioningSession => {
    try {
      return opts.larkSetup?.provisioningStatus?.() ?? idleProvisioning();
    } catch {
      return {
        state: "failed",
        brand: "feishu",
        message: "无法读取飞书应用创建状态，请重试",
      };
    }
  };
  const getExternalSharing = async (
    status: LarkSetupStatus,
  ): Promise<FeishuExternalSharingStatus> => {
    if (
      status.state !== "ready"
      || !status.verified
      || !status.appId
      || status.brand === "lark"
    ) {
      return { state: "skipped" };
    }
    let sharing = resolveExternalSharingState(config(), status.appId);
    if (
      sharing.state === "awaiting_external_message"
      && sharing.startedAt
      && opts.larkSetup?.chatIsExternal
    ) {
      const candidates = new Map<string, string | undefined>();
      for (const meta of engine.registry.list().filter((entry) => entry.id.startsWith("team/"))) {
        const messages = engine.registry.store(meta.id).index().listRaw({}).filter(
          (entry) => entry.source === "message" && entry.createdAt >= sharing.startedAt!,
        );
        for (const entry of messages) {
          const chatId = entry.chatId ?? meta.chatId ?? meta.id.slice("team/".length);
          if (chatId) candidates.set(chatId, meta.name);
        }
      }
      for (const [chatId, groupName] of candidates) {
        let external = false;
        try {
          external = await opts.larkSetup.chatIsExternal(chatId);
        } catch {
          external = false;
        }
        if (!external) continue;
        saveSettings({
          feishuExternalSharingVerifiedAt: Date.now(),
          feishuExternalSharingVerifiedChatId: chatId,
        });
        sharing = {
          ...resolveExternalSharingState(config(), status.appId),
          ...(groupName ? { verifiedGroupName: groupName } : {}),
        };
        break;
      }
    }
    if (sharing.state === "verified" && !sharing.verifiedGroupName && sharing.verifiedChatId) {
      const group = engine.registry.list().find((meta) =>
        meta.chatId === sharing.verifiedChatId
        || meta.id === `team/${sharing.verifiedChatId}`
      );
      if (group?.name) sharing = { ...sharing, verifiedGroupName: group.name };
    }
    return sharing;
  };
  const integrationIdentityState = (status: LarkSetupStatus) => {
    const setupIdentity = verifiedBotIdentity(status);
    const activeIdentity = opts.activeFeishuIdentity;
    const restartRequired = Boolean(setupIdentity) && (
      !activeIdentity
      || activeIdentity.botName !== setupIdentity!.botName
      || activeIdentity.botOpenId !== setupIdentity!.botOpenId
    );
    return { setupIdentity, restartRequired };
  };
  const getFirstRunDataDirectory = async (): Promise<DataDirectoryStatus | undefined> => {
    const cfg = config();
    if (
      opts.dataDirectoryWasUninitializedAtStartup !== true
      || !opts.dataDirectory
      || cfg.onboardingStartedAt
      || cfg.onboardingCompletedAt
    ) {
      return undefined;
    }
    const status = await opts.dataDirectory.status();
    return status.available && !status.lockedByEnvironment ? status : undefined;
  };
  const getSetupContext = async () => {
    const dataDirectory = await getFirstRunDataDirectory();
    let lark = await getLarkStatus();
    const provisioning = getProvisioning();
    const codexLogin = getCodexLogin();
    persistReadyCodex(codexLogin);
    const before = config();
    const identity = verifiedBotIdentity(lark);
    if (
      identity
      && (before.feishuBotName !== identity.botName || before.feishuBotOpenId !== identity.botOpenId
        || before.feishuAppId !== lark.appId)
    ) {
      persistVerifiedBot(lark);
      lark = await getLarkStatus();
    }
    let cfg = config();
    if (!cfg.onboardingCompletedAt && !cfg.onboardingStartedAt && !dataDirectory) {
      saveSettings({ onboardingStartedAt: Date.now() });
      cfg = config();
    }
    const providers = await getProviders();
    const runtime = getFeishuRuntime() ?? { ready: false, consumers: [] };
    const activeBindings = engine.feishuBindings.list().filter(
      (binding) => binding.state === "active",
    );
    const groups = activeBindings
      .map((binding) => engine.registry.get(binding.spaceId))
      .filter((meta): meta is NonNullable<typeof meta> => meta !== undefined);
    const { restartRequired } = integrationIdentityState(lark);
    const health = await getHealth();
    const restartable = health.components.service?.details?.managed === true
      && opts.onServiceRestart !== undefined;
    return {
      snapshot: buildSetupSnapshot({
        defaultProvider: cfg.defaultProvider,
        providers,
        lark,
        runtime,
        restartRequired,
        storageReady: dataDirectory === undefined,
      }),
      dataDirectory,
      providers,
      lark,
      provisioning,
      runtime,
      groups,
      restartRequired,
      restartable,
      codex: {
        enabled: opts.codexSetup !== undefined,
        installed: isCodexInstalled(),
        login: codexLoginError
          ? { state: "failed" as const, message: codexLoginError }
          : codexLogin,
      },
    };
  };

  const parseSpace = (raw: string): SpaceId | null => {
    const decoded = decodeURIComponent(raw);
    return isSpaceId(decoded) ? decoded : null;
  };

  // ---- health probes ------------------------------------------------------

  app.get("/healthz", async (c) => {
    c.header("cache-control", "no-store");
    return c.json({ status: "ok", checkedAt: Date.now(), instanceId, pid: process.pid });
  });

  app.get("/readyz", async (c) => {
    c.header("cache-control", "no-store");
    const snapshot = await getHealth();
    return snapshot.ready ? c.json(snapshot) : c.json(snapshot, 503);
  });

  app.get("/health", async (c) => {
    c.header("cache-control", "no-store");
    const healthSnapshot = await getHealth();
    return c.html(
      await layout(
        "运行状态",
        [{ label: "运行状态" }],
        await healthView(
          healthSnapshot,
          c.req.query("ok") ?? undefined,
          opts.onServiceRestart !== undefined,
          engine.listDreamRuns(),
        ),
        "health",
        { ready: healthSnapshot.ready },
      ),
    );
  });

  app.get("/health/dream-runs", (c) => {
    c.header("cache-control", "no-store");
    return c.html(dreamRunsFragment(engine.listDreamRuns()));
  });

  app.get("/api/dream-runs", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ checkedAt: Date.now(), runs: engine.listDreamRuns() });
  });

  app.post("/service/restart", async (c) => {
    const snapshot = await getHealth();
    const managed = snapshot.components.service?.details?.managed === true;
    if (!managed || !opts.onServiceRestart) return c.text("Service restart unavailable", 409);
    opts.onServiceRestart();
    return c.redirect(`/health?ok=${encodeURIComponent("已请求后台服务安全重启")}`);
  });

  app.get("/quality", async (c) => {
    const status = c.req.query("status") === "resolved" ? "resolved" : "open";
    const reviews = engine.answerFeedbackReviews({
      status,
      kinds: NEGATIVE_ANSWER_FEEDBACK_KINDS,
    }).reverse();
    const reviewItems = await Promise.all(reviews.map(async (review) => ({
      review,
      citations: await Promise.all(review.trace.citations.map(async (citation) => {
        const spaces: SpaceId[] = [];
        const retrievalSpaces = review.trace.retrievalPages
          ?.filter((page) => page.slug === citation.slug)
          .map((page) => page.space) ?? [];
        const candidates = citation.space
          ? [citation.space]
          : retrievalSpaces.length > 0
            ? [...new Set(retrievalSpaces)]
            : review.trace.spaces;
        for (const space of candidates) {
          if (await engine.getPage(space, citation.slug)) spaces.push(space);
        }
        return { citation, spaces };
      })),
    })));
    return c.html(
      await layout(
        "AI 质量反馈",
        [{ label: "AI 质量反馈" }],
        await qualityView(
          reviewItems,
          engine.qualitySnapshot(),
          status,
          engine.qualityEvaluationCases().length,
          c.req.query("ok") ?? undefined,
        ),
        "quality",
      ),
    );
  });

  app.get("/quality/agent-feedback", async (c) => {
    const status = c.req.query("status") === "resolved" ? "resolved" : "open";
    try {
      const feedback = engine.registry.list()
        .flatMap((space) => engine.listAgentKnowledgeFeedback(space.id, { status, limit: 500 }))
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
        .slice(0, 500);
      return c.html(
        await layout(
          "Agent 知识反馈",
          [{ label: "AI 质量", href: "/quality" }, { label: "Agent 知识反馈" }],
          await agentKnowledgeFeedbackView(
            feedback,
            status,
            c.req.query("ok") ?? undefined,
          ),
          "quality",
        ),
      );
    } catch (error) {
      log.warn("Agent knowledge feedback workbench unavailable", {
        err: String(error).slice(0, 500),
      });
      return c.text("Agent feedback unavailable", 503);
    }
  });

  app.post("/quality/agent-feedback/:space/:feedbackId/resolve", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const kind = str(body, "kind");
    const note = str(body, "note").trim();
    if (!isAgentKnowledgeFeedbackManualResolutionKind(kind) || !note) {
      return c.text("Invalid feedback resolution", 400);
    }
    try {
      await engine.resolveAgentKnowledgeFeedback(space, c.req.param("feedbackId"), {
        actor: LOCAL_GOVERNANCE_ACTOR,
        kind,
        note,
      });
      return c.redirect(
        `/quality/agent-feedback?ok=${encodeURIComponent("Agent 知识反馈已验证并关闭")}`,
      );
    } catch (error) {
      if (error instanceof AgentKnowledgeFeedbackError) {
        if (error.code === "not_found") return c.notFound();
        if (error.code === "conflict") return c.text("Feedback resolution conflict", 409);
        if (error.code === "invalid_input") return c.text("Invalid feedback resolution", 400);
      }
      log.warn("Agent knowledge feedback resolution failed", {
        space,
        err: String(error).slice(0, 500),
      });
      return c.text("Agent feedback unavailable", 503);
    }
  });

  app.get("/quality/evaluation-cases.json", (c) => {
    c.header("cache-control", "no-store");
    c.header(
      "content-disposition",
      'attachment; filename="homeagent-quality-evaluation-candidates.json"',
    );
    return c.json({
      version: "homeagent.quality-evaluation-candidates.v1",
      exportedAt: Date.now(),
      cases: engine.qualityEvaluationCases(),
    });
  });

  app.post("/quality/:traceId/promote", async (c) => {
    const traceId = c.req.param("traceId");
    const review = engine.answerFeedbackReviews().find((item) => item.trace.id === traceId);
    if (!review) return c.notFound();
    const body = await c.req.parseBody();
    const curatorNote = str(body, "curatorNote").trim();
    if (!curatorNote) return c.text("Calibration note is required", 400);
    const evaluationCase = engine.promoteAnswerFeedback(
      traceId,
      curatorNote,
    );
    if (!evaluationCase) return c.text("Feedback cannot be promoted", 409);
    return c.redirect(
      `/quality?ok=${encodeURIComponent("已加入待校准评测集，等待人工确认标准答案")}`,
    );
  });

  app.post("/quality/:traceId/resolve", async (c) => {
    const traceId = c.req.param("traceId");
    const review = engine.answerFeedbackReviews().find((item) => item.trace.id === traceId);
    if (!review) return c.notFound();
    const body = await c.req.parseBody();
    const resolutionNote = str(body, "resolutionNote").trim();
    if (!resolutionNote) return c.text("Resolution note is required", 400);
    const feedback = engine.resolveAnswerFeedback(
      traceId,
      resolutionNote,
    );
    if (!feedback) return c.text("Feedback already resolved", 409);
    return c.redirect(`/quality?ok=${encodeURIComponent("反馈已标记为解决")}`);
  });

  // ---- guided first-run setup --------------------------------------------

  app.get("/setup", async (c) => {
    const setup = await getSetupContext();
    return c.html(
      await setupLayout(
        await setupView({
          ...setup,
          models: await getModels(),
          flashMsg: c.req.query("ok") ?? undefined,
        }),
      ),
    );
  });

  app.post("/setup/data-directory/keep", async (c) => {
    const status = await getFirstRunDataDirectory();
    if (!status) return c.redirect("/setup");
    saveSettings({ onboardingStartedAt: Date.now() });
    return c.redirect("/setup");
  });

  app.post("/setup/data-directory", async (c) => {
    const status = await getFirstRunDataDirectory();
    if (!status || !opts.dataDirectory) return c.redirect("/setup");
    const body = await c.req.parseBody();
    if (!checkbox(body, "confirmMigration")) {
      return c.redirect(`/setup?ok=${encodeURIComponent("请选择确认项后再更改数据位置")}`);
    }
    try {
      await opts.dataDirectory.scheduleMigration({
        destination: str(body, "dataDirectory"),
        initializeGit: checkbox(body, "initializeGit"),
      });
      const next = await opts.dataDirectory.status();
      if (next.restartable && opts.onServiceRestart) {
        opts.onServiceRestart();
        return c.html(await restartingView(instanceId, {
          destination: "/setup",
          eyebrow: "01 · Data",
          title: "正在准备新的数据位置",
          message: "服务会安全停止，复制并校验首次启动文件，然后从新位置继续设置。",
        }));
      }
      return c.redirect(`/setup?ok=${encodeURIComponent("新位置已保存；请停止后重新运行 bun start")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.redirect(`/setup?ok=${encodeURIComponent(`无法使用新位置：${message}`)}`);
    }
  });

  app.post("/setup/providers/refresh", (c) => {
    resetProviderDiagnostics();
    return c.redirect("/setup");
  });

  app.post("/setup/ai/codex/login", (c) => {
    if (!opts.codexSetup) {
      return c.redirect(`/setup?ok=${encodeURIComponent("当前运行方式未接入 ChatGPT 登录")}`);
    }
    startCodexLogin();
    return c.redirect(`/setup?ok=${encodeURIComponent("正在打开 ChatGPT 登录")}`);
  });

  app.get("/setup/ai/codex/session", (c) => {
    c.header("cache-control", "no-store");
    if (codexLoginError) return c.json({ state: "failed", message: codexLoginError });
    const session = getCodexLogin();
    persistReadyCodex(session);
    return c.json(session);
  });

  app.post("/setup/ai/codex/cancel", (c) => {
    codexLoginError = undefined;
    opts.codexSetup?.cancelDeviceLogin();
    return c.redirect("/setup");
  });

  app.post("/setup/ai", async (c) => {
    const body = await c.req.parseBody();
    const provider = str(body, "provider");
    const selectedProvider = (await getProviders()).find(
      (candidate) => candidate.id === provider,
    );
    if (!selectedProvider?.available) {
      if (provider === "codex" && isCodexInstalled()) {
        return c.redirect(
          `/setup?ok=${encodeURIComponent("HomeAgent 尚未连接当前 Codex 账号，请先完成连接")}`,
        );
      }
      return c.redirect(`/setup?ok=${encodeURIComponent("所选 AI 尚未安装或无法运行")}`);
    }
    if (!providerSupportsOrdinaryCompletion(provider)) {
      return c.redirect(`/setup?ok=${encodeURIComponent("所选 AI 无法安全关闭工具，只能用于显式任务")}`);
    }
    const model = str(body, "model");
    const models = await getModels();
    if (model && !(models[provider] ?? []).includes(model)) {
      return c.redirect(`/setup?ok=${encodeURIComponent("所选模型不属于这个 AI，请重新选择")}`);
    }
    saveSettings({ defaultProvider: provider, defaultModel: model });
    return c.redirect("/setup");
  });

  app.post("/setup/feishu/skip", async (c) => {
    const setup = await getSetupContext();
    if (!setup.snapshot.storageReady || !setup.snapshot.selectedProviderReady) {
      return c.redirect(`/setup?ok=${encodeURIComponent("请先确认数据位置并连接一个可用的 AI CLI")}`);
    }
    saveSettings({ onboardingCompletedAt: Date.now() });
    return c.redirect(`/?ok=${encodeURIComponent("已进入本地模式；随时可在「飞书连接」页面配置机器人")}`);
  });

  app.post("/setup/feishu/automatic", async (c) => {
    const body = await c.req.parseBody();
    const returnTo = str(body, "returnTo") === "/integrations" ? "/integrations" : "/setup";
    if (!opts.larkSetup?.startAutomatic) {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("当前版本未检测到一键创建组件，请使用已有应用连接")}`);
    }
    const brand = str(body, "brand") === "lark" ? "lark" : "feishu";
    try {
      const session = await opts.larkSetup.startAutomatic(brand);
      return c.redirect(`${returnTo}?ok=${encodeURIComponent(session.message)}`);
    } catch {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("无法启动飞书应用创建，请检查网络后重试")}`);
    }
  });

  app.get("/setup/feishu/session", async (c) => {
    c.header("cache-control", "no-store");
    const session = getProvisioning();
    if (session.state === "ready") {
      const status = await getLarkStatus();
      persistVerifiedBot(status);
    }
    return c.json(session);
  });

  app.post("/setup/feishu/external-sharing/start", async (c) => {
    const body = await c.req.parseBody();
    const returnTo = str(body, "returnTo") === "/integrations" ? "/integrations" : "/setup";
    const status = await getLarkStatus();
    if (
      status.state !== "ready"
      || !status.verified
      || !status.appId
      || status.brand === "lark"
    ) {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("请先完成飞书机器人连接，再配置对外共享")}`);
    }
    saveSettings({
      feishuExternalSharingAppId: status.appId,
      feishuExternalSharingStartedAt: Date.now(),
      feishuExternalSharingVerifiedAt: 0,
      feishuExternalSharingVerifiedChatId: "",
      feishuExternalSharingSkippedAppId: "",
    });
    return c.redirect(`${returnTo}?ok=${encodeURIComponent("已开始验证；如提示需要重启，请先激活消息监听")}`);
  });

  app.post("/setup/feishu/external-sharing/skip", async (c) => {
    const body = await c.req.parseBody();
    const returnTo = str(body, "returnTo") === "/integrations" ? "/integrations" : "/setup";
    const status = await getLarkStatus();
    if (
      status.state !== "ready"
      || !status.verified
      || !status.appId
      || status.brand === "lark"
    ) {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("请先完成飞书机器人连接")}`);
    }
    saveSettings({
      feishuExternalSharingAppId: "",
      feishuExternalSharingStartedAt: 0,
      feishuExternalSharingVerifiedAt: 0,
      feishuExternalSharingVerifiedChatId: "",
      feishuExternalSharingSkippedAppId: status.appId,
    });
    return c.redirect(`${returnTo}?ok=${encodeURIComponent("当前机器人将暂时仅供企业内部使用")}`);
  });

  app.post("/setup/restart", async (c) => {
    const snapshot = await getHealth();
    const managed = snapshot.components.service?.details?.managed === true;
    if (!managed || !opts.onServiceRestart) {
      return c.redirect(`/setup?ok=${encodeURIComponent("当前为终端运行，请停止后重新执行 bun start")}`);
    }
    opts.onServiceRestart();
    return c.html(await restartingView(instanceId));
  });

  app.post("/setup/finish", async (c) => {
    const setup = await getSetupContext();
    if (setup.snapshot.current !== "done") {
      return c.redirect(`/setup?ok=${encodeURIComponent("请先完成 AI、飞书机器人和消息监听设置")}`);
    }
    saveSettings({ onboardingCompletedAt: Date.now() });
    return c.redirect("/");
  });

  // ---- data governance ---------------------------------------------------

  app.get("/governance", async (c) => {
    const spaces = engine.registry.list().map((meta) => {
      const index = engine.registry.store(meta.id).index();
      return {
        meta,
        pages: index.countPages(),
        raw: index.countRaw(),
        pending: index.countRaw(true),
        tasks: engine.tasks.list().filter((task) => task.space === meta.id).length,
        learning: engine.learning.listBySpace(meta.id).length,
      };
    });
    return c.html(
      await layout(
        "数据治理",
        [{ label: "数据治理" }],
        await governanceView(spaces, config().rawRetentionDays, c.req.query("ok") ?? undefined),
        "governance",
      ),
    );
  });

  app.get("/spaces/:space/export", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const archive = await engine.exportSpace(space);
    const filename = `${space.replace(/[^a-zA-Z0-9._-]+/g, "-")}.homeagent.json`;
    c.header("content-type", "application/json; charset=utf-8");
    c.header("content-disposition", `attachment; filename="${filename}"`);
    c.header("cache-control", "no-store");
    return c.body(JSON.stringify(archive, null, 2));
  });

  app.post("/spaces/:space/delete", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space) return c.notFound();
    try {
      const result = await engine.deleteSpace(space);
      const message = result.status === "deleted"
        ? `已删除 ${space}：${result.pagesDeleted} 个知识页、${result.rawDeleted} 条原始记录、${result.tasksDeleted} 个任务、${result.workItemsDeleted} 个工作项、${result.remindersDeleted} 个提醒、${result.learningPlansDeleted} 个学习计划`
        : `空间不存在：${space}`;
      return c.redirect(`/governance?ok=${encodeURIComponent(message)}`);
    } catch (err) {
      return c.redirect(`/governance?ok=${encodeURIComponent(`删除失败：${String(err)}`)}`);
    }
  });

  app.post("/governance/restore", async (c) => {
    try {
      const body = await c.req.parseBody();
      const upload = body.archive;
      if (!upload || typeof upload === "string") throw new Error("请选择 JSON 归档文件");
      if (upload.size > 50 * 1024 * 1024) throw new Error("归档文件不能超过 50 MB");
      const archive = JSON.parse(await upload.text()) as unknown;
      const restoredSpace = await engine.restoreSpace(archive);
      return c.redirect(`/governance?ok=${encodeURIComponent(`已恢复空间 ${restoredSpace}`)}`);
    } catch (err) {
      return c.redirect(`/governance?ok=${encodeURIComponent(`恢复失败：${String(err)}`)}`);
    }
  });

  app.post("/governance/prune", async (c) => {
    try {
      const report = await engine.pruneRawMessages(config().rawRetentionDays);
      const message = report.retentionDays === 0
        ? "原始消息保留为永久，未执行清理"
        : `已清理 ${report.deleted} 条超过 ${report.retentionDays} 天的已提炼消息`;
      return c.redirect(`/governance?ok=${encodeURIComponent(message)}`);
    } catch (err) {
      return c.redirect(`/governance?ok=${encodeURIComponent(`清理失败：${String(err)}`)}`);
    }
  });

  // ---- spaces / knowledge --------------------------------------------------

  app.get("/", async (c) => {
    c.header("Cache-Control", "no-store");
    const cfg = config();
    const metas = engine.registry.list();
    if (!cfg.onboardingCompletedAt) {
      const emptyInstall = metas.length === 0 && engine.agents.list().length === 0;
      const larkUnconfigured = opts.larkSetup
        ? !verifiedBotIdentity(await getLarkStatus())
        : false;
      if (emptyInstall || larkUnconfigured) return c.redirect("/setup");
    }
    const spaces = metas.map((meta) => {
      const idx = engine.registry.store(meta.id).index();
      return {
        meta,
        pages: idx.listPages().filter(isKnowledgeContentRef).length,
        pending: idx.countRaw(true),
      };
    });
    const pendingGroups = cfg.feishuAppId && cfg.feishuAppId !== cfg.feishuConnectionDisabledAppId
      ? engine.feishuBindings.list().filter((binding) =>
          binding.state === "pending_confirmation" && binding.boundAppId === cfg.feishuAppId
        ).length
      : 0;
    const liveTasks = engine.taskRuns.list(undefined, ["awaiting_approval", "queued", "running"]);
    const liveChats = engine.chatRuns.list(undefined, ["queued", "running"]);
    const activity = buildAgentActivity(engine.agents.list(), liveTasks, liveChats);
    return c.html(await layout("首页", [{ label: "首页" }], await spaceListView(
      spaces, homeDecisions(engine, liveTasks, liveChats), activity.activeRuns, cfg.feishuBotName || "HomeAgent", pendingGroups,
    ), "spaces"));
  });

  app.get("/spaces/:space", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const pages = await engine.listPages(space);
    const index = engine.registry.store(space).index();
    const quarantineCount = (await engine.listQuarantines(space)).length;
    const meta = engine.registry.get(space);
    const title = meta?.name?.trim() || space;
    const topLevelMapLinks = (await engine.getPage(space, "index"))?.links;
    const batch = c.req.query("materialBatch");
    const imported = batch ? readMaterialSources(space, index, batch, c.req.queries("file") ?? []) : [];
    return c.html(
      await layout(
        title,
        [{ label: "首页", href: "/" }, { label: title }],
        await spaceDetailView(
          space,
          pages,
          { raw: index.countRaw(), pending: index.countRaw(true), failed: quarantineCount },
          meta,
          engine.agents.list(),
          c.req.query("ok") ?? undefined,
          topLevelMapLinks,
          imported.length ? await materialResults(space, batch!, imported, c.req.query("distill") === "1") : undefined,
        ),
        "spaces",
      ),
    );
  });

  app.post("/spaces/:space/agent", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const agentId = str(body, "agentId");
    try {
      engine.updateSpaceMeta(space, { agentId });
    } catch {
      return c.redirect(`/spaces/${encodeURIComponent(space)}?ok=${encodeURIComponent("保存失败：Agent Visibility 与空间类型不匹配")}`);
    }
    return c.redirect(`/spaces/${encodeURIComponent(space)}?ok=${encodeURIComponent("已保存空间 Agent")}`);
  });

  async function materialResults(space: SpaceId, batch: string, files: MaterialSources[], immediate: boolean) {
    const base = `/spaces/${encodeURIComponent(space)}`;
    const citations = engine.registry.store(space).index().knowledgePagesForRawGroups(files.map(file => file.rawIds));
    const progress = immediate ? await materialProgressView(engine, space, batch, files) : undefined;
    if (files.some(file => file.total !== undefined && file.rawIds.length < file.total)) {
      return materialReceiptView(base, batch, files.map(file => ({ ...file, total: file.total ?? file.rawIds.length,
        expansionBudget: file.expansionBudget ?? 0 })), "", immediate, citations, progress);
    }
    return progress ?? importedPagesView(base, files, citations);
  }

  app.get("/spaces/:space/materials/progress", async c => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const batch = c.req.query("materialBatch") ?? "";
    const files = readMaterialSources(space, engine.registry.store(space).index(), batch, c.req.queries("file") ?? []);
    if (!files.length) return c.notFound();
    c.header("cache-control", "no-store");
    return c.html(await materialProgressView(engine, space, batch, files));
  });

  app.post("/spaces/:space/materials/distill", async c => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const batch = c.req.query("materialBatch") ?? "";
    const files = readMaterialSources(space, engine.registry.store(space).index(), batch, c.req.queries("file") ?? []);
    const after = str(await c.req.parseBody(), "after");
    if (!files.length || !/^(?:pending|[a-f0-9]{64})$/u.test(after)) return c.text("导入回执无效", 400);
    engine.queueMaterialDream(space, batch, files.filter(file => !file.total || file.rawIds.length === file.total).flatMap(file => file.rawIds), after);
    return c.redirect(`/spaces/${encodeURIComponent(space)}?${materialSourcesQuery(batch, files, true)}`, 303);
  });

  app.post("/spaces/:space/materials", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody({ all: true });
    const spaceUrl = `/spaces/${encodeURIComponent(space)}`;
    const batch = body.materialBatch ?? randomUUID();
    const retry = body.materialSlot !== undefined;
    const slot = Number(body.materialSlot);
    const budget = Number(body.materialBudget);
    if (typeof batch !== "string" || !materialBatchPattern.test(batch)
      || (retry && (!Number.isInteger(slot) || slot < 0 || slot >= 20 || !Number.isSafeInteger(budget) || budget < 0
        || typeof body.materialIdentity !== "string" || !/^[a-f0-9]{64}$/u.test(body.materialIdentity) || Array.isArray(body.material)))) {
      return c.text("导入回执无效", 400);
    }
    let groups;
    try {
      groups = await prepareLocalMaterialGroups(body.material, opts.materialTextExtractor, retry ? [budget] : []);
    } catch (error) {
      const reason = error instanceof Error && ["请选择资料文件", "单个文件不能超过 20 MiB", "一次最多选择 20 份资料"].includes(error.message)
        ? error.message : "无法读取资料文件";
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}?ok=${encodeURIComponent(`导入失败：${reason}`)}`,
      );
    }
    const rawIds: string[] = [];
    const materials: PreparedLocalMaterial[] = [];
    const rows: MaterialReceipt[] = [];
    const scheduledIds = new Set(engine.listDreamRuns(space).filter(run => run.materialImport?.batch === batch)
      .flatMap(run => run.materialImport!.rawIds));
    for (const [index, group] of groups.entries()) {
      const original = group.materials[0]!;
      const identity = createHash("sha256").update(JSON.stringify([original.name, original.digest])).digest("hex");
      const row: MaterialReceipt = { name: original.name, slot: retry ? slot : index, identity, expansionBudget: group.expansionBudget, rawIds: [], total: group.materials.length };
      if (retry && identity !== body.materialIdentity) return c.text("请选择回执中对应的原文件", 400);
      rows.push(row);
      let workItemId: string | undefined;
      try {
        const partIds = group.materials.map((_, part) => localImportRawId(space, batch, row.slot, identity, part));
        const index = engine.registry.store(space).index();
        const previouslyScheduled = scheduledIds.size ? index.importedFileNames(partIds.filter(id => scheduledIds.has(id))) : undefined;
        for (const [part, material] of group.materials.entries()) {
          const localImportId = partIds[part]!;
          const id = previouslyScheduled?.has(localImportId) ? localImportId : await engine.rememberFile(
            { space, source: "manual", author: LOCAL_GOVERNANCE_ACTOR, workItemId, content: localMaterialRawContent(material) },
            { attachment: { kind: "file", ref: `sha256:${material.digest}`, name: material.name }, bytes: material.bytes },
            { localImportId, useCurrentWorkItem: part === 0 },
          );
          row.rawIds.push(id);
          if (part === 0 && group.materials.length > 1) workItemId = index.getRaw(id)?.workItemId;
        }
        for (const id of row.rawIds) rawIds.push(id);
        for (const material of group.materials) materials.push(material);
      } catch {
        // A failed projection can follow a committed journal write. A retry
        // with the same file identity repairs it without creating another Raw.
      }
    }
    const uploadCount = rows.filter(row => row.rawIds.length === row.total).length;
    const label = uploadCount === 1 ? "资料" : `${uploadCount} 份资料`;
    let detail = "等待提炼";
    const distillNow = checkbox(body, "distillNow");
    if (distillNow && rawIds.length) {
      engine.queueMaterialDream(space, batch, rawIds);
      detail = "可查看后台提炼进度";
    }
    const archiveMessages = materials
      .filter((material) => !material.archive && material.name.toLowerCase().endsWith(".zip"))
      .map((material) => material.content?.split("\n")[0]);
    if (archiveMessages.length > 0) detail += `；${archiveMessages.join("；")}`;
    const textParts = materials.filter(material => !material.archive && material.textPart).length;
    if (textParts > 0) detail += `；长资料已完整分为 ${textParts} 段正文`;
    const unreadable = materials.filter(material => !material.archive && material.content === null).length;
    if (unreadable > 0) detail += `；${unreadable} 份资料未提取到正文，原文件已完整保存`;
    if (uploadCount < rows.length || (body.materialBatch && (rows.length > 1 || retry))) {
      const index = engine.registry.store(space).index();
      const descriptors = Array.isArray(body.materialReturn) ? body.materialReturn : [body.materialReturn];
      const previous = retry ? readMaterialSources(space, index, batch, descriptors.filter((v): v is string => typeof v === "string")) : [];
      const receiptRows = previous.some(file => file.slot === slot && file.identity === rows[0]?.identity)
        ? previous.map(file => file.slot === slot ? rows[0]! : { ...file, total: file.total ?? file.rawIds.length,
          expansionBudget: file.expansionBudget ?? 0 }) : rows;
      const citations = index.knowledgePagesForRawGroups(receiptRows.map(row => row.rawIds));
      const progress = distillNow ? await materialProgressView(engine, space, batch, receiptRows) : undefined;
      const receipt = materialReceiptView(spaceUrl, batch, receiptRows, uploadCount ? detail : "", distillNow, citations, progress);
      return c.html(c.req.header("X-Material-Receipt") === "fragment" ? await receipt :
        await layout("资料导入回执", [{ label: "空间", href: spaceUrl }, { label: "资料导入回执" }], html`${receipt}${materialProgressScript}`, "spaces"));
    }
    const destination = rawIds.length === 1
      ? `/spaces/${encodeURIComponent(space)}/raw/${encodeURIComponent(rawIds[0]!)}`
      : `/spaces/${encodeURIComponent(space)}`;
    const message = `${uploadCount === 1 ? "资料已导入" : `已导入 ${label}`}，${detail}`;
    const receiptQuery = rawIds.length > 1 || distillNow ? "&" + materialSourcesQuery(batch, rows, distillNow).toString() : "";
    return c.redirect(`${destination}?ok=${encodeURIComponent(message)}${receiptQuery}`);
  });

  app.get("/spaces/:space/governance", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    return c.html(
      await layout(
        `空间规则与治理记录 · ${space}`,
        [
          { label: "首页", href: "/" },
          { label: space, href: `/spaces/${encodeURIComponent(space)}` },
          { label: "空间规则与治理记录" },
        ],
        await spaceGovernanceView(
          space,
          await engine.getSpaceGovernance(space),
          c.req.query("ok") ?? undefined,
        ),
        "spaces",
      ),
    );
  });

  app.post("/spaces/:space/governance/rules", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    try {
      const body = await c.req.parseBody();
      await engine.updateSpaceRules(
        space,
        {
          purpose: str(body, "purpose"),
          schema: str(body, "schema"),
        },
        LOCAL_GOVERNANCE_ACTOR,
      );
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/governance?ok=${encodeURIComponent("空间规则已保存")}`,
      );
    } catch (error) {
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/governance?ok=${encodeURIComponent(`保存失败：${String(error)}`)}`,
      );
    }
  });

  app.post("/spaces/:space/governance/rules/reset", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const target = str(body, "target");
    if (target !== "purpose" && target !== "schema") return c.notFound();
    try {
      await engine.resetSpaceRule(space, target, LOCAL_GOVERNANCE_ACTOR);
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/governance?ok=${encodeURIComponent(`已恢复默认 ${target}`)}`,
      );
    } catch (error) {
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/governance?ok=${encodeURIComponent(`恢复失败：${String(error)}`)}`,
      );
    }
  });

  app.post("/spaces/:space/pages/regenerate", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const slug = str(body, "slug");
    const model = engine.agentForSpace(space)?.model || undefined;
    try {
      const result = await engine.regenerateKnowledgePage(
        space,
        slug,
        LOCAL_GOVERNANCE_ACTOR,
        model,
      );
      if (result.status === "not_found") return c.notFound();
      const message = result.status === "regenerated"
        ? "知识页已重新生成"
        : `重新生成失败：${result.reason ?? "请查看提炼失败记录"}`;
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(slug)}?ok=${encodeURIComponent(message)}`,
      );
    } catch (error) {
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(slug)}?ok=${encodeURIComponent(`重新生成失败：${String(error)}`)}`,
      );
    }
  });

  app.post("/spaces/:space/pages/correct", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const slug = str(body, "slug");
    const correction = str(body, "correction");
    const model = engine.agentForSpace(space)?.model || undefined;
    try {
      const result = await engine.submitKnowledgeCorrection(
        space,
        slug,
        correction,
        LOCAL_GOVERNANCE_ACTOR,
        model,
      );
      if (result.status === "not_found") return c.notFound();
      const message = result.status === "regenerated"
        ? "人工纠错已保存，知识页已重新生成"
        : `纠错已保存，但重新生成失败：${result.reason ?? "请查看提炼失败记录"}`;
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(slug)}?ok=${encodeURIComponent(message)}`,
      );
    } catch (error) {
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(slug)}?ok=${encodeURIComponent(`提交纠错失败：${String(error)}`)}`,
      );
    }
  });

  app.post("/spaces/:space/pages/delete", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const slug = str(body, "slug");
    try {
      const result = await engine.deleteKnowledgePage(
        space,
        slug,
        LOCAL_GOVERNANCE_ACTOR,
      );
      if (result.status === "not_found") return c.notFound();
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}?ok=${encodeURIComponent("知识页已删除，原始来源仍保留")}`,
      );
    } catch (error) {
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(slug)}?ok=${encodeURIComponent(`删除失败：${String(error)}`)}`,
      );
    }
  });

  app.get("/spaces/:space/pages/:slug{.+}", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const slug = decodeURIComponent(c.req.param("slug"));
    const trace = await engine.getKnowledgePageTrace(space, slug);
    if (!trace) return c.notFound();
    const page = trace.page;
    if (page.slug !== slug) {
      return c.redirect(`/spaces/${encodeURIComponent(space)}/pages/${encodeURIComponent(page.slug)}`);
    }
    return c.html(
      await layout(
        page.title,
        [{ label: "首页", href: "/" }, { label: space, href: `/spaces/${encodeURIComponent(space)}` }, { label: page.title }],
        await pageView(space, page, c.req.query("ok") ?? undefined, trace),
        "spaces",
      ),
    );
  });

  app.get("/spaces/:space/raw", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const { before, after, id } = c.req.query();
    const direction = before !== undefined ? "before" : "after";
    const time = before ?? after;
    const cursor = time !== undefined && time.trim() && Number.isFinite(Number(time)) && id
      ? { direction, createdAt: Number(time), id } as const : undefined;
    if ((before !== undefined && after !== undefined) || ((time !== undefined || id !== undefined) && !cursor)) {
      return c.text("分页位置无效。", 400);
    }
    const page = engine.registry.store(space).index().listRawHistory(50, cursor);
    const name = engine.registry.get(space)?.name?.trim() || space;
    return c.html(
      await layout(
        `原始条目 · ${name}`,
        [{ label: "首页", href: "/" }, { label: name, href: `/spaces/${encodeURIComponent(space)}` }, { label: "原始条目" }],
        await rawListView(space, name, page, !!cursor),
        "spaces",
      ),
    );
  });

  app.get("/spaces/:space/raw/:id", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const detail = await engine.getRawGovernanceDetail(space, c.req.param("id"));
    if (!detail) return c.notFound();
    const batch = c.req.query("materialBatch");
    const files = batch && c.req.query("distill") === "1"
      ? readMaterialSources(space, engine.registry.store(space).index(), batch, c.req.queries("file") ?? []) : [];
    return c.html(
      await layout(
        `原始记录 · ${space}`,
        [
          { label: "首页", href: "/" },
          { label: space, href: `/spaces/${encodeURIComponent(space)}` },
          { label: "原始条目", href: `/spaces/${encodeURIComponent(space)}/raw` },
          { label: detail.raw.id },
        ],
        await rawGovernanceDetailView(
          space,
          detail,
          c.req.query("ok") ?? undefined,
          files.some(file => file.rawIds.includes(detail.raw.id)) ? await materialProgressView(engine, space, batch!, files) : undefined,
        ),
        "spaces",
      ),
    );
  });

  app.get("/spaces/:space/raw/:id/attachments/:index", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const index = Number(c.req.param("index"));
    if (!Number.isSafeInteger(index) || index < 0) return c.notFound();
    let source;
    try {
      source = engine.getRawSource(space, c.req.param("id"), index);
    } catch {
      return c.notFound();
    }
    if (!source) return c.notFound();
    const asciiName = source.name
      .replace(/[^\x20-\x7e]/gu, "_")
      .replace(/["\\]/gu, "_")
      .slice(0, 255) || "source";
    const encodedName = encodeURIComponent(
      source.name.replace(/[\uD800-\uDFFF]/gu, "�").slice(0, 255),
    );
    c.header("content-type", "application/octet-stream");
    c.header(
      "content-disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    );
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    return c.body(await Bun.file(source.path).arrayBuffer());
  });

  app.post("/spaces/:space/raw/:id/redistill", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const rawId = c.req.param("id");
    const model = engine.agentForSpace(space)?.model || undefined;
    try {
      const report = await engine.redistillRaw(
        space,
        rawId,
        LOCAL_GOVERNANCE_ACTOR,
        model,
      );
      const message = report.errors.length === 0
        ? `重新提炼完成：写入 ${report.pagesWritten} 个知识页`
        : `重新提炼未完全成功：${report.errors.join("; ")}`;
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/raw/${encodeURIComponent(rawId)}?ok=${encodeURIComponent(message)}`,
      );
    } catch (error) {
      if (!(await engine.getRawGovernanceDetail(space, rawId))) return c.notFound();
      return c.redirect(
        `/spaces/${encodeURIComponent(space)}/raw/${encodeURIComponent(rawId)}?ok=${encodeURIComponent(`重新提炼失败：${String(error)}`)}`,
      );
    }
  });

  app.get("/spaces/:space/quarantine", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    return c.html(
      await layout(
        `提炼失败恢复 · ${space}`,
        [{ label: "首页", href: "/" }, { label: space, href: `/spaces/${encodeURIComponent(space)}` }, { label: "提炼失败恢复" }],
        await quarantineView(space, await engine.listQuarantines(space), c.req.query("ok") ?? undefined),
        "spaces",
      ),
    );
  });

  app.post("/spaces/:space/quarantine/retry-all", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const model = engine.agentForSpace(space)?.model || undefined;
    const result = await engine.retryQuarantines(space, model);
    const message = result.total === 0
      ? "当前没有待恢复的提炼失败"
      : `已重试 ${result.total} 条：恢复成功 ${result.recovered} 条，仍失败 ${result.failed} 条`;
    return c.redirect(`/spaces/${encodeURIComponent(space)}/quarantine?ok=${encodeURIComponent(message)}`);
  });

  app.post("/spaces/:space/quarantine/:id/retry", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const id = c.req.param("id");
    const model = engine.agentForSpace(space)?.model || undefined;
    const result = await engine.retryQuarantine(space, id, model);
    if (result.status === "not_found") return c.notFound();
    const message = result.status === "recovered"
      ? "提炼失败恢复成功"
      : `重试失败：${result.reason ?? "请查看最新隔离记录"}`;
    return c.redirect(`/spaces/${encodeURIComponent(space)}/quarantine?ok=${encodeURIComponent(message)}`);
  });

  app.on(["GET", "POST"], "/spaces/:space/search", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const name = engine.registry.get(space)?.name?.trim() || space;
    const query = c.req.method === "POST"
      ? str(await c.req.parseBody(), "q").trim()
      : (c.req.query("q") ?? "").trim();
    const invalid = query.length > SPACE_SEARCH_QUERY_LIMIT;
    c.header("Cache-Control", "no-store");
    return c.html(await layout(`搜本空间 · ${name}`,
      [{ label: "首页", href: "/" }, { label: name, href: `/spaces/${encodeURIComponent(space)}` }, { label: "搜本空间" }],
      await spaceSearchView(space, engine.registry.store(space).index(), query, invalid), "spaces"), invalid ? 400 : 200);
  });

  app.on(["GET", "POST"], "/spaces/:space/ask", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    c.header("Cache-Control", "no-store");
    const spaceName = engine.registry.get(space)?.name?.trim() || space;
    const askPath = `/spaces/${encodeURIComponent(space)}/ask`;
    const traceId = c.req.query("traceId");
    let q: string | null = null;
    let result: AskResult | null = null;
    let feedbackRecorded = false;
    let failure: AskFailure | undefined;
    let note: string | undefined;
    let historyUrl: string | undefined;
    if (traceId !== undefined) {
      const trace = engine.answerTrace(traceId);
      if (!trace || !trace.spaces.includes(space)) return c.notFound();
      q = trace.question;
      if (trace.outcome === "succeeded" && trace.source && trace.answer !== undefined) {
        result = { answer: trace.answer, source: trace.source, citations: trace.citations, traceId: trace.id };
        feedbackRecorded = engine.quality.feedbackFor(trace.id) !== undefined;
      } else if (trace.spaces.length === 1 && (trace.outcome === "failed" || trace.outcome === "timed_out")) {
        failure = askFailure(trace.outcome === "timed_out" ? "timeout" : trace.error, trace.execution?.provider);
      } else return c.notFound();
      if (trace.questionTruncated || trace.answerTruncated) {
        note = "本页显示本机保存的节选。如需重新提问，请先核对或补全问题。";
      }
    } else if (c.req.query("unsaved") === "1") {
      note = "上次提问没有可重开的回答记录。可在此重新提问。";
    } else {
      const posted = c.req.method === "POST";
      const body = posted ? await c.req.parseBody() : undefined;
      q = body ? str(body, "q") : c.req.query("q") ?? null;
      if (q?.trim()) {
        const submissionId = body?.submissionId;
        if (submissionId !== undefined && (typeof submissionId !== "string"
          || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(submissionId))) {
          return c.text("提问表单标识无效，请重新打开提问页。", 400);
        }
        const submission = await spaceAskSubmissions.submit(space, q, submissionId);
        const trace = submission.traceId ? engine.answerTrace(submission.traceId) : undefined;
        result = submission.result ?? null;
        failure = submission.failure;
        const savedAnswer = trace?.outcome === "succeeded" && trace.source && trace.answer !== undefined;
        const savedFailure = trace?.spaces.length === 1 && (trace.outcome === "failed" || trace.outcome === "timed_out");
        if (trace && trace.spaces.includes(space) && (savedAnswer || savedFailure)) {
          historyUrl = `${askPath}?traceId=${encodeURIComponent(trace.id)}`;
          if (posted && (submission.reopened || (!trace.questionTruncated && !trace.answerTruncated))) return c.redirect(historyUrl, 303);
          if (trace.questionTruncated || trace.answerTruncated) {
            note = failure ? "此处已显示完整问题。重新打开时只能查看本机保存的节选。"
              : "此处已显示本次完整回答。重新打开时只能查看本机保存的节选。";
          }
        } else {
          historyUrl = `${askPath}?unsaved=1`;
          note = failure ? "本次问题未保存，重新打开前请复制需要保留的内容。"
            : "本次回答未保存，重新打开后无法找回。请在离开前复制需要的内容。";
        }
      }
    }
    if (historyUrl) c.header("Content-Location", historyUrl);
    return c.html(
      await layout(
        `向空间提问 · ${spaceName}`,
        [{ label: "首页", href: "/" }, { label: spaceName, href: `/spaces/${encodeURIComponent(space)}` }, { label: "向空间提问" }],
        await askView(
          space,
          q,
          result,
          c.req.query("ok") ?? undefined,
          feedbackRecorded,
          { note, historyUrl, failure },
        ),
        "spaces",
      ),
    );
  });

  app.post("/spaces/:space/ask/feedback", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const traceId = str(body, "traceId").trim();
    const kind = str(body, "kind").trim();
    if (!traceId || !isAnswerFeedbackKind(kind)) {
      return c.text("Invalid answer feedback", 400);
    }
    const trace = engine.answerTrace(traceId);
    if (!trace || !trace.spaces.includes(space)) return c.notFound();
    const feedback = engine.recordAnswerFeedback(traceId, space, kind);
    if (!feedback) return c.text("Feedback already recorded", 409);
    const params = new URLSearchParams({
      traceId,
      ok: "感谢反馈，已记录到本机质量闭环",
    });
    return c.redirect(`/spaces/${encodeURIComponent(space)}/ask?${params.toString()}`);
  });

  app.post("/spaces/:space/dream", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    // Per-space agent model, if assigned. Fire-and-forget.
    const model = engine.agentForSpace(space)?.model || undefined;
    void engine.runDreamCycle(space, { model }).catch(() => {});
    const query = new URLSearchParams({
      ok: "已触发知识提炼，正在后台运行，可在「运行状态」查看实时进度",
    });
    return c.redirect(`/spaces/${encodeURIComponent(space)}?${query.toString()}`);
  });

  app.post("/spaces/:space/maintenance", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    try {
      const report = await engine.runWikiMaintenanceCycle(space);
      const message = [
        `Wiki Maintenance 完成：扫描 ${report.scannedPages}/${report.totalPages} 页`,
        `发现 ${report.issues.length} 项问题`,
        report.truncated ? "报告已按安全上限截断" : undefined,
      ].filter(Boolean).join("，");
      const query = new URLSearchParams({ ok: message });
      return c.redirect(`/spaces/${encodeURIComponent(space)}?${query.toString()}`);
    } catch {
      const query = new URLSearchParams({ ok: "Wiki Maintenance 失败，请查看运行状态" });
      return c.redirect(`/spaces/${encodeURIComponent(space)}?${query.toString()}`);
    }
  });

  // ---- Skills --------------------------------------------------------------

  app.get("/skills", async (c) => {
    let catalog;
    try {
      catalog = await engine.skillCatalog.currentAsync();
    } catch {
      catalog = undefined;
    }
    return c.html(
      await layout(
        "Skills",
        [{ label: "Skills" }],
        skillInventoryView(
          buildSkillInventory(catalog, engine.agents.list()),
          c.req.query("ok") ?? undefined,
        ),
        "skills",
      ),
    );
  });

  // ---- Agents --------------------------------------------------------------

  app.post("/agent-skills/refresh", async (c) => {
    const body = await c.req.parseBody();
    const requested = typeof body.returnTo === "string" ? body.returnTo : "/agents";
    const returnTo = (requested.startsWith("/agents") || requested === "/skills")
      && !requested.startsWith("//")
      && !/[\r\n]/u.test(requested)
      ? requested
      : "/agents";
    const separator = returnTo.includes("?") ? "&" : "?";
    try {
      await engine.skillCatalog.currentAsync(true);
    } catch {
      return c.redirect(
        `${returnTo}${separator}ok=${encodeURIComponent("Skill 目录刷新失败；继续使用上次目录")}`,
      );
    }
    return c.redirect(
      `${returnTo}${separator}ok=${encodeURIComponent("Skill 目录已刷新")}`,
    );
  });

  app.get("/agents", async (c) => {
    const agents = engine.agents.list();
    const ok = c.req.query("ok") ?? undefined;
    if (agents[0] && c.req.query("view") !== "list") {
      const query = ok ? `?ok=${encodeURIComponent(ok)}` : "";
      return c.redirect(`/agents/${encodeURIComponent(agents[0].id)}${query}`);
    }
    return c.html(
      await layout(
        "Agent 助手",
        [{ label: "Agent 助手" }],
        await renderAgentWorkbench({ mode: "empty", flash: ok }),
        "agents",
      ),
    );
  });

  app.get("/agents/new", async (c) => {
    return c.html(
      await layout(
        "新建 Agent",
        [{ label: "Agent 助手", href: "/agents" }, { label: "新建" }],
        await renderAgentWorkbench({
          mode: "create",
          flash: c.req.query("ok") ?? undefined,
        }),
        "agents",
      ),
    );
  });

  app.get("/agents/activity", async (c) => {
    c.header("cache-control", "no-store");
    const agentId = c.req.query("agent");
    const selected = agentId ? engine.agents.get(agentId) : undefined;
    if (agentId && !selected) return c.notFound();
    const agents = engine.agents.list();
    const activity = buildAgentActivity(agents, engine.listTaskRuns(), engine.chatRuns.list());
    let recentHtml: string | null = null;
    if (selected) {
      const cfg = config();
      const activityRuns = engine.listAgentActivityRuns(selected.id, 100);
      const view = buildAgentWorkbench({
        agents, activity, mode: c.req.query("edit") === "1" ? "edit" : "overview", selected, providers: [], models: {},
        defaults: { provider: cfg.defaultProvider, model: cfg.defaultModel },
        bindings: [], runs: [], activityRuns, runTotal: activityRuns.length,
        runLimit: agentRunLimit(c.req.query("runs")),
      });
      recentHtml = String(await agentRecentRunsView(view));
    }
    return c.json({
      summary: activity.summary, activeCount: activity.activeCount, agents: activity.agents,
      overviewHtml: String(await agentActivityOverview(activity)), recentHtml,
    });
  });

  app.get("/agents/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const agent = engine.agents.get(id);
    if (!agent) return c.notFound();
    const ok = c.req.query("ok") ?? undefined;
    return c.html(
      await layout(
        agent.name,
        [{ label: "Agent 助手", href: "/agents" }, { label: agent.name }],
        await renderAgentWorkbench({
          mode: c.req.query("edit") === "1" ? "edit" : "overview",
          selected: agent,
          flash: ok,
          runLimit: agentRunLimit(c.req.query("runs")),
        }),
        "agents",
      ),
    );
  });

  app.post("/agents/:id/provider/recover", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const agent = engine.agents.get(id);
    if (!agent) return c.notFound();
    const recoveryResult = (ok: string) => agentDetailUrl(id, { edit: c.req.query("edit") === "1", ok });

    if (agent.provider === "codex") {
      try {
        opts.codexSetup?.prepareLocalAuthentication?.();
      } catch {
        // Detection below decides whether the existing HomeAgent identity is usable.
      }
    }

    resetProviderDiagnostics();
    let provider: DetectedProvider | undefined;
    try {
      provider = agent.provider === "codex" && agent.executionMode !== "local-full-access"
        ? await probeCodexIsolation()
        : (await getProviders()).find((item) => item.id === agent.provider);
    } catch {
      return c.redirect(
        recoveryResult("Provider 检测暂时失败，请稍后重试"),
      );
    }

    if (provider?.available && agent.executionMode === "local-full-access") {
      return c.redirect(recoveryResult("CLI 连接可用；本机完全访问不启用沙箱，确认范围及实际模型调用请分别核验"));
    }
    if (provider?.available && provider.id === "codex" && provider.nativeSessions === false) {
      return c.redirect(recoveryResult("CLI 连接可用，但原生话题隔离仍未通过；请查看具体检查原因"));
    }
    if (provider?.available) {
      return c.redirect(
        recoveryResult("Provider 已恢复，可以继续使用"),
      );
    }

    if (
      agent.provider === "codex"
      && provider?.detail === CODEX_AUTH_UNAVAILABLE_DETAIL
      && opts.codexSetup
      && isCodexInstalled()
    ) {
      startCodexLogin();
      return c.redirect(
        `/setup?ok=${encodeURIComponent("正在打开 ChatGPT 登录")}`,
      );
    }

    return c.redirect(
      recoveryResult("重新检测完成；CLI 仍不可用，请按提示修复后重试"),
    );
  });

  app.post("/agents/:id/provider/windows-sandbox", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const agent = engine.agents.get(id);
    if (!agent) return c.notFound();
    const recoveryResult = (ok: string) => agentDetailUrl(id, { edit: c.req.query("edit") === "1", ok });
    if (agent.provider !== "codex") return c.notFound();
    if (agent.executionMode === "local-full-access") return c.text("当前使用本机完全访问，不需要设置 Windows 沙箱。", 409);

    resetProviderDiagnostics();
    let provider: DetectedProvider | undefined;
    try {
      provider = await probeCodexIsolation();
    } catch {
      return c.redirect(
        recoveryResult("Codex 检测暂时失败，请稍后重试"),
      );
    }
    if (provider?.available && provider.nativeSessions === true) {
      return c.redirect(recoveryResult("机器隔离探测已通过；实际运行仍检查 Workdir、Skill 和模型调用"));
    }
    if (
      !provider?.available
      || provider.nativeSessionIssue !== "windows-elevated-sandbox-required"
      || !opts.codexSetup?.startWindowsSandboxSetup
    ) {
      return c.redirect(
        recoveryResult("当前问题无法通过 Windows 安全沙箱设置修复，请重新检测 Provider"),
      );
    }

    let session: CodexWindowsSandboxSetupSession;
    try {
      session = await opts.codexSetup.startWindowsSandboxSetup();
    } catch {
      session = { state: "failed", message: "Windows 安全沙箱设置未完成，请重试" };
    }
    if (session.state === "ready") {
      resetProviderDiagnostics();
      return c.redirect(
        recoveryResult("Windows 安全沙箱设置已完成，正在重新检测 Codex"),
      );
    }
    if (session.state === "starting" || session.state === "waiting_for_user") {
      return c.redirect(
        recoveryResult("请在 Windows 系统窗口中批准管理员授权；完成后本页会自动重新检测"),
      );
    }
    return c.redirect(
      recoveryResult("Windows 安全沙箱设置未完成，请重试"),
    );
  });

  app.get("/agents/:id/provider/windows-sandbox/session", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const agent = engine.agents.get(id);
    if (!agent || agent.provider !== "codex") return c.notFound();
    if (agent.executionMode === "local-full-access") return c.json({ state: "idle", message: "当前使用本机完全访问，沙箱检查不适用。" });

    const session = getCodexWindowsSandbox();
    let result = session;
    if (session.state === "ready") {
      resetProviderDiagnostics();
      try {
        const provider = await probeCodexIsolation();
        result = provider?.available && provider.nativeSessions === true
          ? { state: "ready", message: "机器隔离探测已通过；实际运行仍检查 Workdir、Skill 和模型调用" }
          : {
              state: "failed",
              message: "Windows 安全沙箱已完成，但 Codex 安全验证仍未通过，请重新检测",
            };
      } catch {
        result = {
          state: "failed",
          message: "Codex 安全验证暂时失败，请重新检测",
        };
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json(result);
  });

  app.post("/agents", async (c) => {
    const body = await c.req.parseBody({ all: true });
    const cfg = config();
    const providers = await getProviders();
    const values = agentValuesFromBody(
      body,
      editorValuesFor(
        null,
        providers,
        { provider: cfg.defaultProvider, model: cfg.defaultModel },
      ),
    );
    const catalog = await engine.skillCatalog.currentAsync();
    const validation = validateAgentEditor(values, {
      providers,
      models: await getModels(),
      defaults: { provider: cfg.defaultProvider, model: cfg.defaultModel },
      current: null,
      catalog,
    });
    if (!validation.ok) {
      return c.html(
        await layout(
          "新建 Agent",
          [{ label: "Agent 助手", href: "/agents" }, { label: "新建" }],
          await renderAgentWorkbench({
            mode: "create",
            values,
            errors: validation.errors,
            formError: "请修正标记的字段后再创建。",
          }),
          "agents",
        ),
        422,
      );
    }
    const agent = engine.agents.create(agentInputForEditor(values, catalog, null));
    if (agent.executionMode === "local-full-access") return c.redirect(localExecutionConfirmationUrl(agent.id, agent.publishedRevisionId!));
    return c.redirect(
      `/agents/${encodeURIComponent(agent.id)}?ok=${encodeURIComponent("已创建")}`,
    );
  });

  app.post("/agents/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const current = engine.agents.get(id);
    if (!current) return c.notFound();
    const body = await c.req.parseBody({ all: true });
    const cfg = config();
    const providers = await getProviders();
    const values = agentValuesFromBody(
      body,
      editorValuesFor(
        current,
        providers,
        { provider: cfg.defaultProvider, model: cfg.defaultModel },
      ),
    );
    const catalog = await engine.skillCatalog.currentAsync();
    const validation = validateAgentEditor(values, {
      providers,
      models: await getModels(),
      defaults: { provider: cfg.defaultProvider, model: cfg.defaultModel },
      current,
      draft: engine.agents.getDraft(id),
      catalog,
    });
    if (!validation.ok) {
      return c.html(
        await layout(
          current.name,
          [{ label: "Agent 助手", href: "/agents" }, { label: current.name }],
          await renderAgentWorkbench({
            mode: "edit",
            selected: engine.agents.get(id) ?? current,
            values,
            errors: validation.errors,
            formError: "请修正标记的字段后再保存。",
          }),
          "agents",
        ),
        422,
      );
    }
    const action = str(body, "agentAction");
    const expectedHeadRevisionId = str(body, "expectedHeadRevisionId") || undefined;
    let successMessage = "已保存并发布";
    try {
      const input = agentInputForEditor(values, catalog, current);
      if (action !== "draft" && action !== "publish") {
        throw new Error("未知的 Agent 生命周期操作，请刷新后重试");
      }
      if (!expectedHeadRevisionId) {
        throw new Error("缺少 Agent 版本校验信息，请刷新后重试");
      }
      if (action === "draft") {
        engine.saveAgentDraft(id, input, expectedHeadRevisionId);
        successMessage = "草稿已保存，线上版本未变化";
      } else if (action === "publish") {
        const draft = engine.saveAgentDraft(id, input, expectedHeadRevisionId);
        if (draft?.snapshot.executionMode === "local-full-access") return c.redirect(localExecutionConfirmationUrl(id, draft.id));
        if (!draft || !engine.releaseAgent(id, draft.id, draft.id)) {
          throw new Error("没有可发布的 Agent 草稿");
        }
        successMessage = "新版本已发布";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "保存失败";
      const visibilityConflict = message.includes("解除") || message.includes("绑定");
      return c.html(
        await layout(
          current.name,
          [{ label: "Agent 助手", href: "/agents" }, { label: current.name }],
          await renderAgentWorkbench({
            mode: "edit",
            selected: engine.agents.get(id) ?? current,
            values,
            errors: visibilityConflict ? { visibility: message } : {},
            formError: visibilityConflict ? "当前绑定与新的 Visibility 不兼容。" : message,
            expectedHeadRevisionId: message.includes("版本已变化")
              ? expectedHeadRevisionId
              : undefined,
          }),
          "agents",
        ),
        409,
      );
    }
    return c.redirect(
      agentDetailUrl(id, { edit: action === "draft", ok: successMessage }),
    );
  });

  app.post("/agents/:id/revisions/:revisionId/rollback", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const revisionId = decodeURIComponent(c.req.param("revisionId"));
    const current = engine.agents.get(id);
    if (!current) return c.notFound();
    const body = await c.req.parseBody({ all: true });
    const expectedHeadRevisionId = str(body, "expectedHeadRevisionId") || undefined;
    try {
      if (!expectedHeadRevisionId) {
        throw new Error("缺少 Agent 版本校验信息，请刷新后重试");
      }
      const target = engine.agents.listRevisions(id).find(revision => revision.id === revisionId);
      if (target?.snapshot.executionMode === "local-full-access") {
        if (engine.agents.listRevisions(id)[0]?.id !== expectedHeadRevisionId) throw new Error("Agent 版本已变化，请刷新后重试");
        return c.redirect(localExecutionConfirmationUrl(id, revisionId));
      }
      const rolledBack = engine.rollbackAgent(id, revisionId, expectedHeadRevisionId);
      if (!rolledBack) return c.notFound();
      return c.redirect(
        `/agents/${encodeURIComponent(id)}?ok=${encodeURIComponent("历史版本已作为新版本发布")}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "回滚失败";
      return c.html(
        await layout(
          current.name,
          [{ label: "Agent 助手", href: "/agents" }, { label: current.name }],
          await renderAgentWorkbench({
            mode: "edit",
            selected: engine.agents.get(id) ?? current,
            formError: message,
            expectedHeadRevisionId: message.includes("版本已变化")
              ? expectedHeadRevisionId
              : undefined,
          }),
          "agents",
        ),
        409,
      );
    }
  });

  app.post("/agents/:id/delete", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const current = engine.agents.get(id);
    if (!current) return c.notFound();
    try {
      const result = engine.removeAgentAndUnbind(id)!;
      const suffix = result.bindings.length > 0
        ? `，已解除 ${result.bindings.length} 个空间绑定`
        : "";
      return c.redirect(`/agents?ok=${encodeURIComponent(`已删除${suffix}`)}`);
    } catch (error) {
      const message = error instanceof Error && error.message.includes("awaiting approval")
        ? "删除失败：此 Agent 仍有待审批任务，请先批准、拒绝或撤销申请。"
        : "删除失败：配置暂时无法保存，Agent 已保留，请重试。";
      return c.html(
        await layout(
          current.name,
          [{ label: "Agent 助手", href: "/agents" }, { label: current.name }],
          await renderAgentWorkbench({
            mode: "edit",
            selected: current,
            formError: message,
          }),
          "agents",
        ),
        500,
      );
    }
  });

  // ---- Chat Run live events ------------------------------------------------

  app.get("/api/chats/runs/:runId/snapshot", (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.chatRuns.get(runId);
    if (!run) return c.notFound();
    c.header("cache-control", "no-store");
    return c.json({ run, events: engine.runEvents.list(runId) });
  });

  app.get("/api/chats/runs/:runId/events", (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.chatRuns.get(runId);
    if (!run) return c.notFound();
    const headerSeq = Number(c.req.header("last-event-id") ?? "0");
    const querySeq = Number(c.req.query("after") ?? "0");
    const afterSeq = Math.max(
      Number.isSafeInteger(headerSeq) && headerSeq >= 0 ? headerSeq : 0,
      Number.isSafeInteger(querySeq) && querySeq >= 0 ? querySeq : 0,
    );
    c.header("cache-control", "no-cache, no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      let lastSeq = afterSeq;
      let closed = false;
      let wake: (() => void) | undefined;
      const inbox: import("@homeagent/shared").RunEvent[] = [];
      const write = async (event: import("@homeagent/shared").RunEvent) => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
        if (["run.succeeded", "run.failed", "run.cancelled", "run.timed_out"].includes(event.kind)) closed = true;
      };
      const unsubscribe = engine.runEvents.subscribe(runId, (event) => {
        inbox.push(event);
        wake?.();
        wake = undefined;
      });
      try {
        for (const event of engine.runEvents.list(runId, lastSeq)) await write(event);
        const latest = engine.chatRuns.get(runId);
        if (latest && !["queued", "running"].includes(latest.status)) closed = true;
        let lastActivityAt = Date.now();
        while (!closed && !stream.aborted) {
          inbox.sort((left, right) => left.seq - right.seq);
          while (inbox.length > 0) {
            await write(inbox.shift()!);
            lastActivityAt = Date.now();
          }
          if (closed) break;
          if (Date.now() - lastActivityAt >= 25_000) {
            await stream.write(": keepalive\n\n");
            lastActivityAt = Date.now();
          }
          await Promise.race([
            new Promise<void>((resolve) => { wake = resolve; }),
            stream.sleep(1_000),
          ]);
        }
        inbox.sort((left, right) => left.seq - right.seq);
        while (inbox.length > 0) await write(inbox.shift()!);
      } finally {
        unsubscribe();
      }
    });
  });

  // ---- Chat Runs -----------------------------------------------------------

  const chatDeliveryRetries = new Map<string, Promise<ChatRun>>();
  const chatDeliveryActive = (run: ChatRun): boolean => run.status === "succeeded" && run.delivery.status !== "sent"
    && (chatDeliveryRetries.has(run.id) || (run.delivery.status === "pending" && engine.runScheduler.isRunning(run.id)));

  app.get("/chats/runs/:runId/status", (c) => {
    c.header("cache-control", "no-store");
    const run = engine.chatRuns.get(c.req.param("runId"));
    return run ? c.json({
      status: run.status,
      delivery: { status: run.delivery.status, attempts: run.delivery.attempts },
      cancelRequested: run.cancelRequestedAt !== undefined,
      deliveryActive: chatDeliveryActive(run),
    }) : c.notFound();
  });

  app.get("/chats/runs/:runId", async (c) => {
    c.header("cache-control", "no-store");
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.chatRuns.get(runId);
    if (!run) return c.notFound();
    const ok = c.req.query("ok") ?? undefined;
    return c.html(
      await layout(
        "对话详情",
        [
          ...(run.agentId
            ? [{
                label: "Agent 助手",
                href: `/agents/${encodeURIComponent(run.agentId)}`,
              }]
            : []),
          { label: "对话详情" },
        ],
        await chatRunView(
          run,
          ok,
          engine.runScheduler.queueInfo(run.id),
          engine.quality.rerunsForChatRun(run.id),
          localExecutionRunStatus(engine, run.space, run.agentId, run.executionPlan, "chat"),
          chatDeliveryActive(run),
        ),
        "agents",
      ),
    );
  });

  app.post("/chats/runs/:runId/retry", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.chatRuns.get(runId);
    if (!run) return c.notFound();
    const back = (message: string, id = runId) => c.redirect(`/chats/runs/${encodeURIComponent(id)}?ok=${encodeURIComponent(message)}`);
    const retry = opts.onChatRunRetry;
    try {
      if (run.status === "succeeded") {
        if (run.delivery.status === "sent") return back("回答已经发送");
        if (run.delivery.attachmentUnavailable) return back("原附件未随归档保存，无法补发这条回答");
        let pending = chatDeliveryRetries.get(runId);
        if (!pending) {
          if (chatDeliveryActive(run)) return back("回答正在投递，请稍后查看");
          if (!run.output) return back("没有可补发的已保存回答");
          if (!retry) return back("飞书重试通道未配置");
          pending = Promise.resolve().then(() => retry(runId)).finally(() => chatDeliveryRetries.delete(runId));
          chatDeliveryRetries.set(runId, pending);
        }
        const result = await pending;
        return back({ sent: "回答已经发送", pending: "投递结果待确认", failed: "投递仍然失败，请查看投递状态" }[result.delivery.status]);
      }
      if (run.status === "queued" || run.status === "running") return back("本次运行尚未结束");
      if (!retry) return back("飞书重试通道未配置");
      const retried = await retry(runId);
      return back("文本回答已重试", retried.id);
    } catch (err) {
      log.warn("chat run retry failed", { runId, err: String(err) });
      return back("重试失败，请查看错误后再试");
    }
  });

  app.post("/chats/runs/:runId/evaluate", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    if (!engine.chatRuns.get(runId)) return c.notFound();
    try {
      const rerun = await engine.rerunChatRunForEvaluation(runId);
      return c.redirect(
        `/chats/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent(`重新评测已完成：${rerun.candidateTraceId}`)}`,
      );
    } catch (error) {
      log.warn("chat evaluation rerun failed", { runId, err: String(error) });
      return c.redirect(
        `/chats/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("重新评测失败，请查看运行状态后重试")}`,
      );
    }
  });

  app.post("/chats/runs/:runId/cancel", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    if (!engine.chatRuns.get(runId)) return c.notFound();
    const cancelled = opts.onChatRunCancel?.(runId) ?? false;
    const message = cancelled ? "已发送取消请求" : "该运行已结束，无法取消";
    return c.redirect(
      `/chats/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent(message)}`,
    );
  });

  // ---- Work context -------------------------------------------------------

  const workList = (value: string): string[] => value
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .filter(Boolean);

  app.get("/work", async (c) => {
    c.header("cache-control", "no-store");
    const ok = c.req.query("ok") ?? undefined;
    const items = engine.workItems.list();
    const spaces = engine.registry.list();
    const creating = c.req.query("new") === "1";
    const view = creating
      ? workItemsView(items, null, spaces, [], undefined, ok)
      : workIndexView(items, spaces, ok, workAttentionIndex(engine, items));
    return c.html(await layout(
      "工作事项",
      creating ? [{ label: "工作事项", href: "/work" }, { label: "新建" }] : [{ label: "工作事项" }],
      await view,
      "work",
    ));
  });

  app.get("/work/:id", async (c) => {
    c.header("cache-control", "no-store");
    const id = decodeURIComponent(c.req.param("id"));
    const item = engine.workItems.get(id);
    if (!item) return c.notFound();
    const ok = c.req.query("ok") ?? undefined;
    const detail = workAttentionDetail(engine, item);
    const spaces = engine.registry.list();
    return c.html(await layout(
      item.title,
      [{ label: "工作事项", href: "/work" }, { label: item.title }],
      await workItemsView(
        engine.workItems.list(),
        item,
        spaces,
        detail.actions,
        engine.workContinuations.policyFor(item.id, item.space),
        ok,
        { attention: detail.attention, taskRunBelongs: detail.taskRunBelongs,
          unrelatedChatRunIds: detail.unrelatedChatRunIds, currentIds: spaces.flatMap(space => {
            const current = engine.workItems.currentForSpace(space.id); return current ? [current.id] : [];
          }), inputs: engine.workDispatch.list(item.space).filter(input => input.workItemId === item.id
            && !["settled", "cancelled"].includes(input.state)),
          chatRuns: detail.chatRuns, plan: detail.plan },
      ),
      "work",
    ));
  });

  async function saveWorkItem(c: Context, id?: string) {
    const item = id ? engine.workItems.get(id) : undefined;
    if (id && !item) return c.notFound();
    const body = await c.req.parseBody();
    const reviewed = body.reviewedPlanRevision !== undefined;
    const planRevision = str(body, reviewed ? "reviewedPlanRevision" : "planRevision");
    const planProgress = str(body, reviewed ? "reviewedPlanProgress" : "planProgress");
    const space = item?.space ?? str(body, "space").trim();
    try {
      if (!item && (!isSpaceId(space) || !engine.registry.has(space))) throw new Error("invalid work item space");
      const input = {
        space, title: str(body, "title"), brief: str(body, "brief"), runbook: str(body, "runbook"),
        phase: (str(body, "phase") || (item ? "" : "active")) as WorkItemPhase, summary: str(body, "summary"),
        blockers: workList(str(body, "blockers")),
        nextActions: item?.planRef ? str(body, "nextActions").split(/\r?\n\s*\r?\n/u).map(value => value.trim()).filter(Boolean)
          : workList(str(body, "nextActions")),
      };
      const saved = item
        ? engine.updateWorkItem(item.id, input, item.planRef ? Number(planRevision) : undefined, item.planRef ? planProgress : undefined)
        : engine.workItems.create(input);
      return c.redirect(`/work/${encodeURIComponent(saved.id)}?ok=${encodeURIComponent(item ? "工作上下文已保存" : "已创建并设为当前工作项")}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      const errors: Record<string, { field?: string; message: string; planConflict?: boolean }> = {
        "invalid work item space": { field: "space", message: "请选择有效空间。" },
        "work item title is required": { field: "title", message: "请输入事项标题。" },
        "invalid work item phase": { field: "phase", message: "请选择有效阶段。" },
        "当前步骤正在执行或等待验收，可以修改后续步骤": { field: "nextActions", message: "当前步骤正在执行或等待验收，可以修改后续步骤。" },
      };
      const conflict = reason === "计划已更新，请刷新后保存" || reason === "事项进展已更新，请刷新后保存" || reason === "Work plan boundary changed";
      const draft: EditorSubmission = { values: { ...body, planRevision, planProgress },
        ...(conflict ? { planConflict: true, message: "计划或执行进展已更新。请核对下方当前内容，合并你的草稿后保存。" }
          : errors[reason] ?? { message: "工作事项保存失败，请重试。" }) };
      const current = item && engine.workItems.get(item.id);
      const plan = current?.planRef ? engine.getWorkPlanView(current.id) : undefined;
      const view = await workItemsView(engine.workItems.list(), current ?? null, engine.registry.list(), [], undefined, undefined,
        plan ? { currentIds: [], inputs: [], chatRuns: [], plan } : undefined, draft);
      c.header("Cache-Control", "no-store");
      return c.html(await layout("工作事项", [{ label: "工作事项", href: "/work" }, { label: current?.title ?? "新建" }], view, "work"),
        conflict ? 409 : draft.field ? 422 : 500);
    }
  }
  app.post("/work", c => saveWorkItem(c));
  app.post("/work/:id", c => saveWorkItem(c, decodeURIComponent(c.req.param("id"))));

  app.post("/work/:id/activate", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!engine.workItems.get(id)) return c.notFound();
    try {
      engine.workItems.select(id);
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent("已设为当前工作项")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "切换失败";
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent(`切换失败：${message}`)}`);
    }
  });

  app.post("/work/:id/activity", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!engine.workItems.get(id)) return c.notFound();
    const body = await c.req.parseBody();
    const active = str(body, "active");
    if (active !== "true" && active !== "false") return c.text("无效的事项状态", 400);
    engine.workItems.update(id, { active: active === "true" });
    return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent(active === "true" ? "已继续后续执行" : "已暂停后续执行，当前运行继续完成")}`);
  });

  app.post("/work/:id/continuation", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!engine.workItems.get(id)) return c.notFound();
    const body = await c.req.parseBody();
    try {
      engine.configureWorkContinuation(id, str(body, "autoContinue") === "on");
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent("自动续跑设置已保存")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "保存失败";
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent(`保存失败：${message}`)}`);
    }
  });

  app.post("/work/:id/continue", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!engine.workItems.get(id)) return c.notFound();
    try {
      const started = await engine.startWorkContinuationAsync(id);
      const message = started.state === "awaiting_approval"
        ? "动作已冻结，等待审批"
        : "动作已进入执行队列";
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent(message)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "继续失败";
      return c.redirect(`/work/${encodeURIComponent(id)}?ok=${encodeURIComponent(`继续失败：${message}`)}`);
    }
  });

  app.post("/work/actions/:actionId/cancel", async (c) => {
    const actionId = decodeURIComponent(c.req.param("actionId"));
    const action = engine.workContinuations.get(actionId);
    if (!action) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const attempt = Number(str(body, "attempt"));
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new Error("动作尝试次数无效");
      }
      const cancelled = engine.cancelWorkAction(actionId, {
        runId: str(body, "runId") || null,
        attempt,
      });
      const message = cancelled ? "当前动作已取消" : "动作已经结束，无法取消";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(message)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "取消失败";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(`取消失败：${message}`)}`);
    }
  });

  app.post("/work/actions/:actionId/retry", async (c) => {
    const actionId = decodeURIComponent(c.req.param("actionId"));
    const action = engine.workContinuations.get(actionId);
    if (!action) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const attempt = Number(str(body, "attempt"));
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new Error("动作尝试次数无效");
      }
      const started = engine.retryWorkAction(actionId, {
        runId: str(body, "runId") || null,
        attempt,
      });
      const message = started.state === "awaiting_approval"
        ? "重试已冻结，等待审批"
        : "重试已进入执行队列";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(message)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "重试失败";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(`重试失败：${message}`)}`);
    }
  });

  app.post("/work/actions/:actionId/abandon", async (c) => {
    const actionId = decodeURIComponent(c.req.param("actionId"));
    const action = engine.workContinuations.get(actionId);
    if (!action) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const attempt = Number(str(body, "attempt"));
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new Error("动作尝试次数无效");
      }
      engine.abandonWorkAction(actionId, {
        runId: str(body, "runId") || null,
        attempt,
      });
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent("已放弃受阻动作，可按新的下一步继续")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "放弃失败";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(`放弃失败：${message}`)}`);
    }
  });

  app.post("/work/actions/:actionId/accept", async (c) => {
    const actionId = decodeURIComponent(c.req.param("actionId"));
    const action = engine.workContinuations.get(actionId);
    if (!action) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const runId = str(body, "runId");
      if (!runId) throw new Error("待验收 Run 不能为空");
      engine.acceptWorkAction(actionId, runId, "local-admin");
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent("验收已接受，checkpoint 已写入")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "接受失败";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(`接受失败：${message}`)}`);
    }
  });

  app.post("/work/actions/:actionId/reject", async (c) => {
    const actionId = decodeURIComponent(c.req.param("actionId"));
    const action = engine.workContinuations.get(actionId);
    if (!action) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const runId = str(body, "runId");
      const reason = str(body, "reason");
      if (!runId) throw new Error("待验收 Run 不能为空");
      if (!reason) throw new Error("驳回原因不能为空");
      if (reason.length > 2_000) throw new Error("驳回原因不能超过 2000 个字符");
      engine.rejectWorkAction(actionId, runId, "local-admin", reason);
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent("结果已驳回，动作边界已保留")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "驳回失败";
      return c.redirect(`/work/${encodeURIComponent(action.workItemId)}?ok=${encodeURIComponent(`驳回失败：${message}`)}`);
    }
  });

  // ---- Tasks ---------------------------------------------------------------

  const deliverTaskRunNotification = async (runId: string): Promise<void> => {
    if (!opts.onTaskRun) return;
    if (!engine.getTaskRun(runId)?.notification) return;
    await engine.deliverTaskRunNotification(
      runId,
      (run) => opts.onTaskRun!(run.taskId, run),
    );
  };

  const observeTaskRunCompletion = (started: ReturnType<KnowledgeEngine["startTaskRun"]>): void => {
    if (started.state !== "scheduled") return;
    void started.completion
      .then(async (report) => {
        if (report.ok && opts.onTaskRun) {
          await deliverTaskRunNotification(report.runId);
        }
      })
      .catch((err) => {
        log.warn("task completion hook failed", {
          runId: started.run.id,
          err: String(err),
        });
      });
  };

  app.get("/tasks", async (c) => {
    const ok = c.req.query("ok") ?? undefined;
    const tasks = engine.tasks.list();
    const spaces = engine.registry.list();
    const creating = c.req.query("new") === "1";
    const view = creating
      ? tasksView(tasks, null, spaces, ok)
      : tasksIndexView(tasks, engine.taskRuns.listLatestByTask(), spaces, ok);
    const crumbs = creating ? [{ label: "研究任务", href: "/tasks" }, { label: "新建" }] : [{ label: "研究任务" }];
    return c.html(await layout("研究任务", crumbs, await view, "tasks"));
  });

  app.get("/tasks/first-run", (c) => {
    const cadence = c.req.query("cadence");
    const hour = c.req.query("hour") ?? "";
    const day = c.req.query("day") ?? "";
    if ((cadence !== "daily" && cadence !== "weekly" && cadence !== "hourly")
      || !/^\d{1,2}$/.test(hour) || Number(hour) > 23 || !/^[1-7]$/.test(day)) {
      return c.text("请选择有效的周期和时间。", 400);
    }
    const now = Date.now();
    c.header("Cache-Control", "no-store");
    return c.text(taskScheduleTime({ cadence, hour: Number(hour), dayOfWeek: Number(day), createdAt: now }, now));
  });

  app.get("/tasks/runs/:runId/status", (c) => {
    c.header("Cache-Control", "no-store");
    const run = engine.getTaskRun(c.req.param("runId"));
    return run ? c.json(taskRunRefreshState(run)) : c.notFound();
  });

  app.get("/tasks/runs/:runId", async (c) => {
    c.header("Cache-Control", "no-store");
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.getTaskRun(runId);
    if (!run) return c.notFound();
    const ok = c.req.query("ok") ?? undefined;
    const action = run.workActionId
      ? engine.workContinuations.get(run.workActionId)
      : undefined;
    const item = action && run.workItemId === action.workItemId
      ? engine.workItems.get(action.workItemId)
      : undefined;
    const workContext = action && item && action.space === run.space && item.space === run.space
      ? { action, item }
      : undefined;
    const managedTask = engine.tasks.get(run.taskId);
    const citations = run.status === "succeeded" && run.rawId && engine.registry.has(run.space)
      ? engine.registry.store(run.space).index().knowledgePagesForRawGroups([[run.rawId]])[0] : undefined;
    return c.html(
      await layout(
        "运行详情",
        workContext
          ? [
              { label: "工作事项", href: "/work" },
              { label: workContext.item.title, href: `/work/${encodeURIComponent(workContext.item.id)}` },
              { label: "运行详情" },
            ]
          : [
              { label: "研究任务", href: "/tasks" },
              { label: run.taskName, href: `/tasks/${encodeURIComponent(run.taskId)}` },
              { label: "运行详情" },
            ],
        await taskRunView(
          run,
          managedTask,
          ok,
          engine.runScheduler.queueInfo(run.id),
          workContext,
          localExecutionRunStatus(engine, run.space, run.agentId, run.executionPlan, "task"),
          citations,
        ),
        workContext ? "work" : "tasks",
      ),
    );
  });

  app.get("/tasks/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const task = engine.tasks.get(id);
    if (!task) return c.notFound();
    const ok = c.req.query("ok") ?? undefined;
    const editing = c.req.query("edit") === "1";
    const view = editing
      ? tasksView(engine.tasks.list(), task, engine.registry.list(), ok)
      : taskOverviewView(task, engine.registry.get(task.space), engine.listTaskRuns(task.id), ok);
    return c.html(
      await layout(
        task.name,
        editing
          ? [{ label: "研究任务", href: "/tasks" }, { label: task.name, href: `/tasks/${encodeURIComponent(id)}` }, { label: "编辑" }]
          : [{ label: "研究任务", href: "/tasks" }, { label: task.name }],
        await view,
        "tasks",
      ),
    );
  });

  async function saveResearchTask(c: Context, id?: string) {
    const task = id ? engine.tasks.get(id) : undefined;
    if (id && !task) return c.notFound();
    const body = await c.req.parseBody();
    const timeoutMinutes = str(body, "timeoutMinutes");
    const space = body.space === undefined && task ? task.space : str(body, "space").trim();
    const invalidSpace = !isSpaceId(space) || (space !== task?.space && !engine.registry.has(space));
    try {
      if (invalidSpace) throw new Error("invalid task space");
      const input = {
        name: str(body, "name"),
        space,
        topic: str(body, "topic"),
        cadence: str(body, "cadence"),
        hour: Number(str(body, "hour")),
        dayOfWeek: Number(str(body, "dayOfWeek")),
        enabled: checkbox(body, "enabled"),
        notify: checkbox(body, "notify"),
        distillOnRun: checkbox(body, "distillOnRun"),
        timeoutMinutes: timeoutMinutes ? Number(timeoutMinutes) : undefined,
      };
      const saved = task ? engine.updateTask(task.id, input) : engine.tasks.create(input);
      if (!saved) throw new Error("invalid task space");
      return c.redirect(`/tasks/${encodeURIComponent(saved.id)}?ok=${encodeURIComponent(task ? "已保存" : "已创建")}`);
    } catch (error) {
      const lockedSpace = error instanceof Error && error.message === "已有运行历史的任务不能更换空间；请在目标空间新建任务";
      const draft: EditorSubmission = { values: body,
        field: invalidSpace || lockedSpace ? "space" : undefined,
        message: invalidSpace ? "请选择有效空间。" : lockedSpace
          ? `已有运行历史的任务不能更换空间。请选择原空间「${engine.registry.get(task!.space)?.name || task!.space}」继续保存，或在目标空间新建任务。`
          : "研究任务保存失败，请重试。" };
      const view = await tasksView(engine.tasks.list(), task ?? null, engine.registry.list(), undefined, draft);
      c.header("Cache-Control", "no-store");
      return c.html(await layout("研究任务", [{ label: "研究任务", href: "/tasks" }, { label: task?.name ?? "新建" }], view, "tasks"),
        lockedSpace ? 409 : invalidSpace ? 422 : 500);
    }
  }
  app.post("/tasks", c => saveResearchTask(c));
  app.post("/tasks/:id", c => saveResearchTask(c, decodeURIComponent(c.req.param("id"))));

  app.post("/tasks/:id/delete", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    try {
      engine.removeTask(id);
    } catch (err) {
      if (err instanceof TaskAlreadyRunningError) {
        return c.redirect(`/tasks/runs/${encodeURIComponent(err.runId)}?ok=${encodeURIComponent("任务正在运行")}`);
      }
      log.error("task delete failed", { taskId: id, err: String(err) });
      return c.redirect(`/tasks/${encodeURIComponent(id)}?edit=1&ok=${encodeURIComponent("任务删除失败")}`);
    }
    return c.redirect(`/tasks?ok=${encodeURIComponent("已删除")}`);
  });

  app.post("/tasks/:id/run", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const body = await c.req.parseBody({ all: true });
    const task = engine.tasks.get(id);
    if (!task) return c.notFound();
    const preview = body.expectedTaskPreview;
    try {
      if (preview !== undefined && preview !== taskPreviewKey(task)) throw new TaskPreviewChangedError();
      const started = await engine.startTaskRunAsync(id, {
        trigger: "manual",
        expectedTask: preview === undefined ? undefined : { space: task.space, topic: task.topic },
      });
      observeTaskRunCompletion(started);
      const message = started.state === "awaiting_approval"
        ? "高权限任务已提交审批"
        : "研究任务已启动";
      return c.redirect(`/tasks/runs/${encodeURIComponent(started.run.id)}?ok=${encodeURIComponent(message)}`);
    } catch (err) {
      if (err instanceof TaskPreviewChangedError) {
        return c.redirect(`/tasks/${encodeURIComponent(id)}?ok=${encodeURIComponent(err.message)}`);
      }
      if (err instanceof TaskAlreadyRunningError) {
        return c.redirect(`/tasks/runs/${encodeURIComponent(err.runId)}?ok=${encodeURIComponent("任务正在运行")}`);
      }
      log.error("manual task start failed", { taskId: id, err: String(err) });
      return c.redirect(`/tasks/${encodeURIComponent(id)}?ok=${encodeURIComponent("任务启动失败，请稍后重试")}`);
    }
  });

  app.post("/tasks/runs/:runId/retry", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const previous = engine.getTaskRun(runId);
    if (!previous) return c.notFound();
    try {
      const started = engine.retryTaskRun(runId);
      observeTaskRunCompletion(started);
      const message = started.state === "awaiting_approval"
        ? "重试已重新提交审批"
        : "重试已开始";
      return c.redirect(`/tasks/runs/${encodeURIComponent(started.run.id)}?ok=${encodeURIComponent(message)}`);
    } catch (err) {
      if (err instanceof TaskAlreadyRunningError) {
        return c.redirect(`/tasks/runs/${encodeURIComponent(err.runId)}?ok=${encodeURIComponent("任务正在运行")}`);
      }
      log.error("task retry failed", { runId, err: String(err) });
      return c.redirect(`/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("重试启动失败，请稍后再试")}`);
    }
  });

  app.post("/tasks/runs/:runId/cancel", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.getTaskRun(runId);
    if (!run) return c.notFound();
    const cancelled = engine.cancelTaskRun(runId);
    const message = cancelled
      ? run.retry?.status === "waiting"
        ? "已取消自动重试"
        : run.status === "awaiting_approval"
          ? "已撤销审批申请"
          : "已发送取消请求"
      : "该运行已结束，无法取消";
    return c.redirect(`/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent(message)}`);
  });

  app.post("/tasks/runs/:runId/approve", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    if (!engine.getTaskRun(runId)) return c.notFound();
    try {
      const started = engine.approveTaskRun(runId, LOCAL_GOVERNANCE_ACTOR);
      observeTaskRunCompletion(started);
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("已批准，任务开始排队执行")}`,
      );
    } catch (err) {
      log.warn("task approval failed", { runId, err: String(err) });
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("审批状态已变化，请刷新确认")}`,
      );
    }
  });

  app.post("/tasks/runs/:runId/reject", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    if (!engine.getTaskRun(runId)) return c.notFound();
    try {
      engine.rejectTaskRun(runId, LOCAL_GOVERNANCE_ACTOR);
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("已拒绝高权限执行申请")}`,
      );
    } catch (err) {
      log.warn("task rejection failed", { runId, err: String(err) });
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("审批状态已变化，请刷新确认")}`,
      );
    }
  });

  app.post("/tasks/runs/:runId/notification/retry", async (c) => {
    const runId = decodeURIComponent(c.req.param("runId"));
    const run = engine.getTaskRun(runId);
    if (!run) return c.notFound();
    if (!opts.onTaskRun) {
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("通知通道未配置")}`,
      );
    }
    try {
      await deliverTaskRunNotification(runId);
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("通知已发送")}`,
      );
    } catch (err) {
      log.warn("manual task notification retry failed", { runId, err: String(err) });
      return c.redirect(
        `/tasks/runs/${encodeURIComponent(runId)}?ok=${encodeURIComponent("通知发送失败，已保留重试状态")}`,
      );
    }
  });

  // ---- Guided learning ----------------------------------------------------

  app.get("/learning", async (c) => {
    const ok = c.req.query("ok") ?? undefined;
    const plans = engine.learning.list();
    const sources = Object.fromEntries(
      plans.flatMap((plan) => {
        const source = engine.learning.source(plan.id);
        return source ? [[plan.id, source] as const] : [];
      }),
    );
    return c.html(
      await layout(
        "学习计划",
        [{ label: "学习计划" }],
        await learningView(plans, null, sources, [], ok),
        "learning",
      ),
    );
  });

  app.get("/learning/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const plan = engine.learning.get(id);
    if (!plan) return c.notFound();
    c.header("cache-control", "no-store");
    const notice = c.req.query("notice") === "status"
      ? `计划当前状态为「${LEARNING_STATUS_LABELS[plan.status]}」`
      : c.req.query("ok");
    const plans = engine.learning.list();
    const sources = Object.fromEntries(
      plans.flatMap((candidate) => {
        const source = engine.learning.source(candidate.id);
        return source ? [[candidate.id, source] as const] : [];
      }),
    );
    return c.html(
      await layout(
        plan.name,
        [{ label: "学习计划", href: "/learning" }, { label: plan.name }],
        await learningView(
          plans,
          plan,
          sources,
          engine.learning.sessionsForPlan(id),
          notice,
        ),
        "learning",
      ),
    );
  });

  app.post("/learning/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const plan = engine.learning.get(id);
    if (!plan) return c.notFound();
    const body = await c.req.parseBody();
    const hourText = str(body, "hour").trim();
    const dailyCharactersText = str(body, "dailyCharacters").trim();
    const hour = Number(hourText);
    const dailyCharacters = Number(dailyCharactersText);
    if (
      !hourText || !Number.isFinite(hour)
      || (plan.mode === "reading" && (
        !dailyCharactersText || !Number.isFinite(dailyCharacters)
      ))
    ) {
      return c.redirect(
        `/learning/${encodeURIComponent(id)}?ok=${encodeURIComponent("保存失败：请输入有效数字")}`,
      );
    }
    engine.learning.update(id, undefined, {
      hour,
      dailyCharacters: plan.mode === "reading" ? dailyCharacters : undefined,
    });
    return c.redirect(`/learning/${encodeURIComponent(id)}?ok=${encodeURIComponent("已保存")}`);
  });

  for (const action of ["pause", "resume"] as const) {
    app.post(`/learning/:id/${action}`, (c) => {
      const id = decodeURIComponent(c.req.param("id"));
      if (!engine.learning.has(id)) return c.notFound();
      const updated = engine.learning[action](id);
      const notice = updated ? `ok=${encodeURIComponent(action === "pause" ? "已暂停" : "已恢复")}` : "notice=status";
      return c.redirect(`/learning/${encodeURIComponent(id)}?${notice}`);
    });
  }

  app.post("/learning/:id/delete", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!engine.learning.has(id)) return c.notFound();
    engine.learning.remove(id);
    return c.redirect(`/learning?ok=${encodeURIComponent("已删除")}`);
  });

  // ---- Reminders -----------------------------------------------------------

  app.get("/reminders", async (c) => {
    c.header("cache-control", "no-store");
    const ok = c.req.query("ok") ?? undefined;
    const failed = c.req.query("error") === "save";
    const list = await remindersView(engine.reminders.list(), failed ? undefined : ok);
    return c.html(
      await layout(
        "提醒",
        [{ label: "提醒" }],
        failed ? await html`<div class="form-error-summary" role="alert">提醒保存失败，请稍后重试。</div>${list}` : list,
        "reminders",
      ),
    );
  });

  for (const action of ["complete", "cancel"] as const) {
    app.post(`/reminders/:id/${action}`, (c) => {
      const id = c.req.param("id");
      const reminder = engine.reminders.get(id);
      if (!reminder) return c.notFound();
      const back = (message: string) => c.redirect(`/reminders?ok=${encodeURIComponent(message)}`);
      if (reminder.status === "completed") return back("这条提醒已经完成");
      if (reminder.status === "cancelled") return back("这条提醒已经取消");
      try {
        const updated = engine.reminders[action](id, reminder.creatorId);
        if (!updated) return back("提醒状态已变化，请核对最新列表");
        return back(action === "complete" ? "已标记完成" : "已取消");
      } catch {
        return c.redirect("/reminders?error=save");
      }
    });
  }

  // ---- Integrations --------------------------------------------------------

  app.get("/integrations", async (c) => {
    const cfg = config();
    const groups = engine.registry.list().filter((m) => m.id.startsWith("team/"));
    const agents = engine.agents.list();
    const ok = c.req.query("ok") ?? undefined;
    const setupStatus = await getLarkStatus();
    const { restartRequired } = integrationIdentityState(setupStatus);
    const externalSharing = await getExternalSharing(setupStatus);
    let integration;
    if (opts.feishuIntegration) {
      try {
        integration = await opts.feishuIntegration.snapshot();
      } catch {
        log.warn("failed to build Feishu integration snapshot");
      }
    }
    return c.html(
      await layout(
        "飞书连接",
        [{ label: "飞书连接" }],
        await integrationsView({
          botName: cfg.feishuBotName ?? "",
          botOpenId: cfg.feishuBotOpenId ?? "",
          setup: setupStatus,
          provisioning: getProvisioning(),
          restartRequired,
          runtime: getFeishuRuntime(),
          externalSharing,
          groups,
          agents,
          integration,
          brandAvatarAvailable: isReadableBrandAvatar(opts.brandAvatarPath),
          flashMsg: ok,
        }),
        "integrations",
      ),
    );
  });

  app.get("/integrations/progress", async (c) => {
    c.header("cache-control", "no-store");
    if (!opts.feishuIntegration) {
      return c.json(
        { error: "temporarily_unavailable", retryAfterMs: 10_000 },
        503,
      );
    }
    try {
      return c.json(await opts.feishuIntegration.progress());
    } catch {
      return c.json(
        { error: "temporarily_unavailable", retryAfterMs: 10_000 },
        503,
      );
    }
  });

  app.post("/integrations/bot/setup", async (c) => {
    const body = await c.req.parseBody();
    const returnTo = str(body, "returnTo") === "/setup" ? "/setup" : "/integrations";
    if (!opts.larkSetup) {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("配置失败：当前运行方式未接入 lark-cli")}`);
    }
    const appId = str(body, "appId").trim();
    const appSecret = str(body, "appSecret");
    const brand = str(body, "brand") === "lark" ? "lark" : "feishu";
    if (!appId || !appSecret) {
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("配置失败：App ID 和 App Secret 均为必填")}`);
    }
    try {
      const status = await opts.larkSetup.configure({ appId, appSecret, brand });
      if (!persistVerifiedBot(status)) {
        return c.redirect(`${returnTo}?ok=${encodeURIComponent("配置失败：应用凭据未能验证 Bot 身份")}`);
      }
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("连接已验证，Bot 身份已自动保存；重启服务后消息监听使用新应用")}`);
    } catch {
      // Deliberately avoid echoing the exception: CLI errors can include input
      // context, while App Secret must never be rendered back to the browser.
      return c.redirect(`${returnTo}?ok=${encodeURIComponent("配置失败：请检查 App ID、App Secret 和网络后重试")}`);
    }
  });

  app.post("/integrations/bot/verify", async (c) => {
    const status = await getLarkStatus();
    opts.feishuIntegration?.invalidateProgressProbes();
    if (!persistVerifiedBot(status)) {
      return c.redirect(`/integrations?ok=${encodeURIComponent("验证失败：lark-cli Bot 身份尚未就绪")}`);
    }
    return c.redirect(`/integrations?ok=${encodeURIComponent("连接已验证，Bot 身份已同步；身份变更需重启服务")}`);
  });

  app.post("/integrations/bot", async (c) => {
    const body = await c.req.parseBody();
    saveSettings({
      feishuBotName: str(body, "feishuBotName"),
      feishuBotOpenId: str(body, "feishuBotOpenId"),
    });
    return c.redirect(`/integrations?ok=${encodeURIComponent("已保存 Bot 身份（重启后生效）")}`);
  });

  app.get("/integrations/groups/connect", async (c) => {
    if (!opts.feishuIntegration) {
      return c.redirect(`/integrations?ok=${encodeURIComponent("群发现不可用：请先完成飞书 Bot 连接")}`);
    }
    try {
      const candidates =
        await opts.feishuIntegration.listConnectionCandidates();
      return c.html(
        await layout(
          "请求群管理员确认",
          [
            { label: "飞书连接", href: "/integrations" },
            { label: "请求群管理员确认" },
          ],
          await feishuGroupConnectView({
            candidates,
            botName: config().feishuBotName || opts.activeFeishuIdentity?.botName || "HomeAgent",
            flashMsg: c.req.query("ok") ?? undefined,
          }),
          "integrations",
        ),
      );
    } catch (error) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  app.post("/integrations/groups/connect", async (c) => {
    if (!opts.feishuIntegration) {
      return c.redirect(`/integrations?ok=${encodeURIComponent("群连接不可用：当前运行方式未接入飞书管理组件")}`);
    }
    const body = await c.req.parseBody();
    try {
      await opts.feishuIntegration.requestGroupConfirmation({
        chatId: str(body, "chatId"),
      });
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("已发送确认提示；群主或管理员确认前不会收录消息")}`,
      );
    } catch (error) {
      const target = error instanceof FeishuIntegrationError
          && error.code === "prompt_failed"
        ? "/integrations"
        : "/integrations/groups/connect";
      return c.redirect(
        `${target}?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  app.post("/integrations/groups/:space/confirmation", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !space.startsWith("team/")) return c.notFound();
    if (!opts.feishuIntegration) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("确认提示不可用：当前运行方式未接入飞书管理组件")}`,
      );
    }
    try {
      await opts.feishuIntegration.resendGroupConfirmation(space);
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("确认提示已重新发送")}`,
      );
    } catch (error) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  app.post("/integrations/groups/:space/ignore", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !space.startsWith("team/")) return c.notFound();
    if (!opts.feishuIntegration) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("忽略失败：当前运行方式未接入飞书管理组件")}`,
      );
    }
    try {
      await opts.feishuIntegration.disconnectGroup(space);
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("已忽略该群；重新加入不会自动启用")}`,
      );
    } catch (error) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  app.post("/integrations/groups/:space", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !engine.registry.has(space)) return c.notFound();
    const body = await c.req.parseBody();
    const agentId = str(body, "agentId");
    if (opts.feishuIntegration && space.startsWith("team/")) {
      try {
        await opts.feishuIntegration.updateGroup({
          spaceId: space,
          name: str(body, "name"),
          agentId,
          responseMode: parseFeishuResponseMode(body),
          participationLevel: parseGroupParticipationLevel(body),
          replyInThread: checkbox(body, "replyInThread"),
        });
        return c.redirect(
          `/integrations?ok=${encodeURIComponent("已保存群设置")}`,
        );
      } catch (error) {
        return c.redirect(
          `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
        );
      }
    }
    try {
      engine.updateSpaceMeta(space, {
        name: str(body, "name"),
        agentId,
        replyInThread: checkbox(body, "replyInThread"),
        participationLevel: parseGroupParticipationLevel(body),
        // A saved three-level policy supersedes the legacy respond-all switch.
        mentionsOnly: true,
      });
    } catch {
      return c.redirect(`/integrations?ok=${encodeURIComponent("保存失败：Agent Visibility 与空间类型不匹配")}`);
    }
    return c.redirect(`/integrations?ok=${encodeURIComponent("已保存群设置")}`);
  });

  app.post("/integrations/groups/:space/test", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !space.startsWith("team/") || !engine.registry.has(space)) return c.notFound();
    if (opts.feishuIntegration) {
      try {
        await opts.feishuIntegration.testGroup(space);
        return c.redirect(
          `/integrations?ok=${encodeURIComponent("测试消息已发送，请到目标群确认")}`,
        );
      } catch (error) {
        return c.redirect(
          `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
        );
      }
    }
    if (!opts.onIntegrationTest) {
      return c.redirect(`/integrations?ok=${encodeURIComponent("测试失败：当前运行方式未连接飞书发送通道")}`);
    }
    const meta = engine.registry.get(space);
    const chatId = meta?.chatId ?? space.slice("team/".length);
    if (!chatId) {
      return c.redirect(`/integrations?ok=${encodeURIComponent("测试失败：该群没有可用的 chat_id")}`);
    }
    try {
      await opts.onIntegrationTest(
        chatId,
        "✅ homeagent 配置测试成功：机器人发送通道可用。现在可以在群里 @我 提问。",
      );
      return c.redirect(`/integrations?ok=${encodeURIComponent("测试消息已发送，请到目标群确认")}`);
    } catch {
      return c.redirect(`/integrations?ok=${encodeURIComponent("测试失败：请检查发送消息权限、机器人可用范围和群成员状态")}`);
    }
  });

  app.post("/integrations/groups/:space/disconnect", async (c) => {
    const space = parseSpace(c.req.param("space"));
    if (!space || !space.startsWith("team/")) return c.notFound();
    if (!opts.feishuIntegration) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("断开失败：当前运行方式未接入飞书管理组件")}`,
      );
    }
    try {
      await opts.feishuIntegration.disconnectGroup(space);
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("群聊已断开；已有知识和自动化数据均已保留")}`,
      );
    } catch (error) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  app.post("/integrations/bot/disconnect", async (c) => {
    if (!opts.feishuIntegration) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("停用失败：当前运行方式未接入飞书管理组件")}`,
      );
    }
    try {
      await opts.feishuIntegration.disconnectBot();
      return c.redirect(
        `/integrations?ok=${encodeURIComponent("Bot 已在 HomeAgent 中停用；凭据和知识均已保留")}`,
      );
    } catch (error) {
      return c.redirect(
        `/integrations?ok=${encodeURIComponent(feishuIntegrationMessage(error))}`,
      );
    }
  });

  // ---- Settings ------------------------------------------------------------

  app.get("/settings", async (c) => {
    const cfg = config();
    const ok = c.req.query("ok") ?? undefined;
    const dataDirectory = opts.dataDirectory
      ? await opts.dataDirectory.status()
      : {
          currentPath: cfg.dataDir,
          available: false,
          lockedByEnvironment: false,
          gitAvailable: false,
          gitRepository: false,
          restartable: false,
        };
    return c.html(
      await layout(
        "设置",
        [{ label: "设置" }],
        await settingsView(
          {
            defaultProvider: cfg.defaultProvider,
            defaultModel: cfg.defaultModel,
            dreamPlanningModel: cfg.dreamPlanningModel,
            dreamExtractionModel: cfg.dreamExtractionModel,
            dreamMergeModel: cfg.dreamMergeModel,
            dailyBudgetUsd: cfg.dailyBudgetUsd,
            chatTimeoutMinutes: cfg.chatTimeoutMinutes,
            dreamHour: cfg.dreamHour,
            rawRetentionDays: cfg.rawRetentionDays,
            webPort: cfg.webPort,
            dataDir: cfg.dataDir,
          },
          await getProviders(),
          await getModels(),
          ok,
          undefined,
          {},
          dataDirectory,
        ),
        "settings",
      ),
    );
  });

  app.post("/settings", async (c) => {
    const body = await c.req.parseBody();
    const parsed = parseSettingsForm(body);
    const providers = await getProviders();
    if (parsed.patch) {
      const selectedProvider = providers.find(
        (provider) => provider.id === parsed.values.defaultProvider,
      );
      if (!selectedProvider?.available) {
        parsed.errors.defaultProvider = "默认 Provider 尚未安装或无法运行";
        parsed.patch = undefined;
      } else if (!providerSupportsOrdinaryCompletion(selectedProvider.id)) {
        parsed.errors.defaultProvider = "默认 Provider 必须支持安全的普通对话；该 CLI 仅用于显式任务";
        parsed.patch = undefined;
      }
    }
    if (!parsed.patch) {
      const cfg = config();
      return c.html(
        await layout(
          "设置",
          [{ label: "设置" }],
          await settingsView(
            {
              defaultProvider: cfg.defaultProvider,
              defaultModel: cfg.defaultModel,
              dreamPlanningModel: cfg.dreamPlanningModel,
              dreamExtractionModel: cfg.dreamExtractionModel,
              dreamMergeModel: cfg.dreamMergeModel,
              dailyBudgetUsd: cfg.dailyBudgetUsd,
              chatTimeoutMinutes: cfg.chatTimeoutMinutes,
              dreamHour: cfg.dreamHour,
              rawRetentionDays: cfg.rawRetentionDays,
              webPort: cfg.webPort,
              dataDir: cfg.dataDir,
            },
            providers,
            await getModels(),
            undefined,
            parsed.values,
            parsed.errors,
            opts.dataDirectory
              ? await opts.dataDirectory.status()
              : {
                  currentPath: cfg.dataDir,
                  available: false,
                  lockedByEnvironment: false,
                  gitAvailable: false,
                  gitRepository: false,
                  restartable: false,
                },
          ),
          "settings",
        ),
        400,
      );
    }
    saveSettings(parsed.patch);
    return c.redirect(`/settings?ok=${encodeURIComponent("已保存设置")}`);
  });

  app.post("/settings/data-directory", async (c) => {
    if (!opts.dataDirectory) return c.text("Data directory migration unavailable", 409);
    const body = await c.req.parseBody();
    if (!checkbox(body, "confirmMigration")) {
      return c.redirect(`/settings?ok=${encodeURIComponent("迁移未安排：请确认旧目录会被保留")}`);
    }
    try {
      await opts.dataDirectory.scheduleMigration({
        destination: str(body, "dataDirectory"),
        initializeGit: checkbox(body, "initializeGit"),
      });
      const status = await opts.dataDirectory.status();
      if (status.restartable && opts.onServiceRestart) {
        opts.onServiceRestart();
        return c.html(await restartingView(instanceId, {
          destination: "/settings",
          title: "正在迁移数据目录",
          message: "服务会安全停止，在重新启动时复制并校验数据，然后自动回到设置页。",
        }));
      }
      return c.redirect(`/settings?ok=${encodeURIComponent("迁移已安排；请停止并重新启动 HomeAgent 以完成迁移")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.redirect(`/settings?ok=${encodeURIComponent(`迁移未安排：${message}`)}`);
    }
  });

  // ---- logs ----------------------------------------------------------------

  app.get("/logs", async (c) => {
    const logs = readLogs();
    return c.html(await layout("调用日志", [{ label: "调用日志" }], await logsView(logs), "logs"));
  });

  return app;
}

function verifiedBotIdentity(status: LarkSetupStatus): LarkBotIdentity | undefined {
  if (status.state !== "ready" || !status.verified || !status.botName || !status.botOpenId) {
    return undefined;
  }
  return { botName: status.botName, botOpenId: status.botOpenId };
}

/** Read the last few days of LLM call logs from data/logs/*.jsonl. */
function readLogs(): { day: string; lines: string[] }[] {
  const dir = join(config().dataDir, "logs");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("llm-") && f.endsWith(".jsonl"))
    .sort()
    .reverse()
    .slice(0, 3);
  return files.map((f) => {
    const day = f.replace(/^llm-|\.jsonl$/g, "");
    const lines = readFileSync(join(dir, f), "utf8").trim().split("\n").slice(-200);
    return { day, lines };
  });
}
