import type { ProviderProgressEvent, PublicRunTool } from "@homeagent/shared";
import { codexExecutionEvidenceFromLine } from "./execution-evidence.ts";

export function codexProgressEventFromLine(line: string, at = Date.now()): ProviderProgressEvent | undefined {
  if (!line.trim() || line.length > 1_048_576) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const event = raw as Record<string, unknown>;
  if (event.type === "thread.started") {
    return { kind: "phase", at, title: "Provider 会话已建立", phase: "provider", visibility: "operator" };
  }
  if ((event.type === "item.started" || event.type === "item.completed") && event.item && typeof event.item === "object") {
    const item = event.item as Record<string, unknown>;
    // Codex exec's ReasoningItem.text is the SDK's public reasoning summary,
    // not raw reasoning content or encrypted Provider state.
    if (item.type === "reasoning" && event.type === "item.completed" && typeof item.text === "string" && item.text.trim()) {
      return { kind: "reasoning_summary", at, title: "思考摘要", phase: "provider", visibility: "public", delta: item.text.slice(0, 4_000) };
    }
    if (item.type === "agent_message" && event.type === "item.completed" && typeof item.text === "string" && item.text.trim()) {
      return { kind: "assistant_snapshot", at, title: "正在生成回答", phase: "answer", visibility: "public", delta: item.text };
    }
    if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(String(item.type))) {
      const evidence = event.type === "item.completed" ? codexExecutionEvidenceFromLine(line) : undefined;
      const type = item.type === "command_execution" ? "command" : item.type === "file_change" ? "file-change"
        : item.type === "mcp_tool_call" ? "mcp" : "web-search";
      const tool: PublicRunTool = evidence
        ? {
            type: evidence.kind,
            status: evidence.status,
            ...(evidence.exitCode !== undefined ? { exitCode: evidence.exitCode } : {}),
            ...(evidence.lark ? { lark: { ...evidence.lark } } : {}),
          }
        : { type, status: event.type === "item.started" ? "running" as const : "unknown" as const };
      return {
        kind: "tool",
        at,
        title: event.type === "item.started" ? "工具开始执行" : "工具执行完成",
        phase: "tool",
        visibility: "public",
        tool,
      };
    }
  }
  if (event.type === "turn.completed") {
    return { kind: "phase", at, title: "Provider 执行完成", phase: "provider", visibility: "public" };
  }
  return undefined;
}

/** Only public assistant text and tool metadata cross the progress boundary. */
export function createClaudeProgressParser(): (line: string, at?: number) => ProviderProgressEvent[] {
  const tools = new Map<string, PublicRunTool["type"]>();
  return (line, at = Date.now()) => {
    if (!line.trim() || line.length > 1_048_576) return [];
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return []; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const event = raw as Record<string, unknown>;
    // Subagent messages have a different audience; the parent supplies public updates.
    if (event.parent_tool_use_id) return [];
    if (event.type !== "assistant" && event.type !== "user") return [];
    if (!event.message || typeof event.message !== "object" || Array.isArray(event.message)) return [];
    const content = (event.message as Record<string, unknown>).content;
    if (!Array.isArray(content)) return [];
    const progress: ProviderProgressEvent[] = [];
    for (const rawBlock of content) {
      if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) continue;
      const block = rawBlock as Record<string, unknown>;
      if (event.type === "assistant" && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        progress.push({ kind: "assistant_snapshot", at, title: "Agent 进度说明", phase: "answer", visibility: "public", delta: block.text });
      } else if (event.type === "assistant" && block.type === "tool_use") {
        const name = typeof block.name === "string" ? block.name : "";
        const type: PublicRunTool["type"] = name === "Bash" ? "command"
          : ["Read", "Glob", "Grep"].includes(name) ? "file-read"
          : ["Edit", "Write", "NotebookEdit"].includes(name) ? "file-change"
          : ["WebSearch", "WebFetch"].includes(name) ? "web-search"
          : name.startsWith("mcp__") ? "mcp" : "other";
        // Match the journal's event budget without retaining unbounded provider ids.
        if (typeof block.id === "string" && block.id.length <= 200 && tools.size < 2_000) tools.set(block.id, type);
        progress.push({ kind: "tool", at, title: "工具开始执行", phase: "tool", visibility: "public", tool: { type, status: "running" } });
      } else if (event.type === "user" && block.type === "tool_result") {
        const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const type = tools.get(id) ?? "other";
        tools.delete(id);
        const failed = block.is_error === true;
        progress.push({ kind: "tool", at, title: failed ? "工具执行失败" : "工具执行完成", phase: "tool", visibility: "public", tool: { type, status: failed ? "failed" : "completed" } });
      }
    }
    return progress;
  };
}

function agyToolType(name: string): PublicRunTool["type"] {
  if (name === "run_command" || name === "command_status" || name === "send_command_input") return "command";
  if ([
    "read_file",
    "view_file",
    "view_file_outline",
    "view_code_item",
    "list_dir",
    "find_by_name",
    "grep_search",
  ].includes(name)) return "file-read";
  if ([
    "write_file",
    "write_to_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
  ].includes(name)) return "file-change";
  if (name === "search_web" || name === "read_url_content" || name === "browser") return "web-search";
  if (name.startsWith("mcp_") || name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** Only public assistant text and tool metadata cross the progress boundary. */
export function createAgyProgressParser(): (line: string, at?: number) => ProviderProgressEvent[] {
  const textByStep = new Map<number, string>();
  const startedTools = new Set<number>();
  return (line, at = Date.now()) => {
    if (!line.trim() || line.length > 1_048_576) return [];
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return []; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const event = raw as Record<string, unknown>;
    if (event.event === "init") {
      return [{ kind: "phase", at, title: "Provider 会话已建立", phase: "provider", visibility: "operator" }];
    }
    if (event.event === "step_update" && event.step_update && typeof event.step_update === "object" && !Array.isArray(event.step_update)) {
      const step = event.step_update as Record<string, unknown>;
      const stepIndex = typeof step.step_index === "number" && Number.isSafeInteger(step.step_index) ? step.step_index : -1;
      const state = typeof step.state === "string" ? step.state : "";
      const stepType = typeof step.step_type === "string" ? step.step_type : "";
      if (stepType === "agent_response") {
        const delta = typeof step.text_delta === "string" ? step.text_delta : "";
        const previous = stepIndex >= 0 ? (textByStep.get(stepIndex) ?? "") : "";
        const combined = (previous + delta).slice(0, 1_048_576);
        if (state === "ACTIVE") {
          if (stepIndex >= 0 && textByStep.size < 2_000) textByStep.set(stepIndex, combined);
          if (delta) {
            return [{ kind: "assistant_delta", at, title: "正在生成回答", phase: "answer", visibility: "public", delta }];
          }
          return [];
        }
        if (state === "DONE") {
          if (stepIndex >= 0) textByStep.delete(stepIndex);
          if (combined.trim()) {
            return [{ kind: "assistant_snapshot", at, title: "Agent 进度说明", phase: "answer", visibility: "public", delta: combined }];
          }
        }
        return [];
      }
      if (stepType === "tool") {
        const toolInfo = step.tool_info && typeof step.tool_info === "object" && !Array.isArray(step.tool_info)
          ? step.tool_info as Record<string, unknown>
          : undefined;
        const rawName = typeof step.tool_name === "string" ? step.tool_name
          : typeof toolInfo?.name === "string" ? toolInfo.name : "";
        const type = agyToolType(rawName);
        if (state === "ACTIVE") {
          if (stepIndex >= 0 && startedTools.has(stepIndex)) return [];
          if (stepIndex >= 0 && startedTools.size < 2_000) startedTools.add(stepIndex);
          return [{ kind: "tool", at, title: "工具开始执行", phase: "tool", visibility: "public", tool: { type, status: "running" } }];
        }
        if (state === "DONE") {
          if (stepIndex >= 0) startedTools.delete(stepIndex);
          const failed = Boolean(toolInfo?.error);
          return [{ kind: "tool", at, title: failed ? "工具执行失败" : "工具执行完成", phase: "tool", visibility: "public", tool: { type, status: failed ? "failed" : "completed" } }];
        }
      }
      return [];
    }
    if (event.event === "result" && event.result && typeof event.result === "object" && !Array.isArray(event.result)) {
      const result = event.result as Record<string, unknown>;
      if (result.status === "SUCCESS") {
        return [{ kind: "phase", at, title: "Provider 执行完成", phase: "provider", visibility: "public" }];
      }
    }
    return [];
  };
}
