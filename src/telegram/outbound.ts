import { InputFile, type Api } from "grammy";
import type { OutboundFile } from "../bridge/outbound-files.js";
import { telegramError, telegramRetry } from "./formatter.js";
import { isThreadNotFoundError, parseChatKey, threadOption } from "./topics.js";

export async function sendOutboundFile(api: Pick<Api, "sendPhoto" | "sendAudio" | "sendDocument">,
  chatKey: string, file: OutboundFile, signal?: AbortSignal): Promise<void> {
  const { chatId, threadId } = parseChatKey(chatKey);
  const options = { ...threadOption(threadId), ...(file.caption ? { caption: file.caption } : {}) };
  const apiSignal = signal as unknown as Parameters<Api["sendDocument"]>[3];
  const input = () => new InputFile(file.data, file.filename);
  if (file.kind !== "document") {
    try {
      await telegramRetry(async () => {
        if (file.kind === "photo") await api.sendPhoto(chatId, input(), options, apiSignal);
        else await api.sendAudio(chatId, input(), options, apiSignal);
      }, undefined, signal);
      return;
    } catch (error) {
      if (isThreadNotFoundError(error) || telegramError(error).error_code !== 400) throw error;
    }
  }
  // Telegram may reject otherwise valid images/audio; retain the original bytes as a document.
  await telegramRetry(() => api.sendDocument(chatId, input(), options, apiSignal), undefined, signal);
}
