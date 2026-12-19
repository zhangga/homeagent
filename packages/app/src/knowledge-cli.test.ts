import { describe, expect, test } from "bun:test";
import type { LocalAgentKnowledgeCaller } from "./mcp.ts";
import { runKnowledgeCli } from "./knowledge-cli.ts";

describe("homeagent knowledge CLI", () => {
  test("maps bounded flags to the shared read-only caller and prints JSON", async () => {
    const calls: Array<{ tool: string; args?: Record<string, unknown> }> = [];
    const caller: LocalAgentKnowledgeCaller = {
      call: async (tool, args) => {
        calls.push({ tool, args });
        return { hits: [], truncated: false };
      },
    };
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runKnowledgeCli([
      "search_knowledge",
      "--space",
      "team/oc_cli",
      "--query",
      "发布流程",
      "--limit",
      "8",
    ], {
      caller,
      write: (line) => stdout.push(line),
      writeError: (line) => stderr.push(line),
    });

    expect(code).toBe(0);
    expect(calls).toEqual([{
      tool: "search_knowledge",
      args: { space: "team/oc_cli", query: "发布流程", limit: 8 },
    }]);
    expect(JSON.parse(stdout.join(""))).toEqual({ hits: [], truncated: false });
    expect(stderr).toEqual([]);
  });

  test("supports --include-details only on get_page", async () => {
    const calls: Array<{ tool: string; args?: Record<string, unknown> }> = [];
    const caller: LocalAgentKnowledgeCaller = {
      call: async (tool, args) => {
        calls.push({ tool, args });
        return { hits: [], truncated: false };
      },
    };
    const stdout: string[] = [];
    const stderr: string[] = [];

    const ok = await runKnowledgeCli([
      "get_page",
      "--space",
      "team/oc_cli",
      "--slug",
      "concepts/release",
      "--include-details",
    ], {
      caller,
      write: (line) => stdout.push(line),
      writeError: (line) => stderr.push(line),
    });
    expect(ok).toBe(0);
    expect(calls).toEqual([{
      tool: "get_page",
      args: { space: "team/oc_cli", slug: "concepts/release", includeDetails: true },
    }]);
    expect(stderr).toEqual([]);

    const bad = await runKnowledgeCli([
      "search_knowledge",
      "--space",
      "team/oc_cli",
      "--query",
      "发布流程",
      "--include-details",
    ], {
      caller,
      write: () => {},
      writeError: (line) => stderr.push(line),
    });
    expect(bad).toBe(2);
    expect(stderr[0]).toContain("--include-details");
  });
});
