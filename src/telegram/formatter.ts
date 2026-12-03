import type { ContextUsage } from "../acp/types.js";
import { t, type Locale } from "../i18n.js";
export function formatContextUsage(usage: ContextUsage | undefined, locale: Locale = "en"): string {
  if (!usage) return t(locale, "contextUnknown");
  const tokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
  const percent = (Math.min(usage.used / usage.size, Number.MAX_VALUE / 100) * 100).toFixed(1);
  return t(locale, "context", { used: tokens(usage.used), size: tokens(usage.size), percent });
}
export const TELEGRAM_LIMIT = 4096;
interface FenceEvent { index: number; open?: string }
export function splitText(text: string, limit = TELEGRAM_LIMIT): string[] {
  if (limit < 32) throw new Error("segment_limit_too_small");
  if (!text) return [];
  // A pathological multi-kilobyte info string cannot fit in a reopened fence.
  // Keep it as code content instead of discarding or splitting the fence header.
  let normalizingOpen = false;
  text = text.replace(/^```([^\n]*)\n?/gm, (line: string, raw: string) => {
    if (normalizingOpen) { if (!raw.trim()) normalizingOpen = false; return line; }
    normalizingOpen = true;
    return raw.trim().length > Math.min(80, limit - 16) ? "```\n" + line.slice(3) : line;
  });
  const events: FenceEvent[] = [];
  const fenceLines: Array<{ start: number; end: number }> = [];
  let language: string | undefined;
  for (const match of text.matchAll(/^```([^\n]*)\n?/gm)) {
    const raw = match[1]!.trim();
    if (language !== undefined && raw) continue; // Not a closing fence inside code.
    language = language === undefined ? raw : undefined;
    const end = match.index + match[0].length;
    events.push({ index: end, open: language }); fenceLines.push({ start: match.index, end });
  }
  const fenceAt = (index: number): string | undefined => {
    let open: string | undefined;
    for (const event of events) { if (event.index > index) break; open = event.open; }
    return open;
  };
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const active = fenceAt(offset);
    const prefix = offset > 0 && active !== undefined ? "```" + active + "\n" : "";
    const budget = limit - prefix.length - 4;
    let end = Math.min(text.length, offset + budget);
    if (end < text.length) {
      const paragraph = text.lastIndexOf("\n\n", end - 2);
      const line = text.lastIndexOf("\n", end - 1);
      const candidate = paragraph > offset ? paragraph + 2 : line > offset ? line + 1 : end;
      // Avoid emitting an empty code block just because its opening newline fits.
      const opening = events.find(e => e.index === candidate && e.open !== undefined);
      if (!opening) end = candidate;
      const fence = fenceLines.find(f => f.start < end && f.end > end && f.start >= offset);
      if (fence && fence.start > offset) end = fence.start;
      else if (fence && fence.end - offset <= budget) end = fence.end;
      // Never split a UTF-16 surrogate pair.
      if (end > offset && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    if (end <= offset) end = Math.min(text.length, offset + budget);
    const suffix = fenceAt(end) !== undefined ? "\n```" : "";
    chunks.push(prefix + text.slice(offset, end) + suffix);
    offset = end;
  }
  return chunks;
}
const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function toSafeHtml(text: string): string {
  const pieces = text.split(/(^```[^\n]*\n?[\s\S]*?^```\s*$)/gm);
  return pieces.map(piece => {
    if (piece.startsWith("```")) {
      const body = piece.replace(/^```[^\n]*\n?/, "").replace(/\n?```\s*$/, "");
      return "<pre><code>" + escapeHtml(body) + "</code></pre>";
    }
    return escapeHtml(piece).replace(/`([^`\n]+)`/g, "<code>$1</code>");
  }).join("");
}
export interface TelegramErrorShape { error_code?: number; description?: string; parameters?: { retry_after?: number } }
export function telegramError(error: unknown): TelegramErrorShape {
  if (!error || typeof error !== "object") return {};
  const value = error as TelegramErrorShape & { error?: TelegramErrorShape };
  return value.error ?? value;
}
export async function telegramRetry<T>(operation: () => Promise<T>, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      const e = telegramError(error);
      if (e.error_code !== 429 || attempt >= 4) throw error;
      const seconds = e.parameters?.retry_after;
      await sleep(typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000);
    }
  }
}
export async function sendFormatted<T>(text: string, send: (body: string, parseMode?: "HTML") => Promise<T>,
  sleep?: (ms: number) => Promise<void>): Promise<T> {
  try { return await telegramRetry(() => send(toSafeHtml(text), "HTML"), sleep); }
  catch (error) {
    const e = telegramError(error);
    if (e.error_code === 400 && /parse entities|entity|unsupported start tag/i.test(e.description ?? ""))
      return telegramRetry(() => send(text), sleep);
    throw error;
  }
}
