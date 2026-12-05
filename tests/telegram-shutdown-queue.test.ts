import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "../src/telegram/bot.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/turn-tracker.js";
import { mockTelegram } from "./telegram-helpers.js";
import { sleep, until } from "./helpers.js";

for (const kind of ["notice", "progress", "typing", "final"] as const) test("shutdown aborts blocked " + kind + " API and bounds disposal", async t => {
  const signals: AbortSignal[] = [];
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, signal) => {
    if (method === "sendMessage" || method === "sendChatAction" || method === "editMessageText") {
      assert.ok(signal); signals.push(signal);
      return new Promise(() => {}); // Deliberately non-cooperative offline transport.
    }
  } });
  if (kind === "notice") h.manager["emit"]({ kind: "notice", chatKey: "1", code: "stallAborted" });
  else if (kind === "typing") h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  else {
    const turn = new TurnTracker(() => {}, () => {}).register("offline", 1);
    h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
    if (kind === "final") h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  }
  await until(() => signals.length > 0);
  const started = Date.now(); h.ui.abortPendingOperations();
  assert.ok(signals.every(signal => signal.aborted));
  await h.ui.dispose(50);
  assert.ok(Date.now() - started < 250);
  assert.deepEqual(h.ui.outputQueueStats(), { depths: new Map(), pending: 0, deliveries: 0 });
  const count = h.calls.length;
  h.manager["emit"]({ kind: "notice", chatKey: "1", code: "stallAborted" });
  await sleep(10); assert.equal(h.calls.length, count);
});

test("renderer dispose itself aborts a non-cooperative port and its in-flight wait", async () => {
  let signal: AbortSignal | undefined;
  const renderer = new ProgressRenderer({ send: (_text, _mode, input) => { signal = input; return new Promise(() => {}); }, edit: async () => {} },
    new TurnTracker(() => {}, () => {}).register("s", 1));
  assert.ok(signal); await renderer.dispose(); assert.equal(signal.aborted, true);
});

test("telegram dispose uses one unref total deadline even for an uncooperative inbound usage job", async t => {
  let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = mockTelegram(t, { queryUsage: async () => { entered = true; await gate; throw new Error("offline stopped"); } });
  const keepAlive = setInterval(() => {}, 1000); t.after(() => { release(); clearInterval(keepAlive); });
  const operation = h.message("/usage"); await until(() => entered);
  const start = Date.now(); await h.ui.dispose(20);
  assert.ok(Date.now() - start < 250);
  release(); await operation;
});

for (const scope of ["chat", "global"] as const) test("slow Telegram keeps " + scope + " output queues strictly bounded before creating work", async t => {
  let logged = 0; t.mock.method(console, "log", () => { logged++; });
  const h = mockTelegram(t, {}, "normal", { api: method => method === "sendMessage" ? new Promise(() => {}) : undefined });
  for (let i = 0; i < 5000; i++) {
    h.manager["emit"]({ kind: "notice", chatKey: scope === "chat" ? "1" : "1:" + (10 + i % 16), code: "stallAborted" });
    const stats = h.ui.outputQueueStats();
    assert.ok(stats.deliveries <= MAX_PENDING_DELIVERIES);
    assert.ok(stats.pending <= MAX_PENDING_DELIVERIES);
    assert.ok([...stats.depths.values()].every(depth => depth <= MAX_OUTPUT_QUEUE_PER_CHAT));
  }
  await until(() => h.calls.some(call => call.method === "sendMessage"));
  await sleep(10);
  const stats = h.ui.outputQueueStats();
  assert.equal(stats.pending, scope === "chat" ? MAX_OUTPUT_QUEUE_PER_CHAT : MAX_PENDING_DELIVERIES);
  assert.ok(logged > 0);
  assert.ok(h.calls.length <= (scope === "chat" ? 1 : 16));
  await h.ui.dispose(50);
  assert.equal(h.ui.outputQueueStats().pending, 0);
  assert.equal(h.ui.outputQueueStats().deliveries, 0);
});

test("best-effort typing overflow is silently skipped rather than queued", async t => {
  let logged = 0; t.mock.method(console, "log", () => { logged++; });
  const h = mockTelegram(t, {}, "normal", { api: method => method === "sendChatAction" ? new Promise(() => {}) : undefined });
  for (let i = 0; i < 2000; i++) h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  await until(() => h.calls.length > 0); await sleep(10);
  assert.equal(h.ui.outputQueueStats().pending, MAX_OUTPUT_QUEUE_PER_CHAT);
  assert.equal(h.calls.length, 1); assert.equal(logged, 0);
  await h.ui.dispose(50);
});

test("final progress edits receive the shutdown signal after initial progress was delivered", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, input) => {
    if (method === "editMessageText") { signal = input; return new Promise(() => {}); }
  } });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
  await until(() => h.calls.some(c => c.method === "sendMessage"));
  turn.currentSegmentText = "finished";
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  await until(() => signal); assert.equal(signal!.aborted, false);
  h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); assert.equal(h.ui.outputQueueStats().pending, 0);
});
test("ordinary file upload also receives global shutdown", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, input) => {
    if (method === "sendDocument") { signal = input; return new Promise(() => {}); }
  } });
  writeFileSync(resolve(h.cwd, "report.txt"), "offline");
  const operation = h.message("/send report.txt"); await until(() => signal);
  h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); await operation;
  assert.equal(h.calls.filter(c => c.method === "sendDocument").length, 1);
});
test("renderer-local disposal aborts the same combined signal passed to its edit port", async () => {
  let signal: AbortSignal | undefined;
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1), parent = new AbortController();
  const renderer = new ProgressRenderer({ send: async () => 1, edit: (_id, _text, _mode, input) => {
    signal = input; return new Promise(() => {});
  } }, turn, 60000, "en", 0, Date.now, parent.signal);
  await renderer["work"]; turn.currentSegmentText = "intermediate"; renderer.flush();
  await Promise.resolve(); assert.ok(signal);
  await renderer.dispose(); assert.equal(signal.aborted, true); assert.equal(parent.signal.aborted, false);
});
