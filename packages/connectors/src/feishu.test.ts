import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_MATERIAL_BYTES } from "@homeagent/shared";
import type { InboundEvent } from "./connector.ts";
import type { ProcHandle, ProcSpawner } from "./process.ts";
import { FeishuConnector, runFeishuCommand } from "./feishu.ts";

/** A controllable fake process: push stdout/stderr lines, resolve exit at will. */
class FakeProc implements ProcHandle {
  private outCtl!: ReadableStreamDefaultController<Uint8Array>;
  private errCtl!: ReadableStreamDefaultController<Uint8Array>;
  private exitResolve!: (code: number) => void;
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  killed = false;
  private enc = new TextEncoder();

  constructor() {
    this.stdout = streamFrom((c) => (this.outCtl = c));
    this.stderr = streamFrom((c) => (this.errCtl = c));
    this.exited = new Promise((res) => (this.exitResolve = res));
  }
  emitStdout(line: string): void {
    this.outCtl.enqueue(this.enc.encode(line + "\n"));
  }
  emitStderr(line: string): void {
    this.errCtl.enqueue(this.enc.encode(line + "\n"));
  }
  finish(code = 0): void {
    try {
      this.outCtl.close();
    } catch {}
    try {
      this.errCtl.close();
    } catch {}
    this.exitResolve(code);
  }
  kill(): void {
    this.killed = true;
    this.finish(0);
  }
}

function streamFrom(
  grab: (c: ReadableStreamDefaultController<Uint8Array>) => void,
): AsyncIterable<Uint8Array> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      grab(controller);
    },
  });
  // ReadableStream is async-iterable in Bun.
  return stream as unknown as AsyncIterable<Uint8Array>;
}

class FakeSpawner implements ProcSpawner {
  procs: { cmd: string[]; proc: FakeProc }[] = [];
  private waiters: ((p: FakeProc) => void)[] = [];
  spawn(cmd: string[]): ProcHandle {
    const proc = new FakeProc();
    this.procs.push({ cmd, proc });
    const w = this.waiters.shift();
    if (w) w(proc);
    return proc;
  }
  /** wait until the Nth process (1-based) for a key substring is spawned */
  async waitForProc(keySubstring: string, index = 1): Promise<FakeProc> {
    for (let i = 0; i < 200; i++) {
      const matches = this.procs.filter((p) => p.cmd.some((a) => a.includes(keySubstring)));
      if (matches.length >= index) return matches[index - 1]!.proc;
      await Bun.sleep(5);
    }
    throw new Error(`process for ${keySubstring} #${index} never spawned`);
  }
}

let connector: FeishuConnector;

afterEach(async () => {
  await connector?.stop();
});

describe("FeishuConnector daemon (fake spawn)", () => {
  test("retains an unaccepted event with backpressure until durable receipt succeeds", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}", backoffBaseMs: 5, backoffMaxMs: 10 });
    const accepted: string[] = [];
    let failures = 2;
    await connector.start(event => {
      if (event.kind !== "message") return;
      if (failures-- > 0) throw new Error("disk temporarily unavailable");
      accepted.push(event.messageId);
      return { completion: Promise.resolve() };
    });
    const proc = await spawner.waitForProc("im.message.receive_v1");
    proc.emitStderr("[event] ready");
    for (const id of ["first", "second"]) proc.emitStdout(JSON.stringify({ message_id: id, event_id: id,
      chat_id: "chat", chat_type: "p2p", sender_id: "user", content: id }));
    for (let i = 0; i < 200 && accepted.length < 2; i++) await Bun.sleep(5);
    expect(accepted).toEqual(["first", "second"]);
  });
  test("receives approval callbacks on an independent ready-gated stream without blocking messages", async () => {
    const spawner = new FakeSpawner();
    const events: InboundEvent[] = [];
    connector = new FeishuConnector({ profile: "cli_homeagent", cardActions: true, spawner, runCommand: async () => "{}" });
    await connector.start(event => { events.push(event); });
    const message = await spawner.waitForProc("im.message.receive_v1");
    const added = await spawner.waitForProc("im.chat.member.bot.added_v1");
    const card = await spawner.waitForProc("card.action.trigger");
    message.emitStderr("[event] ready event_key=im.message.receive_v1");
    added.emitStderr("[event] ready event_key=im.chat.member.bot.added_v1");
    card.emitStdout(JSON.stringify({ type: "card.action.trigger", event_id: "evt_approval", chat_id: "oc_team",
      message_id: "om_approval", operator_id: "ou_owner", timestamp: "100", action_tag: "button",
      action_value: '{"action":"homeagent.task-approval"}', token: "PRIVATE_TOKEN" }));
    await Bun.sleep(20);
    expect(connector.health().ready).toBe(true);
    expect(events).toHaveLength(0);
    card.emitStderr("[event] ready event_key=card.action.trigger");
    await Bun.sleep(20);
    expect(events).toEqual([expect.objectContaining({ kind: "card_action", operatorId: "ou_owner", messageId: "om_approval" })]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_TOKEN");
    expect(spawner.procs).toHaveLength(3);
    for (const spawned of spawner.procs) expect(spawned.cmd.slice(0, 3)).toEqual(["lark-cli", "--profile", "cli_homeagent"]);
  });

  test("sends and replaces approval cards through stdin while preserving delivery idempotency", async () => {
    const calls: { command: string[]; stdin?: string }[] = [];
    connector = new FeishuConnector({ profile: "cli_homeagent", runCommand: async (command, opts) => {
      calls.push({ command, stdin: opts?.stdin }); return '{"ok":true,"data":{}}';
    } });
    const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "PRIVATE_TASK_TOPIC" }] } };
    await connector.noticeCard("oc_team", card, { idempotencyKey: "ha-appr-same-run" });
    await connector.noticeCard("oc_team", card, { idempotencyKey: "ha-appr-same-run" });
    await connector.updateCard("om_approval", card);
    for (const call of calls) {
      expect(call.command.join(" ")).not.toContain("PRIVATE_TASK_TOPIC");
      expect(call.command.slice(0, 3)).toEqual(["lark-cli", "--profile", "cli_homeagent"]);
      expect(call.stdin).toContain("PRIVATE_TASK_TOPIC");
    }
    expect(calls[0]?.command).toEqual(calls[1]?.command);
    expect(calls[0]?.command).toContain("ha-appr-same-run");
    expect(calls[0]?.command.slice(-3)).toEqual(["--json", "--idempotency-key", "ha-appr-same-run"]);
    expect(JSON.parse(calls[2]!.stdin!).content).toBe(JSON.stringify(card));
  });

  test.each(["invalid json", '{"ok":false,"error":{"message":"PRIVATE_PROVIDER_DIAGNOSTIC"}}'])("approval card errors are fixed and retryable: %s", async response => {
    connector = new FeishuConnector({ runCommand: async () => response });
    await expect(connector.noticeCard("oc_team", {})).rejects.toThrow("Feishu approval card delivery failed");
    await expect(connector.updateCard("om_approval", {})).rejects.toThrow("Feishu approval card update failed");
  });

  test("pins event consumers, delivery and user document reads to the HomeAgent profile", async () => {
    const spawner = new FakeSpawner();
    const commands: string[][] = [];
    connector = new FeishuConnector({
      profile: "cli_homeagent", spawner,
      runCommand: async command => {
        commands.push(command);
        return JSON.stringify({ data: { document: { content: "周报正文" } } });
      },
    });
    await connector.start(() => {});
    await connector.notice("oc_team", "本次运行结果");
    expect(await connector.fetchDoc("https://example.feishu.cn/docx/weekly")).toBe("周报正文");
    const all = [...spawner.procs.map(call => call.cmd), ...commands];
    expect(all.length).toBe(4);
    for (const command of all) {
      expect(command.slice(0, 3)).toEqual(["lark-cli", "--profile", "cli_homeagent"]);
    }
  });

  test("does not process stdout until the ready marker appears", async () => {
    const spawner = new FakeSpawner();
    const events: InboundEvent[] = [];
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start((e) => {
      events.push(e);
    });

    const proc = await spawner.waitForProc("im.message.receive_v1");
    // Emit a well-formed event on stdout BEFORE ready. The gating guarantee is
    // that nothing is processed while we are still waiting for the ready marker.
    proc.emitStdout(
      JSON.stringify({ chat_id: "oc_1", chat_type: "p2p", content: "early", message_id: "om_0", event_id: "e0", sender_id: "ou_a" }),
    );
    await Bun.sleep(30);
    expect(events.length).toBe(0); // still gated: no ready marker yet

    // Now signal ready; the pump starts and the message flows.
    proc.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(20);
    proc.emitStdout(
      JSON.stringify({ chat_id: "oc_1", chat_type: "p2p", content: "谁负责后端？", message_id: "om_1", event_id: "e1", sender_id: "ou_a" }),
    );
    await Bun.sleep(30);

    const msgs = events.filter((e) => e.kind === "message") as { text: string }[];
    // Post-ready the pump drains everything buffered, including the later message.
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    expect(msgs.some((m) => m.text === "谁负责后端？")).toBe(true);
  });

  test("preserves Feishu topic identity from lark-cli NDJSON", async () => {
    const spawner = new FakeSpawner();
    const events: InboundEvent[] = [];
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start((event) => {
      events.push(event);
    });

    const proc = await spawner.waitForProc("im.message.receive_v1");
    proc.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(20);
    proc.emitStdout(JSON.stringify({
      chat_id: "oc_topic_group",
      chat_type: "topic_group",
      content: "继续讨论",
      event_id: "evt_topic_reply",
      message_id: "om_topic_reply",
      sender_id: "ou_topic_member",
      thread_id: "omt_topic",
      root_id: "om_topic_root",
      reply_to: "om_topic_parent",
    }));
    await Bun.sleep(30);

    expect(events.find((event) =>
      event.kind === "message" && event.messageId === "om_topic_reply"
    )).toEqual(expect.objectContaining({
      kind: "message",
      chatType: "group",
      threadId: "omt_topic",
      rootMessageId: "om_topic_root",
      parentMessageId: "om_topic_parent",
    }));
  });

  test("normalizes a bot_added event from the added consumer", async () => {
    const spawner = new FakeSpawner();
    const events: InboundEvent[] = [];
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start((e) => {
      events.push(e);
    });

    const proc = await spawner.waitForProc("im.chat.member.bot.added_v1");
    proc.emitStderr("[event] ready event_key=im.chat.member.bot.added_v1");
    await Bun.sleep(20);
    proc.emitStdout(JSON.stringify({ header: { event_id: "evt_add" }, event: { chat_id: "oc_new" } }));
    await Bun.sleep(30);

    const added = events.filter((e) => e.kind === "bot_added");
    expect(added.length).toBe(1);
    expect((added[0] as { chatId: string }).chatId).toBe("oc_new");
  });

  test("reports consumer readiness and the last received event", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start(() => {});

    const messageProc = await spawner.waitForProc("im.message.receive_v1");
    const addedProc = await spawner.waitForProc("im.chat.member.bot.added_v1");
    messageProc.emitStderr("[event] ready event_key=im.message.receive_v1");
    addedProc.emitStderr("[event] ready event_key=im.chat.member.bot.added_v1");
    await Bun.sleep(20);
    messageProc.emitStdout(
      JSON.stringify({
        chat_id: "oc_1",
        chat_type: "p2p",
        content: "hello",
        message_id: "om_1",
        event_id: "evt_1",
        sender_id: "ou_1",
      }),
    );
    await Bun.sleep(20);

    const status = connector.health();
    expect(status.ready).toBe(true);
    expect(status.lastEventAt).toBeNumber();
    expect(status.consumers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "im.message.receive_v1", state: "ready" }),
        expect.objectContaining({ key: "im.chat.member.bot.added_v1", state: "ready" }),
      ]),
    );
  });

  test("reports a terminal failure when the consumer process cannot spawn", async () => {
    const spawner: ProcSpawner = {
      spawn: () => {
        throw new Error("lark-cli not found");
      },
    };
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      maxNeverReady: 1,
    });

    await connector.start(() => {});
    await Bun.sleep(10);

    const status = connector.health();
    expect(status.ready).toBe(false);
    expect(status.consumers).toEqual([
      expect.objectContaining({ state: "failed", lastError: "Error: lark-cli not found" }),
      expect.objectContaining({ state: "failed", lastError: "Error: lark-cli not found" }),
    ]);
  });

  test("restarts a crashed consumer with backoff", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      backoffBaseMs: 10,
      backoffMaxMs: 20,
    });
    await connector.start(() => {});

    const first = await spawner.waitForProc("im.message.receive_v1", 1);
    first.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(10);
    // crash it
    first.finish(1);
    // a second process for the same key should be spawned after backoff
    const second = await spawner.waitForProc("im.message.receive_v1", 2);
    expect(second).not.toBe(first);
  });

  test("reports the exit code when a ready consumer crashes", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      backoffBaseMs: 1000,
      backoffMaxMs: 1000,
    });
    await connector.start(() => {});

    const proc = await spawner.waitForProc("im.message.receive_v1");
    proc.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(10);
    proc.finish(7);
    await Bun.sleep(10);

    expect(
      connector.health().consumers.find((consumer) => consumer.key === "im.message.receive_v1"),
    ).toEqual(expect.objectContaining({ state: "backoff", lastError: "consumer exited with code 7" }));
  });

  test("gives up on a consumer that never reaches ready", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      backoffBaseMs: 2,
      backoffMaxMs: 4,
      maxNeverReady: 3,
    });
    await connector.start(() => {});

    // For the bot-added key, crash every process before ready. After
    // maxNeverReady attempts the loop should stop spawning new ones.
    for (let i = 1; i <= 3; i++) {
      const p = await spawner.waitForProc("im.chat.member.bot.added_v1", i);
      p.emitStderr('{"ok":false,"error":{"type":"missing_scope"}}');
      p.finish(3);
      await Bun.sleep(15);
    }
    await Bun.sleep(30);
    const count = spawner.procs.filter((p) =>
      p.cmd.some((a) => a.includes("im.chat.member.bot.added_v1")),
    ).length;
    // capped at maxNeverReady (3); should not keep spawning
    expect(count).toBeLessThanOrEqual(3);
  });

  test("stop() sends SIGTERM (kills) all consumers", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start(() => {});
    const msg = await spawner.waitForProc("im.message.receive_v1");
    msg.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(10);
    await connector.stop();
    expect(msg.killed).toBe(true);
  });

  test("continues draining stderr after ready so post-ready logs do not stall the consumer", async () => {
    let stderrPulls = 0;
    let stderrCancelled = false;
    let emitted = 0;
    const enc = new TextEncoder();
    let resolveExit!: (code: number) => void;
    const proc: ProcHandle = {
      stdout: streamFrom(() => {}),
      stderr: new ReadableStream<Uint8Array>({
        pull(controller) {
          stderrPulls += 1;
          if (emitted === 0) {
            emitted += 1;
            controller.enqueue(enc.encode("[event] ready event_key=im.message.receive_v1\n"));
          } else if (emitted <= 5) {
            emitted += 1;
            controller.enqueue(enc.encode(`post-ready warning #${emitted}\n`));
          } else {
            controller.close();
          }
        },
        cancel() {
          stderrCancelled = true;
        },
      }) as unknown as AsyncIterable<Uint8Array>,
      exited: new Promise<number>((resolve) => { resolveExit = resolve; }),
      kill: () => resolveExit(0),
    };
    const spawner: ProcSpawner = {
      spawn: (cmd) => cmd.some((a) => a.includes("im.message.receive_v1")) ? proc : new FakeProc(),
    };
    connector = new FeishuConnector({ spawner, runCommand: async () => "{}" });
    await connector.start(() => {});
    for (let i = 0; i < 100 && stderrPulls < 6; i++) await Bun.sleep(5);
    expect(stderrCancelled).toBe(false);
    expect(stderrPulls).toBeGreaterThanOrEqual(6);
    expect(connector.health().consumers.find((c) => c.key === "im.message.receive_v1")?.state).toBe("ready");
  });

  test("restarts a consumer that stalls before emitting ready", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      readyTimeoutMs: 25,
      backoffBaseMs: 5,
      backoffMaxMs: 10,
      maxNeverReady: 3,
    });
    await connector.start(() => {});
    const first = await spawner.waitForProc("im.message.receive_v1", 1);
    const second = await spawner.waitForProc("im.message.receive_v1", 2);
    expect(first.killed).toBe(true);
    second.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(15);
    expect(connector.health().consumers.find((c) => c.key === "im.message.receive_v1")?.state).toBe("ready");
  });

  test("keeps retrying across transient outages after a consumer was previously ready", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => "{}",
      backoffBaseMs: 2,
      backoffMaxMs: 4,
      maxNeverReady: 2,
    });
    await connector.start(() => {});

    const first = await spawner.waitForProc("im.message.receive_v1", 1);
    first.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(10);
    first.finish(1);

    // Exceed maxNeverReady (2) during transient reconnect failures; must NOT give up permanently.
    for (let i = 2; i <= 4; i++) {
      const proc = await spawner.waitForProc("im.message.receive_v1", i);
      proc.emitStderr("network unreachable");
      proc.finish(1);
    }

    const recovered = await spawner.waitForProc("im.message.receive_v1", 5);
    recovered.emitStderr("[event] ready event_key=im.message.receive_v1");
    await Bun.sleep(15);
    expect(connector.health().consumers.find((c) => c.key === "im.message.receive_v1")?.state).toBe("ready");
  });

  test("applies bounded default timeouts to outbound lark-cli commands", async () => {
    const timeouts: Array<number | undefined> = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (_cmd, opts) => {
        timeouts.push(opts?.timeoutMs);
        return JSON.stringify({ ok: true, data: { message_id: "om_1", document: { content: "正文" } } });
      },
    });
    await connector.reply({ chatId: "oc_1", replyToMessageId: "om_0", markdown: "hi" });
    await connector.notice("oc_1", "notice");
    await connector.fetchDoc("https://example.feishu.cn/docx/abc");
    expect(timeouts).toEqual([30_000, 30_000, 60_000]);
  });
});

describe("FeishuConnector outbound", () => {
  test("resolves Windows command shims before spawning with an environment overlay", async () => {
    if (process.platform !== "win32") return;

    const directory = mkdtempSync(join(tmpdir(), "homeagent-command-shim-"));
    const executable = join(directory, "homeagent-command-probe.cmd");
    writeFileSync(executable, "@echo off\r\necho %HOMEAGENT_COMMAND_PROBE%\r\n");

    try {
      await expect(
        runFeishuCommand(["homeagent-command-probe"], {
          env: {
            PATH: `${directory};${process.env.PATH ?? ""}`,
            HOMEAGENT_COMMAND_PROBE: "resolved",
          },
        }).then((output) => output.trim()),
      ).resolves.toBe("resolved");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("bypasses the npm lark-cli shim so multiline arguments keep following flags", async () => {
    if (process.platform !== "win32") return;

    const directory = mkdtempSync(join(tmpdir(), "homeagent-lark-cli-shim-"));
    const nativeDirectory = join(
      directory,
      "node_modules",
      "@larksuite",
      "cli",
      "bin",
    );
    const nativeExecutable = join(nativeDirectory, "lark-cli.exe");
    mkdirSync(nativeDirectory, { recursive: true });
    writeFileSync(join(directory, "lark-cli.cmd"), "@echo off\r\nexit /b 99\r\n");
    linkSync(process.execPath, nativeExecutable);

    try {
      const output = await runFeishuCommand(
        [
          "lark-cli",
          "-e",
          "process.stdout.write(JSON.stringify(Bun.argv))",
          "first line\nsecond line",
          "--message-id",
          "om_multiline",
        ],
        { env: { PATH: `${directory};${process.env.PATH ?? ""}` } },
      );
      const argv = JSON.parse(output) as string[];

      expect(argv).toContain("first line\nsecond line");
      expect(argv).toContain("--message-id");
      expect(argv).toContain("om_multiline");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("passes sensitive command input over stdin instead of argv", async () => {
    const output = await runFeishuCommand(
      [process.execPath, "-e", "const input = await Bun.stdin.text(); process.stdout.write(input)"],
      { stdin: "stdin-only-value" },
    );

    expect(output).toBe("stdin-only-value");
  });

  test("cancels the command deadline after a fast successful command", async () => {
    let cancellations = 0;
    await expect(
      runFeishuCommand([process.execPath, "-e", "process.exit(0)"], {
        timeoutMs: 30_000,
        deadlineFactory: () => ({
          elapsed: new Promise<void>(() => {}),
          cancel: () => {
            cancellations += 1;
          },
        }),
      }),
    ).resolves.toBe("");

    expect(cancellations).toBe(1);
  });

  test("terminates a command that ignores SIGTERM and returns within a fixed bound", async () => {
    if (process.platform === "win32") return;

    const directory = mkdtempSync(join(tmpdir(), "hb-command-timeout-"));
    const executable = join(directory, "hang.sh");
    const pidFile = join(directory, "pid");
    writeFileSync(
      executable,
      `#!/bin/sh\necho $$ > '${pidFile}'\ntrap '' TERM\nexec /bin/sleep 30\n`,
    );
    chmodSync(executable, 0o755);

    const startedAt = Date.now();
    try {
      await expect(
        runFeishuCommand([executable], { timeoutMs: 500, terminationGraceMs: 100 }),
      ).rejects.toThrow("timed out");
      expect(Date.now() - startedAt).toBeLessThan(1_000);

      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("terminates a download while its output file grows beyond the byte limit", async () => {
    if (process.platform === "win32") return;

    const directory = mkdtempSync(join(tmpdir(), "hb-command-size-"));
    const executable = join(directory, "grow.sh");
    const outputPath = join(directory, "resource.bin");
    writeFileSync(
      executable,
      `#!/bin/sh\ntrap '' TERM\nexec /usr/bin/yes 1234567890 > '${outputPath}'\n`,
    );
    chmodSync(executable, 0o755);

    const startedAt = Date.now();
    try {
      await expect(
        runFeishuCommand([executable], {
          // Keep the command timeout well beyond the 25 ms size polling loop;
          // a loaded full-suite run must still prove the size guard wins.
          timeoutMs: 2_000,
          terminationGraceMs: 50,
          outputPath,
          maxOutputBytes: 1_024,
        }),
      ).rejects.toThrow("output exceeded");
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("bounds the message-resource metadata fetch", async () => {
    const calls: { cmd: string[]; timeoutMs?: number }[] = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (cmd, opts) => {
        calls.push({ cmd, timeoutMs: opts?.timeoutMs });
        return JSON.stringify({ data: { items: [] } });
      },
    });

    expect(await connector.downloadAttachments("om_empty")).toEqual([]);
    expect(calls[0]).toEqual(
      expect.objectContaining({
        cmd: expect.arrayContaining(["/open-apis/im/v1/messages/om_empty"]),
        timeoutMs: 30_000,
      }),
    );
  });

  test("downloads a message resource with bot identity and returns a cleanup handle", async () => {
    const calls: {
      cmd: string[];
      cwd?: string;
      timeoutMs?: number;
      outputPath?: string;
      maxOutputBytes?: number;
    }[] = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      identity: {},
      runCommand: async (cmd, opts) => {
        calls.push({
          cmd,
          cwd: opts?.cwd,
          timeoutMs: opts?.timeoutMs,
          outputPath: opts?.outputPath,
          maxOutputBytes: opts?.maxOutputBytes,
        });
        if (cmd.includes("/open-apis/im/v1/messages/om_file")) {
          return JSON.stringify({
            data: {
              items: [
                {
                  message_id: "om_file",
                  msg_type: "file",
                  body: {
                    content: JSON.stringify({
                      file_key: "file_1",
                      file_name: "notes.txt",
                    }),
                  },
                },
              ],
            },
          });
        }
        await Bun.write(join(opts!.cwd!, "resource.bin"), "project codename is Polaris");
        return JSON.stringify({ ok: true });
      },
    });

    const [download] = await connector.downloadAttachments("om_file");

    expect(download?.attachment).toEqual({
      kind: "file",
      ref: "file_1",
      name: "notes.txt",
    });
    expect(await Bun.file(download!.localPath).text()).toBe("project codename is Polaris");
    expect(calls[1]?.cmd).toEqual(
      expect.arrayContaining([
        "im",
        "+messages-resources-download",
        "--as",
        "bot",
        "--message-id",
        "om_file",
        "--file-key",
        "file_1",
        "--type",
        "file",
        "--output",
        "resource.bin",
      ]),
    );
    expect(calls[1]?.cwd).toBe(dirname(download!.localPath));
    expect(calls[1]?.cwd).not.toBe(process.cwd());
    expect(calls[1]).toEqual(
      expect.objectContaining({
        timeoutMs: 30_000,
        outputPath: download!.localPath,
        maxOutputBytes: 20 * 1024 * 1024,
      }),
    );

    const parent = dirname(download!.localPath);
    download!.cleanup();
    expect(existsSync(parent)).toBe(false);
  });

  test("removes an oversized attachment instead of returning it", async () => {
    let resourceDirectory: string | undefined;
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      identity: {},
      maxAttachmentBytes: 10,
      runCommand: async (cmd, opts) => {
        if (cmd.includes("/open-apis/im/v1/messages/om_large")) {
          return JSON.stringify({
            data: {
              items: [
                {
                  message_id: "om_large",
                  msg_type: "file",
                  body: {
                    content: JSON.stringify({
                      file_key: "file_large",
                      file_name: "large.txt",
                    }),
                  },
                },
              ],
            },
          });
        }
        resourceDirectory = opts!.cwd!;
        await Bun.write(join(resourceDirectory, "resource.bin"), "12345678901");
        return JSON.stringify({ ok: true });
      },
    });

    expect(await connector.downloadAttachments("om_large")).toEqual([]);
    expect(resourceDirectory).toBeDefined();
    expect(existsSync(resourceDirectory!)).toBe(false);
  });

  test("creates a CardKit entity, replies with it, and updates the entity", async () => {
    const commands: Array<{ cmd: string[]; stdin?: string }> = [];
    const responses = [
      JSON.stringify({ ok: true, data: { card_id: "7355372766134157313" } }),
      JSON.stringify({ ok: true, data: { message_id: "om_live" } }),
      JSON.stringify({ ok: true }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (cmd, opts) => {
        commands.push({ cmd, stdin: opts?.stdin });
        return responses.shift()!;
      },
    });
    const snapshot = {
      runId: "chat_run_live", seq: 1, state: "running" as const, steps: [], commentary: [], toolCallCount: 0, startedAt: 100,
      canCancel: true, canRetry: false,
    };
    const handle = await connector.createLiveReply!({
      chatId: "oc_1", replyToMessageId: "om_source", markdown: "", inThread: true,
      idempotencyKey: "chat_run_live",
    }, snapshot);
    expect(handle).toEqual({
      messageId: "om_live", cardId: "7355372766134157313", revision: 1,
    });
    expect(commands[0]!.cmd).toEqual(expect.arrayContaining([
      "api", "POST", "/open-apis/cardkit/v1/cards", "--as", "bot", "--json",
    ]));
    expect(commands[0]!.cmd.slice(commands[0]!.cmd.indexOf("--data"), commands[0]!.cmd.indexOf("--data") + 2)).toEqual(["--data", "-"]);
    const createData = JSON.parse(commands[0]!.stdin!);
    expect(createData.type).toBe("card_json");
    expect(JSON.parse(createData.data).config.streaming_mode).toBeTrue();

    expect(commands[1]!.cmd).toEqual(expect.arrayContaining([
      "+messages-reply", "--as", "bot", "--msg-type", "interactive", "--json",
      "--reply-in-thread",
    ]));
    expect(JSON.parse(commands[1]!.cmd![commands[1]!.cmd!.indexOf("--content") + 1]!)).toEqual({
      type: "card", data: { card_id: "7355372766134157313" },
    });

    const updated = await connector.updateLiveReply!(handle, {
      ...snapshot, seq: 2, state: "succeeded", answerPreview: "done",
    });
    expect(updated).toEqual({
      messageId: "om_live", cardId: "7355372766134157313", revision: 2,
    });
    expect(commands[2]!.cmd).toEqual(expect.arrayContaining([
      "api", "PUT", "/open-apis/cardkit/v1/cards/7355372766134157313", "--as", "bot", "--json",
    ]));
    expect(commands[2]!.cmd.slice(commands[2]!.cmd.indexOf("--data"), commands[2]!.cmd.indexOf("--data") + 2)).toEqual(["--data", "-"]);
    const updateData = JSON.parse(commands[2]!.stdin!);
    expect(updateData.sequence).toBe(2);
    expect(JSON.parse(updateData.card.data).config.streaming_mode).toBeFalse();
  });
  test("ignores stale live reply revisions", async () => {
    const commands: string[][] = [];
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async cmd => {
      commands.push(cmd); return JSON.stringify({ ok: true });
    } });
    const handle = await connector.updateLiveReply!({ messageId: "om_live", revision: 5 }, {
      runId: "chat_run_live", seq: 4, state: "running", steps: [], commentary: [], toolCallCount: 0, startedAt: 100,
      canCancel: true, canRetry: false,
    });
    expect(handle).toEqual({ messageId: "om_live", revision: 5 });
    expect(commands).toEqual([]);
  });
  test("reply builds the correct lark-cli command", async () => {
    const spawner = new FakeSpawner();
    const commands: string[][] = [];
    const inputs: (string | undefined)[] = [];
    connector = new FeishuConnector({
      spawner,
      runCommand: async (cmd, opts) => {
        commands.push(cmd);
        inputs.push(opts?.stdin);
        return '{"data":{"message_id":"om_reply"}}';
      },
    });
    const receipt = await connector.reply({
      chatId: "oc_1",
      replyToMessageId: "om_1",
      markdown: "hello",
      inThread: true,
    });
    const cmd = commands[0]!;
    expect(cmd).toContain("+messages-reply");
    expect(cmd).toContain("--message-id");
    expect(cmd).toContain("om_1");
    expect(cmd).toContain("--markdown");
    expect(cmd).not.toContain("hello");
    expect(inputs).toEqual(["hello"]);
    expect(receipt).toEqual({ messageId: "om_reply" });
    expect(cmd).toContain("--reply-in-thread");
    expect(cmd).toContain("--as");
    expect(cmd).toContain("bot");
  });

  test("reply and notice send local file paths as text while preserving web evidence links", async () => {
    const commands: { cmd: string[]; stdin?: string }[] = [];
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async (cmd, opts) => { commands.push({ cmd, stdin: opts?.stdin }); return "{}"; } });
    const markdown = "[交接文件](D:/Client/homeagent-chat-raw.json)\n[原始消息](https://example.com/message)";
    await connector.reply({ chatId: "oc_one", replyToMessageId: "om_one", markdown });
    await connector.notice("oc_one", markdown);
    for (const { cmd, stdin } of commands) {
      const sent = stdin ?? cmd[cmd.indexOf("--markdown") + 1]!;
      expect(sent).toContain("本机文件：` D:/Client/homeagent-chat-raw.json `");
      expect(sent).not.toContain("](D:");
      expect(sent).toContain("[原始消息](https://example.com/message)");
    }
  });

  test("reply retries one logical delivery with a bounded opaque idempotency key", async () => {
    const commands: string[][] = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      replyRetryDelayMs: 0,
      runCommand: async (cmd) => {
        commands.push(cmd);
        throw new Error("temporary Feishu delivery failure");
      },
    });

    await expect(connector.reply({
      chatId: "oc_1",
      replyToMessageId: "om_retry",
      markdown: "hello",
      idempotencyKey: "chat_run_11111111-1111-4111-8111-111111111111",
    })).rejects.toThrow("temporary Feishu delivery failure");

    expect(commands).toHaveLength(2);
    const idempotencyKeys = commands.map((cmd) => {
      const keyIndex = cmd.indexOf("--idempotency-key");
      return keyIndex < 0 ? undefined : cmd[keyIndex + 1];
    });
    expect(idempotencyKeys[0]).toBeDefined();
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
    expect(idempotencyKeys[0]).toMatch(/^ha-reply-[0-9a-f]{32}$/u);
    expect(idempotencyKeys[0]).not.toContain("chat_run_");
    expect(idempotencyKeys[0]).not.toContain("hello");
  });

  test("reply gives different logical deliveries different idempotency keys", async () => {
    const commands: string[][] = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (cmd) => {
        commands.push(cmd);
        return "{}";
      },
    });

    await connector.reply({
      chatId: "oc_1",
      replyToMessageId: "om_retry",
      markdown: "first attempt",
      idempotencyKey: "chat_run_11111111-1111-4111-8111-111111111111",
    });
    await connector.reply({
      chatId: "oc_1",
      replyToMessageId: "om_retry",
      markdown: "retry result",
      idempotencyKey: "chat_run_22222222-2222-4222-8222-222222222222",
    });

    const idempotencyKeys = commands.map((cmd) => {
      const keyIndex = cmd.indexOf("--idempotency-key");
      return keyIndex < 0 ? undefined : cmd[keyIndex + 1];
    });
    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[0]).not.toBe(idempotencyKeys[1]);
  });

  test("reply rejects an unbounded idempotency identity before invoking lark-cli", async () => {
    const commands: string[][] = [];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (cmd) => {
        commands.push(cmd);
        return "{}";
      },
    });

    await expect(connector.reply({
      chatId: "oc_1",
      replyToMessageId: "om_1",
      markdown: "must not be sent",
      idempotencyKey: "x".repeat(513),
    })).rejects.toThrow(/idempotency.*limit/i);
    expect(commands).toEqual([]);
  });

  test("notice returns its message receipt and sends the body through stdin", async () => {
    const spawner = new FakeSpawner();
    const commands: string[][] = [];
    connector = new FeishuConnector({
      spawner,
      runCommand: async (cmd, options) => {
        commands.push(cmd);
        expect(options?.stdin).toBe("欢迎语");
        return JSON.stringify({ data: { message_id: "om_lesson" } });
      },
    });
    expect(await connector.notice("oc_group", "欢迎语", {
      idempotencyKey: "ha-appr-run_approval",
    })).toEqual({ messageId: "om_lesson" });
    const cmd = commands[0]!;
    expect(cmd).toContain("+messages-send");
    expect(cmd).toContain("--chat-id");
    expect(cmd).toContain("oc_group");
    expect(cmd).toContain("--json");
    expect(cmd).not.toContain("欢迎语");
    expect(cmd).toContain("--idempotency-key");
    expect(cmd).toContain("ha-appr-run_approval");
  });

  test("successful notice without a usable message id does not send twice", async () => {
    let attempts = 0;
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async () => {
      attempts++;
      return "Message sent";
    } });
    expect(await connector.notice("oc_group", "课程")).toBeUndefined();
    expect(attempts).toBe(1);
  });

  test("notice propagates delivery failures so durable callers can retry", async () => {
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => { throw new Error("authentication expired"); },
    });

    await expect(connector.notice("oc_group", "提醒")).rejects.toThrow("authentication expired");
  });

  test("adds and removes a native message reaction", async () => {
    const spawner = new FakeSpawner();
    const commands: string[][] = [];
    connector = new FeishuConnector({
      spawner,
      runCommand: async (cmd) => {
        commands.push(cmd);
        return cmd.includes("create")
          ? JSON.stringify({ ok: true, data: { reaction_id: "reaction_1" } })
          : JSON.stringify({ ok: true });
      },
    });

    const reactionId = await connector.addReaction("om_1", "THINKING");
    expect(reactionId).toBe("reaction_1");
    expect(commands[0]).toContain("reactions");
    expect(commands[0]).toContain("create");
    expect(commands[0]).toContain("om_1");
    expect(commands[0]!.join(" ")).toContain("THINKING");

    await connector.removeReaction("om_1", reactionId!);
    expect(commands[1]).toContain("reactions");
    expect(commands[1]).toContain("delete");
    expect(commands[1]).toContain("reaction_1");
  });

  test("resolves the original message from a quoted reply", async () => {
    const commands: string[][] = [];
    const responses = [
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_command", parent_id: "om_source" }] },
      }),
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: "om_source",
              sender: { id: "ou_owner" },
            },
          ],
        },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (cmd) => {
        commands.push(cmd);
        return responses.shift()!;
      },
    });

    expect(await connector.resolveReplyTarget("om_command")).toEqual({
      messageId: "om_source",
      senderId: "ou_owner",
    });
    expect(commands[0]!.slice(1, 4)).toEqual([
      "api",
      "GET",
      "/open-apis/im/v1/messages/om_command",
    ]);
  });

  test("includes readable source content when resolving a reply target", async () => {
    const responses = [
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_reply", parent_id: "om_source" }] },
      }),
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: "om_source",
              sender: { id: "ou_owner" },
              msg_type: "text",
              body: { content: JSON.stringify({ text: "晚餐有三菜一汤，是特意准备的。" }) },
            },
          ],
        },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => responses.shift()!,
    });

    expect(await connector.resolveReplyTarget("om_reply")).toEqual({
      messageId: "om_source",
      senderId: "ou_owner",
      text: "晚餐有三菜一汤，是特意准备的。",
      messageType: "text",
    });
  });

  test("renders rich-text reply context without exposing raw Feishu JSON", async () => {
    const responses = [
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_reply", root_id: "om_post" }] },
      }),
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: "om_post",
              msg_type: "post",
              body: {
                content: JSON.stringify({
                  zh_CN: {
                    title: "今晚的晚餐",
                    content: [[
                      { tag: "text", text: "做了三菜一汤" },
                      { tag: "img", image_key: "img_1" },
                    ]],
                  },
                }),
              },
            },
          ],
        },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => responses.shift()!,
    });

    expect((await connector.resolveReplyTarget("om_reply"))?.text).toBe(
      "今晚的晚餐\n做了三菜一汤\n【图片】",
    );
  });

  test("bounds fetched reply context before it reaches the answering model", async () => {
    const responses = [
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_reply", parent_id: "om_large" }] },
      }),
      JSON.stringify({
        ok: true,
        data: {
          items: [{
            message_id: "om_large",
            msg_type: "text",
            body: { content: JSON.stringify({ text: "A".repeat(25_000) }) },
          }],
        },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => responses.shift()!,
    });

    const text = (await connector.resolveReplyTarget("om_reply"))?.text ?? "";
    expect(text.length).toBeLessThan(20_100);
    expect(text).toEndWith("【上下文已截断】");
  });

  test.each(["zh_CN", "zh_cn"])("a quoted report retains Markdown post blocks rather than only its title: %s", async locale => {
    const body = "## 本周进展\n\n完成 49 个事项，共 63 条记录。\n\n## 待验收\n\n保留线上交付、本地修改和待验收范围。";
    const responses = [
      { items: [{ message_id: "om_reply", parent_id: "om_report" }] },
      { items: [{ message_id: "om_report", msg_type: "post", body: { content: JSON.stringify({
        [locale]: { title: "10 月 26 日—11 月 1 日工作周报", content: [[{ tag: "md", text: body }]] },
      }) } }] },
    ];
    connector = new FeishuConnector({ spawner: new FakeSpawner(),
      runCommand: async () => JSON.stringify({ ok: true, data: responses.shift()! }) });
    expect((await connector.resolveReplyTarget("om_reply"))?.text).toBe(`10 月 26 日—11 月 1 日工作周报\n${body}`);
  });

  test("keeps a standalone post link as source identity and preserves historical rich-text rendering", async () => {
    const url = "https://example.test/reports/current";
    const link = { tag: "a", text: "查看全文", href: url };
    let title = "工作周报";
    let content: Record<string, string>[][] = [[link]];
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async cmd => JSON.stringify({ data: {
      items: [cmd.some(part => part.endsWith("/om_reply")) ? { parent_id: "om_post" }
        : { msg_type: "post", body: { content: JSON.stringify({ zh_cn: { title, content } }) } }],
    } }) });
    const read = () => connector.resolveReplyTarget("om_reply", { fullText: true });
    expect(await read()).toMatchObject({ text: "工作周报\n查看全文", sourceCard: { title: "工作周报", url } });
    title = "";
    expect(await read()).toMatchObject({ text: "查看全文", sourceCard: { title: "查看全文", url } });
    title = "工作周报";
    content = [[{ tag: "text", text: "验收已通过。" }], [link]];
    const report = await read();
    expect(report?.text).toBe("工作周报\n验收已通过。\n查看全文");
    expect(report?.sourceCard).toBeUndefined();
    content = [[link], [{ ...link, href: "https://example.test/previous" }]];
    expect((await read())?.sourceCard).toBeUndefined();
    content = [[link], [{ tag: "media", file_key: "video_clip" }]];
    expect((await read())?.sourceCard).toBeUndefined();
  });

  test("explicit preservation reads past the reply preview limit and retains the source timestamp", async () => {
    const body = "周报正文".repeat(6_000) + "\n末尾待验收事项";
    const source = { message_id: "om_report", msg_type: "text", create_time: "1793577600000",
      body: { content: JSON.stringify({ text: body }) } };
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async cmd => JSON.stringify({ ok: true, data: {
      items: [cmd.some(part => part.endsWith("/om_reply")) ? { parent_id: "om_report" } : source],
    } }) });
    const preview = await connector.resolveReplyTarget("om_reply");
    expect(preview?.textTruncated).toBe(true);
    const full = await connector.resolveReplyTarget("om_reply", { fullText: true });
    expect(full?.text).toBe(body);
    expect(full?.textTruncated).toBeUndefined();
    expect(full?.createdAt).toBe(1793577600000);
  });

  test.each([0, 1])("full reply preservation reports its material boundary accurately: excess=%s", async excess => {
    const text = "x".repeat(MAX_MATERIAL_BYTES + excess);
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async cmd => JSON.stringify({ ok: true, data: {
      items: [cmd.some(part => part.endsWith("/om_reply")) ? { parent_id: "om_report" }
        : { message_id: "om_report", msg_type: "text", body: { content: JSON.stringify({ text }) } }],
    } }) });
    const target = await connector.resolveReplyTarget("om_reply", { fullText: true });
    expect(target?.textTruncated === true).toBe(excess > 0);
    expect(target?.text?.length).toBe(MAX_MATERIAL_BYTES + (excess ? "\n【上下文已截断】".length : 0));
  });

  test("full reply preservation discloses a rich-text traversal limit instead of claiming a complete body", async () => {
    connector = new FeishuConnector({ spawner: new FakeSpawner(), runCommand: async cmd => JSON.stringify({ ok: true, data: {
      items: [cmd.some(part => part.endsWith("/om_reply")) ? { parent_id: "om_report" }
        : { msg_type: "post", body: { content: JSON.stringify({ title: "工作周报", content: [
          ...Array.from({ length: 1002 }, () => [{ tag: "text", text: "事项" }]), [{ tag: "text", text: "不能遗漏的尾部" }],
        ] }) } }],
    } }) });
    expect((await connector.resolveReplyTarget("om_reply", { fullText: true }))?.textTruncated).toBe(true);
  });

  test("falls back to root_id when a reply has no parent_id", async () => {
    const responses = [
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_command", root_id: "om_source" }] },
      }),
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_source", sender: { id: "ou_owner" } }] },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => responses.shift()!,
    });

    expect(await connector.resolveReplyTarget("om_command")).toEqual({
      messageId: "om_source",
      senderId: "ou_owner",
    });
  });

  test("resolves the thread root when the command is a topic reply", async () => {
    const responses = [
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: "om_command",
              root_id: "om_source",
              thread_id: "omt_1",
              thread_message_position: "1",
            },
          ],
        },
      }),
      JSON.stringify({
        ok: true,
        data: { items: [{ message_id: "om_source", sender: { id: "ou_owner" } }] },
      }),
    ];
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => responses.shift()!,
    });

    expect(await connector.resolveReplyTarget("om_command")).toEqual({
      messageId: "om_source",
      senderId: "ou_owner",
    });
  });

  test("recognizes the group owner and managers as administrators", async () => {
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () =>
        JSON.stringify({
          ok: true,
          data: {
            name: "Product",
            owner_id: "ou_owner",
            user_manager_id_list: ["ou_manager"],
          },
        }),
    });

    expect(await connector.getBotChat("oc_1")).toEqual({
      chatId: "oc_1",
      name: "Product",
    });
    expect(await connector.checkChatAdministrator("oc_1", "ou_owner"))
      .toBe(true);
    expect(await connector.isChatAdministrator("oc_1", "ou_owner")).toBe(true);
    expect(await connector.isChatAdministrator("oc_1", "ou_manager")).toBe(true);
    expect(await connector.isChatAdministrator("oc_1", "ou_member")).toBe(false);
  });

  test("strict administrator lookup propagates transport failure", async () => {
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => {
        throw new Error("chat lookup unavailable");
      },
    });

    await expect(
      connector.checkChatAdministrator("oc_1", "ou_owner"),
    ).rejects.toThrow("chat lookup unavailable");
    expect(await connector.isChatAdministrator("oc_1", "ou_owner"))
      .toBe(false);
  });

  test("fetchDoc parses markdown from CLI json", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => JSON.stringify({ markdown: "# Doc\n正文内容" }),
    });
    const md = await connector.fetchDoc("https://x.feishu.cn/docx/abc");
    expect(md).toContain("正文内容");
  });

  test("fetchDoc reads the current docs +fetch document envelope", async () => {
    const calls: string[][] = [];
    const markdown = "# PST OB 问题记录\n\n" + "问题与复现步骤。\n".repeat(8_000);
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async (command) => {
        calls.push(command);
        return JSON.stringify({
          ok: true,
          identity: "user",
          data: {
            document: {
              document_id: "doc_test",
              revision_id: 12,
              content: markdown,
              reference_map: { comments: { c1: { data: "评论正文" } } },
            },
          },
        });
      },
    });

    const body = await connector.fetchDoc("https://example.larkoffice.com/docx/doc_test");
    expect(body?.length).toBe(markdown.length);
    expect(body).toBe(markdown);
    expect(calls).toEqual([[
      "lark-cli", "docs", "+fetch", "--doc",
      "https://example.larkoffice.com/docx/doc_test",
      "--doc-format", "markdown", "--as", "user", "--json",
    ]]);
  });

  test.each([
    { content: "旧版正文" },
    { data: { content: "旧版正文" } },
    { data: { markdown: "旧版正文" } },
  ])("fetchDoc preserves legacy content envelopes: %j", async (response) => {
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => JSON.stringify(response),
    });
    expect(await connector.fetchDoc("doc_test")).toBe("旧版正文");
  });

  test.each([
    null,
    {},
    { content: { text: "不是正文字符串" } },
    { data: { content: 123 } },
    { data: { document: { content: "   ", reference_map: { content: "不是正文" } } } },
  ])("fetchDoc returns null without a text body: %j", async (response) => {
    connector = new FeishuConnector({
      spawner: new FakeSpawner(),
      runCommand: async () => JSON.stringify(response),
    });
    expect(await connector.fetchDoc("doc_test")).toBeNull();
  });

  test("fetchDoc returns null on command failure", async () => {
    const spawner = new FakeSpawner();
    connector = new FeishuConnector({
      spawner,
      runCommand: async () => {
        throw new Error("boom");
      },
    });
    expect(await connector.fetchDoc("bad")).toBeNull();
  });
});
