import test from "node:test";
import assert from "node:assert/strict";
import { splitText, toSafeHtml, sendFormatted, telegramRetry } from "../src/telegram/formatter.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/turn-tracker.js";
import { createTelegramBot, isAuthorized, COMMANDS } from "../src/telegram/bot.js";
import { redact, log } from "../src/logger.js";
import { setup, sleep, until } from "./helpers.js";
import type { Update } from "grammy/types";
import type { Bot } from "grammy";

test("long fenced code splits <=4096, closes and reopens language fences", () => {
  const text = "Intro\n\n```typescript\n" + "const value = '中文🙂';\n".repeat(600) + "```\n\nEnd";
  const chunks = splitText(text);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every(c => c.length <= 4096));
  assert.ok(chunks.every(c => (c.match(/^```/gm)?.length ?? 0) % 2 === 0));
  assert.ok(chunks.slice(1, -1).every(c => c.startsWith("```typescript\n")));
  assert.equal(chunks.join("").match(/const value/g)?.length, 600);
  assert.ok(chunks.at(-1)!.endsWith("End"));
});
test("hard cuts, paragraph preference, unclosed fences and emoji boundaries", () => {
  for (const text of ["x".repeat(20000), "🙂".repeat(9000), "```js\n" + "x".repeat(12000)]) {
    const chunks = splitText(text);
    assert.ok(chunks.every(c => c.length <= 4096));
    assert.ok(chunks.every(c => !/[\uD800-\uDBFF]$/.test(c) && !/^[\uDC00-\uDFFF]/.test(c)));
    if (text.startsWith("```")) assert.ok(chunks.every(c => (c.match(/^```/gm)?.length ?? 0) === 2));
    else assert.equal(chunks.join(""), text);
  }
  const chunks = splitText("a".repeat(100) + "\n\n" + "b".repeat(4000));
  assert.equal(chunks[0], "a".repeat(100) + "\n\n");
  assert.deepEqual(splitText(""), []);
});
test("oversized code language headers are preserved as body, without oversized or broken fences", () => {
  const chunks = splitText("```" + "x".repeat(5000) + "\nbody\n```");
  assert.ok(chunks.every(c => c.length <= 4096 && (c.match(/^```/gm)?.length ?? 0) === 2));
  assert.equal(chunks.join("").match(/x/g)?.length, 5000);
  const small = splitText("```" + "language".repeat(30) + "\nbody\n```", 64);
  assert.ok(small.every(c => c.length <= 64));
});
test("safe HTML escaping; 429 backoff then parse failure immediately falls back to plaintext", async () => {
  assert.equal(toSafeHtml("<script>& `x<y`"), "&lt;script&gt;&amp; <code>x&lt;y</code>");
  assert.equal(toSafeHtml("```js\n<x>\n```"), "<pre><code>&lt;x&gt;</code></pre>");
  const calls: Array<[string, string | undefined]> = [], waits: number[] = [];
  await sendFormatted("<text>", async (text, mode) => {
    calls.push([text, mode]);
    if (calls.length === 1) throw { error_code: 429, parameters: { retry_after: 2 } };
    if (mode) throw { error_code: 400, description: "Bad Request: can't parse entities" };
    return true;
  }, async ms => { waits.push(ms); });
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(calls, [["&lt;text&gt;", "HTML"], ["&lt;text&gt;", "HTML"], ["<text>", undefined]]);
  let attempts = 0;
  await assert.rejects(telegramRetry(async () => { attempts++; throw { error_code: 403 }; }));
  assert.equal(attempts, 1);
});
test("progress defaults to 1.5s throttle, deduplicates, and delivers final in place", async t => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  t.after(() => renderer.dispose());
  tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
  renderer.update(turn);
  await sleep(100); assert.equal(edits.length, 0);
  await until(() => edits.length === 1, 2200); assert.equal(sends.length, 1);
  renderer.flush(); await sleep(10); assert.equal(edits.length, 1);
  await renderer.finish(turn, "completed"); assert.equal(edits.at(-1), "hello");
});
test("progress sends typing indicator periodically, pauses on user prompts, ignores errors, and stops on finish", async t => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  const events: string[] = [];
  let typings = 0;
  const renderer = new ProgressRenderer({
    send: async () => { events.push("send"); return 1; },
    edit: async () => { events.push("edit"); },
    typing: async () => {
      events.push("typing");
      if (++typings === 2) throw new Error("transient network error");
    },
  }, turn, 60000, "zh", 40);
  t.after(() => renderer.dispose());
  await until(() => typings >= 2, 500);
  assert.equal(events[0], "send");
  assert.equal(events[1], "typing");
  turn.pendingApprovals.add("a");
  const pausedAt = typings;
  await sleep(100);
  assert.equal(typings, pausedAt);
  turn.pendingApprovals.clear();
  await until(() => typings > pausedAt, 500);
  await renderer.finish(turn, "completed");
  const finishedAt = typings;
  await sleep(100);
  assert.equal(typings, finishedAt);
});
test("long final progress output is serialized, complete, and <=4096 per message", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "x".repeat(9000);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, "completed");
  assert.equal(sends.slice(1).join(""), "x".repeat(9000));
  assert.ok(sends.every(s => s.length <= 4096)); assert.match(edits.at(-1)!, /共 3 段输出/);
});
test("short raw output whose normalized fence exceeds 3800 is delivered in full, not edited in place", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "```js\n" + "x".repeat(3794);
  assert.equal(turn.currentSegmentText.length, 3800);
  const chunks = splitText(turn.currentSegmentText);
  assert.ok(chunks[0]!.length > 3800);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, "completed");
  assert.match(edits.at(-1)!, /已完成.*共 1 段输出/);
  assert.deepEqual(sends.slice(1), chunks.map(toSafeHtml));
});
for (const outcome of ["completed", "cancelled", "failed"] as const) test("every final segment and status survives: " + outcome, async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "prefix\n\n```js\n" + "const n = 42;\n".repeat(800) + "```\n\nTAIL";
  const status = outcome === "cancelled" ? "已取消当前任务" : outcome === "failed" ? "任务中断（后端错误），已保留部分输出" : "已完成";
  const result = outcome === "completed" ? turn.currentSegmentText : status + "\n\n" + turn.currentSegmentText;
  const chunks = splitText(result), sends: string[] = [], edits: string[] = [];
  assert.ok(chunks.length > 1);
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, outcome);
  assert.ok(edits.at(-1)!.startsWith(status));
  assert.deepEqual(sends.slice(1), chunks.map(toSafeHtml));
  assert.ok(sends.at(-1)!.endsWith("TAIL"));
  if (outcome !== "completed") assert.ok(sends[1]!.startsWith(status));
});
test("authorization rejects all non-private and non-whitelisted users", () => {
  const allowed = new Set([123]);
  assert.equal(isAuthorized({ type: "private" }, { id: 123 }, allowed), true);
  for (const type of ["group", "supergroup", "channel"]) assert.equal(isAuthorized({ type }, { id: 123 }, allowed), false);
  assert.equal(isAuthorized({ type: "private" }, { id: 456 }, allowed), false);
  assert.equal(isAuthorized(undefined, { id: 123 }, allowed), false);
  assert.equal(isAuthorized({ type: "private" }, undefined, allowed), false);
});
const botInfo: Bot["botInfo"] = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot", can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
  has_topics_enabled: false, allows_users_to_create_topics: false, supports_guest_queries: false,
  needs_inline_query_location: false, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false };
function mockTelegram(t: Parameters<typeof setup>[0]) {
  const h = setup(t), ui = createTelegramBot({ token: "42:offline-test-only", allowedIds: new Set([1]) }, h.manager,
    () => ({ version: "1.5.22", pid: h.client.pid, connected: h.client.connected }));
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  let next = 100, updateId = 1;
  ui.bot.botInfo = botInfo;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as unknown as Record<string, unknown> });
    const result = method === "sendMessage" ? { message_id: next++, date: 0, chat: { id: 1, type: "private" }, text: (payload as { text?: string }).text }
      : true;
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const message = (text: string, user = 1, type = "private") => ui.bot.handleUpdate({
    update_id: updateId++, message: { message_id: updateId, date: 0, chat: { id: user, type }, from: { id: user, is_bot: false, first_name: "test", language_code: "zh" }, text,
      entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : [] },
  } as Update);
  const callback = (data: string, messageId: number, user = 1) => ui.bot.handleUpdate({
    update_id: updateId++, callback_query: { id: String(updateId), chat_instance: "test", from: { id: user, is_bot: false, first_name: "test", language_code: "zh" }, data,
      message: { message_id: messageId, date: 0, chat: { id: user, type: "private" }, text: "menu" } },
  } as Update);
  return { ...h, ui, calls, message, callback, lastId: () => next - 1 };
}
test("grammy middleware gates messages and callbacks without touching ACP or Telegram", async t => {
  const h = mockTelegram(t);
  await h.message("hello", 2); await h.message("/new", 1, "group"); await h.callback("p:deadbeef:0", 1, 2);
  assert.equal(h.launches(), 0); assert.equal(h.calls.length, 0);
  await h.message("/help"); assert.equal(h.calls[0]?.method, "sendMessage");
  await h.ui.registerCommands();
  assert.deepEqual(h.calls.find(c => c.method === "setMyCommands")?.payload.commands, COMMANDS);
});
test("real command handlers use dynamic menus; stale message/version callbacks cannot change config", async t => {
  const h = mockTelegram(t);
  await h.message("/model"); const oldId = h.lastId();
  await h.message("/model"); const currentId = h.lastId();
  await h.callback("m:1", oldId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, undefined);
  await h.callback("m:1", currentId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
  await h.callback("m:2", currentId); // consumed already
  assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
  await h.message("/effort"); const effortId = h.lastId();
  await h.message("/model orchestrator"); await h.callback("e:low", effortId);
  assert.equal(h.manager.snapshot("1").state.preferredEffort, undefined);
  await h.message("/effort");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("当前模型不支持独立调整思考档位")));
  await h.message("/sessions all"); const sessionsId = h.lastId();
  await h.callback("r:0", sessionsId);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "history-11");
  await h.message("/status"); assert.ok(h.calls.some(c => String(c.payload.text).includes("CLI：1.5.22")));
});
test("multi-part command replies attach the keyboard only to the final mapped message", async t => {
  const h = mockTelegram(t);
  const sessions = Array.from({ length: 8 }, (_, index) => ({
    sessionId: "menu-session-" + index, cwd: h.cwd, title: "title".repeat(24),
    updatedAt: "date-" + "x".repeat(600),
  }));
  t.mock.method(h.manager, "listSessions", async () => sessions);
  await h.message("/sessions");
  const sends = h.calls.filter(call => call.method === "sendMessage");
  assert.ok(sends.length > 1);
  assert.ok(sends.slice(0, -1).every(call => call.payload.reply_markup === undefined));
  assert.ok(sends.at(-1)!.payload.reply_markup);
  await h.callback("r:0", h.lastId());
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "menu-session-0");
  assert.ok(!h.calls.some(call => call.method === "answerCallbackQuery" && String(call.payload.text).includes("失效")));
});
test("expired configuration menus cannot mutate a session", async t => {
  const h = mockTelegram(t);
  await h.message("/model"); const messageId = h.lastId();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 11 * 60 * 1000);
  await h.callback("m:1", messageId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, undefined);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && String(c.payload.text).includes("失效")));
});
test("approval callback emits short data and single response via real bot handler", async t => {
  const h = mockTelegram(t);
  await h.message("permission");
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.messageId));
  const event = h.events.find(e => e.kind === "approval")!;
  assert.equal(event.kind, "approval");
  const a = event.approval;
  await h.callback("p:" + a.token + ":0", a.messageId!);
  await h.callback("p:" + a.token + ":0", a.messageId!);
  assert.equal(h.sent.filter(f => f.id === a.request.rpcId && f.result).length, 1);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === "该审批已处理或已失效"));
});
test("cancel while approval card send is delayed still removes its eventual keyboard", async t => {
  const h = mockTelegram(t);
  let unblock!: () => void, waiting = false;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && String((payload as { text?: string }).text).startsWith("Run command")) {
      waiting = true; await gate;
    }
    return prev(method, payload, signal);
  });
  try {
    await h.message("permission"); await until(() => waiting);
    await h.message("/cancel");
  } finally { unblock(); }
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("操作已失效")));
  const edit = h.calls.find(c => c.method === "editMessageText" && String(c.payload.text).includes("操作已失效"))!;
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
});
test("logs are closed-schema and permission summaries redact common credentials", () => {
  const lines: string[] = [], original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try { log("backend_reset", { pid: 12, ...({ text: "prompt-secret", token: "token-secret", error: "https://accounts.google.com" } as {}) }); }
  finally { console.log = original; }
  assert.ok(!lines.join().includes("secret")); assert.ok(!lines.join().includes("http"));
  const result = redact("command --api_key=SUPERSECRET password='private value' Bearer abc.def https://accounts.google.com/oauth?code=foo");
  for (const secret of ["SUPERSECRET", "private value", "abc.def", "https://"]) assert.ok(!result.includes(secret));
  assert.ok(!redact('--token HIDDEN {"api_key":"HIDDEN"}').includes("HIDDEN"));
});
