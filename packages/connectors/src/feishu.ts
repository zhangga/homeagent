/**
 * Feishu connector (plan §IV, Slice 5). All lark-cli usage is confined to this
 * file (plan R6). It:
 *   - spawns `event consume im.message.receive_v1 --as bot` and
 *     `event consume im.chat.member.bot.added_v1 --as bot`, each as a long-lived
 *     subprocess;
 *   - optionally consumes `card.action.trigger` for deterministic card actions;
 *   - blocks on stderr until the `[event] ready` marker before trusting stdout
 *     (lark-event subprocess contract);
 *   - parses NDJSON stdout, normalizes to InboundEvents, forwards to the handler;
 *   - restarts a crashed consumer with exponential backoff (plan R4);
 *   - stops with SIGTERM only (never kill -9, which leaks subscriptions);
 *   - sends replies/notices via `im +messages-reply --as bot`;
 *   - adds/removes native message reactions via `im reactions`;
 *   - fetches docx links via `docs +fetch --as user` for doc sync (Q8).
 */
import { config, logger, MAX_MATERIAL_BYTES, MAX_MATERIAL_EXPANDED_BYTES, MAX_MATERIAL_FILES } from "@homeagent/shared";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatFeishuLocalFileLinks } from "./feishu-markdown.ts";
import { withLarkProfile } from "./lark-profile.ts";
import type {
  Connector,
  ConnectorHealth,
  DownloadedAttachment,
  FetchedDocument,
  InboundEvent,
  InboundHandler,
  NoticeOptions,
  OutboundReply,
  OutboundReceipt,
  LiveReplyHandle,
  LiveReplySnapshot,
  ReplyTarget,
} from "./connector.ts";
import { buildLiveReplyCard } from "./feishu-live-card.ts";
import { documentBody, documentImages, imageFileName } from "./feishu-document.ts";
import {
  normalizeBotAdded,
  normalizeCardAction,
  normalizeMessage,
  parseMessageResources,
  type FeishuIdentity,
} from "./feishu-normalize.ts";
import {
  bunSpawner,
  lines,
  resolveWindowsCommandShim,
  type ProcHandle,
  type ProcSpawner,
} from "./process.ts";

const log = logger.child("feishu");

const MESSAGE_KEY = "im.message.receive_v1";
const BOT_ADDED_KEY = "im.chat.member.bot.added_v1";
const CARD_ACTION_KEY = "card.action.trigger";
const READY_RE = /\[event\]\s+ready\b/;
const MAX_REPLY_CONTEXT_CHARS = 20_000;
const MAX_REPLY_IDEMPOTENCY_IDENTITY_CHARS = 512;
const DEFAULT_FEISHU_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_FEISHU_LONG_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_CONSUMER_READY_TIMEOUT_MS = 30_000;

function sameLocalPath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function replyIdempotencyKey(out: OutboundReply): string | undefined {
  const identity = out.idempotencyKey ?? out.replyToMessageId;
  if (identity === undefined) return undefined;
  if (
    typeof identity !== "string"
    || identity.length === 0
    || identity.length > MAX_REPLY_IDEMPOTENCY_IDENTITY_CHARS
  ) {
    throw new Error("Feishu reply idempotency identity is invalid or exceeds limits");
  }
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return `ha-reply-${digest}`;
}

function nestedStringField(
  value: unknown,
  names: ReadonlySet<string>,
  depth = 0,
): string | undefined {
  if (depth > 8 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = nestedStringField(item, names, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (names.has(key) && typeof child === "string" && child.trim()) return child.trim();
  }
  for (const child of Object.values(record)) {
    const found = nestedStringField(child, names, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function messageReceipt(output: string): OutboundReceipt | undefined {
  // Legacy CLI output can omit the receipt after a successful send.
  try {
    const messageId = nestedStringField(JSON.parse(output), new Set(["message_id"]));
    if (messageId && /^[a-zA-Z0-9_-]{1,512}$/u.test(messageId)) return { messageId };
  } catch { /* A missing receipt must not cause another delivery. */ }
  return undefined;
}

function parseFeishuJson(raw: string, context: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${context} returned invalid JSON`);
  }
}

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function cardUpdateUuid(runId: string, seq: number): string {
  return createHash("sha256").update(`${runId}:${seq}`).digest("hex").slice(0, 32);
}

export interface CancellableDeadline {
  elapsed: Promise<void>;
  cancel: () => void;
}

export type DeadlineFactory = (timeoutMs: number) => CancellableDeadline;

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  terminationGraceMs?: number;
  /** sensitive command input passed through a pipe, never argv */
  stdin?: string;
  stdinBytes?: Uint8Array;
  /** per-command environment overlay */
  env?: Record<string, string>;
  /** maximum stdout/stderr bytes retained in memory; streams are still drained */
  maxCapturedBytes?: number;
  /** injectable clock seam; defaults to a cancellable setTimeout */
  deadlineFactory?: DeadlineFactory;
  /** absolute path to a command-created file that must stay within the byte limit */
  outputPath?: string;
  maxOutputBytes?: number;
}

export interface FeishuCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

type RunCommand = (cmd: string[], opts?: CommandOptions) => Promise<string>;

export interface FeishuConnectorOptions {
  larkBin?: string;
  profile?: string;
  identity?: FeishuIdentity;
  /** Independent callback stream for applications that handle interactive cards. */
  cardActions?: boolean;
  /** injected for tests; defaults to Bun.spawn */
  spawner?: ProcSpawner;
  /** base backoff ms for restart (doubles up to a cap) */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /**
   * Give up on a consumer that never reaches the ready marker after this many
   * consecutive attempts (a permanent config/scope error, e.g. an event that is
   * not enabled in the developer console). Consumers that previously reached
   * ready keep retrying with capped backoff across transient network outages.
   * Default 5.
   */
  maxNeverReady?: number;
  /** maximum time to wait for `[event] ready` before restarting a consumer; default 30_000 ms */
  readyTimeoutMs?: number;
  /** default timeout for outbound lark-cli commands; default 30_000 ms */
  commandTimeoutMs?: number;
  /** maximum accepted downloaded attachment size; defaults to 20 MiB */
  maxAttachmentBytes?: number;
  /** delay before the single idempotent reply retry; defaults to 250 ms */
  replyRetryDelayMs?: number;
  /** run a command and return its stdout (injected for tests) */
  runCommand?: RunCommand;
}

interface Consumer {
  key: string;
  proc?: ProcHandle;
  stopped: boolean;
  attempts: number;
  /** consecutive failures to ever reach the ready marker */
  neverReady: number;
  state: "starting" | "ready" | "backoff" | "failed" | "stopped";
  lastReadyAt?: number;
  lastEventAt?: number;
  lastError?: string;
  cancelWait?: () => void;
}

interface FetchedMessage {
  message_id?: string;
  parent_id?: string;
  root_id?: string;
  create_time?: string;
  sender?: { id?: string };
  msg_type?: string;
  body?: { content?: string };
}

type RichTextPart = { kind: "text" | "title"; text: string } | { kind: "link"; text: string; href: string };
interface RichTextScan { truncated: boolean; unsupportedTag: boolean }

function renderFetchedMessage(message: FetchedMessage | undefined, maxChars: number): Pick<ReplyTarget, "text" | "sourceCard"> {
  if (!message) return {};
  const type = message.msg_type;
  const content = message.body?.content;
  if (type === "image") return { text: "【图片】" };
  if (type === "audio") return { text: "【音频：当前只获取到音频引用】" };
  if (type === "media") return { text: "【视频：当前只获取到视频引用】" };
  if (!content) return type === "file" ? { text: "【文件：当前只获取到文件引用】" } : {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { text: boundReplyContext(content, maxChars) };
  }
  if (typeof parsed !== "object" || parsed === null) return { text: boundReplyContext(content, maxChars) };

  const value = parsed as Record<string, unknown>;
  if (typeof value.text === "string" && value.text.trim()) return { text: boundReplyContext(value.text, maxChars) };
  if (type === "file") {
    const name = typeof value.file_name === "string" ? value.file_name.trim() : "";
    return { text: name ? `【文件：${name}】` : "【文件】" };
  }

  const parts: RichTextPart[] = [];
  const scan: RichTextScan = { truncated: false, unsupportedTag: false };
  collectRichText(parsed, parts, 0, scan);
  const rendered = parts.map(part => part.text).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const text = boundReplyContext(rendered || content, maxChars);
  if (scan.truncated && text && !text.endsWith("\n【上下文已截断】")) return { text: `${text}\n【上下文已截断】` };
  const link = parts.at(-1);
  if (type === "post" && !scan.truncated && !scan.unsupportedTag && text === rendered && link?.kind === "link" && /^https?:\/\//iu.test(link.href)
    && (parts.length === 1 || (parts.length === 2 && parts[0]?.kind === "title"))) {
    return { text, sourceCard: { title: parts[0]!.text, url: link.href } };
  }
  return { text };
}

function boundReplyContext(text: string, maxChars = MAX_REPLY_CONTEXT_CHARS): string | undefined {
  const normalized = text.trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}\n【上下文已截断】`;
}

function collectRichText(value: unknown, parts: RichTextPart[], depth: number, scan: RichTextScan): void {
  if (depth > 20 || parts.length > 1_000) {
    scan.truncated = true;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRichText(item, parts, depth + 1, scan);
    return;
  }
  if (typeof value !== "object" || value === null) return;

  const node = value as Record<string, unknown>;
  const tag = typeof node.tag === "string" ? node.tag : undefined;
  if ((tag === "text" || tag === "md") && typeof node.text === "string" && node.text.trim()) {
    parts.push({ kind: "text", text: node.text.trim() });
    return;
  }
  if (tag === "a") {
    const label = typeof node.text === "string" ? node.text.trim() : "";
    const href = typeof node.href === "string" ? node.href.trim() : "";
    if (label || href) parts.push({ kind: "link", text: label || href, href });
    return;
  }
  if (tag === "at") {
    const name = typeof node.user_name === "string" ? node.user_name.trim() : "";
    if (name) parts.push({ kind: "text", text: `@${name}` });
    return;
  }
  if (tag === "img") {
    parts.push({ kind: "text", text: "【图片】" });
    return;
  }

  if (tag && tag !== "text" && tag !== "md") scan.unsupportedTag = true;
  if (typeof node.title === "string" && node.title.trim()) parts.push({ kind: "title", text: node.title.trim() });
  if ("content" in node) collectRichText(node.content, parts, depth + 1, scan);
  for (const [key, child] of Object.entries(node)) {
    if (key === "title" || key === "content" || key === "tag") continue;
    if (/^[a-z]{2}_[a-z]{2}$/i.test(key)) collectRichText(child, parts, depth + 1, scan);
  }
}

export class FeishuConnector implements Connector {
  readonly name = "feishu";
  private larkBin: string;
  private readonly profile?: string;
  private identity: FeishuIdentity;
  private spawner: ProcSpawner;
  private backoffBaseMs: number;
  private backoffMaxMs: number;
  private maxNeverReady: number;
  private readyTimeoutMs: number;
  private commandTimeoutMs: number;
  private maxAttachmentBytes: number;
  private replyRetryDelayMs: number;
  private runCommand: RunCommand;
  private handler?: InboundHandler;
  private consumers: Consumer[] = [];
  private cardActions: boolean;
  private stopping = false;

  constructor(opts: FeishuConnectorOptions = {}) {
    this.larkBin = opts.larkBin ?? "lark-cli";
    this.profile = opts.profile;
    this.identity = opts.identity ?? {
      // Bot identity is snapshotted at startup from config() (settings.json +
      // env). Editing it in the management backend takes effect on next restart.
      botName: config().feishuBotName,
      botOpenId: config().feishuBotOpenId,
    };
    this.spawner = opts.spawner ?? bunSpawner;
    this.cardActions = opts.cardActions === true;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.backoffMaxMs = opts.backoffMaxMs ?? 60_000;
    this.maxNeverReady = opts.maxNeverReady ?? 5;
    this.readyTimeoutMs = Math.max(1, Math.floor(opts.readyTimeoutMs ?? DEFAULT_CONSUMER_READY_TIMEOUT_MS));
    this.commandTimeoutMs = Math.max(1, Math.floor(opts.commandTimeoutMs ?? DEFAULT_FEISHU_COMMAND_TIMEOUT_MS));
    this.maxAttachmentBytes = opts.maxAttachmentBytes ?? 20 * 1024 * 1024;
    this.replyRetryDelayMs = Math.max(0, Math.floor(opts.replyRetryDelayMs ?? 250));
    const runCommand = opts.runCommand ?? runFeishuCommand;
    this.runCommand = (command, options) => runCommand(
      withLarkProfile(command, this.profile),
      { timeoutMs: this.commandTimeoutMs, ...options },
    );
  }

  async start(onEvent: InboundHandler): Promise<void> {
    this.handler = onEvent;
    this.stopping = false;
    this.consumers = [
      { key: MESSAGE_KEY, stopped: false, attempts: 0, neverReady: 0, state: "starting" },
      { key: BOT_ADDED_KEY, stopped: false, attempts: 0, neverReady: 0, state: "starting" },
      ...(this.cardActions ? [{ key: CARD_ACTION_KEY, stopped: false, attempts: 0, neverReady: 0, state: "starting" as const }] : []),
    ];
    // Launch each consumer loop; do not await (they run for the connector's life).
    for (const c of this.consumers) void this.runConsumer(c);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const c of this.consumers) {
      c.stopped = true;
      c.state = "stopped";
      c.cancelWait?.();
      c.proc?.kill(); // SIGTERM
    }
  }

  health(): ConnectorHealth {
    const consumers = this.consumers.map((consumer) => ({
      key: consumer.key,
      state: consumer.state,
      attempts: consumer.attempts,
      lastReadyAt: consumer.lastReadyAt,
      lastEventAt: consumer.lastEventAt,
      lastError: consumer.lastError,
    }));
    const eventTimes = consumers
      .map((consumer) => consumer.lastEventAt)
      .filter((at): at is number => at !== undefined);
    return {
      name: this.name,
      ready: consumers.length > 0 && consumers.filter(consumer => consumer.key !== CARD_ACTION_KEY)
        .every((consumer) => consumer.state === "ready"),
      lastEventAt: eventTimes.length > 0 ? Math.max(...eventTimes) : undefined,
      consumers,
    };
  }

  // ---- inbound: consumer loop with ready-gating + backoff -----------------

  private async runConsumer(c: Consumer): Promise<void> {
    while (!c.stopped && !this.stopping) {
      c.state = "starting";
      const cmd = withLarkProfile([this.larkBin, "event", "consume", c.key, "--as", "bot"], this.profile);
      log.info("starting consumer", { key: c.key });
      let proc: ProcHandle;
      try {
        proc = this.spawner.spawn(cmd);
      } catch (err) {
        c.neverReady += 1;
        c.lastError = String(err).slice(-300);
        log.warn("consumer process failed to spawn", {
          key: c.key,
          neverReady: c.neverReady,
          err: c.lastError,
        });
        if (c.neverReady >= this.maxNeverReady && c.lastReadyAt === undefined) {
          c.state = "failed";
          log.error("giving up on consumer (process could not spawn)", { key: c.key });
          break;
        }
        await this.backoff(c);
        continue;
      }
      c.proc = proc;

      const { ready, stderrTail } = await this.awaitReady(proc, c);
      if (ready) {
        c.attempts = 0; // healthy start resets backoff
        c.neverReady = 0;
        c.state = "ready";
        c.lastReadyAt = Date.now();
        c.lastError = undefined;
        await this.pumpStdout(proc, c);
      } else {
        // Process ended or timed out before ready. If this consumer has never
        // reached ready before, stop retrying after maxNeverReady so a
        // misconfigured event key surfaces cleanly; if it was previously ready,
        // keep retrying with capped backoff across transient network outages.
        c.neverReady += 1;
        c.lastError = stderrTail.slice(-300) || "consumer exited before ready";
        log.warn("consumer exited before ready", {
          key: c.key,
          neverReady: c.neverReady,
          previouslyReady: c.lastReadyAt !== undefined,
          detail: stderrTail.slice(-300),
        });
        if (c.neverReady >= this.maxNeverReady && c.lastReadyAt === undefined) {
          c.state = "failed";
          log.error("giving up on consumer (never reached ready)", {
            key: c.key,
            hint: "check that the event is enabled in the developer console and the bot has the required scope",
          });
          break;
        }
      }

      if (c.stopped || this.stopping) break;
      // crashed / exited: exponential backoff before restart (plan R4)
      await this.backoff(c);
    }
    if (c.stopped || this.stopping) c.state = "stopped";
    log.info("consumer loop ended", { key: c.key });
  }

  private async backoff(c: Consumer): Promise<void> {
    c.attempts += 1;
    c.state = "backoff";
    const backoff = Math.min(this.backoffBaseMs * 2 ** (c.attempts - 1), this.backoffMaxMs);
    const jitter = Math.random() * Math.min(500, backoff);
    const waitMs = Math.max(1, Math.round(backoff + jitter));
    log.warn("consumer down; backing off", {
      key: c.key,
      attempts: c.attempts,
      backoffMs: waitMs,
    });
    const deadline = createDeadline(waitMs);
    let wake!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      wake = resolve;
    });
    c.cancelWait = () => {
      deadline.cancel();
      wake();
    };
    try {
      await Promise.race([deadline.elapsed, cancelled]);
    } finally {
      deadline.cancel();
      c.cancelWait = undefined;
    }
  }

  /**
   * Wait on stderr for the ready marker (or process exit / readyTimeoutMs),
   * while continuing to drain stderr until EOF after ready so post-ready logs
   * never fill the OS pipe buffer and stall lark-cli.
   */
  private async awaitReady(
    proc: ProcHandle,
    c: Consumer,
  ): Promise<{ ready: boolean; stderrTail: string }> {
    let ready = false;
    let stderrTail = "";
    let resolveReady!: (value: "ready" | "eof") => void;
    const readySignal = new Promise<"ready" | "eof">((resolve) => {
      resolveReady = resolve;
    });

    void (async () => {
      try {
        for await (const line of lines(proc.stderr)) {
          const trimmed = line.trim();
          if (trimmed) {
            stderrTail = (stderrTail + "\n" + trimmed).slice(-1000);
            log.debug("consumer stderr", { key: c.key, line: trimmed });
          }
          if (!ready && READY_RE.test(line)) {
            ready = true;
            resolveReady("ready");
          }
        }
      } catch (err) {
        if (!c.stopped && !this.stopping) {
          log.debug("consumer stderr drain ended", { key: c.key, err: String(err) });
        }
      } finally {
        if (!ready) resolveReady("eof");
      }
    })();

    const exitRace = proc.exited.then(() => "exited" as const);
    const deadline = createDeadline(this.readyTimeoutMs);
    let stoppedEarly = false;
    let resolveStop!: () => void;
    const stopRace = new Promise<"stopped">((resolve) => {
      resolveStop = () => {
        stoppedEarly = true;
        resolve("stopped");
      };
    });
    c.cancelWait = () => {
      deadline.cancel();
      resolveStop();
    };
    try {
      const winner = await Promise.race([
        exitRace,
        readySignal,
        deadline.elapsed.then(() => "timeout" as const),
        stopRace,
      ]);
      if (winner === "timeout" && !stoppedEarly && !c.stopped && !this.stopping) {
        try {
          proc.kill();
        } catch {
          // Process may have exited right at the deadline boundary.
        }
        return {
          ready: false,
          stderrTail: stderrTail || `consumer ready timed out after ${this.readyTimeoutMs}ms`,
        };
      }
      return { ready: ready || winner === "ready", stderrTail };
    } finally {
      deadline.cancel();
      c.cancelWait = undefined;
    }
  }

  /** Read NDJSON from stdout, normalize, forward. Returns when stdout ends. */
  private async pumpStdout(proc: ProcHandle, c: Consumer): Promise<void> {
    try {
      for await (const line of lines(proc.stdout)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          log.debug("non-json stdout line ignored", { key: c.key });
          continue;
        }
        const event =
          c.key === CARD_ACTION_KEY ? normalizeCardAction(obj) : c.key === MESSAGE_KEY
            ? normalizeMessage(obj, this.identity)
            : normalizeBotAdded(obj);
        if (!event) continue;
        c.lastEventAt = Date.now();
        for (let attempt = 0; !this.stopping && !c.stopped; attempt++) {
          try {
            const receipt = await this.handler?.(event);
            // The intake handler owns completion/error reporting after durable receipt.
            if (receipt) void receipt.completion.catch(() => {});
            c.lastError = undefined;
            c.state = "ready";
            break;
          } catch {
            c.lastError = "Inbound event has not been durably accepted";
            c.state = "backoff";
            log.error("event receipt failed; retaining event for retry", { key: c.key });
            const until = Date.now() + Math.min(this.backoffBaseMs * 2 ** Math.min(attempt, 20), this.backoffMaxMs);
            while (!this.stopping && !c.stopped && Date.now() < until) {
              await Bun.sleep(Math.min(100, until - Date.now()));
            }
          }
        }
      }
    } catch (err) {
      c.lastError = String(err);
      log.warn("stdout pump error", { key: c.key, err: String(err) });
    }
    const exitCode = await proc.exited.catch(() => null);
    if (!c.stopped && !this.stopping && !c.lastError) {
      c.lastError = `consumer exited with code ${exitCode ?? "unknown"}`;
    }
  }

  // ---- outbound -----------------------------------------------------------

  async createLiveReply(out: OutboundReply, snapshot: LiveReplySnapshot): Promise<LiveReplyHandle> {
    if (!out.replyToMessageId) throw new Error("Feishu live reply requires a source message id");
    const cardPayload = JSON.stringify({
      type: "card_json",
      data: JSON.stringify(buildLiveReplyCard(snapshot)),
    });
    const cardRaw = await this.runCommand([
      this.larkBin,
      "api",
      "POST",
      "/open-apis/cardkit/v1/cards",
      "--as",
      "bot",
      "--data",
      "-",
      "--json",
    ], { stdin: cardPayload });
    const cardId = nestedStringField(
      parseFeishuJson(cardRaw, "Feishu CardKit create"),
      new Set(["card_id", "cardId"]),
    );
    if (!cardId || !/^[0-9]{1,20}$/u.test(cardId)) {
      throw new Error("Feishu CardKit create did not return a valid card id");
    }

    const idempotencyKey = replyIdempotencyKey(out);
    const cmd = [this.larkBin, "im", "+messages-reply", "--as", "bot",
      "--msg-type", "interactive", "--content", JSON.stringify({
        type: "card",
        data: { card_id: cardId },
      }), "--json", "--message-id", out.replyToMessageId];
    if (out.inThread) cmd.push("--reply-in-thread");
    if (idempotencyKey) cmd.push("--idempotency-key", idempotencyKey);
    const sentRaw = await this.runCommand(cmd);
    const messageId = nestedStringField(
      parseFeishuJson(sentRaw, "Feishu live reply"),
      new Set(["message_id", "messageId"]),
    );
    if (!messageId || !/^om_[a-zA-Z0-9_-]{1,256}$/u.test(messageId)) {
      throw new Error("Feishu live reply did not return a valid message id");
    }
    return { messageId, cardId, revision: snapshot.seq };
  }

  async updateLiveReply(handle: LiveReplyHandle, snapshot: LiveReplySnapshot): Promise<LiveReplyHandle> {
    if (snapshot.seq <= handle.revision) return { ...handle };
    if (handle.cardId) {
      const updatePayload = JSON.stringify({
        card: {
          type: "card_json",
          data: JSON.stringify(buildLiveReplyCard(snapshot)),
        },
        uuid: cardUpdateUuid(snapshot.runId, snapshot.seq),
        sequence: snapshot.seq,
      });
      await this.runCommand([
        this.larkBin,
        "api",
        "PUT",
        `/open-apis/cardkit/v1/cards/${handle.cardId}`,
        "--as",
        "bot",
        "--data",
        "-",
        "--json",
      ], { stdin: updatePayload });
      return { ...handle, revision: snapshot.seq };
    }

    // Handles persisted by versions before CardKit remain updatable until they settle.
    const data = JSON.stringify({ content: JSON.stringify(buildLiveReplyCard(snapshot)) });
    await this.runCommand([this.larkBin, "im", "messages", "patch", "--as", "bot",
      "--message-id", handle.messageId, "--data", data, "--json"]);
    return { ...handle, revision: snapshot.seq };
  }

  async finalizeLiveReply(handle: LiveReplyHandle, snapshot: LiveReplySnapshot): Promise<void> {
    await this.updateLiveReply(handle, snapshot);
  }
  async uploadReplyFile(name: string, bytes: Uint8Array): Promise<string> {
    const result = await this.runCommand([this.larkBin, "im", "files", "create", "--as", "bot", "--file", "file=-",
      "--data", JSON.stringify({ file_type: "stream", file_name: name }), "--json"], {
      stdinBytes: bytes,
      timeoutMs: Math.max(this.commandTimeoutMs, DEFAULT_FEISHU_LONG_COMMAND_TIMEOUT_MS),
    });
    const key = nestedStringField(parseFeishuJson(result, "Feishu file upload"), new Set(["file_key"]));
    if (!key || !/^file_[a-zA-Z0-9_-]{1,250}$/u.test(key)) throw new Error("Feishu upload did not return a file key");
    return key;
  }

  async reply(out: OutboundReply): Promise<void | OutboundReceipt> {
    const idempotencyKey = replyIdempotencyKey(out);
    const cmd = [
      this.larkBin,
      "im",
      "+messages-reply",
      "--as",
      "bot",
      "--markdown",
      "-",
    ];
    if (out.replyToMessageId) cmd.push("--message-id", out.replyToMessageId);
    if (out.attachmentKey) cmd.push("--attachment", out.attachmentKey);
    if (out.inThread) cmd.push("--reply-in-thread");
    if (idempotencyKey) cmd.push("--idempotency-key", idempotencyKey);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const output = await this.runCommand(cmd, { stdin: formatFeishuLocalFileLinks(out.markdown) });
        return messageReceipt(output);
      } catch (err) {
        if (attempt === 1) {
          log.warn("reply attempt failed; retrying", {
            chatId: out.chatId,
            messageId: out.replyToMessageId,
            err: String(err),
          });
          if (this.replyRetryDelayMs > 0) await Bun.sleep(this.replyRetryDelayMs);
          continue;
        }
        log.error("reply failed", {
          chatId: out.chatId,
          messageId: out.replyToMessageId,
          err: String(err),
        });
        throw err;
      }
    }
  }

  async notice(
    chatId: string,
    markdown: string,
    opts: NoticeOptions = {},
  ): Promise<void | OutboundReceipt> {
    // A notice is a standalone message to a chat (not a reply). Uses the
    // +messages-send shortcut with --chat-id.
    const cmd = [
      this.larkBin,
      "im",
      "+messages-send",
      "--as",
      "bot",
      "--chat-id",
      chatId,
      "--markdown",
      "-",
      "--json",
    ];
    if (opts.idempotencyKey) {
      cmd.push("--idempotency-key", opts.idempotencyKey.slice(0, 50));
    }
    try {
      return messageReceipt(await this.runCommand(cmd, { stdin: formatFeishuLocalFileLinks(markdown) }));
    } catch (err) {
      log.error("notice failed", { err: String(err) });
      throw err;
    }
  }

  async noticeCard(chatId: string, card: Record<string, unknown>, opts: NoticeOptions = {}): Promise<void> {
    const content = JSON.stringify(card);
    if (Buffer.byteLength(content, "utf8") > 30 * 1024) throw new Error("Feishu card exceeds message size limit");
    const cmd = [this.larkBin, "im", "+messages-send", "--as", "bot", "--chat-id", chatId,
      "--msg-type", "interactive", "--content", "-", "--json"];
    if (opts.idempotencyKey) cmd.push("--idempotency-key", opts.idempotencyKey.slice(0, 50));
    try {
      const response = parseFeishuJson(await this.runCommand(cmd, { stdin: content }), "Feishu approval card");
      if (jsonRecord(response)?.ok === false) throw new Error("card rejected");
    }
    catch { throw new Error("Feishu approval card delivery failed"); }
  }

  async updateCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (!/^om_[a-zA-Z0-9_-]{1,256}$/u.test(messageId)) throw new Error("Invalid Feishu card message id");
    const content = JSON.stringify(card);
    if (Buffer.byteLength(content, "utf8") > 30 * 1024) throw new Error("Feishu card exceeds message size limit");
    try {
      const response = parseFeishuJson(await this.runCommand([this.larkBin, "im", "messages", "patch", "--as", "bot",
        "--message-id", messageId, "--data", "-", "--json"], { stdin: JSON.stringify({ content }) }), "Feishu approval card update");
      if (jsonRecord(response)?.ok === false) throw new Error("card update rejected");
    } catch { throw new Error("Feishu approval card update failed"); }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    const cmd = [
      this.larkBin,
      "im",
      "reactions",
      "create",
      "--as",
      "bot",
      "--message-id",
      messageId,
      "--data",
      JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
      "--json",
    ];
    try {
      const out = await this.runCommand(cmd);
      const parsed = JSON.parse(out) as Record<string, unknown>;
      const data = parsed.data as Record<string, unknown> | undefined;
      return typeof data?.reaction_id === "string" ? data.reaction_id : undefined;
    } catch (err) {
      // Reactions are only a progress hint; failure must never block the reply.
      log.warn("add reaction failed", { messageId, emojiType, err: String(err) });
      return undefined;
    }
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    const cmd = [
      this.larkBin,
      "im",
      "reactions",
      "delete",
      "--as",
      "bot",
      "--message-id",
      messageId,
      "--reaction-id",
      reactionId,
      "--json",
    ];
    try {
      await this.runCommand(cmd);
    } catch (err) {
      log.warn("remove reaction failed", { messageId, reactionId, err: String(err) });
    }
  }

  async resolveReplyTarget(messageId: string, options?: { fullText?: boolean }): Promise<ReplyTarget | undefined> {
    try {
      const current = await this.fetchMessage(messageId);
      const targetId = current?.parent_id ?? current?.root_id;
      if (!targetId || targetId === messageId) return undefined;
      const target = await this.fetchMessage(targetId);
      const resolved: ReplyTarget = {
        messageId: targetId,
        senderId: target?.sender?.id,
      };
      const rendered = renderFetchedMessage(target, options?.fullText ? MAX_MATERIAL_BYTES : MAX_REPLY_CONTEXT_CHARS);
      if (rendered.text) resolved.text = rendered.text;
      if (rendered.sourceCard) resolved.sourceCard = rendered.sourceCard;
      if (rendered.text?.endsWith("\n【上下文已截断】")) resolved.textTruncated = true;
      const createdAt = Number(target?.create_time);
      if (target?.create_time && Number.isSafeInteger(createdAt) && createdAt >= 0) resolved.createdAt = createdAt;
      if (target?.msg_type) resolved.messageType = target.msg_type;
      return resolved;
    } catch (err) {
      log.warn("resolve reply target failed", { messageId, err: String(err) });
      return undefined;
    }
  }

  async downloadAttachments(messageId: string): Promise<DownloadedAttachment[]> {
    const message = await this.fetchMessage(messageId);
    const resources = parseMessageResources(message?.msg_type, message?.body?.content);
    const downloads: DownloadedAttachment[] = [];

    for (const resource of resources) {
      const directory = mkdtempSync(join(tmpdir(), "homeagent-attachment-"));
      const output = "resource.bin";
      try {
        await this.runCommand(
          [
            this.larkBin,
            "im",
            "+messages-resources-download",
            "--as",
            "bot",
            "--message-id",
            messageId,
            "--file-key",
            resource.fileKey,
            "--type",
            resource.resourceType,
            "--output",
            output,
            "--json",
          ],
          {
            cwd: directory,
            timeoutMs: 30_000,
            outputPath: join(directory, output),
            maxOutputBytes: this.maxAttachmentBytes,
          },
        );
        const localPath = join(directory, output);
        const sizeBytes = statSync(localPath).size;
        if (sizeBytes > this.maxAttachmentBytes) {
          rmSync(directory, { recursive: true, force: true });
          log.warn("attachment exceeds size limit", { messageId, sizeBytes });
          continue;
        }
        downloads.push({
          attachment: {
            kind: resource.kind,
            ref: resource.fileKey,
            name: resource.name,
          },
          localPath,
          sizeBytes,
          cleanup: () => rmSync(directory, { recursive: true, force: true }),
        });
      } catch (err) {
        rmSync(directory, { recursive: true, force: true });
        log.warn("attachment download failed", {
          messageId,
          fileKey: resource.fileKey,
          err: String(err),
        });
      }
    }

    return downloads;
  }

  private async fetchMessage(messageId: string): Promise<FetchedMessage | undefined> {
    // The higher-level +messages-mget shortcut intentionally formats message
    // output and currently drops parent_id/root_id. Use the raw read endpoint
    // so reply relationships survive intact.
    const out = await this.runCommand(
      [
        this.larkBin,
        "api",
        "GET",
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        "--as",
        "bot",
        "--params",
        JSON.stringify({ user_id_type: "open_id" }),
        "--json",
      ],
      { timeoutMs: 30_000 },
    );
    const parsed = JSON.parse(out) as Record<string, unknown>;
    const data = parsed.data as Record<string, unknown> | undefined;
    const items = data?.items;
    return Array.isArray(items) ? (items[0] as FetchedMessage | undefined) : undefined;
  }

  async isChatAdministrator(chatId: string, userId: string): Promise<boolean> {
    try {
      return await this.checkChatAdministrator(chatId, userId);
    } catch (err) {
      log.warn("chat administrator lookup failed", { chatId, userId, err: String(err) });
      return false;
    }
  }

  async getBotChat(chatId: string): Promise<{
    chatId: string;
    name: string;
  } | undefined> {
    const data = await this.fetchBotChat(chatId);
    if (!data) return undefined;
    return {
      chatId,
      name: typeof data.name === "string" ? data.name : "",
    };
  }

  async checkChatAdministrator(
    chatId: string,
    userId: string,
  ): Promise<boolean> {
    const data = await this.fetchBotChat(chatId);
    if (!data) return false;
    const managers = Array.isArray(data.user_manager_id_list)
      ? data.user_manager_id_list.map(String)
      : [];
    return data.owner_id === userId || managers.includes(userId);
  }

  private async fetchBotChat(
    chatId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const out = await this.runCommand([
      this.larkBin,
      "im",
      "chats",
      "get",
      "--as",
      "bot",
      "--chat-id",
      chatId,
      "--user-id-type",
      "open_id",
      "--json",
    ]);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    return parsed.data as Record<string, unknown> | undefined;
  }

  // ---- doc sync (Q8) ------------------------------------------------------

  /** Fetch a docx/wiki link as markdown (user identity). Returns null on error. */
  async fetchDoc(docUrlOrToken: string): Promise<string | null> {
    return (await this.fetchDocument(docUrlOrToken, false))?.content ?? null;
  }

  /** Preserve successful image downloads even when another image is unavailable. */
  async fetchDocWithImages(docUrlOrToken: string): Promise<FetchedDocument | null> {
    const document = await this.fetchDocument(docUrlOrToken, true);
    if (!document) return null;
    const images = documentImages(document.content, document.referenceMap);
    if (images.length > MAX_MATERIAL_FILES) return { content: document.content, images: [], downloads: [],
      imageNotice: `检测到 ${images.length} 个配图引用，超过现有单次 ${MAX_MATERIAL_FILES} 个文件引用预算；本轮仅保存正文，配图原件未保存。` };
    const downloads: DownloadedAttachment[] = [];
    let remaining = MAX_MATERIAL_EXPANDED_BYTES;
    for (const image of images) {
      if (!image.token || remaining <= 0) continue;
      let directory: string | undefined;
      try {
        directory = realpathSync(mkdtempSync(join(tmpdir(), "homeagent-doc-image-")));
        const downloadDirectory = directory;
        const localPath = join(directory, "image.bin");
        const maxBytes = Math.min(this.maxAttachmentBytes, MAX_MATERIAL_BYTES, remaining);
        const result = jsonRecord(JSON.parse(await this.runCommand([
          this.larkBin, "docs", "+media-download", "--token", image.token,
          "--output", "image.bin", "--as", "user", "--json",
        ], {
          cwd: directory,
          timeoutMs: Math.max(this.commandTimeoutMs, DEFAULT_FEISHU_LONG_COMMAND_TIMEOUT_MS),
          outputPath: localPath,
          maxOutputBytes: maxBytes,
        })));
        if (result?.ok === false || (typeof result?.code === "number" && result.code !== 0)) throw new Error("media unavailable");
        const stat = lstatSync(localPath);
        if (!stat.isFile() || stat.isSymbolicLink() || !sameLocalPath(realpathSync(localPath), localPath)
          || stat.size <= 0 || stat.size > maxBytes) throw new Error("invalid media file");
        remaining -= stat.size;
        const header = new Uint8Array(await Bun.file(localPath).slice(0, 16).arrayBuffer());
        downloads.push({ attachment: { ...image.attachment, name: imageFileName(image.attachment.name, header, downloads.length + 1) }, localPath, sizeBytes: stat.size,
          cleanup: () => rmSync(downloadDirectory, { recursive: true, force: true }) });
      } catch {
        if (directory) {
          try { rmSync(directory, { recursive: true, force: true }); } catch { log.warn("document image cleanup failed"); }
        }
        log.warn("document image unavailable");
      }
    }
    return { content: document.content, images: images.map(image => image.attachment), downloads };
  }

  private async fetchDocument(docUrlOrToken: string, withReferences: boolean) {
    const cmd = [
      this.larkBin,
      "docs",
      "+fetch",
      "--doc",
      docUrlOrToken,
      "--doc-format",
      "markdown",
      ...(withReferences ? ["--detail", "full"] : []),
      "--as",
      "user",
      "--json",
    ];
    try {
      const out = await this.runCommand(cmd, {
        timeoutMs: Math.max(this.commandTimeoutMs, DEFAULT_FEISHU_LONG_COMMAND_TIMEOUT_MS),
      });
      return documentBody(JSON.parse(out));
    } catch {
      log.warn("doc fetch failed");
      return null;
    }
  }
}

/** Run a command to completion and return trimmed stdout; throws on non-zero. */
export async function runFeishuCommand(
  cmd: string[],
  opts: CommandOptions = {},
): Promise<string> {
  const result = await runFeishuCommandResult(cmd, opts);
  if (result.code !== 0) {
    throw new Error(
      `command failed (${result.code}): ${result.stderr.slice(0, 500)}`,
    );
  }
  return result.stdout;
}

/** Run a command to completion while preserving a completed non-zero result. */
export async function runFeishuCommandResult(
  cmd: string[],
  opts: CommandOptions = {},
): Promise<FeishuCommandResult> {
  const env = opts.env ? { ...process.env, ...opts.env } : undefined;
  const spawnCommand = resolveWindowsCommandShim(cmd, env, opts.cwd);
  const proc = Bun.spawn(spawnCommand, {
    cwd: opts?.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === undefined && !opts.stdinBytes ? "ignore" : "pipe",
    env,
  });
  const input = opts.stdinBytes ?? opts.stdin;
  if (input !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.write(input);
    proc.stdin.end();
  }
  const stdout = collectStream(proc.stdout, opts.maxCapturedBytes);
  const stderr = collectStream(proc.stderr, opts.maxCapturedBytes);
  const completion = Promise.all([stdout.result, stderr.result, proc.exited]);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FEISHU_COMMAND_TIMEOUT_MS;
  const deadline = (opts.deadlineFactory ?? createDeadline)(Math.max(1, timeoutMs));
  const outputWatch = opts.outputPath !== undefined && opts.maxOutputBytes !== undefined
    ? watchFileSize(opts.outputPath, opts.maxOutputBytes)
    : undefined;
  const outcome = await (async () => {
    try {
      return await Promise.race([
        completion.then((value) => ({ kind: "completed" as const, value })),
        deadline.elapsed.then(() => ({ kind: "timeout" as const })),
        ...(outputWatch === undefined
          ? []
          : [outputWatch.exceeded.then((sizeBytes) => ({
              kind: "output-limit" as const,
              sizeBytes,
            }))]),
      ]);
    } finally {
      deadline.cancel();
      outputWatch?.cancel();
    }
  })();

  if (outcome.kind !== "completed") {
    await terminateProcess(proc, Math.max(1, opts.terminationGraceMs ?? 250));
    stdout.cancel();
    stderr.cancel();
    if (outcome.kind === "output-limit") {
      throw new Error(
        `command output exceeded ${opts.maxOutputBytes} bytes (observed ${outcome.sizeBytes})`,
      );
    }
    throw new Error(`command timed out after ${timeoutMs}ms`);
  }

  const [stdoutText, stderrText, code] = outcome.value;
  return {
    code,
    stdout: stdoutText,
    stderr: stderrText,
  };
}

function collectStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes = Number.POSITIVE_INFINITY,
): {
  result: Promise<string>;
  cancel: () => void;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let cancelled = false;
  const result = (async () => {
    let text = "";
    let capturedBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = Math.max(0, maxBytes - capturedBytes);
        if (remaining > 0) {
          const captured = value.byteLength <= remaining
            ? value
            : value.subarray(0, remaining);
          text += decoder.decode(captured, { stream: true });
          capturedBytes += captured.byteLength;
        }
      }
      return text + decoder.decode();
    } catch (err) {
      if (cancelled) return text;
      throw err;
    }
  })();
  return {
    result,
    cancel: () => {
      cancelled = true;
      void reader.cancel().catch(() => {
        // A concurrently exiting process may already have closed the stream.
      });
    },
  };
}

function watchFileSize(path: string, maxBytes: number): {
  exceeded: Promise<number>;
  cancel: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let resolveExceeded!: (sizeBytes: number) => void;
  const exceeded = new Promise<number>((resolve) => {
    resolveExceeded = resolve;
  });
  const inspect = () => {
    if (cancelled) return;
    try {
      const sizeBytes = statSync(path).size;
      if (sizeBytes > maxBytes) {
        resolveExceeded(sizeBytes);
        return;
      }
    } catch {
      // The CLI creates the output asynchronously; absence is expected initially.
    }
    timer = setTimeout(inspect, 25);
  };
  inspect();
  return {
    exceeded,
    cancel: () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

async function terminateProcess(
  proc: ReturnType<typeof Bun.spawn>,
  graceMs: number,
): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    // The process may have exited at the boundary.
  }
  if (!(await settlesWithin(proc.exited, graceMs))) {
    if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
      try {
        const killer = Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
          stdout: "ignore",
          stderr: "ignore",
          stdin: "ignore",
        });
        await settlesWithin(killer.exited, Math.max(graceMs, 1_000));
      } catch {
        // Fall through to direct SIGKILL if taskkill is unavailable.
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // The process may have exited during the grace-period boundary.
    }
    await settlesWithin(proc.exited, graceMs);
  }
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  const deadline = createDeadline(timeoutMs);
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      deadline.elapsed.then(() => false),
    ]);
  } finally {
    deadline.cancel();
  }
}

export function createDeadline(timeoutMs: number): CancellableDeadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(1, timeoutMs));
  });
  return {
    elapsed,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
