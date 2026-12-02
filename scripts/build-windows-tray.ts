import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface WindowsTrayBuildPlan {
  repoRoot: string;
  sourcePath: string;
  icoPath: string;
  exePath: string;
  iconPngPaths: string[];
}

export interface PngIconInput {
  width: number;
  height: number;
  bytes: Uint8Array;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

export const WINDOWS_TRAY_ICON_PNG_FILES = [
  "assets/macos/AppIcon.iconset/icon_16x16.png",
  "assets/macos/AppIcon.iconset/icon_32x32.png",
  "assets/macos/AppIcon.iconset/icon_128x128.png",
  "assets/macos/AppIcon.iconset/icon_256x256.png",
] as const;

export function createWindowsTrayBuildPlan(
  repoRoot = resolve(import.meta.dir, ".."),
): WindowsTrayBuildPlan {
  const root = resolve(repoRoot);
  return {
    repoRoot: root,
    sourcePath: join(root, "assets", "windows", "HomeAgentTray.cs"),
    icoPath: join(root, "dist", "HomeAgent.ico"),
    exePath: join(root, "dist", "HomeAgentTray.exe"),
    iconPngPaths: WINDOWS_TRAY_ICON_PNG_FILES.map((rel) => join(root, rel)),
  };
}

export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 24) {
    throw new Error("PNG input is too small to contain an IHDR header");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature");
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width < 1 || width > 256 || height < 1 || height > 256) {
    throw new Error(`Unsupported ICO PNG dimensions: ${width}x${height}`);
  }
  return { width, height };
}

/**
 * Assemble a standard Windows multi-resolution .ico file using PNG-encoded
 * frames (supported natively since Windows Vista).
 */
export function buildIcoFromPngs(frames: PngIconInput[]): Uint8Array {
  if (frames.length === 0) {
    throw new Error("At least one PNG frame is required to build an ICO file");
  }
  const headerSize = 6;
  const entrySize = 16;
  const directorySize = headerSize + frames.length * entrySize;
  const totalBytes = frames.reduce((sum, frame) => sum + frame.bytes.byteLength, directorySize);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // ICONDIR header
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type = ICO
  view.setUint16(4, frames.length, true); // image count

  let offset = directorySize;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const entryOffset = headerSize + i * entrySize;
    out[entryOffset] = frame.width === 256 ? 0 : frame.width;
    out[entryOffset + 1] = frame.height === 256 ? 0 : frame.height;
    out[entryOffset + 2] = 0; // palette colors
    out[entryOffset + 3] = 0; // reserved
    view.setUint16(entryOffset + 4, 1, true); // color planes
    view.setUint16(entryOffset + 6, 32, true); // bits per pixel
    view.setUint32(entryOffset + 8, frame.bytes.byteLength, true);
    view.setUint32(entryOffset + 12, offset, true);
    out.set(frame.bytes, offset);
    offset += frame.bytes.byteLength;
  }

  return out;
}

export function findWindowsCscPath(
  options: {
    windir?: string;
    exists?: (path: string) => boolean;
  } = {},
): string | undefined {
  const windir = options.windir ?? process.env.WINDIR ?? "C:\\Windows";
  const exists = options.exists ?? existsSync;
  const candidates = [
    join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  return candidates.find((candidate) => exists(candidate));
}

export async function buildWindowsTray(
  options: {
    repoRoot?: string;
    platform?: NodeJS.Platform;
  } = {},
): Promise<WindowsTrayBuildPlan> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new Error("build:windows-tray must be run on Windows (win32)");
  }

  const plan = createWindowsTrayBuildPlan(options.repoRoot);
  if (!existsSync(plan.sourcePath)) {
    throw new Error(`Windows tray source not found: ${plan.sourcePath}`);
  }

  const cscPath = findWindowsCscPath();
  if (!cscPath) {
    throw new Error("Windows .NET Framework 4.x csc.exe was not found under %WINDIR%\\Microsoft.NET");
  }

  const frames: PngIconInput[] = plan.iconPngPaths.map((pngPath) => {
    if (!existsSync(pngPath)) {
      throw new Error(`Brand icon PNG missing: ${pngPath}`);
    }
    const bytes = new Uint8Array(readFileSync(pngPath));
    const { width, height } = readPngDimensions(bytes);
    return { width, height, bytes };
  });

  mkdirSync(dirname(plan.exePath), { recursive: true });
  writeFileSync(plan.icoPath, buildIcoFromPngs(frames));

  const argv = [
    cscPath,
    "/nologo",
    "/optimize+",
    "/target:winexe",
    "/platform:anycpu",
    "/utf8output",
    `/win32icon:${plan.icoPath}`,
    `/out:${plan.exePath}`,
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll",
    plan.sourcePath,
  ];

  const proc = Bun.spawn(argv, {
    cwd: plan.repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`csc.exe failed (${code}):\n${(stderr || stdout).trim()}`);
  }
  return plan;
}

if (import.meta.main) {
  const plan = await buildWindowsTray();
  console.log(`Built Windows tray app:\n  exe: ${plan.exePath}\n  ico: ${plan.icoPath}`);
}
