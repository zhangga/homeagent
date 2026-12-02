import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Thin process abstraction so the feishu connector's daemon logic (ready-marker
 * gating, NDJSON line framing, restart-on-crash) can be unit-tested against a
 * fake process without spawning lark-cli (plan R4). The real implementation
 * wraps Bun.spawn.
 */

export interface ProcHandle {
  /** async iterator over stdout, chunk by chunk (Uint8Array) */
  stdout: AsyncIterable<Uint8Array>;
  /** async iterator over stderr, chunk by chunk (Uint8Array) */
  stderr: AsyncIterable<Uint8Array>;
  /** resolves with the exit code when the process ends */
  exited: Promise<number>;
  /** graceful stop (SIGTERM); never SIGKILL (plan R4) */
  kill(): void;
}

export interface ProcSpawner {
  spawn(cmd: string[]): ProcHandle;
}

/**
 * On Windows, npm exposes lark-cli through a .cmd shim. Running via cmd.exe
 * drops flags after multiline arguments and prevents proc.kill() from reaching
 * the underlying lark-cli.exe process. Bypass the batch wrapper whenever the
 * native executable is present.
 */
export function resolveWindowsCommandShim(
  cmd: string[],
  env?: Record<string, string | undefined>,
  cwd?: string,
): string[] {
  if (process.platform !== "win32" || cmd.length === 0) return cmd;
  const executable = cmd[0]!;
  const resolved = /[\\/]/.test(executable)
    ? executable
    : Bun.which(executable, {
        PATH: env?.PATH ?? env?.Path ?? process.env.PATH,
        cwd: cwd ?? process.cwd(),
      });
  if (!resolved) return cmd;

  if (basename(resolved).toLowerCase() === "lark-cli.cmd") {
    const nativeLarkCli = join(
      dirname(resolved),
      "node_modules",
      "@larksuite",
      "cli",
      "bin",
      "lark-cli.exe",
    );
    if (existsSync(nativeLarkCli)) {
      return [nativeLarkCli, ...cmd.slice(1)];
    }
  }

  return [resolved, ...cmd.slice(1)];
}

/** Production spawner backed by Bun.spawn. */
export const bunSpawner: ProcSpawner = {
  spawn(cmd: string[]): ProcHandle {
    // Keep the writable pipe open for the process lifetime. `stdin: "ignore"`
    // maps to EOF, which makes unbounded `event consume` exit immediately.
    const spawnCommand = resolveWindowsCommandShim(cmd);
    const proc = Bun.spawn(spawnCommand, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout as unknown as AsyncIterable<Uint8Array>,
      stderr: proc.stderr as unknown as AsyncIterable<Uint8Array>,
      exited: proc.exited,
      // Always graceful: Bun's kill() defaults to SIGTERM. We deliberately never
      // forward SIGKILL (plan R4: kill -9 leaks server-side subscriptions).
      kill: () => proc.kill(),
    };
  },
};

/** Split a byte stream into complete text lines (UTF-8), yielding as they arrive. */
export async function* lines(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      yield line;
    }
  }
  if (buffer.length > 0) yield buffer;
}
