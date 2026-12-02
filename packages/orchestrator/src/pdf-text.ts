import { inflateRawSync, inflateSync } from "node:zlib";
import { MAX_MATERIAL_BYTES } from "@homeagent/shared";

const MAX_PDF_OBJECTS = 5_000;
const MAX_PDF_PAGES = 2_000;
const MAX_PDF_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_PDF_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_PDF_TEXT_BYTES = 20 * 1024 * 1024;
const MAX_XOBJECT_DEPTH = 5;

interface PdfObject {
  dict: string;
  body: string;
  stream?: Uint8Array;
}

interface ToUnicodeMap {
  entries: Map<string, string>;
  codeLengths: number[];
}

interface PdfContext {
  objects: Map<number, PdfObject>;
  decompressedBytes: number;
  streamCache: Map<number, Uint8Array | null>;
  cmapCache: Map<number, ToUnicodeMap | null>;
}

/**
 * Pure-TypeScript bounded PDF text-layer extractor used as a cross-platform
 * fallback on Windows and Linux when native macOS PDFKit is unavailable.
 * Returns null for encrypted, scanned/image-only, or unparseable PDFs.
 */
export function extractPdfTextLayer(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MATERIAL_BYTES) return null;
  const headerProbe = latin1(bytes.subarray(0, Math.min(bytes.byteLength, 1024)));
  const pdfOffset = headerProbe.indexOf("%PDF-");
  if (pdfOffset < 0) return null;

  const rawText = latin1(bytes);
  if (/\/Encrypt\b/u.test(rawText)) return null;

  const ctx: PdfContext = {
    objects: new Map(),
    decompressedBytes: 0,
    streamCache: new Map(),
    cmapCache: new Map(),
  };

  parseIndirectObjects(bytes, rawText, ctx);
  expandObjectStreams(ctx);

  const pageIds = collectPageOrder(ctx);
  if (pageIds.length === 0) return null;

  const pagesText: string[] = [];
  let totalTextBytes = 0;
  for (const pageId of pageIds.slice(0, MAX_PDF_PAGES)) {
    const pageObj = ctx.objects.get(pageId);
    if (!pageObj) continue;
    const resourcesDict = resolvePageResources(ctx, pageId);
    const fonts = resolveFontMap(ctx, resourcesDict);
    const xobjects = resolveXObjectMap(ctx, resourcesDict);
    const contentIds = resolvePageContentRefs(ctx, pageObj.dict);
    if (contentIds.length === 0) continue;

    const chunks: string[] = [];
    for (const contentId of contentIds) {
      const streamBytes = readObjectStream(ctx, contentId);
      if (!streamBytes) continue;
      chunks.push(latin1(streamBytes));
    }
    if (chunks.length === 0) continue;
    const pageText = extractContentStreamText(chunks.join("\n"), fonts, xobjects, ctx, 0).trim();
    if (!pageText) continue;
    totalTextBytes += Buffer.byteLength(pageText, "utf8");
    if (totalTextBytes > MAX_PDF_TEXT_BYTES) return null;
    pagesText.push(pageText);
  }

  const combined = pagesText.join("\n\n").trim();
  return combined || null;
}

function latin1(bytes: Uint8Array): string {
  let out = "";
  const chunk = 32_768;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.byteLength, i + chunk)));
  }
  return out;
}

function parseIndirectObjects(bytes: Uint8Array, text: string, ctx: PdfContext): void {
  const headerRe = /(?:^|[\r\n\s])(\d{1,9})\s+(\d{1,5})\s+obj\b/gu;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(text)) !== null) {
    if (ctx.objects.size >= MAX_PDF_OBJECTS) break;
    const objNum = Number(match[1]);
    if (!Number.isSafeInteger(objNum) || objNum <= 0) continue;
    const bodyStart = match.index + match[0].length;
    const endObjIndex = findEndObj(text, bodyStart);
    if (endObjIndex < 0) continue;

    const rawBody = text.slice(bodyStart, endObjIndex);
    const streamKw = findStreamKeyword(rawBody);
    if (streamKw >= 0) {
      const dictPart = rawBody.slice(0, streamKw).trim();
      let dataStart = bodyStart + streamKw + 6; // length of "stream"
      if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
      else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;

      let dataEnd = -1;
      const declaredLength = parseDirectLength(dictPart);
      if (declaredLength !== undefined && dataStart + declaredLength <= bytes.byteLength) {
        const after = text.slice(dataStart + declaredLength, Math.min(text.length, dataStart + declaredLength + 32));
        if (/^\s*endstream\b/u.test(after)) {
          dataEnd = dataStart + declaredLength;
        }
      }
      if (dataEnd < 0) {
        const endStreamPos = text.indexOf("endstream", dataStart);
        if (endStreamPos >= dataStart) {
          dataEnd = endStreamPos;
          if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) dataEnd -= 1;
          if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;
        }
      }
      if (dataEnd >= dataStart) {
        ctx.objects.set(objNum, {
          dict: extractOuterDict(dictPart),
          body: dictPart,
          stream: bytes.subarray(dataStart, dataEnd),
        });
        const afterStream = text.indexOf("endobj", dataEnd);
        if (afterStream >= 0) headerRe.lastIndex = afterStream + 6;
        continue;
      }
    }

    const trimmed = rawBody.trim();
    ctx.objects.set(objNum, {
      dict: extractOuterDict(trimmed),
      body: trimmed,
    });
    headerRe.lastIndex = endObjIndex + 6;
  }
}

function findEndObj(text: string, from: number): number {
  const streamPos = text.indexOf("stream", from);
  const endObjPos = text.indexOf("endobj", from);
  if (endObjPos < 0) return -1;
  if (streamPos >= 0 && streamPos < endObjPos) {
    const endStream = text.indexOf("endstream", streamPos + 6);
    if (endStream >= 0) {
      return text.indexOf("endobj", endStream + 9);
    }
  }
  return endObjPos;
}

function findStreamKeyword(body: string): number {
  const match = /\bstream(?:\r\n|\n|\r)/u.exec(body);
  return match ? match.index : -1;
}

function parseDirectLength(dict: string): number | undefined {
  const match = /\/Length\s+(\d{1,9})(?!\s+\d+\s+R\b)/u.exec(dict);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_MATERIAL_BYTES ? value : undefined;
}

function extractOuterDict(text: string): string {
  const start = text.indexOf("<<");
  if (start < 0) return "";
  let depth = 0;
  let inString = 0;
  let escaped = false;
  for (let i = start; i < text.length - 1; i += 1) {
    const ch = text[i]!;
    if (inString > 0) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "(") {
        inString += 1;
      } else if (ch === ")") {
        inString -= 1;
      }
      continue;
    }
    if (ch === "(") {
      inString = 1;
      continue;
    }
    if (ch === "<" && text[i + 1] === "<") {
      depth += 1;
      i += 1;
    } else if (ch === ">" && text[i + 1] === ">") {
      depth -= 1;
      i += 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

function expandObjectStreams(ctx: PdfContext): void {
  for (const [objNum, obj] of [...ctx.objects.entries()]) {
    if (!obj.stream || !/\/Type\s*\/ObjStm\b/u.test(obj.dict)) continue;
    const countMatch = /\/N\s+(\d{1,5})/u.exec(obj.dict);
    const firstMatch = /\/First\s+(\d{1,8})/u.exec(obj.dict);
    if (!countMatch || !firstMatch) continue;
    const count = Number(countMatch[1]);
    const first = Number(firstMatch[1]);
    const decoded = readObjectStream(ctx, objNum);
    if (!decoded || first <= 0 || first > decoded.byteLength) continue;
    const header = latin1(decoded.subarray(0, first)).trim().split(/\s+/u);
    const bodyText = latin1(decoded.subarray(first));
    const pairs: Array<{ id: number; offset: number }> = [];
    for (let i = 0; i + 1 < header.length && pairs.length < count; i += 2) {
      const id = Number(header[i]);
      const offset = Number(header[i + 1]);
      if (Number.isSafeInteger(id) && Number.isSafeInteger(offset) && offset >= 0 && offset <= bodyText.length) {
        pairs.push({ id, offset });
      }
    }
    for (let i = 0; i < pairs.length; i += 1) {
      if (ctx.objects.size >= MAX_PDF_OBJECTS) break;
      const entry = pairs[i]!;
      const nextOffset = i + 1 < pairs.length ? pairs[i + 1]!.offset : bodyText.length;
      if (ctx.objects.has(entry.id) || nextOffset < entry.offset) continue;
      const slice = bodyText.slice(entry.offset, nextOffset).trim();
      ctx.objects.set(entry.id, {
        dict: extractOuterDict(slice),
        body: slice,
      });
    }
  }
}

function readObjectStream(ctx: PdfContext, objNum: number): Uint8Array | null {
  if (ctx.streamCache.has(objNum)) return ctx.streamCache.get(objNum)!;
  const obj = ctx.objects.get(objNum);
  if (!obj?.stream) {
    ctx.streamCache.set(objNum, null);
    return null;
  }
  const filters = parseFilters(obj.dict);
  let data: Uint8Array = obj.stream;
  for (const filter of filters) {
    if (filter === "FlateDecode" || filter === "Fl") {
      const remaining = Math.min(
        MAX_PDF_STREAM_BYTES,
        MAX_PDF_TOTAL_DECOMPRESSED_BYTES - ctx.decompressedBytes,
      );
      if (remaining <= 0) {
        ctx.streamCache.set(objNum, null);
        return null;
      }
      let inflated: Buffer;
      try {
        inflated = inflateSync(data, { maxOutputLength: remaining });
      } catch {
        try {
          inflated = inflateRawSync(data, { maxOutputLength: remaining });
        } catch {
          ctx.streamCache.set(objNum, null);
          return null;
        }
      }
      ctx.decompressedBytes += inflated.byteLength;
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      data = applyPredictorIfNeeded(data, obj.dict);
    } else if (filter === "ASCIIHexDecode" || filter === "AHx") {
      const hex = latin1(data).replace(/[^0-9a-fA-F]/gu, "");
      const out = new Uint8Array(Math.ceil(hex.length / 2));
      for (let i = 0; i < hex.length; i += 2) {
        out[i >> 1] = parseInt(hex.slice(i, i + 2).padEnd(2, "0"), 16);
      }
      data = out;
    } else {
      ctx.streamCache.set(objNum, null);
      return null;
    }
  }
  ctx.streamCache.set(objNum, data);
  return data;
}

function parseFilters(dict: string): string[] {
  const arrayMatch = /\/Filter\s*\[([^\]]+)\]/u.exec(dict);
  if (arrayMatch) {
    return [...arrayMatch[1]!.matchAll(/\/([A-Za-z0-9]+)/gu)].map((m) => m[1]!);
  }
  const singleMatch = /\/Filter\s*\/([A-Za-z0-9]+)/u.exec(dict);
  return singleMatch ? [singleMatch[1]!] : [];
}

function applyPredictorIfNeeded(data: Uint8Array, dict: string): Uint8Array {
  const predMatch = /\/Predictor\s+(\d+)/u.exec(dict);
  if (!predMatch) return data;
  const predictor = Number(predMatch[1]);
  if (predictor < 10 || predictor > 15) return data;
  const colsMatch = /\/Columns\s+(\d+)/u.exec(dict);
  const cols = colsMatch ? Number(colsMatch[1]) : 1;
  if (!Number.isSafeInteger(cols) || cols <= 0 || cols > 65_536) return data;
  const stride = cols + 1;
  if (data.byteLength % stride !== 0) return data;
  const rows = data.byteLength / stride;
  const out = new Uint8Array(rows * cols);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * stride]!;
    const rowIn = r * stride + 1;
    const rowOut = r * cols;
    const prevOut = (r - 1) * cols;
    for (let c = 0; c < cols; c += 1) {
      const raw = data[rowIn + c]!;
      const left = c > 0 ? out[rowOut + c - 1]! : 0;
      const up = r > 0 ? out[prevOut + c]! : 0;
      const upLeft = r > 0 && c > 0 ? out[prevOut + c - 1]! : 0;
      if (type === 0) out[rowOut + c] = raw;
      else if (type === 1) out[rowOut + c] = (raw + left) & 0xff;
      else if (type === 2) out[rowOut + c] = (raw + up) & 0xff;
      else if (type === 3) out[rowOut + c] = (raw + ((left + up) >> 1)) & 0xff;
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const chosen = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        out[rowOut + c] = (raw + chosen) & 0xff;
      } else {
        return data;
      }
    }
  }
  return out;
}

function collectPageOrder(ctx: PdfContext): number[] {
  let rootPagesId: number | undefined;
  for (const [, obj] of ctx.objects) {
    if (/\/Type\s*\/Catalog\b/u.test(obj.dict)) {
      const m = /\/Pages\s+(\d+)\s+\d+\s+R\b/u.exec(obj.dict);
      if (m) {
        rootPagesId = Number(m[1]);
        break;
      }
    }
  }

  const ordered: number[] = [];
  const visited = new Set<number>();
  const walk = (id: number) => {
    if (visited.has(id) || ordered.length >= MAX_PDF_PAGES) return;
    visited.add(id);
    const obj = ctx.objects.get(id);
    if (!obj) return;
    if (/\/Type\s*\/Pages\b/u.test(obj.dict)) {
      const kids = extractNamedArray(obj.dict, "Kids");
      if (kids) {
        for (const ref of kids.matchAll(/(\d+)\s+\d+\s+R\b/gu)) {
          walk(Number(ref[1]));
        }
      }
      return;
    }
    if (/\/Type\s*\/Page\b(?!s)/u.test(obj.dict)) {
      ordered.push(id);
    }
  };

  if (rootPagesId !== undefined) walk(rootPagesId);
  if (ordered.length > 0) return ordered;

  for (const [id, obj] of ctx.objects) {
    if (/\/Type\s*\/Page\b(?!s)/u.test(obj.dict)) ordered.push(id);
  }
  return ordered;
}

function resolvePageResources(ctx: PdfContext, pageId: number): string {
  const visited = new Set<number>();
  let currentId: number | undefined = pageId;
  while (currentId !== undefined && !visited.has(currentId)) {
    visited.add(currentId);
    const obj = ctx.objects.get(currentId);
    if (!obj) break;
    const inlineResources = extractNamedDict(obj.dict, "Resources");
    if (inlineResources) return inlineResources;
    const refMatch = /\/Resources\s+(\d+)\s+\d+\s+R\b/u.exec(obj.dict);
    if (refMatch) {
      const target = ctx.objects.get(Number(refMatch[1]));
      if (target?.dict) return target.dict;
    }
    const parentMatch = /\/Parent\s+(\d+)\s+\d+\s+R\b/u.exec(obj.dict);
    currentId = parentMatch ? Number(parentMatch[1]) : undefined;
  }
  return "";
}

function resolvePageContentRefs(ctx: PdfContext, pageDict: string): number[] {
  const arrayBody = extractNamedArray(pageDict, "Contents");
  if (arrayBody) {
    return [...arrayBody.matchAll(/(\d+)\s+\d+\s+R\b/gu)].map((m) => Number(m[1]));
  }
  const singleRef = /\/Contents\s+(\d+)\s+\d+\s+R\b/u.exec(pageDict);
  if (!singleRef) return [];
  const targetId = Number(singleRef[1]);
  const target = ctx.objects.get(targetId);
  if (target && !target.stream && target.body.startsWith("[")) {
    return [...target.body.matchAll(/(\d+)\s+\d+\s+R\b/gu)].map((m) => Number(m[1]));
  }
  return [targetId];
}

function resolveFontMap(ctx: PdfContext, resourcesDict: string): Map<string, ToUnicodeMap | null> {
  const out = new Map<string, ToUnicodeMap | null>();
  if (!resourcesDict) return out;
  let fontDict = extractNamedDict(resourcesDict, "Font");
  if (!fontDict) {
    const ref = /\/Font\s+(\d+)\s+\d+\s+R\b/u.exec(resourcesDict);
    if (ref) fontDict = ctx.objects.get(Number(ref[1]))?.dict ?? "";
  }
  if (!fontDict) return out;
  for (const m of fontDict.matchAll(/\/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R\b/gu)) {
    out.set(m[1]!, resolveFontToUnicode(ctx, Number(m[2])));
  }
  return out;
}

function resolveXObjectMap(ctx: PdfContext, resourcesDict: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!resourcesDict) return out;
  let xobjDict = extractNamedDict(resourcesDict, "XObject");
  if (!xobjDict) {
    const ref = /\/XObject\s+(\d+)\s+\d+\s+R\b/u.exec(resourcesDict);
    if (ref) xobjDict = ctx.objects.get(Number(ref[1]))?.dict ?? "";
  }
  if (!xobjDict) return out;
  for (const m of xobjDict.matchAll(/\/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R\b/gu)) {
    out.set(m[1]!, Number(m[2]));
  }
  return out;
}

function resolveFontToUnicode(ctx: PdfContext, fontObjId: number): ToUnicodeMap | null {
  if (ctx.cmapCache.has(fontObjId)) return ctx.cmapCache.get(fontObjId)!;
  ctx.cmapCache.set(fontObjId, null);
  const fontObj = ctx.objects.get(fontObjId);
  if (!fontObj) return null;
  let cmapRef = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/u.exec(fontObj.dict);
  if (!cmapRef) {
    const descMatch = /\/DescendantFonts\s*\[\s*(\d+)\s+\d+\s+R/u.exec(fontObj.dict);
    if (descMatch) {
      const desc = ctx.objects.get(Number(descMatch[1]));
      if (desc) cmapRef = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/u.exec(desc.dict);
    }
  }
  if (!cmapRef) return null;
  const cmapBytes = readObjectStream(ctx, Number(cmapRef[1]));
  if (!cmapBytes) return null;
  const parsed = parseToUnicodeCMap(latin1(cmapBytes));
  ctx.cmapCache.set(fontObjId, parsed);
  return parsed;
}

function parseToUnicodeCMap(text: string): ToUnicodeMap | null {
  const entries = new Map<string, string>();
  const lengths = new Set<number>();

  for (const section of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
    for (const pair of section[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/gu)) {
      const src = pair[1]!.toUpperCase();
      const dst = decodeUtf16BeHex(pair[2]!);
      if (dst) {
        entries.set(src, dst);
        lengths.add(src.length);
      }
    }
  }

  for (const section of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
    const body = section[1]!;
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/gu;
    let m: RegExpExecArray | null;
    while ((m = rangeRe.exec(body)) !== null) {
      const startHex = m[1]!.toUpperCase();
      const endHex = m[2]!.toUpperCase();
      const width = startHex.length;
      const start = parseInt(startHex, 16);
      const end = parseInt(endHex, 16);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > 65_536) continue;
      lengths.add(width);
      if (m[3]) {
        const baseDst = decodeUtf16BeHex(m[3]!);
        if (!baseDst) continue;
        const baseCodePoint = baseDst.codePointAt(0);
        if (baseCodePoint === undefined) continue;
        const prefix = baseDst.length > (baseCodePoint > 0xffff ? 2 : 1)
          ? baseDst.slice(0, baseDst.length - 1)
          : "";
        const lastUnit = baseDst.charCodeAt(baseDst.length - 1);
        for (let code = start; code <= end; code += 1) {
          const key = code.toString(16).toUpperCase().padStart(width, "0");
          const mapped = prefix
            ? prefix + String.fromCharCode((lastUnit + (code - start)) & 0xffff)
            : safeFromCodePoint(baseCodePoint + (code - start));
          if (mapped) entries.set(key, mapped);
        }
      } else if (m[4]) {
        const targets = [...m[4].matchAll(/<([0-9a-fA-F]+)>/gu)];
        for (let i = 0; i < targets.length && start + i <= end; i += 1) {
          const key = (start + i).toString(16).toUpperCase().padStart(width, "0");
          const dst = decodeUtf16BeHex(targets[i]![1]!);
          if (dst) entries.set(key, dst);
        }
      }
    }
  }

  if (entries.size === 0) return null;
  const codeLengths = [...lengths].sort((a, b) => b - a);
  return { entries, codeLengths };
}

function safeFromCodePoint(cp: number): string {
  if (cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}

function decodeUtf16BeHex(hex: string): string {
  const clean = hex.replace(/\s+/gu, "");
  if (clean.length < 2) return "";
  if (clean.length === 2) {
    return String.fromCharCode(parseInt(clean, 16));
  }
  const padded = clean.length % 4 === 0 ? clean : clean.padStart(Math.ceil(clean.length / 4) * 4, "0");
  const units: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    units.push(parseInt(padded.slice(i, i + 4), 16));
  }
  return String.fromCharCode(...units);
}

function extractNamedDict(dict: string, key: string): string {
  const re = new RegExp(`\\/${key}\\s*<<`, "u");
  const m = re.exec(dict);
  if (!m) return "";
  return extractOuterDict(dict.slice(m.index + m[0].length - 2));
}

function extractNamedArray(dict: string, key: string): string | undefined {
  const re = new RegExp(`\\/${key}\\s*\\[`, "u");
  const m = re.exec(dict);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  let depth = 1;
  for (let i = start; i < dict.length; i += 1) {
    const ch = dict[i]!;
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return dict.slice(start, i);
    }
  }
  return undefined;
}

type StreamToken =
  | { kind: "str"; bytes: Uint8Array }
  | { kind: "name"; value: string }
  | { kind: "num"; value: number }
  | { kind: "array"; items: StreamToken[] }
  | { kind: "op"; value: string };

function tokenizeContentStream(src: string): StreamToken[] {
  const tokens: StreamToken[] = [];
  let i = 0;
  const len = src.length;

  const readToken = (): StreamToken | undefined => {
    while (i < len) {
      const ch = src[i]!;
      if (ch === "%") {
        while (i < len && src[i] !== "\n" && src[i] !== "\r") i += 1;
        continue;
      }
      if (ch <= " ") {
        i += 1;
        continue;
      }
      if (ch === "(") {
        return { kind: "str", bytes: readLiteralString() };
      }
      if (ch === "<") {
        if (src[i + 1] === "<") {
          skipDict();
          continue;
        }
        return { kind: "str", bytes: readHexString() };
      }
      if (ch === "[") {
        i += 1;
        const items: StreamToken[] = [];
        while (i < len) {
          while (i < len && src[i]! <= " ") i += 1;
          if (i >= len || src[i] === "]") {
            i += 1;
            break;
          }
          const next = readToken();
          if (next) items.push(next);
          else break;
        }
        return { kind: "array", items };
      }
      if (ch === "]") {
        i += 1;
        return undefined;
      }
      if (ch === "/") {
        i += 1;
        const start = i;
        while (i < len && !isDelimiter(src[i]!)) i += 1;
        return { kind: "name", value: src.slice(start, i) };
      }
      const start = i;
      while (i < len && !isDelimiter(src[i]!)) i += 1;
      const word = src.slice(start, i);
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(word)) {
        return { kind: "num", value: Number(word) };
      }
      return { kind: "op", value: word };
    }
    return undefined;
  };

  const readLiteralString = (): Uint8Array => {
    i += 1; // skip '('
    const out: number[] = [];
    let depth = 1;
    while (i < len && depth > 0) {
      const ch = src[i]!;
      if (ch === "\\") {
        i += 1;
        if (i >= len) break;
        const esc = src[i]!;
        if (esc === "n") out.push(0x0a);
        else if (esc === "r") out.push(0x0d);
        else if (esc === "t") out.push(0x09);
        else if (esc === "b") out.push(0x08);
        else if (esc === "f") out.push(0x0c);
        else if (esc === "\r") {
          if (src[i + 1] === "\n") i += 1;
        } else if (esc === "\n") {
          // line continuation
        } else if (esc >= "0" && esc <= "7") {
          let oct = esc;
          if (src[i + 1] && src[i + 1]! >= "0" && src[i + 1]! <= "7") {
            i += 1;
            oct += src[i]!;
            if (src[i + 1] && src[i + 1]! >= "0" && src[i + 1]! <= "7") {
              i += 1;
              oct += src[i]!;
            }
          }
          out.push(parseInt(oct, 8) & 0xff);
        } else {
          out.push(esc.charCodeAt(0) & 0xff);
        }
        i += 1;
        continue;
      }
      if (ch === "(") {
        depth += 1;
        out.push(0x28);
      } else if (ch === ")") {
        depth -= 1;
        if (depth > 0) out.push(0x29);
      } else {
        out.push(ch.charCodeAt(0) & 0xff);
      }
      i += 1;
    }
    return Uint8Array.from(out);
  };

  const readHexString = (): Uint8Array => {
    i += 1; // skip '<'
    let hex = "";
    while (i < len && src[i] !== ">") {
      const ch = src[i]!;
      if ((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F")) {
        hex += ch;
      }
      i += 1;
    }
    if (src[i] === ">") i += 1;
    const out = new Uint8Array(Math.ceil(hex.length / 2));
    for (let j = 0; j < hex.length; j += 2) {
      out[j >> 1] = parseInt(hex.slice(j, j + 2).padEnd(2, "0"), 16);
    }
    return out;
  };

  const skipDict = (): void => {
    let depth = 0;
    while (i < len - 1) {
      if (src[i] === "<" && src[i + 1] === "<") {
        depth += 1;
        i += 2;
      } else if (src[i] === ">" && src[i + 1] === ">") {
        depth -= 1;
        i += 2;
        if (depth <= 0) return;
      } else {
        i += 1;
      }
    }
    i = len;
  };

  while (i < len) {
    const token = readToken();
    if (token) tokens.push(token);
  }
  return tokens;
}

function isDelimiter(ch: string): boolean {
  return ch <= " " || ch === "(" || ch === ")" || ch === "<" || ch === ">"
    || ch === "[" || ch === "]" || ch === "/" || ch === "%";
}

function extractContentStreamText(
  streamText: string,
  fonts: Map<string, ToUnicodeMap | null>,
  xobjects: Map<string, number>,
  ctx: PdfContext,
  depth: number,
): string {
  const tokens = tokenizeContentStream(streamText);
  const operands: StreamToken[] = [];
  const parts: string[] = [];
  let inText = false;
  let activeFont: ToUnicodeMap | null = null;
  let lastY: number | undefined;

  const pushNewline = () => {
    if (parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
      parts.push("\n");
    }
  };

  const emitBytes = (raw: Uint8Array) => {
    const decoded = decodePdfString(raw, activeFont);
    if (decoded) parts.push(decoded);
  };

  for (const token of tokens) {
    if (token.kind !== "op") {
      operands.push(token);
      if (operands.length > 32) operands.shift();
      continue;
    }
    const op = token.value;
    if (op === "BT") {
      inText = true;
      lastY = undefined;
    } else if (op === "ET") {
      inText = false;
      pushNewline();
    } else if (op === "Tf") {
      const fontName = operands.length >= 2 && operands[operands.length - 2]?.kind === "name"
        ? (operands[operands.length - 2] as { kind: "name"; value: string }).value
        : undefined;
      activeFont = fontName ? (fonts.get(fontName) ?? null) : null;
    } else if (inText && (op === "Td" || op === "TD")) {
      const ty = operands[operands.length - 1];
      if (ty?.kind === "num" && Math.abs(ty.value) > 0.5) pushNewline();
    } else if (inText && op === "T*") {
      pushNewline();
    } else if (inText && op === "Tm") {
      const ty = operands[operands.length - 1];
      if (ty?.kind === "num") {
        if (lastY !== undefined && Math.abs(ty.value - lastY) > 1) pushNewline();
        lastY = ty.value;
      }
    } else if (inText && op === "Tj") {
      const str = operands[operands.length - 1];
      if (str?.kind === "str") emitBytes(str.bytes);
    } else if (inText && op === "TJ") {
      const arr = operands[operands.length - 1];
      if (arr?.kind === "array") {
        for (const item of arr.items) {
          if (item.kind === "str") emitBytes(item.bytes);
          else if (item.kind === "num" && item.value <= -150) {
            const prev = parts[parts.length - 1] ?? "";
            if (prev && !/[\s\u4e00-\u9fff\u3000-\u303f]$/u.test(prev)) parts.push(" ");
          }
        }
      }
    } else if (inText && (op === "'" || op === '"')) {
      pushNewline();
      const str = operands[operands.length - 1];
      if (str?.kind === "str") emitBytes(str.bytes);
    } else if (op === "Do" && depth < MAX_XOBJECT_DEPTH) {
      const nameToken = operands[operands.length - 1];
      if (nameToken?.kind === "name") {
        const xobjId = xobjects.get(nameToken.value);
        if (xobjId !== undefined) {
          const xobj = ctx.objects.get(xobjId);
          if (xobj && /\/Subtype\s*\/Form\b/u.test(xobj.dict)) {
            const formBytes = readObjectStream(ctx, xobjId);
            if (formBytes) {
              const formRes = extractNamedDict(xobj.dict, "Resources");
              const formFonts = formRes ? new Map([...fonts, ...resolveFontMap(ctx, formRes)]) : fonts;
              const formXobjs = formRes ? new Map([...xobjects, ...resolveXObjectMap(ctx, formRes)]) : xobjects;
              const nested = extractContentStreamText(latin1(formBytes), formFonts, formXobjs, ctx, depth + 1);
              if (nested) {
                pushNewline();
                parts.push(nested);
              }
            }
          }
        }
      }
    }
    operands.length = 0;
  }

  return parts.join("").replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

function decodePdfString(raw: Uint8Array, cmap: ToUnicodeMap | null): string {
  if (raw.byteLength === 0) return "";
  if (cmap) {
    let hex = "";
    for (let i = 0; i < raw.byteLength; i += 1) {
      hex += raw[i]!.toString(16).toUpperCase().padStart(2, "0");
    }
    let out = "";
    let pos = 0;
    while (pos < hex.length) {
      let matched = false;
      for (const codeLen of cmap.codeLengths) {
        if (pos + codeLen <= hex.length) {
          const key = hex.slice(pos, pos + codeLen);
          const mapped = cmap.entries.get(key);
          if (mapped !== undefined) {
            out += mapped;
            pos += codeLen;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        const byte = parseInt(hex.slice(pos, pos + 2), 16);
        if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
        pos += 2;
      }
    }
    return out;
  }
  if (raw.byteLength >= 2 && raw[0] === 0xfe && raw[1] === 0xff && raw.byteLength % 2 === 0) {
    try {
      return new TextDecoder("utf-16be" as ConstructorParameters<typeof TextDecoder>[0], { fatal: true }).decode(raw.subarray(2));
    } catch {
      // Fall through to WinAnsi.
    }
  }
  try {
    return new TextDecoder("windows-1252").decode(raw);
  } catch {
    return latin1(raw);
  }
}
