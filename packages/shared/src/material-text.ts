import { extname, posix } from "node:path";
import { SaxesParser, type SaxesTagPlain } from "saxes";
import { readZipDirectory } from "./material-zip.ts";

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".ndjson",
  ".log", ".yaml", ".yml", ".toml", ".xml", ".ini", ".conf",
]);
const OFFICE_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx"]);
const DISALLOWED_TEXT_CONTROL_RE = /[\u0000-\u0008\u000e-\u001f\u007f]/u;

function decodeStrict(encoding: "utf-16le" | "utf-16be" | "gb18030", bytes: Uint8Array): string {
  return new TextDecoder(encoding as ConstructorParameters<typeof TextDecoder>[0], { fatal: true }).decode(bytes);
}

function decodePlainText(bytes: Uint8Array): string {
  // UTF-16 BOM text files (e.g. Excel Unicode Text exports) must have even byte
  // length with at least one character after the BOM; odd-length probes like
  // [0xff, 0xfe, 0xfd] stay rejected as invalid binary/non-UTF-8 payloads.
  if (bytes.byteLength >= 4 && bytes.byteLength % 2 === 0) {
    const isLe = bytes[0] === 0xff && bytes[1] === 0xfe;
    const isBe = bytes[0] === 0xfe && bytes[1] === 0xff;
    if (isLe || isBe) {
      const decoded = decodeStrict(isLe ? "utf-16le" : "utf-16be", bytes.subarray(2));
      if (!DISALLOWED_TEXT_CONTROL_RE.test(decoded)) return decoded;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (utf8Error) {
    // Support legacy Windows Chinese GBK/GB18030 CSV/TXT files while keeping
    // binary or invalid byte sequences rejected cleanly.
    if (bytes.includes(0)) throw utf8Error;
    const decoded = decodeStrict("gb18030", bytes);
    if (DISALLOWED_TEXT_CONTROL_RE.test(decoded)) throw utf8Error;
    return decoded;
  }
}
export const MAX_MATERIAL_BYTES = 20 * 1024 * 1024;
export const MAX_MATERIAL_EXPANDED_BYTES = MAX_MATERIAL_BYTES * 20;
/** Matches the existing document handoff's maximum number of file references. */
export const MAX_MATERIAL_FILES = 1000;
export const MATERIAL_PART_CHARACTERS = 200_000;
export type MaterialTextExtractor = (name: string, bytes: Uint8Array) => string | null | Promise<string | null>;

export function isExtractableMaterial(name: string): boolean {
  const extension = extname(name).toLowerCase();
  return TEXT_EXTENSIONS.has(extension) || OFFICE_EXTENSIONS.has(extension);
}

/** Decode full source text; per-model input limits belong to the Dream cycle. */
export function extractMaterialText(name: string, bytes: Uint8Array): string | null {
  if (bytes.length > MAX_MATERIAL_BYTES) throw new Error("单个文件不能超过 20 MiB");
  const extension = extname(name).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) return decodePlainText(bytes).trim() || null;
  if (!OFFICE_EXTENSIONS.has(extension)) return null;
  const entries = new Map(readZipDirectory(bytes, MAX_MATERIAL_EXPANDED_BYTES).map(entry => [entry.path, entry]));
  let remaining = MAX_MATERIAL_EXPANDED_BYTES;
  const read = (path: string): string => {
    const entry = entries.get(path);
    if (!entry) throw new Error("Office 正文结构不完整");
    if (entry.size > remaining) throw new Error("Office 解压内容超过 400 MiB，未截断提炼");
    remaining -= entry.size;
    return new TextDecoder("utf-8", { fatal: true }).decode(entry.read());
  };
  if (extension === ".docx") {
    const paths = ["word/document.xml", ...[...entries.keys()]
      .filter(path => /^word\/(?:header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/u.test(path))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))];
    return paths.map(path => officeParagraphs(read(path))).filter(Boolean).join("\n\n").trim() || null;
  }
  const folder = extension === ".xlsx" ? "xl" : "ppt";
  const main = extension === ".xlsx" ? "workbook" : "presentation";
  const relations = new Map<string, string>();
  scanXml(read(`${folder}/_rels/${main}.xml.rels`), {
    open(tag) {
      if (localName(tag.name) === "Relationship" && tag.attributes.TargetMode !== "External") {
        const { Id, Target } = tag.attributes;
        if (Id && Target) relations.set(Id, Target.startsWith("/") ? Target.slice(1) : posix.normalize(`${folder}/${Target}`));
      }
    },
  });
  const sections: Array<{ name: string; path: string }> = [];
  scanXml(read(`${folder}/${main}.xml`), {
    open(tag) {
      const kind = localName(tag.name);
      if (kind !== (extension === ".xlsx" ? "sheet" : "sldId")) return;
      const path = relations.get(tag.attributes["r:id"] ?? "");
      if (!path) throw new Error("Office 页面关联缺失");
      sections.push({ name: tag.attributes.name ?? `幻灯片 ${sections.length + 1}`, path });
    },
  });
  if (extension === ".pptx") {
    return sections.map(section => {
      const body = officeParagraphs(read(section.path));
      const notes = pptSlideNotes(section.path, entries, read);
      return notes ? `## ${section.name}\n${body}\n\n演讲者备注：\n${notes}` : `## ${section.name}\n${body}`;
    }).join("\n\n").trim() || null;
  }
  const strings: string[] = [];
  if (entries.has("xl/sharedStrings.xml")) {
    let current = "";
    let inText = false;
    let phonetic = false;
    scanXml(read("xl/sharedStrings.xml"), {
      open(tag) {
        const name = localName(tag.name);
        if (name === "si") current = "";
        if (name === "rPh") phonetic = true;
        if (name === "t") inText = !phonetic;
      },
      text(value) { if (inText) current += value; },
      close(name) {
        if (name === "t") inText = false;
        if (name === "rPh") phonetic = false;
        if (name === "si") strings.push(current);
      },
    });
  }
  let remainingText = MAX_MATERIAL_EXPANDED_BYTES;
  return sections.map(section => `## 工作表：${section.name}\n${spreadsheetText(read(section.path), strings, value => {
    remainingText -= Buffer.byteLength(value);
    if (remainingText < 0) throw new Error("Office 正文超过 400 MiB，未截断提炼");
  })}`).join("\n\n").trim() || null;
}

interface XmlVisitor {
  open?(tag: SaxesTagPlain): void;
  text?(value: string): void;
  close?(name: string): void;
}

function localName(name: string): string { return name.split(":").at(-1)!; }

function scanXml(xml: string, visitor: XmlVisitor): void {
  const parser = new SaxesParser({ xmlns: false });
  parser.on("opentag", tag => visitor.open?.(tag));
  parser.on("text", text => visitor.text?.(text));
  parser.on("cdata", text => visitor.text?.(text));
  parser.on("closetag", tag => visitor.close?.(localName(tag.name)));
  parser.write(xml).close();
}

function officeParagraphs(xml: string): string {
  const output: string[] = [];
  let inText = false;
  scanXml(xml, {
    open(tag) {
      const name = localName(tag.name);
      if (name === "t") inText = true;
      if (name === "tab") output.push("\t");
      if (name === "br" || name === "cr") output.push("\n");
    },
    text(value) { if (inText) output.push(value); },
    close(name) {
      if (name === "t") inText = false;
      if (name === "p" || name === "tr") output.push("\n");
      if (name === "tc") output.push("\t");
    },
  });
  return output.join("").trim();
}

function pptSlideNotes(
  slidePath: string,
  entries: Map<string, { path: string }>,
  read: (path: string) => string,
): string {
  const slideDir = posix.dirname(slidePath);
  const slideFile = posix.basename(slidePath);
  const relsPath = posix.join(slideDir, "_rels", `${slideFile}.rels`);
  if (!entries.has(relsPath)) return "";
  let notesPath: string | undefined;
  scanXml(read(relsPath), {
    open(tag) {
      if (localName(tag.name) !== "Relationship" || tag.attributes.TargetMode === "External") return;
      const type = tag.attributes.Type ?? "";
      const target = tag.attributes.Target ?? "";
      if (!target) return;
      if (type.endsWith("/notesSlide") || /(?:^|\/)notesSlides\/notesSlide\d+\.xml$/iu.test(target)) {
        notesPath = target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(slideDir, target));
      }
    },
  });
  if (!notesPath || !entries.has(notesPath)) return "";
  return officeParagraphs(read(notesPath));
}

function spreadsheetText(xml: string, strings: string[], consume: (value: string) => void): string {
  const output: string[] = [];
  let cell: { ref: string; type: string; value: string; formula: string } | undefined;
  let field = "";
  scanXml(xml, {
    open(tag) {
      const name = localName(tag.name);
      if (name === "c") cell = { ref: tag.attributes.r ?? "", type: tag.attributes.t ?? "", value: "", formula: "" };
      if (cell && ["v", "t", "f"].includes(name)) field = name;
    },
    text(value) {
      if (!cell) return;
      if (field === "f") cell.formula += value;
      else if (field) cell.value += value;
    },
    close(name) {
      if (name === field) field = "";
      if (name !== "c" || !cell) return;
      let value = cell.value;
      if (cell.type === "s") {
        const index = Number(value);
        if (!/^\d+$/u.test(value) || !Number.isSafeInteger(index) || strings[index] === undefined) throw new Error("Office 共享文本引用无效");
        value = strings[index]!;
      }
      if (cell.type === "b") value = value === "1" ? "true" : "false";
      if (cell.formula) value += ` [公式：=${cell.formula}${value ? "；值为文件保存时的缓存" : "；未计算"}]`;
      const line = `${cell.ref}\t${value}`;
      consume(line);
      output.push(line);
      cell = undefined;
    },
  });
  return output.join("\n");
}

/** Lossless slices with readable boundaries and intact Unicode surrogate pairs. */
export function splitMaterialText(text: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + MATERIAL_PART_CHARACTERS, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline > start + MATERIAL_PART_CHARACTERS / 2) end = newline + 1;
      else if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** Stored representation of a quoted message, including its lossless part numbering. */
export function messageRawParts(text: string): string[] {
  return splitMaterialText(text).map((part, index, parts) => parts.length === 1
    ? part : `正文分段：${index + 1}/${parts.length}\n\n${part}`);
}
