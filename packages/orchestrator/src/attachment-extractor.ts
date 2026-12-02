import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { DownloadedAttachment } from "@homeagent/connectors";
import { extractMaterialText, isExtractableMaterial, MAX_MATERIAL_BYTES, MAX_MATERIAL_EXPANDED_BYTES } from "@homeagent/shared";
import { extractPdfTextLayer } from "./pdf-text.ts";
const NATIVE_TIMEOUT_MS = 60_000;

export interface NativeResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CancellableDeadline {
  elapsed: Promise<void>;
  cancel: () => void;
}

export type DeadlineFactory = (timeoutMs: number) => CancellableDeadline;

export type NativeExtractor = (
  mode: "image" | "pdf",
  path: string,
) => Promise<NativeResult>;

export type NativeProcessRunner = (
  command: string[],
  timeoutMs: number,
) => Promise<NativeResult>;

export interface NativeExtractorRuntime {
  platform?: typeof process.platform;
  execPath?: string;
  attachmentHelper?: string;
  runProcess?: NativeProcessRunner;
}

export async function extractAttachmentText(
  input: DownloadedAttachment,
  runNative: NativeExtractor = defaultNativeExtractor,
): Promise<string | null> {
  try {
    const extension = extname(input.attachment.name ?? "").toLowerCase();
    if (input.attachment.kind === "file" && isExtractableMaterial(input.attachment.name ?? "")) {
      const bytes = readFileSync(input.localPath);
      return extractMaterialText(input.attachment.name!, bytes);
    }

    const mode = input.attachment.kind === "image"
      ? "image"
      : input.attachment.kind === "pdf"
        ? "pdf"
        : undefined;
    if (!mode) return null;

    const result = await runNative(mode, input.localPath);
    if (result.code === 0) {
      const text = result.stdout.trim();
      if (Buffer.byteLength(text) > MAX_MATERIAL_EXPANDED_BYTES) return null;
      return text || null;
    }
    if (mode === "pdf" && result.code === null) {
      const bytes = readFileSync(input.localPath);
      const extracted = extractPdfTextLayer(bytes);
      if (!extracted || Buffer.byteLength(extracted) > MAX_MATERIAL_EXPANDED_BYTES) return null;
      return extracted;
    }
    return null;
  } catch {
    return null;
  }
}

/** Web uploads use the identical parser/native adapter without crossing package dependencies. */
export async function extractUploadedMaterialText(
  name: string,
  bytes: Uint8Array,
  runNative: NativeExtractor = defaultNativeExtractor,
): Promise<string | null> {
  if (bytes.byteLength > MAX_MATERIAL_BYTES) throw new Error("单个文件不能超过 20 MiB");
  if (isExtractableMaterial(name)) return extractMaterialText(name, bytes);
  const extension = extname(name).toLowerCase();
  const kind = extension === ".pdf" ? "pdf" : /\.(?:png|jpe?g|webp|gif|tiff?|bmp)$/u.test(extension) ? "image" : undefined;
  if (!kind) return null;
  const directory = mkdtempSync(join(tmpdir(), "homeagent-material-"));
  try {
    const localPath = join(directory, `source${extension}`);
    writeFileSync(localPath, bytes, { mode: 0o600 });
    return await extractAttachmentText({ attachment: { kind, name, ref: "upload" }, localPath, sizeBytes: bytes.byteLength, cleanup() {} }, runNative);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function createNativeExtractor(runtime: NativeExtractorRuntime = {}): NativeExtractor {
  const platform = runtime.platform ?? process.platform;
  const execPath = runtime.execPath ?? process.execPath;
  const runProcess = runtime.runProcess ?? runBoundedProcess;
  let swiftCompilation: Promise<NativeResult> | undefined;

  return async (mode, path) => {
    if (platform === "win32" && mode === "image") {
      const powershell = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      return runProcess([
        powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", join(import.meta.dir, "attachment-extract-windows.ps1"), resolve(path),
      ], NATIVE_TIMEOUT_MS);
    }
    if (platform !== "darwin") {
      return { code: null, stdout: "", stderr: "native extraction is unavailable for this platform and format" };
    }

    const bundledHelper = resolveBundledHelper(execPath, runtime.attachmentHelper);
    if (bundledHelper) {
      return await runProcess([bundledHelper, mode, path], NATIVE_TIMEOUT_MS);
    }

    const script = join(import.meta.dir, "attachment-extract.swift");
    const scriptHash = createHash("sha256").update(readFileSync(script)).digest("hex").slice(0, 16);
    const directory = join(tmpdir(), `homeagent-native-extract-${scriptHash}`);
    const binary = join(directory, "attachment-extract");
    const startedAt = Date.now();
    if (!isCachedSwiftBinary(directory, binary)) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const compilation = await (swiftCompilation ??= runProcess(
        [
          "/usr/bin/xcrun",
          "swiftc",
          script,
          "-module-cache-path",
          join(directory, "module-cache"),
          "-o",
          binary,
        ],
        NATIVE_TIMEOUT_MS,
      ).finally(() => { swiftCompilation = undefined; }));
      if (compilation.code !== 0) return compilation;
    }
    const remainingMs = NATIVE_TIMEOUT_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      return { code: null, stdout: "", stderr: "native extraction timed out" };
    }
    return await runProcess([binary, mode, path], remainingMs);
  };
}

const defaultNativeExtractor = createNativeExtractor();
function isCachedSwiftBinary(directory: string, binary: string): boolean {
  try {
    const dirStat = lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
    const binStat = lstatSync(binary);
    return binStat.isFile() && !binStat.isSymbolicLink();
  } catch {
    return false;
  }
}


function resolveBundledHelper(execPath: string, configuredHelper?: string): string | undefined {
  const markers = [".app/Contents/MacOS/", ".app/Contents/Resources/bin/"];
  const match = markers
    .map((marker) => ({ marker, at: execPath.indexOf(marker) }))
    .find((candidate) => candidate.at >= 0);
  if (!match) return undefined;

  const appRoot = execPath.slice(0, match.at + 4);
  const resourcesBin = resolve(appRoot, "Contents", "Resources", "bin");
  const helper = resolve(configuredHelper ?? join(resourcesBin, "attachment-extract"));
  const withinResources = relative(resourcesBin, helper);
  if (
    withinResources === ".." ||
    withinResources.startsWith(`..${sep}`) ||
    isAbsolute(withinResources)
  ) {
    throw new Error("attachment helper is outside the application Resources/bin directory");
  }
  return helper;
}

export async function runBoundedProcess(
  command: string[],
  timeoutMs: number,
  terminationGraceMs = 250,
  deadlineFactory: DeadlineFactory = createDeadline,
): Promise<NativeResult> {
  const proc = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const stdout = collectProcessStream(proc.stdout);
  const stderr = collectProcessStream(proc.stderr);
  const completion = Promise.all([stdout.result, stderr.result, proc.exited]);
  const deadline = deadlineFactory(Math.max(1, timeoutMs));
  const outcome = await (async () => {
    try {
      return await Promise.race([
        completion.then((value) => ({ kind: "completed" as const, value })),
        deadline.elapsed.then(() => ({ kind: "timeout" as const })),
      ]);
    } finally {
      deadline.cancel();
    }
  })();

  if (outcome.kind === "completed") {
    const [stdoutText, stderrText, code] = outcome.value;
    return { code, stdout: stdoutText, stderr: stderrText };
  }

  const graceMs = Math.max(1, terminationGraceMs);
  try {
    proc.kill("SIGTERM");
  } catch {
    // The process may have exited at the timeout boundary.
  }
  if (!(await settlesWithin(proc.exited, graceMs))) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // The process may have exited during the grace-period boundary.
    }
    await settlesWithin(proc.exited, graceMs);
  }
  stdout.cancel();
  stderr.cancel();
  const stdoutText = stdout.snapshot();
  const stderrText = stderr.snapshot();
  return {
    code: null,
    stdout: stdoutText,
    stderr: `${stderrText}${stderrText ? "\n" : ""}native extraction timed out`,
  };
}

function collectProcessStream(stream: ReadableStream<Uint8Array>): {
  result: Promise<string>;
  snapshot: () => string;
  cancel: () => void;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let cancelled = false;
  let text = "";
  const result = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } catch (err) {
      if (cancelled) return text;
      throw err;
    }
  })();
  return {
    result,
    snapshot: () => text,
    cancel: () => {
      cancelled = true;
      void reader.cancel().catch(() => {
        // A concurrently exiting process may already have closed the stream.
      });
    },
  };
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

function createDeadline(timeoutMs: number): CancellableDeadline {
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
