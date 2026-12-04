import type { Context } from "grammy";
import { telegramError } from "./formatter.js";

function validThreadId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function encodeChatKey(chatId: number | string, threadId?: number): string {
  return validThreadId(threadId) ? `${chatId}:${threadId}` : String(chatId);
}
export function parseChatKey(chatKey: string): { chatId: string; threadId?: number } {
  const match = /^(-?\d+):([1-9]\d*)$/.exec(chatKey);
  if (match && Number.isSafeInteger(Number(match[2]))) return { chatId: match[1]!, threadId: Number(match[2]) };
  return { chatId: chatKey };
}
export function parentChatKey(chatKey: string): string | undefined {
  const { chatId, threadId } = parseChatKey(chatKey);
  return threadId !== undefined ? chatId : undefined;
}
export function threadOption(threadId?: number): { message_thread_id: number } | Record<string, never> {
  return validThreadId(threadId) ? { message_thread_id: threadId } : {};
}
export function extractThreadId(ctx: Context): number | undefined {
  if (ctx.chat?.type !== "private") return;
  const msg = ctx.message ?? ctx.callbackQuery?.message;
  if (msg && "message_thread_id" in msg && validThreadId(msg.message_thread_id)) return msg.message_thread_id;
  return undefined;
}
export function chatKeyFromContext(ctx: Context): string {
  return encodeChatKey(ctx.chat!.id, extractThreadId(ctx));
}
export function isTopicServiceMessage(message: Context["message"]): boolean {
  return !!message && ["forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
    "general_forum_topic_hidden", "general_forum_topic_unhidden"].some(field => field in message);
}
export function isThreadNotFoundError(error: unknown): boolean {
  const e = telegramError(error);
  return e.error_code === 400 && /message thread not found|topic_deleted|thread not found/i.test(e.description ?? "");
}
export function sanitizeTopicName(raw: string): string | undefined {
  const name = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const length = [...name].length;
  return length >= 1 && length <= 128 ? name : undefined;
}
