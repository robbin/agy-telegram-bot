import type { Message, MessageOrigin, User, Chat } from "grammy/types";
import { t, type Locale } from "../i18n.js";

type ContextMessage = Partial<Message> & { forward_from?: User; forward_sender_name?: string; forward_from_chat?: Chat; forward_date?: number };
const singleLine = (value: string) => [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()].slice(0, 100).join("");
function userName(user: Pick<User, "first_name" | "last_name" | "username"> | undefined, locale: Locale): string {
  if (!user) return t(locale, "contextSenderUser");
  return singleLine([user.first_name, user.last_name, user.username ? "(@" + user.username + ")" : ""].filter(Boolean).join(" ")) || t(locale, "contextSenderUser");
}
function chatName(chat: Chat, locale: Locale): string {
  if (chat.type === "private") return userName(chat, locale);
  return singleLine([chat.title,
    "username" in chat && chat.username ? "(@" + chat.username + ")" : ""].filter(Boolean).join(" "));
}
function originName(origin: MessageOrigin, locale: Locale): string {
  switch (origin.type) {
    case "user": return userName(origin.sender_user, locale);
    case "hidden_user": return singleLine(origin.sender_user_name) || t(locale, "contextSenderUser");
    case "chat": return t(locale, "contextChatPrefix") + singleLine(chatName(origin.sender_chat, locale) + (origin.author_signature ? " — " + origin.author_signature : ""));
    case "channel": return t(locale, "contextChannelPrefix") + singleLine(chatName(origin.chat, locale) + (origin.author_signature ? " — " + origin.author_signature : ""));
  }
}
function forwardOrigin(message: ContextMessage): MessageOrigin | undefined {
  if (message.forward_origin) return message.forward_origin;
  const date = message.forward_date ?? 0;
  if (message.forward_from) return { type: "user", sender_user: message.forward_from, date };
  if (message.forward_sender_name) return { type: "hidden_user", sender_user_name: message.forward_sender_name, date };
  if (message.forward_from_chat) return { type: "chat", sender_chat: message.forward_from_chat, date };
  return undefined;
}
export function hasForwardOrigin(message: ContextMessage): boolean { return !!forwardOrigin(message); }
function forwarded(origin: MessageOrigin, locale: Locale): string {
  const sender = originName(origin, locale), date = new Date(origin.date * 1000);
  if (Number.isSafeInteger(origin.date) && origin.date > 0 && Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999) {
    const time = date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
    return t(locale, "contextForwardedFromAt", { sender, time });
  }
  return t(locale, "contextForwardedFrom", { sender });
}
type Media = Partial<Pick<Message, "photo" | "document" | "voice" | "audio" | "video" | "video_note" | "sticker" | "animation">>;
function mediaText(message: Media, locale: Locale): string {
  if (message.photo) return t(locale, "contextPhoto");
  if (message.document) return t(locale, "contextFile", { name: singleLine(message.document.file_name ?? "") || t(locale, "contextUnnamedFile") });
  if (message.animation) return t(locale, "contextAnimation");
  if (message.voice) return t(locale, "contextVoice");
  if (message.audio) return t(locale, "contextAudio");
  if (message.video || message.video_note) return t(locale, "contextVideo");
  if (message.sticker) return t(locale, "contextSticker");
  return t(locale, "contextMedia");
}
function quoteText(text: string): string {
  const clean = [...text.replace(/\r\n?/g, "\n").replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : "")];
  return (clean.slice(0, 1500).join("") + (clean.length > 1500 ? "…" : ""))
    .replace(/[\p{Zl}\p{Zp}]/gu, "\n").split("\n").map(line => "> " + line).join("\n");
}
export function extractMessageContext(message: ContextMessage, options: { locale: Locale; botId?: number }): string | undefined {
  const { locale, botId } = options, parts: string[] = [];
  const reply = message.reply_to_message, external = message.external_reply, quote = message.quote?.text;
  if (reply || external || quote?.trim()) {
    let sender = external ? originName(external.origin, locale) : reply?.from?.is_bot || (botId !== undefined && reply?.from?.id === botId)
      ? t(locale, "contextSenderAssistant") : userName(reply?.from, locale);
    const nested = reply && forwardOrigin(reply);
    if (nested) sender += " (" + forwarded(nested, locale) + ")";
    const body = quote?.trim() ? quote : reply?.text ?? reply?.caption ?? mediaText(reply ?? external ?? {}, locale);
    parts.push(t(locale, quote?.trim() ? "contextQuotedFrom" : "contextReplyTo", { sender }) + "\n" + quoteText(body));
  }
  const origin = forwardOrigin(message);
  if (origin) parts.push(forwarded(origin, locale));
  return parts.length ? parts.join("\n\n") : undefined;
}
export function applyMessageContext(body: string, context: string | undefined): string {
  return context ? context + (body ? "\n\n" + body : "") : body;
}
