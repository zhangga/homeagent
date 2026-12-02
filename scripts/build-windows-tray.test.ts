import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildIcoFromPngs,
  createWindowsTrayBuildPlan,
  findWindowsCscPath,
  readPngDimensions,
} from "./build-windows-tray.ts";

describe("Windows tray build script", () => {
  test("creates a build plan rooted at the repository with canonical brand PNGs", () => {
    const plan = createWindowsTrayBuildPlan();
    expect(plan.sourcePath.replaceAll("\\", "/")).toEndWith("/assets/windows/HomeAgentTray.cs");
    expect(plan.icoPath.replaceAll("\\", "/")).toEndWith("/dist/HomeAgent.ico");
    expect(plan.exePath.replaceAll("\\", "/")).toEndWith("/dist/HomeAgentTray.exe");
    expect(plan.iconPngPaths).toHaveLength(4);
  });

  test("assembles a valid multi-resolution PNG-in-ICO file from brand assets", () => {
    const plan = createWindowsTrayBuildPlan();
    const frames = plan.iconPngPaths.map((pngPath) => {
      const bytes = new Uint8Array(readFileSync(pngPath));
      const { width, height } = readPngDimensions(bytes);
      return { width, height, bytes };
    });

    const ico = buildIcoFromPngs(frames);
    const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);

    expect(view.getUint16(0, true)).toBe(0);
    expect(view.getUint16(2, true)).toBe(1);
    expect(view.getUint16(4, true)).toBe(4);
    // 16x16, 32x32, 128x128, and 256x256 (encoded as 0 in ICO directory)
    expect(ico[6]).toBe(16);
    expect(ico[6 + 16]).toBe(32);
    expect(ico[6 + 32]).toBe(128);
    expect(ico[6 + 48]).toBe(0);

    const firstOffset = view.getUint32(6 + 12, true);
    expect(firstOffset).toBe(6 + 4 * 16);
    expect(Array.from(ico.slice(firstOffset, firstOffset + 4))).toEqual([137, 80, 78, 71]);
  });

  test("prefers 64-bit csc.exe and falls back to 32-bit csc.exe", () => {
    const preferred = findWindowsCscPath({
      windir: "C:\\Windows",
      exists: (candidate) => candidate.includes("Framework64"),
    });
    expect(preferred).toContain("Framework64");

    const fallback = findWindowsCscPath({
      windir: "C:\\Windows",
      exists: (candidate) => !candidate.includes("Framework64") && candidate.includes("Framework"),
    });
    expect(fallback).toContain("Framework");
    expect(fallback).not.toContain("Framework64");
  });
});
