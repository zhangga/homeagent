import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { buildWindowsTray, createWindowsTrayBuildPlan } from "./build-windows-tray.ts";

function needsRebuild(exePath: string, inputs: string[]): boolean {
  if (!existsSync(exePath)) return true;
  const exeMtime = statSync(exePath).mtimeMs;
  return inputs.some((file) => existsSync(file) && statSync(file).mtimeMs > exeMtime);
}

async function main(): Promise<void> {
  if (process.platform !== "win32") {
    console.error("HomeAgent 托盘启动脚本仅支持 Windows；macOS 请使用 `bun run service install` 或打包后的 HomeAgent.app。");
    process.exitCode = 1;
    return;
  }

  const repoRoot = resolve(import.meta.dir, "..");
  const plan = createWindowsTrayBuildPlan(repoRoot);
  const rebuildInputs = [
    plan.sourcePath,
    join(repoRoot, "scripts", "build-windows-tray.ts"),
    ...plan.iconPngPaths,
  ];

  if (needsRebuild(plan.exePath, rebuildInputs)) {
    console.log("正在构建 HomeAgent Windows 托盘应用...");
    await buildWindowsTray({ repoRoot });
  }

  const passthroughArgs = process.argv.slice(2);
  const child = spawn(
    plan.exePath,
    ["--repo", repoRoot, ...passthroughArgs],
    {
      cwd: repoRoot,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    },
  );
  child.unref();
  console.log(`HomeAgent 托盘应用已在后台启动（${plan.exePath}），现在可以关闭当前终端窗口。`);
}

if (import.meta.main) {
  await main();
}
