export interface InboundEntry { messageId: number; mediaGroupId?: string; textLength: number; seq?: number }
export interface InboundBatcherOptions<T> {
  messageBatchMs: number; albumDebounceMs: number; maxItems?: number; maxChars?: number; maxWaitMs?: number;
  onFlush(chatKey: string, items: T[]): Promise<void> | void;
  onPendingStart?(chatKey: string): void;
  onTyping?(chatKey: string): void;
  onError?(error: unknown): void;
}
interface PendingBatch<T> {
  items: T[]; chars: number; startedAt: number; hasAlbum: boolean; lastTyping?: number;
  debounceTimer?: ReturnType<typeof setTimeout>; maxWaitTimer?: ReturnType<typeof setTimeout>;
}
// This class owns only collection timers. The consumer owns asynchronous delivery ordering.
export class InboundBatcher<T extends InboundEntry> {
  private pending = new Map<string, PendingBatch<T>>();
  private typing = new Map<string, number>();
  private seq = 0;
  private stopped = false;
  constructor(private options: InboundBatcherOptions<T>) {}
  enqueue(chatKey: string, item: T): Promise<void> | void {
    if (this.stopped) return;
    item = { ...item, seq: this.seq++ };
    const { messageBatchMs, albumDebounceMs } = this.options;
    let pending = this.pending.get(chatKey);
    if (!messageBatchMs && !item.mediaGroupId) {
      // Invoke both callbacks synchronously in FIFO order; do not await the older download.
      const previous = this.flush(chatKey);
      const current = this.options.onFlush(chatKey, [item]);
      return Promise.all([previous, current]).then(() => {});
    }
    const maxItems = this.options.maxItems ?? 10, maxChars = this.options.maxChars ?? 32000;
    if (pending && (pending.items.length >= maxItems || (pending.items.length > 0 && pending.chars + item.textLength > maxChars) ||
      (!messageBatchMs && pending.items.at(-1)?.mediaGroupId !== item.mediaGroupId))) {
      this.backgroundFlush(chatKey); pending = undefined;
    }
    if (!pending) {
      pending = { items: [], chars: 0, startedAt: Date.now(), hasAlbum: false, lastTyping: this.typing.get(chatKey) };
      this.pending.set(chatKey, pending);
      this.options.onPendingStart?.(chatKey);
      pending.maxWaitTimer = setTimeout(() => this.backgroundFlush(chatKey),
        this.options.maxWaitMs ?? Math.max(3000, Math.max(albumDebounceMs, messageBatchMs) * 3));
      pending.maxWaitTimer.unref();
    }
    pending.items.push(item); pending.chars += item.textLength;
    pending.hasAlbum ||= !!item.mediaGroupId;
    if (pending.items.length >= maxItems) return this.flush(chatKey);
    const now = Date.now();
    if (pending.lastTyping === undefined || now - pending.lastTyping >= 4000) {
      for (const [key, time] of this.typing) if (now - time > 60_000) this.typing.delete(key);
      pending.lastTyping = now; this.typing.delete(chatKey); this.typing.set(chatKey, now);
      while (this.typing.size > 512) this.typing.delete(this.typing.keys().next().value!);
      this.options.onTyping?.(chatKey);
    }
    clearTimeout(pending.debounceTimer);
    const delay = item.mediaGroupId || pending.hasAlbum ? Math.max(albumDebounceMs, messageBatchMs) : messageBatchMs;
    pending.debounceTimer = setTimeout(() => this.backgroundFlush(chatKey), delay);
    pending.debounceTimer.unref();
  }
  private backgroundFlush(chatKey: string): void {
    try { void Promise.resolve(this.flush(chatKey)).catch(error => this.options.onError?.(error)); }
    catch (error) { this.options.onError?.(error); }
  }
  flush(chatKey: string): Promise<void> | void {
    const pending = this.pending.get(chatKey);
    if (!pending) return;
    this.drop(chatKey); // Remove state before callback, including on reentrant enqueue.
    const items = pending.items;
    const ordered: T[] = [];
    for (let start = 0; start < items.length;) {
      let end = start + 1;
      const group = items[start]!.mediaGroupId;
      if (group) while (end < items.length && items[end]!.mediaGroupId === group) end++;
      ordered.push(...items.slice(start, end).sort((a, b) => a.messageId - b.messageId));
      start = end;
    }
    return this.options.onFlush(chatKey, ordered);
  }
  drop(chatKey: string): boolean {
    const pending = this.pending.get(chatKey);
    if (!pending) return false;
    clearTimeout(pending.debounceTimer); clearTimeout(pending.maxWaitTimer);
    this.pending.delete(chatKey); return true;
  }
  clearChat(chatKey: string): void { this.drop(chatKey); this.typing.delete(chatKey); }
  hasPending(chatKey: string): boolean { return this.pending.has(chatKey); }
  dispose(): void {
    this.stopped = true;
    for (const key of this.pending.keys()) this.drop(key);
    this.typing.clear();
  }
}
