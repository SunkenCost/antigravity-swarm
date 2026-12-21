import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { BoardMessage, MemberRecord, ViewFrame } from "./types.js";
import { countsUnread, ROLE_AUTO_RE } from "./mentions.js";

export const MAX_POSTED_FRAMES = 24;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_CAPTION_LEN = 80;

export const SHOT_RE =
  /^\s*(?:[-*]\s*)?screenshot:\s*`?((?:\/|[A-Za-z]:[\\/])[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;

const ALLOWED_EXTS = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

function isTaskWorker(agent: string, members: Record<string, MemberRecord>): boolean {
  if (agent === "coordinator") return false;
  if (ROLE_AUTO_RE.test(agent)) return false;
  const rec = members[agent];
  if (rec && (rec.role === "coordinator" || rec.role === "narrator" || rec.role === "monitor")) {
    return false;
  }
  return true;
}

export function extractPostedFrames(
  messages: BoardMessage[],
  members: Record<string, MemberRecord>,
): ViewFrame[] {
  const byPath = new Map<string, ViewFrame>();

  for (const msg of messages) {
    if (!countsUnread(msg)) continue;
    if (!isTaskWorker(msg.agent, members)) continue;

    SHOT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SHOT_RE.exec(msg.text)) !== null) {
      const rawPath = match[1].trim();
      const rawCaption = (match[2] ?? "").trim().slice(0, MAX_CAPTION_LEN);
      byPath.delete(rawPath);
      byPath.set(rawPath, {
        path: rawPath,
        seq: msg.seq,
        caption: rawCaption || path.basename(rawPath),
        agent: msg.agent,
      });
    }
  }

  const all = Array.from(byPath.values());
  if (all.length > MAX_POSTED_FRAMES) {
    return all.slice(all.length - MAX_POSTED_FRAMES);
  }
  return all;
}

export function boardScreenshotPaths(
  messages: BoardMessage[],
  members: Record<string, MemberRecord>,
): Set<string> {
  const frames = extractPostedFrames(messages, members);
  return new Set(frames.map((f) => path.resolve(f.path)));
}

export interface ValidatedFrame {
  realPath: string;
  mimeType: string;
  size: number;
}

export function validateFramePath(
  targetPath: string,
  allowedFramePaths: Set<string>,
  allowedRoots: string[],
): ValidatedFrame | null {
  if (!targetPath || typeof targetPath !== "string") return null;
  if (targetPath.includes("\0") || targetPath.includes("%")) return null;

  const normalizedInput = path.resolve(targetPath);
  const rawSegments = targetPath.split(/[\\/]+/);
  if (rawSegments.some((seg) => seg === ".." || seg === ".")) return null;

  let listed = false;
  for (const allowed of allowedFramePaths) {
    if (path.resolve(allowed).toLowerCase() === normalizedInput.toLowerCase()) {
      listed = true;
      break;
    }
  }
  if (!listed) return null;

  const ext = path.extname(normalizedInput).toLowerCase();
  const mimeType = ALLOWED_EXTS.get(ext);
  if (!mimeType) return null;

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(normalizedInput);
  } catch {
    return null;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FRAME_BYTES) {
    return null;
  }

  const realTargetCmp = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  let withinRoot = false;
  for (const root of allowedRoots) {
    try {
      const realRoot = fs.realpathSync(root);
      const realRootCmp = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
      const prefix = realRootCmp.endsWith(path.sep) ? realRootCmp : realRootCmp + path.sep;
      if (realTargetCmp.startsWith(prefix)) {
        withinRoot = true;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!withinRoot) return null;

  return { realPath: realTarget, mimeType, size: stat.size };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function generateDemoPng(
  filePath: string,
  opts: {
    width?: number;
    height?: number;
    bg: [number, number, number];
    accent: [number, number, number];
    barRatio?: number;
  },
): string {
  const width = opts.width ?? 320;
  const height = opts.height ?? 180;
  const ratio = opts.barRatio ?? 0.65;
  const raw = Buffer.alloc((width * 4 + 1) * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      let r = opts.bg[0];
      let g = opts.bg[1];
      let b = opts.bg[2];

      const inHeader = y >= 14 && y <= 34 && x >= 16 && x <= width - 16;
      const inCard1 = y >= 48 && y <= 112 && x >= 16 && x <= 148;
      const inCard2 = y >= 48 && y <= 112 && x >= 164 && x <= width - 16;
      const inBarBg = y >= 132 && y <= 152 && x >= 16 && x <= width - 16;
      const inBarFill =
        y >= 132 &&
        y <= 152 &&
        x >= 16 &&
        x <= 16 + Math.floor((width - 32) * ratio);

      if (inBarFill) {
        r = opts.accent[0];
        g = opts.accent[1];
        b = opts.accent[2];
      } else if (inHeader) {
        r = Math.min(255, opts.bg[0] + 22);
        g = Math.min(255, opts.bg[1] + 22);
        b = Math.min(255, opts.bg[2] + 26);
      } else if (inCard1 || inCard2 || inBarBg) {
        r = Math.min(255, opts.bg[0] + 14);
        g = Math.min(255, opts.bg[1] + 14);
        b = Math.min(255, opts.bg[2] + 18);
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, png);
  return path.resolve(filePath);
}
