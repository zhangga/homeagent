import { publicModelId } from "@homeagent/shared";

/** Stable provider ids. "gateway" is the built-in network provider (elsewhere). */
export type ProviderId = "gateway" | "claude" | "codex" | "agy" | "trae-cli";

export type UsageCostBasis = "reported" | "estimated" | "unavailable";
export type UsageSource = "claude-json" | "codex-jsonl" | "agy-jsonl" | "trae-text" | "gateway" | "legacy-text";

/** Provider usage counters preserve provenance and leave unavailable values absent. */
export interface CompletionUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costBasis: UsageCostBasis;
  source: UsageSource;
}

/** Structured result returned by a local CLI adapter. */
export interface ProviderRunResult {
  text: string;
  model?: string;
  usage: CompletionUsage;
  /** Provider-owned conversation id returned for an explicitly stateful Chat turn. */
  nativeSessionId?: string;
}

export type NativeSessionRequest =
  | { mode: "start" }
  | { mode: "fork"; id: string };

export class ProviderRunError extends Error {
  constructor(
    readonly provider: ProviderId,
    message: string,
    readonly usage: CompletionUsage,
  ) {
    super(message);
    this.name = "ProviderRunError";
  }
}

export const CODEX_NATIVE_SESSION_PREFLIGHT_ERROR =
  "provider codex native session isolation is unavailable";

export function sanitizedProviderDiagnostic(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const detail = value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu,
      "[redacted-id]",
    )
    .replace(/\s+/gu, " ")
    .trim();
  return detail ? detail.slice(0, 300) : undefined;
}

/** Prefer stderr for CLI failures, but many agent CLIs print errors to stdout. */
export function providerFailureDetail(stdout: string, stderr: string): string {
  return sanitizedProviderDiagnostic(stderr)
    ?? sanitizedProviderDiagnostic(stdout)
    ?? "no output";
}

export function structuredFailureDetail(value: unknown): string | undefined {
  return sanitizedProviderDiagnostic(value);
}

export function unavailableResult(text: string, source: UsageSource): ProviderRunResult {
  return {
    text: text.trim(),
    usage: { costBasis: "unavailable", source },
  };
}

export function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const NATIVE_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function nativeSessionId(value: unknown): string | undefined {
  return typeof value === "string" && NATIVE_SESSION_ID_RE.test(value)
    ? value.toLowerCase()
    : undefined;
}

export function validateNativeSessionRequest(
  provider: ProviderId,
  request: NativeSessionRequest | undefined,
): void {
  if (!request) return;
  if (provider !== "codex") {
    throw new Error(`provider ${provider} does not support isolated native sessions`);
  }
  if (request.mode === "start") return;
  if (request.mode === "fork") {
    if (!nativeSessionId(request.id)) {
      throw new Error("provider native session id is invalid");
    }
    return;
  }
  throw new Error("provider native session request is invalid");
}

export function validateNativeSessionResult(
  request: NativeSessionRequest | undefined,
  result: ProviderRunResult,
): ProviderRunResult {
  if (!request) {
    const ordinaryResult = { ...result };
    delete ordinaryResult.nativeSessionId;
    return ordinaryResult;
  }
  if (request.mode === "start") {
    if (!result.nativeSessionId) {
      throw new Error("provider did not return a valid native session id");
    }
    return result;
  }
  if (!result.nativeSessionId) {
    throw new Error("provider did not return a valid forked native session id");
  }
  if (result.nativeSessionId === nativeSessionId(request.id)) {
    throw new Error("provider did not fork the native session");
  }
  return result;
}

export function parseClaudeResult(stdout: string): ProviderRunResult | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim());
  } catch {
    // stream-json ends with the same result envelope as the one-shot JSON mode.
    for (const line of stdout.trim().split(/\r?\n/u).reverse()) {
      try {
        const candidate: unknown = JSON.parse(line);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)
          && "type" in candidate && candidate.type === "result") {
          raw = candidate;
          break;
        }
      } catch { /* Ignore non-result diagnostics. */ }
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result = raw as Record<string, unknown>;
  if (result.type !== "result") return undefined;
  const rawUsage = result.usage && typeof result.usage === "object" && !Array.isArray(result.usage)
    ? result.usage as Record<string, unknown>
    : {};
  const usage: CompletionUsage = {
    inputTokens: nonNegativeNumber(rawUsage.input_tokens),
    cachedInputTokens: nonNegativeNumber(rawUsage.cache_read_input_tokens),
    cacheCreationInputTokens: nonNegativeNumber(rawUsage.cache_creation_input_tokens),
    outputTokens: nonNegativeNumber(rawUsage.output_tokens),
    costUsd: nonNegativeNumber(result.total_cost_usd),
    costBasis: nonNegativeNumber(result.total_cost_usd) === undefined
      ? "unavailable"
      : "reported",
    source: "claude-json",
  };
  for (const key of Object.keys(usage) as (keyof CompletionUsage)[]) {
    if (usage[key] === undefined) delete usage[key];
  }
  if (
    result.is_error === true
    || (typeof result.subtype === "string" && result.subtype.startsWith("error"))
  ) {
    const subtype = typeof result.subtype === "string" ? result.subtype : "error";
    const detail = structuredFailureDetail(result.result);
    throw new ProviderRunError(
      "claude",
      `provider claude returned ${subtype}${detail ? `: ${detail}` : ""}`,
      usage,
    );
  }
  if (typeof result.result !== "string") return undefined;
  let model = publicModelId(result.model);
  // stream-json identifies the root session and each root assistant message.
  // Child tool/subagent messages cannot replace the model used for this reply.
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length > 1_048_576) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (!event || typeof event !== "object" || Array.isArray(event)) continue;
      const item = event as Record<string, unknown>;
      if (item.parent_tool_use_id) continue;
      if (item.type === "system" && item.subtype === "init") model = publicModelId(item.model) ?? model;
      if (item.type === "assistant" && item.message && typeof item.message === "object" && !Array.isArray(item.message)) {
        model = publicModelId((item.message as Record<string, unknown>).model) ?? model;
      }
    } catch { /* Legacy one-shot JSON may span multiple lines. */ }
  }
  if (!model && result.modelUsage && typeof result.modelUsage === "object" && !Array.isArray(result.modelUsage)) {
    const models = Object.keys(result.modelUsage);
    if (models.length === 1) model = publicModelId(models[0]);
  }
  return {
    text: result.result.trim(),
    usage,
    ...(model ? { model } : {}),
    nativeSessionId: nativeSessionId(result.session_id),
  };
}

export function parseCodexResult(
  stdout: string,
  finalText?: string,
): ProviderRunResult | undefined {
  let lastText: string | undefined;
  let failure: string | undefined;
  let rawUsage: Record<string, unknown> | undefined;
  let parsedNativeSessionId: string | undefined;
  let model: string | undefined;
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const event = raw as Record<string, unknown>;
    if (["thread.started", "turn.started", "turn.completed"].includes(String(event.type))) {
      model = publicModelId(event.model) ?? model;
    }
    if (event.type === "thread.started") {
      parsedNativeSessionId = nativeSessionId(event.thread_id);
    }
    if (event.type === "item.completed" && event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        lastText = item.text;
        model = publicModelId(item.model) ?? model;
      }
    }
    if (
      (event.type === "turn.completed" || event.type === "turn.failed")
      && event.usage
      && typeof event.usage === "object"
      && !Array.isArray(event.usage)
    ) {
      rawUsage = event.usage as Record<string, unknown>;
    }
    if (event.type === "turn.failed") {
      const error = event.error && typeof event.error === "object" && !Array.isArray(event.error)
        ? event.error as Record<string, unknown>
        : undefined;
      failure = structuredFailureDetail(error?.message) ?? "turn.failed";
    }
  }
  const usage: CompletionUsage = {
    inputTokens: nonNegativeNumber(rawUsage?.input_tokens),
    cachedInputTokens: nonNegativeNumber(rawUsage?.cached_input_tokens),
    cacheCreationInputTokens: nonNegativeNumber(rawUsage?.cache_write_input_tokens),
    outputTokens: nonNegativeNumber(rawUsage?.output_tokens),
    reasoningTokens: nonNegativeNumber(rawUsage?.reasoning_output_tokens),
    costBasis: "unavailable",
    source: "codex-jsonl",
  };
  for (const key of Object.keys(usage) as (keyof CompletionUsage)[]) {
    if (usage[key] === undefined) delete usage[key];
  }
  if (failure !== undefined) {
    throw new ProviderRunError("codex", `provider codex returned ${failure}`, usage);
  }
  const text = finalText ?? lastText;
  if (text === undefined) return undefined;
  return {
    text: text.trim(),
    usage,
    ...(model ? { model } : {}),
    nativeSessionId: parsedNativeSessionId,
  };
}

export function parseAgyResult(stdout: string): ProviderRunResult | undefined {
  let resultObj: Record<string, unknown> | undefined;
  let model: string | undefined;
  let parsedNativeSessionId: string | undefined;

  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim() || line.length > 1_048_576) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const event = raw as Record<string, unknown>;
    if (event.event === "init") {
      parsedNativeSessionId = nativeSessionId(event.conversation_id) ?? parsedNativeSessionId;
      if (event.init && typeof event.init === "object" && !Array.isArray(event.init)) {
        model = publicModelId((event.init as Record<string, unknown>).model) ?? model;
      }
      continue;
    }
    if (event.event === "result" && event.result && typeof event.result === "object" && !Array.isArray(event.result)) {
      resultObj = event.result as Record<string, unknown>;
      parsedNativeSessionId = nativeSessionId(resultObj.conversation_id) ?? parsedNativeSessionId;
      model = publicModelId(resultObj.model) ?? model;
    }
  }

  if (!resultObj) {
    try {
      const candidate: unknown = JSON.parse(stdout.trim());
      if (
        candidate
        && typeof candidate === "object"
        && !Array.isArray(candidate)
        && typeof (candidate as Record<string, unknown>).status === "string"
      ) {
        resultObj = candidate as Record<string, unknown>;
        parsedNativeSessionId = nativeSessionId(resultObj.conversation_id) ?? parsedNativeSessionId;
        model = publicModelId(resultObj.model) ?? model;
      }
    } catch {
      return undefined;
    }
  }

  if (!resultObj) return undefined;

  const rawUsage = resultObj.usage && typeof resultObj.usage === "object" && !Array.isArray(resultObj.usage)
    ? resultObj.usage as Record<string, unknown>
    : {};
  const usage: CompletionUsage = {
    inputTokens: nonNegativeNumber(rawUsage.input_tokens),
    cachedInputTokens: nonNegativeNumber(rawUsage.cache_read_tokens),
    outputTokens: nonNegativeNumber(rawUsage.output_tokens),
    reasoningTokens: nonNegativeNumber(rawUsage.thinking_tokens),
    costBasis: "unavailable",
    source: "agy-jsonl",
  };
  for (const key of Object.keys(usage) as (keyof CompletionUsage)[]) {
    if (usage[key] === undefined) delete usage[key];
  }

  const status = typeof resultObj.status === "string" && resultObj.status.trim()
    ? resultObj.status.trim()
    : "ERROR";
  if (status !== "SUCCESS") {
    const detail = structuredFailureDetail(resultObj.error);
    throw new ProviderRunError(
      "agy",
      `provider agy returned ${status}${detail ? `: ${detail}` : ""}`,
      usage,
    );
  }

  let text: string | undefined;
  if (typeof resultObj.response === "string" && resultObj.response.trim().length > 0) {
    text = resultObj.response.trim();
  } else if (resultObj.structured_output !== undefined) {
    text = JSON.stringify(resultObj.structured_output);
  } else if (typeof resultObj.response === "string") {
    text = "";
  }
  if (text === undefined) return undefined;

  return {
    text,
    usage,
    ...(model ? { model } : {}),
    nativeSessionId: parsedNativeSessionId,
  };
}

/** Normalize provider timeout detection across traces, metrics, and user notices. */
export function isProviderTimeoutError(error: unknown): boolean {
  return /timed?\s*out|timeout|超时/iu.test(String(error));
}

export function isProviderCapacityError(error: unknown): boolean {
  return /selected model is at capacity/iu.test(String(error));
}

export function isProviderLoginExpiredError(error: unknown): boolean {
  return /refresh token was revoked|could not be refreshed|please log out and sign in again|\b401\b[^\n]*unauthorized|invalid_grant|\bauthentication required\b/iu.test(String(error));
}

/**
 * A native preflight rejected the configuration or could not prove isolation.
 * Callers must fail closed, not substitute a stateless or broader-permission call.
 */
export function isProviderNativeSessionIsolationError(error: unknown): boolean {
  return new RegExp(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR, "iu").test(String(error));
}

export function isProviderNativeSessionParentMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bno rollout found for thread id\b|\bno conversation found\b|\b(?:session|conversation|thread)(?:\s+id)?\b.{0,80}\b(?:not found|does not exist|unknown)\b/iu
    .test(message);
}
