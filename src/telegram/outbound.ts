import { InputFile, type Api } from "grammy";
import type { OutboundFile } from "../bridge/outbound-files.js";
import { telegramError, telegramRetry } from "./formatter.js";

export async function sendOutboundFile(api: Pick<Api, "sendPhoto" | "sendAudio" | "sendDocument">,
  chatKey: string, file: OutboundFile): Promise<void> {
  const options = file.caption ? { caption: file.caption } : undefined;
  const input = () => new InputFile(file.data, file.filename);
  if (file.kind !== "document") {
    try {
      await telegramRetry(async () => {
        if (file.kind === "photo") await api.sendPhoto(chatKey, input(), options);
        else await api.sendAudio(chatKey, input(), options);
      });
      return;
    } catch (error) {
      if (telegramError(error).error_code !== 400) throw error;
    }
  }
  // Telegram may reject otherwise valid images/audio; retain the original bytes as a document.
  await telegramRetry(() => api.sendDocument(chatKey, input(), options));
}
