import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const WEB_SRC_DIR = join(import.meta.dir, "..");

function collectViewSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "ui") continue;
      results.push(...collectViewSourceFiles(full));
      continue;
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    if (entry.name === "brand-mark.ts") continue;
    results.push(full);
  }
  return results.sort();
}

describe("P2 web stylesheet guardrail", () => {
  const files = collectViewSourceFiles(WEB_SRC_DIR);

  test("scans all view source modules outside packages/web/src/ui/", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  test("forbids per-view <style> blocks, inline style attributes, and hardcoded hex colors", () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(WEB_SRC_DIR, file).split(sep).join("/");
      const content = readFileSync(file, "utf8");
      const styleTags = content.match(/<style\b/giu);
      if (styleTags) {
        violations.push(`${rel}: ${styleTags.length} <style> tag(s)`);
      }
      const inlineStyles = content.match(/\bstyle\s*=\s*["']/giu);
      if (inlineStyles) {
        violations.push(`${rel}: ${inlineStyles.length} inline style attribute(s)`);
      }
      const hexColors = content.match(/#[0-9a-fA-F]{6}\b/gu);
      if (hexColors) {
        violations.push(`${rel}: hardcoded hex color(s) ${[...new Set(hexColors)].join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
