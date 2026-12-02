import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { durableFsyncSync, writeAtomicStateFile } from "./durable-file.ts";

test("regular-file fsync failures are never treated as an unsupported directory sync", () => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ha-durable-file-"));
  const path = join(dir, "data.json");
  writeFileSync(path, "{}", "utf8");
  const descriptor = openSync(path, "r");
  try {
    expect(() => durableFsyncSync(descriptor)).toThrow();
  } finally {
    closeSync(descriptor);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeAtomicStateFile atomically replaces existing content without leaving temp files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-atomic-state-"));
  const target = join(dir, "nested", "state.json");
  try {
    writeAtomicStateFile(target, '{"version":1}');
    expect(readFileSync(target, "utf8")).toBe('{"version":1}');
    writeAtomicStateFile(target, '{"version":2}', { dirMode: 0o755, fileMode: 0o644 });
    expect(readFileSync(target, "utf8")).toBe('{"version":2}');
    expect(readdirSync(join(dir, "nested"))).toEqual(["state.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
