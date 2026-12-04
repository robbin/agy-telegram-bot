import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalPath, within } from "../config.js";
import { isSensitivePath } from "./outbound-files.js";

export const MEMORY_FILENAME = "MEMORY.md";
export const MAX_MEMORY_BYTES = 16 * 1024;
export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
export interface MemoryOptions { defaultCwd: string; allowedRoots: string[]; stateFile: string }
export type LongTermMemory = { kind: "missing" | "skipped" } | {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean;
};

// Preserve ZWJ (U+200D): removing it would break legitimate compound emoji.
export function cleanMemoryText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u00AD\u034F\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "").trim();
}
function truncateMemory(text: string): string {
  const data = Buffer.from(text);
  let end = MAX_MEMORY_BYTES;
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  const prefix = data.subarray(0, end).toString("utf8");
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}
export function loadLongTermMemory(options: MemoryOptions): LongTermMemory {
  let fd: number | undefined;
  try {
    const rawPath = resolve(options.defaultCwd, MEMORY_FILENAME);
    let before;
    try { before = lstatSync(rawPath); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { kind: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "skipped" };
    }
    if (!before.isFile() || before.isSymbolicLink()) return { kind: "skipped" };
    const canonical = realpathSync(rawPath), state = canonicalPath(options.stateFile);
    const blocked = (path: string) => within(path, state) || path.startsWith(state + ".") || isSensitivePath(path);
    const roots = options.allowedRoots.map(root => canonicalPath(root));
    const lexicalRoots = [...options.allowedRoots.map(root => resolve(root)), ...roots];
    if (!roots.some(root => within(canonical, root)) || !lexicalRoots.some(root => within(rawPath, root)) ||
      blocked(rawPath) || blocked(canonical)) return { kind: "skipped" };
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MEMORY_FILE_BYTES || !(stat.mode & 0o444) ||
      stat.dev !== before.dev || stat.ino !== before.ino || realpathSync(rawPath) !== canonical) return { kind: "skipped" };
    const after = lstatSync(rawPath);
    if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino) return { kind: "skipped" };
    // Bounded read, including concurrent growth: never allocate from an untrusted file size.
    const data = Buffer.alloc(MAX_MEMORY_FILE_BYTES + 1);
    let length = 0, count;
    while (length < data.length && (count = readSync(fd, data, length, data.length - length, null)) > 0) length += count;
    if (length > MAX_MEMORY_FILE_BYTES || data.subarray(0, length).includes(0)) return { kind: "skipped" };
    const text = cleanMemoryText(data.subarray(0, length).toString("utf8"));
    if (!text) return { kind: "missing" };
    const bytes = Buffer.byteLength(text), truncated = bytes > MAX_MEMORY_BYTES;
    return { kind: "ok", text: truncated ? truncateMemory(text) : text, bytes, limit: MAX_MEMORY_BYTES,
      percent: Math.min(999, Math.round(bytes / MAX_MEMORY_BYTES * 100)), truncated };
  } catch { return { kind: "skipped" }; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* No paths or error text escape. */ } } }
}
