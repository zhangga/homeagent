import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONOptions } from "@homeagent/llm";
import type { CompleteOptions } from "@homeagent/llm";
import type { Page, SpaceId } from "@homeagent/shared";
import {
  AI_GENERATION_MAX_TOKENS,
  AI_ROUTING_MAX_TOKENS,
  resetConfig,
} from "@homeagent/shared";
import { SpaceStore } from "./space.ts";
import { ask, buildCatalog, expandGraph, resolveCitations } from "./ask.ts";
import { SOURCE_DETAILS_HEADING, SOURCE_DETAILS_NOTICE } from "./dream-page-update.ts";
import { makeCliClient } from "./cli-client.ts";
import { refreshDigest } from "./digest.ts";
import { FakeLlm } from "./testing.ts";

let dir: string;
let store: SpaceStore;
const SPACE: SpaceId = "team/oc_ask";

function page(slug: string, title: string, content: string, extra: Partial<Page> = {}): Page {
  return {
    slug,
    type: "entity",
    title,
    summary: content.slice(0, 30),
    aliases: [],
    tags: [],
    sources: [],
    links: [],
    content,
    updatedAt: Date.now(),
    contentHash: "h",
    ...extra,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hb-ask-"));
  process.env.HOMEAGENT_DATA_DIR = dir;
  resetConfig();
  store = new SpaceStore(SPACE, dir);
  store.ensure();
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HOMEAGENT_DATA_DIR;
  resetConfig();
});

// Route by inspecting the schema on the JSON call: the routing schema has a
// `relevant` property, the synthesis schema has `grounded`. This lets one fake
// serve both LLM steps deterministically.
function scriptedLlm(opts: {
  routeSlugs: string[];
  relevant: boolean;
  answer: string;
  grounded: boolean;
  usedSlugs?: string[];
  generalText?: string;
}): FakeLlm {
  const fake = new FakeLlm();
  fake.onJSON((call: JSONOptions<unknown>) => {
    const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
    if ("relevant" in props) {
      return { slugs: opts.routeSlugs, relevant: opts.relevant };
    }
    if ("grounded" in props) {
      return {
        answer: opts.answer,
        grounded: opts.grounded,
        usedSlugs: opts.usedSlugs ?? opts.routeSlugs,
        gaps: [],
      };
    }
    throw new Error("unexpected schema in scripted fake");
  });
  fake.onText(() => opts.generalText ?? "general fallback answer");
  return fake;
}

describe("buildCatalog", () => {
  test("collects content pages and excludes singletons", () => {
    store.writePage(page("entities/alice", "Alice", "后端负责人"));
    store.writePage(page("index", "Index", "toc", { type: "index" }));
    const catalog = buildCatalog([store], "谁负责后端");
    expect(catalog.map((c) => c.ref.slug)).toEqual(["entities/alice"]);
  });

  test("uses a matching topic map to expand a bounded large-space catalog", () => {
    for (let index = 0; index < 61; index += 1) {
      store.writePage(page(
        `concepts/item-${index}`,
        `条目 ${index}`,
        `固定填充内容 ${index}。`,
        { type: "concept", updatedAt: index },
      ));
    }
    refreshDigest(store);

    const catalog = buildCatalog([store], "概念");

    expect(catalog).toHaveLength(60);
    expect(catalog.every((candidate) => candidate.ref.type !== "map")).toBeTrue();
  });

  test("walks a matching root map into bounded second-level maps", () => {
    for (let index = 0; index < 101; index += 1) {
      store.writePage(page(
        `concepts/backend-${index.toString().padStart(3, "0")}`,
        `后端条目 ${index}`,
        `固定填充内容 ${index}。`,
        { type: "concept", tags: ["后端"], updatedAt: index },
      ));
    }
    refreshDigest(store);

    const catalog = buildCatalog([store], "下级地图");

    expect(catalog).toHaveLength(60);
    expect(catalog.every((candidate) => candidate.ref.slug.startsWith("concepts/backend-")))
      .toBeTrue();
  });

  test("prioritizes direct FTS content hits before expanding a large topic map", () => {
    for (let index = 0; index < 80; index += 1) {
      store.writePage(page(
        `concepts/backend-${index.toString().padStart(3, "0")}`,
        `后端条目 ${index}`,
        `后端常规资料 ${index}。`,
        { type: "concept", tags: ["后端"], updatedAt: index },
      ));
    }
    store.writePage(page(
      "analysis/deploy-checklist",
      "后端灰度发布清单",
      "后端灰度发布清单包含金丝雀指标、回滚步骤与负责人。",
      { type: "analysis", tags: ["发布"], updatedAt: 1 },
    ));
    refreshDigest(store);

    const catalog = buildCatalog([store], "后端 灰度发布清单");

    expect(catalog).toHaveLength(60);
    expect(catalog.some((candidate) => candidate.ref.slug === "analysis/deploy-checklist")).toBeTrue();
  });

});

describe("expandGraph", () => {
  test("follows wikilinks one hop", () => {
    store.writePage(page("entities/alice", "Alice", "见 backend", { links: ["concepts/backend"] }));
    store.writePage(page("concepts/backend", "Backend", "后端"));
    const slugs = expandGraph(store, ["entities/alice"], 8);
    expect(slugs).toContain("entities/alice");
    expect(slugs).toContain("concepts/backend");
  });

  test("follows shared raw sources", () => {
    store.writePage(page("entities/alice", "Alice", "a", { sources: ["raw-1"] }));
    store.writePage(page("entities/orion", "Orion", "o", { sources: ["raw-1"] }));
    const slugs = expandGraph(store, ["entities/alice"], 8);
    expect(slugs).toContain("entities/orion");
  });

  test("respects maxPages cap", () => {
    store.writePage(page("a", "A", "x", { links: ["b"] }));
    store.writePage(page("b", "B", "x", { links: ["c"] }));
    store.writePage(page("c", "C", "x"));
    expect(expandGraph(store, ["a"], 2).length).toBe(2);
  });
});

describe("resolveCitations", () => {
  test("maps slugs to titles, dedupes, preserves order", () => {
    const loaded = [
      { slug: "entities/alice", page: page("entities/alice", "Alice", "x") },
      { slug: "concepts/backend", page: page("concepts/backend", "Backend", "x") },
    ];
    const cites = resolveCitations(["concepts/backend", "entities/alice", "concepts/backend"], loaded);
    expect(cites).toEqual([
      { slug: "concepts/backend", title: "Backend" },
      { slug: "entities/alice", title: "Alice" },
    ]);
  });

  test("ignores slugs not in loaded set", () => {
    const loaded = [{ slug: "a", page: page("a", "A", "x") }];
    expect(resolveCitations(["missing"], loaded)).toEqual([]);
  });

  test("resolves an opaque citation without guessing an ambiguous slug", () => {
    const loaded = [
      {
        slug: "entities/alice",
        key: "source-1",
        page: page("entities/alice", "Team Alice", "x"),
      },
      {
        slug: "entities/alice",
        key: "source-2",
        page: page("entities/alice", "Personal Alice", "x"),
      },
    ];

    expect(resolveCitations(["source-2"], loaded)).toEqual([
      { slug: "entities/alice", title: "Personal Alice" },
    ]);
    expect(resolveCitations(["entities/alice"], loaded)).toEqual([]);
  });
});

describe("ask pipeline", () => {
  test("grounded answer from knowledge base with citations (Q1)", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。"));
    const fake = scriptedLlm({
      routeSlugs: ["entities/alice"],
      relevant: true,
      answer: "后端由 [[entities/alice|Alice]] 负责。",
      grounded: true,
      usedSlugs: ["entities/alice"],
    });
    const res = await ask([store], "谁负责后端？", {}, { client: fake });
    expect(res.source).toBe("knowledge");
    expect(res.citations).toEqual([{ slug: "entities/alice", title: "Alice" }]);
    expect(res.answer).toContain("Alice");
    expect(fake.calls.filter((call) => call.kind === "json").map((call) => call.opts.maxTokens))
      .toEqual([AI_ROUTING_MAX_TOKENS, AI_GENERATION_MAX_TOKENS]);
    const structuredCalls = fake.calls.filter(call => call.kind === "json").map(call => call.opts as JSONOptions<unknown>);
    expect(structuredCalls.map(call => call.publicReasoningSummary)).toEqual([undefined, true]);
  });

  test("grounded citations expose bounded Raw provenance and evidence freshness", async () => {
    const sourceCreatedAt = Date.now() - 400 * 24 * 60 * 60 * 1_000;
    const rawId = store.index().insertRaw({
      space: SPACE,
      source: "manual",
      content: "Alice 负责后端服务。",
      createdAt: sourceCreatedAt,
    });
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。", {
      sources: [rawId],
    }));
    const fake = scriptedLlm({
      routeSlugs: ["entities/alice"],
      relevant: true,
      answer: "后端由 Alice 负责。",
      grounded: true,
      usedSlugs: ["entities/alice"],
    });

    const result = await ask([store], "谁负责后端？", {}, { client: fake });

    expect(result.citations).toEqual([{
      slug: "entities/alice",
      title: "Alice",
      evidence: {
        sourceCount: 1,
        latestSourceAt: sourceCreatedAt,
        freshness: "stale",
        complete: true,
      },
    }]);
  });

  test("synthesis receives evidence time and conflict guidance without Raw ids", async () => {
    const sourceCreatedAt = Date.UTC(2025, 0, 2);
    const rawId = store.index().insertRaw({
      space: SPACE,
      source: "manual",
      content: "Alice 负责后端服务。",
      createdAt: sourceCreatedAt,
    });
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。", {
      sources: [rawId],
    }));
    const fake = new FakeLlm();
    fake.onJSON((call) => {
      const properties = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in properties) {
        return { slugs: ["entities/alice"], relevant: true };
      }
      const prompt = String(call.prompt);
      expect(prompt).toContain(`latestEvidenceAt="${sourceCreatedAt}"`);
      expect(prompt).toContain("优先采用证据更新且证据链完整的页面");
      expect(prompt).not.toContain(rawId);
      return {
        answer: "后端由 Alice 负责。",
        grounded: true,
        usedSlugs: ["entities/alice"],
        gaps: [],
      };
    });

    await expect(ask([store], "谁负责后端？", {}, { client: fake }))
      .resolves.toEqual(expect.objectContaining({ source: "knowledge" }));
  });

  test("a large catalog routes bounded batches when literal FTS has no candidates", async () => {
    for (let index = 0; index < 60; index += 1) {
      store.writePage(page(
        `concepts/filler-${index}`,
        `普通条目 ${index}`,
        `固定评测填充内容 ${index}。`,
        { updatedAt: 100 + index },
      ));
    }
    store.writePage(page(
      "entities/alice-incident",
      "Alice",
      "Alice 负责生产事故响应。",
      { updatedAt: 1 },
    ));
    const fake = scriptedLlm({
      routeSlugs: ["entities/alice-incident"],
      relevant: true,
      answer: "线上故障应联系 Alice。",
      grounded: true,
      usedSlugs: ["entities/alice-incident"],
    });

    const result = await ask([store], "线上故障该找哪位？", {}, { client: fake });

    expect(result).toEqual(expect.objectContaining({
      source: "knowledge",
      citations: [{ slug: "entities/alice-incident", title: "Alice" }],
    }));
    expect(fake.calls.filter((call) => call.kind === "json")).toHaveLength(3);
  });

  test("a large catalog retries bounded routing when literal candidates are irrelevant", async () => {
    for (let index = 0; index < 59; index += 1) {
      store.writePage(page(
        `concepts/filler-${index}`,
        `普通条目 ${index}`,
        `固定评测填充内容 ${index}。`,
        { updatedAt: 100 + index },
      ));
    }
    store.writePage(page(
      "concepts/incident-words",
      "线上故障词汇",
      "这个页面只解释线上故障这个短语。",
      { updatedAt: 1_000 },
    ));
    store.writePage(page(
      "entities/alice-incident",
      "Alice",
      "Alice 负责生产事故响应。",
      { updatedAt: 1 },
    ));
    const fake = new FakeLlm();
    fake.onJSON((call) => {
      const properties = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in properties) {
        return String(call.prompt).includes("entities/alice-incident")
          ? { slugs: ["entities/alice-incident"], relevant: true }
          : { slugs: [], relevant: false };
      }
      return {
        answer: "线上故障应联系 Alice。",
        grounded: true,
        usedSlugs: ["entities/alice-incident"],
        gaps: [],
      };
    });
    fake.onText(() => "general fallback answer");

    const result = await ask([store], "线上故障该找哪位？", {}, { client: fake });

    expect(result).toEqual(expect.objectContaining({
      source: "knowledge",
      citations: [{ slug: "entities/alice-incident", title: "Alice" }],
    }));
    expect(fake.calls.filter((call) => call.kind === "json")).toHaveLength(4);
  });

  test("large-catalog fallback never exceeds four routing batches", async () => {
    for (let index = 0; index < 241; index += 1) {
      store.writePage(page(
        `concepts/bounded-${index}`,
        `普通条目 ${index}`,
        `固定评测填充内容 ${index}。`,
        { updatedAt: index },
      ));
    }
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "知识库没有相关记录。",
    });

    const result = await ask([store], "完全不相关的未知主题", {}, { client: fake });

    expect(result.source).toBe("general");
    expect(fake.calls.filter((call) => call.kind === "json")).toHaveLength(4);
  });

  test("large-catalog fallback gives later spaces a bounded routing batch", async () => {
    const other = new SpaceStore("team/oc_ask_other", dir);
    other.ensure();
    try {
      for (let index = 0; index < 240; index += 1) {
        store.writePage(page(
          `concepts/primary-${index}`,
          `主空间条目 ${index}`,
          `主空间固定填充内容 ${index}。`,
          { updatedAt: index },
        ));
      }
      for (let index = 0; index < 60; index += 1) {
        other.writePage(page(
          `concepts/secondary-${index}`,
          `次空间条目 ${index}`,
          `次空间固定填充内容 ${index}。`,
          { updatedAt: 100 + index },
        ));
      }
      other.writePage(page(
        "entities/alice-incident",
        "Alice",
        "Alice 负责生产事故响应。",
        { updatedAt: 1 },
      ));
      const fake = scriptedLlm({
        routeSlugs: ["entities/alice-incident"],
        relevant: true,
        answer: "线上故障应联系 Alice。",
        grounded: true,
        usedSlugs: ["entities/alice-incident"],
      });

      const result = await ask(
        [store, other],
        "线上故障该找哪位？",
        {},
        { client: fake },
      );

      expect(result).toEqual(expect.objectContaining({
        source: "knowledge",
        citations: [{ slug: "entities/alice-incident", title: "Alice" }],
      }));
      expect(fake.calls.filter((call) => call.kind === "json")).toHaveLength(4);
    } finally {
      other.close();
    }
  });

  test("bounded fallback represents every space before taking more from one", async () => {
    const extras = Array.from({ length: 4 }, (_, index) => {
      const candidate = new SpaceStore(`team/oc_fair_${index}` as SpaceId, dir);
      candidate.ensure();
      return candidate;
    });
    const stores = [store, ...extras];
    try {
      for (const [spaceIndex, candidate] of stores.entries()) {
        for (let index = 0; index < 60; index += 1) {
          candidate.writePage(page(
            `concepts/fair-${spaceIndex}-${index}`,
            `空间 ${spaceIndex} 条目 ${index}`,
            `固定填充内容 ${spaceIndex}-${index}。`,
            { updatedAt: index },
          ));
        }
        candidate.writePage(page(
          spaceIndex === stores.length - 1 ? "entities/alice-incident" : `concepts/fair-${spaceIndex}-60`,
          spaceIndex === stores.length - 1 ? "Alice" : `空间 ${spaceIndex} 条目 60`,
          spaceIndex === stores.length - 1
            ? "Alice 负责生产事故响应。"
            : `固定填充内容 ${spaceIndex}-60。`,
          { updatedAt: 10_000 },
        ));
      }
      const fake = scriptedLlm({
        routeSlugs: ["entities/alice-incident"],
        relevant: true,
        answer: "线上故障应联系 Alice。",
        grounded: true,
        usedSlugs: ["entities/alice-incident"],
      });

      const result = await ask(
        stores,
        "线上故障该找哪位？",
        {},
        { client: fake },
      );

      expect(result).toEqual(expect.objectContaining({
        source: "knowledge",
        citations: [{ slug: "entities/alice-incident", title: "Alice" }],
      }));
    } finally {
      for (const candidate of extras) candidate.close();
    }
  });

  test("opaque routing does not expose spaces or mix pages that share a slug", async () => {
    const personalSpace: SpaceId = "personal/ou_ask";
    const personal = new SpaceStore(personalSpace, dir);
    personal.ensure();
    try {
      store.writePage(page(
        "entities/alice",
        "Team Alice",
        "This team-space page contains the wrong Alice record.",
      ));
      personal.writePage(page(
        "entities/alice",
        "Personal Alice",
        "This personal-space page is the intended Alice record.",
      ));
      const fake = new FakeLlm();
      fake.onJSON((call) => {
        const properties = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
        if ("relevant" in properties) {
          const prompt = String(call.prompt);
          expect(prompt).not.toContain(SPACE);
          expect(prompt).not.toContain(personalSpace);
          const personalLine = prompt.split("\n").find((line) => line.includes("Personal Alice"));
          const candidateKey = personalLine?.match(/^- (page-\d+)/u)?.[1];
          expect(candidateKey).toBeDefined();
          return { slugs: [candidateKey!], relevant: true };
        }
        expect(String(call.prompt)).toContain("intended Alice record");
        expect(String(call.prompt)).not.toContain("wrong Alice record");
        return {
          answer: "Use the personal Alice record.",
          grounded: true,
          usedSlugs: ["entities/alice"],
          gaps: [],
        };
      });
      fake.onText(() => "general fallback answer");
      let evidence: unknown;

      const result = await ask(
        [store, personal],
        "Resolve the ambiguous Alice reference.",
        {},
        {
          client: fake,
          onRetrieval: (value) => {
            evidence = value;
          },
        },
      );

      expect(result).toEqual(expect.objectContaining({
        source: "knowledge",
        citations: [{ slug: "entities/alice", title: "Personal Alice", space: personalSpace }],
      }));
      expect(evidence).toEqual({
        pages: [{
          space: personalSpace,
          slug: "entities/alice",
          contentHash: "h",
          revision: expect.stringMatching(/^[0-9a-f]{64}$/),
        }],
      });
    } finally {
      personal.close();
    }
  });

  test("reports the exact loaded page hashes used by the retrieval pipeline", async () => {
    store.writePage(page("entities/alice", "Alice", "backend owner", {
      contentHash: "sha256-source-alice",
    }));
    const fake = scriptedLlm({
      routeSlugs: ["entities/alice"],
      relevant: true,
      answer: "Alice owns the backend.",
      grounded: true,
      usedSlugs: ["entities/alice"],
    });
    let evidence: unknown;

    await ask([store], "Who owns the backend?", {}, {
      client: fake,
      onRetrieval: (value) => {
        evidence = value;
      },
    });

    expect(evidence).toEqual({
      pages: [{
        space: SPACE,
        slug: "entities/alice",
        contentHash: "sha256-source-alice",
        revision: expect.stringMatching(/^[0-9a-f]{64}$/),
      }],
    });
  });

  test("out-of-KB question falls back to general (Q1)", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。"));
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "北京今天多云。（这不在知识库记录中）",
    });
    const res = await ask([store], "北京今天天气如何？", {}, { client: fake });
    expect(res.source).toBe("general");
    expect(res.citations).toEqual([]);
    expect(res.answer).toContain("北京");
    expect(fake.calls.filter((call) => call.kind === "json")).toHaveLength(1);
  });

  test("empty knowledge base uses general fallback (Q3 cold start)", async () => {
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "知识库为空，这是通用回答。",
    });
    const res = await ask([store], "随便问点什么", {}, { client: fake });
    expect(res.source).toBe("general");
    // routing/synthesis should not have been called on an empty KB
    expect(fake.calls.filter((c) => c.kind === "json").length).toBe(0);
  });

  test("general fallback binds the explicit native session to the final answer", async () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const calls: CompleteOptions[] = [];
    const client = {
      async complete(opts: CompleteOptions) {
        calls.push(opts);
        return { text: "连续回答", model: "fake", nativeSessionId: sessionId };
      },
      async completeJSON() {
        throw new Error("empty knowledge must not route");
      },
    };

    const result = await ask(
      [store],
      "继续说",
      { nativeSession: { mode: "start" } },
      { client },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.nativeSession).toEqual({ mode: "start" });
    expect(result.nativeSessionId).toBe(sessionId);
  });

  test("knowledge routing stays isolated while synthesis advances the native session", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端。"));
    const parentSessionId = "11111111-2222-4333-8444-555555555555";
    const forkedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const seenSessions: unknown[] = [];
    const client = {
      async complete() {
        throw new Error("grounded answer must not use text fallback");
      },
      async completeJSON<T>(opts: JSONOptions<T>) {
        seenSessions.push(opts.nativeSession);
        const properties = (opts.schema as { properties?: Record<string, unknown> }).properties;
        if (properties && "relevant" in properties) {
          return {
            value: { slugs: ["entities/alice"], relevant: true } as T,
            result: { text: "", model: "fake" },
          };
        }
        return {
          value: {
            answer: "Alice 负责后端。",
            grounded: true,
            usedSlugs: ["entities/alice"],
            gaps: [],
          } as T,
          result: { text: "", model: "fake", nativeSessionId: forkedSessionId },
        };
      },
    };

    const result = await ask(
      [store],
      "谁负责后端？",
      { nativeSession: { mode: "fork", id: parentSessionId } },
      { client },
    );

    expect(seenSessions).toEqual([
      undefined,
      { mode: "fork", id: parentSessionId },
    ]);
    expect(result.nativeSessionId).toBe(forkedSessionId);
  });

  test("native-session synthesis produces the only final answer when knowledge is insufficient", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端。"));
    const parentSessionId = "11111111-2222-4333-8444-555555555555";
    const forkedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const seenSessions: unknown[] = [];
    const client = {
      async complete() {
        throw new Error("a native topic turn must not advance the provider session twice");
      },
      async completeJSON<T>(opts: JSONOptions<T>) {
        seenSessions.push(opts.nativeSession);
        const properties = (opts.schema as { properties?: Record<string, unknown> }).properties;
        if (properties && "relevant" in properties) {
          return {
            value: { slugs: ["entities/alice"], relevant: true } as T,
            result: { text: "", model: "fake" },
          };
        }
        expect(String(opts.prompt)).toContain("通用知识");
        return {
          value: {
            answer: "这不在知识库记录中，以下是我的一般性回答：可以先确认目标。",
            grounded: false,
            usedSlugs: [],
            gaps: ["知识库没有相关目标"],
          } as T,
          result: { text: "", model: "fake", nativeSessionId: forkedSessionId },
        };
      },
    };

    const result = await ask(
      [store],
      "那接下来怎么办？",
      { nativeSession: { mode: "fork", id: parentSessionId } },
      { client },
    );

    expect(seenSessions).toEqual([
      undefined,
      { mode: "fork", id: parentSessionId },
    ]);
    expect(result).toEqual({
      answer: "这不在知识库记录中，以下是我的一般性回答：可以先确认目标。",
      source: "general",
      citations: [],
      gaps: ["知识库没有相关目标"],
      nativeSessionId: forkedSessionId,
    });
  });

  test("general fallback preserves visual inputs from the user turn", async () => {
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "这顿晚餐的摆盘很用心。",
    });

    await ask(
      [store],
      "分析下这顿晚餐",
      { images: [{ path: "/tmp/dinner.png" }] },
      { client: fake },
    );

    const call = fake.calls.find((candidate) => candidate.kind === "complete");
    expect(call?.opts.images).toEqual([{ path: "/tmp/dinner.png" }]);
  });

  test.each([false, true])("tool-enabled synthesis completes external research once (native=%s)", async (native) => {
    const slug = "sources/pst-requests";
    store.writePage(page(slug, "PST 提炼请求", "只有四条重复提炼请求，没有群聊原文。"));
    const fake = scriptedLlm({
      routeSlugs: [slug], relevant: true, grounded: false, usedSlugs: [],
      answer: "已查询该群最近一周记录；原文尚未入库。",
    });
    const res = await ask([store], "提炼最近一周群聊，并记录原始数据", {
      sourceCaptureInstruction: "host-scoped-raw-capture-instruction",
      ...(native ? { nativeSession: { mode: "start" as const } } : {}),
    }, { client: fake, toolExecution: true });

    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.map(call => call.kind)).toEqual(["json", "json"]);
    const [routing, final] = fake.calls;
    expect(routing?.opts.nativeSession).toBeUndefined();
    expect(String(routing?.opts.prompt)).not.toContain("先使用本轮已提供的相关 Skill");
    expect(String(routing?.opts.prompt)).not.toContain("host-scoped-raw-capture-instruction");
    expect((routing?.opts as JSONOptions<unknown>).publicAssistantProgress).toBeUndefined();
    expect((final?.opts as JSONOptions<unknown>).publicAssistantProgress).toBe(true);
    expect(String(final?.opts.prompt)).toContain("host-scoped-raw-capture-instruction");
    expect(final?.opts.nativeSession).toEqual(native ? { mode: "start" } : undefined);
    expect(String(final?.opts.prompt)).toContain("先使用本轮已提供的相关 Skill");
    expect(String(final?.opts.prompt)).toContain("命中页面不代表完成取数");
    expect(String(final?.opts.prompt)).toContain("lark-im");
    expect(String(final?.opts.prompt)).toContain("只有 HomeAgent 入库接口确认成功");
    expect(String(final?.opts.prompt)).toContain("核对分页、时间范围和截断状态");
    expect(String(final?.opts.prompt)).toContain("每完成一个有意义的执行阶段");
    expect(String(final?.opts.prompt)).toContain("已取得的结果");
    expect(String(final?.opts.prompt)).not.toContain("只依据上面页面作答");
    expect(String(final?.opts.system)).not.toContain("只依据给定材料");
    expect(res.answer).toBe("已查询该群最近一周记录；原文尚未入库。");
    expect(res.source).toBe("general");
    expect(res.citations).toEqual([]);
    expect(res.gaps).toBeUndefined();
  });

  test.each([undefined, "agent-workdir", "message-source"] as const)(
    "empty KB still requests authorized tools without adding obsolete gaps (context=%s)",
    async (fallbackContext) => {
      const fake = scriptedLlm({
        routeSlugs: [], relevant: false, grounded: false, answer: "",
        generalText: "已从指定群取得记录。",
      });
      const res = await ask([store], "提炼群聊最近一周内容", { fallbackContext }, {
        client: fake, toolExecution: true,
      });
      expect(fake.calls).toHaveLength(1);
      const system = String(fake.calls[0]?.opts.system);
      expect(system).toContain("完成可用的取数步骤前，不要直接要求用户导出或粘贴记录");
      expect(system).toContain("跨 Space 授权不明确时先澄清");
      expect(system).toContain("HomeAgent 已明确同步本轮来源正文时");
      expect(system).toContain("每完成一个有意义的执行阶段");
      if (fallbackContext === "agent-workdir") {
        expect(system).toContain("用户需要外部来源时按相关 Skill 取数");
      }
      expect(res.gaps).toBeUndefined();
    },
  );

  test.each([false, true])("knowledge-only synthesis never requests external tools (tool context=%s)", async (toolExecution) => {
    store.writePage(page("sources/request", "请求", "待取得原文"));
    const fake = scriptedLlm({
      routeSlugs: ["sources/request"], relevant: true, grounded: false, answer: "缺少原文",
    });
    await ask([store], "查飞书群", { knowledgeOnly: true }, { client: fake, toolExecution });
    expect(fake.calls).toHaveLength(2);
    const prompt = String(fake.calls[1]?.opts.prompt);
    expect(prompt).toContain("只依据上面页面作答");
    expect(prompt).not.toContain("先使用本轮已提供的相关 Skill");
  });

  test("general conversation asks one natural clarification when the user's goal is unclear", async () => {
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "你希望我总结、分析，还是记录上面的内容？",
    });

    await ask([store], "帮我处理一下这个", {}, { client: fake });

    const call = fake.calls.find((candidate) => candidate.kind === "complete");
    expect(String(call?.opts.system)).toContain("意图或指代不清");
    expect(String(call?.opts.system)).toContain("只追问一个");
    expect(String(call?.opts.prompt)).toContain("帮我处理一下这个");
  });

  test("general fallback preserves that the bound Agent workdir was available", async () => {
    const fake = scriptedLlm({
      routeSlugs: [],
      relevant: false,
      answer: "",
      grounded: false,
      generalText: "后端由 Alice 负责。",
    });

    const res = await ask(
      [store],
      "谁负责后端？",
      { fallbackContext: "agent-workdir" },
      { client: fake },
    );

    expect(res.context).toBe("agent-workdir");
    expect(res.answer).toBe("后端由 Alice 负责。");
    const call = fake.calls.find((candidate) => candidate.kind === "complete");
    expect(String(call?.opts.system)).toContain("绑定工作目录");
    expect(String(call?.opts.system)).not.toContain("以下是我的一般性回答");
  });

  test("knowledgeOnly never falls back to general", async () => {
    const fake = scriptedLlm({ routeSlugs: [], relevant: false, answer: "", grounded: false });
    const res = await ask([store], "x", { knowledgeOnly: true }, { client: fake });
    expect(res.source).toBe("general");
    expect(res.answer).toBe("");
    // no general text call made
    expect(fake.calls.some((c) => c.kind === "complete")).toBe(false);
  });

  test("synthesis not grounded -> general fallback", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端。"));
    const fake = scriptedLlm({
      routeSlugs: ["entities/alice"],
      relevant: true,
      answer: "",
      grounded: false,
      generalText: "通用回答。",
    });
    const res = await ask([store], "问一个页面答不了的问题", {}, { client: fake });
    expect(res.source).toBe("general");
  });

  test("runs the whole pipeline through a CLI-backed client", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。"));
    // A CLI client whose runner returns JSON for structured calls (route +
    // synth) and text otherwise — proving ask() is client-agnostic.
    const cli = makeCliClient("claude", "", dir, async (_id, input) => {
      if (/JSON Schema/.test(input.prompt) && /relevant/.test(input.prompt)) {
        return JSON.stringify({ slugs: ["entities/alice"], relevant: true });
      }
      if (/JSON Schema/.test(input.prompt) && /grounded/.test(input.prompt)) {
        return JSON.stringify({
          answer: "后端由 [[entities/alice|Alice]] 负责。",
          grounded: true,
          usedSlugs: ["entities/alice"],
          gaps: [],
        });
      }
      return "unexpected";
    });
    const res = await ask([store], "谁负责后端？", {}, { client: cli });
    expect(res.source).toBe("knowledge");
    expect(res.answer).toContain("Alice");
    expect(res.citations.map((c) => c.slug)).toContain("entities/alice");
  });

  test("falls back to FTS matches and synthesizes a grounded answer when routing throws", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端网关架构与灰度发布。"));
    const fake = new FakeLlm();
    fake.onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) {
        throw new Error("routing JSON parse error");
      }
      return {
        answer: "后端网关由 [[entities/alice|Alice]] 负责。",
        grounded: true,
        usedSlugs: ["entities/alice"],
        gaps: [],
      };
    });
    fake.onText(() => "general fallback must not be used");

    const res = await ask([store], "谁负责后端网关？", {}, { client: fake });

    expect(res.source).toBe("knowledge");
    expect(res.answer).toContain("Alice");
    expect(res.citations).toEqual([{ slug: "entities/alice", title: "Alice" }]);
  });

  test("includes tags in routing prompt, expands backlinks, recalls direct aliases in large spaces, and normalizes wikilink citations", async () => {
    store.writePage(page("entities/alice", "Alice", "Alice 负责后端服务。", { aliases: ["SRE"], tags: ["生产事故", "后端架构"] }));
    store.writePage(page("concepts/decision", "Q3 架构决策", "由 [[entities/alice]] 牵头。", { links: ["entities/alice"] }));
    expect(expandGraph(store, ["entities/alice"], 8)).toContain("concepts/decision");
    const cites = resolveCitations(["[[entities/alice|Alice]]", "entities/alice"], [{ slug: "entities/alice", page: store.index().getPage("entities/alice")! }]);
    expect(cites).toEqual([{ slug: "entities/alice", title: "Alice" }]);

    for (let i = 0; i < 65; i += 1) {
      store.writePage(page(`concepts/filler-${i}`, `主题 ${i}`, "常规记录内容。"));
    }
    const largeCatalog = buildCatalog([store], "找一下 SRE 负责的模块");
    expect(largeCatalog.some((c) => c.ref.slug === "entities/alice")).toBeTrue();

    let seenRoutePrompt = "";
    const fake = new FakeLlm().onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) {
        seenRoutePrompt = call.prompt ?? "";
        return { slugs: ["entities/alice"], relevant: true };
      }
      return { answer: "见 [[entities/alice]]。", grounded: true, usedSlugs: ["[[entities/alice|Alice]]"], gaps: [] };
    });
    const res = await ask([store], "SRE 负责什么？", {}, { client: fake });
    expect(seenRoutePrompt).toContain("生产事故、后端架构");
    expect(res.source).toBe("knowledge");
    expect(res.citations).toEqual([{ slug: "entities/alice", title: "Alice" }]);
  });

  test("omits trailing source details by default, retries with details when main cannot ground, and sends details immediately for history queries", async () => {
    const detailedContent = [
      "# 发布窗口",
      "",
      "当前发布窗口为每周二 14:00。",
      "",
      SOURCE_DETAILS_HEADING,
      "",
      SOURCE_DETAILS_NOTICE,
      "",
      "### 来源分段 1",
      "",
      "来源 Raw：raw_hist（1/1）",
      "",
      "来源元数据：[]",
      "",
      "历史细节：2025 年旧窗口为周五 18:00，紧急开关名为 LEGACY_WINDOW_FLAG。",
      "",
    ].join("\n");
    store.writePage(page("concepts/release-window", "发布窗口", detailedContent));

    const normalSynthPrompts: string[] = [];
    const normalFake = new FakeLlm().onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["concepts/release-window"], relevant: true };
      normalSynthPrompts.push(call.prompt ?? "");
      return { answer: "当前发布窗口为每周二 14:00（[[concepts/release-window]]）。", grounded: true, usedSlugs: ["concepts/release-window"], gaps: [] };
    });
    const normalRes = await ask([store], "现在的发布窗口是什么时候？", {}, { client: normalFake });
    expect(normalRes.source).toBe("knowledge");
    expect(normalSynthPrompts).toHaveLength(1);
    expect(normalSynthPrompts[0]).toContain('hasSourceDetails="true" sourceDetailsIncluded="false"');
    expect(normalSynthPrompts[0]).toContain("每周二 14:00");
    expect(normalSynthPrompts[0]).not.toContain("LEGACY_WINDOW_FLAG");

    const retrySynthPrompts: string[] = [];
    const retryFake = new FakeLlm().onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["concepts/release-window"], relevant: true };
      const prompt = call.prompt ?? "";
      retrySynthPrompts.push(prompt);
      if (!prompt.includes("LEGACY_WINDOW_FLAG")) {
        return { answer: "", grounded: false, usedSlugs: [], gaps: ["主文未提及紧急开关名"] };
      }
      return { answer: "紧急开关名为 `LEGACY_WINDOW_FLAG`（[[concepts/release-window]]）。", grounded: true, usedSlugs: ["concepts/release-window"], gaps: [] };
    });
    const retryRes = await ask([store], "发布窗口的紧急开关叫什么？", {}, { client: retryFake });
    expect(retryRes.source).toBe("knowledge");
    expect(retryRes.answer).toContain("LEGACY_WINDOW_FLAG");
    expect(retrySynthPrompts).toHaveLength(2);
    expect(retrySynthPrompts[0]).not.toContain("LEGACY_WINDOW_FLAG");
    expect(retrySynthPrompts[1]).toContain('sourceDetailsIncluded="true"');
    expect(retrySynthPrompts[1]).toContain("LEGACY_WINDOW_FLAG");

    const historySynthPrompts: string[] = [];
    const historyFake = new FakeLlm().onJSON((call) => {
      const props = (call.schema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("relevant" in props) return { slugs: ["concepts/release-window"], relevant: true };
      historySynthPrompts.push(call.prompt ?? "");
      return { answer: "历史版本为周五 18:00（[[concepts/release-window]]）。", grounded: true, usedSlugs: ["concepts/release-window"], gaps: [] };
    });
    const historyRes = await ask([store], "发布窗口的历史版本是什么？", {}, { client: historyFake });
    expect(historyRes.source).toBe("knowledge");
    expect(historySynthPrompts).toHaveLength(1);
    expect(historySynthPrompts[0]).toContain('sourceDetailsIncluded="true"');
    expect(historySynthPrompts[0]).toContain("周五 18:00");
  });
});
