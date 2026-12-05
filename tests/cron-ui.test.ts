import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CronScheduler, SchedulesStore, jobDigest, type CronJob } from "../src/bridge/cron.js";
import type { IsolatedTaskResult } from "../src/bridge/session-manager.js";
import { t as text } from "../src/i18n.js";
import { Watch } from "../src/acp/watch.js";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
function job(h: ReturnType<typeof mockTelegram>, overrides = {}): CronJob {
  return { id: "daily", name: "Daily", prompt: "check", enabled: true, cron: "* * * * *", mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, cwd: h.cwd, ...overrides };
}
function config(h: ReturnType<typeof mockTelegram>, jobs: unknown[]) {
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
}
const result = (h: ReturnType<typeof mockTelegram>, overrides: Partial<IsolatedTaskResult> = {}): IsolatedTaskResult => ({ status: "ok", text: "# News\n\n**Good**\n\n| Item | State |\n| --- | --- |\n| Bot | Ready |", cwd: h.cwd, sessionId: "temporary", durationMs: 1, ...overrides });
for (const locale of ["en", "zh"] as const) test("cron bilingual local reads, atomic controls, paused manual runs and cancel: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, locale, messageBatchMs: 60000 });
  let executions = 0;
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, {
    runIsolatedTask: async options => { executions++; await new Promise<void>(done => options.signal!.addEventListener("abort", () => done(), { once: true })); return result(h, { status: "cancelled" }); },
  }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("pending ordinary input"); await h.message("/cron", 1, "private", 10);
  assert.ok(last(h).includes(text(locale, "cronEmpty"))); assert.ok(last(h).includes(text(locale, "cronPaused")));
  config(h, [job(h, { threadId: 22, prompt: "password=hidden-value\n/Users/private/file\n" + "preview ".repeat(500) })]);
  // Existing pending input wrote locale; cron itself must not touch the persisted bytes.
  const state = readFileSync(h.stateFile);
  await h.message("/cron show daily", 1, "private", 10); assert.match(last(h), /SHA-256: [a-f0-9]{64}(?![a-f0-9])/);
  assert.doesNotMatch(last(h), /hidden-value|\/Users\/private/); assert.deepEqual(readFileSync(h.stateFile), state);
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
  const digest = jobDigest(scheduler.listJobs().jobs[0]!);
  for (const invalid of ["", digest.slice(0, 8), digest.slice(0, 32), digest.slice(0, 63), digest + "0", "z".repeat(64)]) {
    await h.message("/cron approve daily" + (invalid ? " " + invalid : ""));
    assert.equal(last(h), text(locale, "cronFingerprintRequired", { id: "daily" }));
    assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  }
  await h.message("/cron off daily"); assert.equal(last(h), text(locale, "cronOff", { id: "daily" }));
  await h.message("/cron on daily"); assert.ok(last(h).includes(text(locale, "cronOn", { id: "daily" })));
  assert.ok(last(h).includes(text(locale, "cronApprovalHint", { id: "daily" })));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron off daily"); await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!));
  assert.ok(last(h).includes(text(locale, "cronApprovalSaved", { id: "daily" })));
  assert.ok(last(h).includes(text(locale, "cronFullApproved")));
  assert.ok(last(h).includes(text(locale, "cronEnableHint", { id: "daily" })));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
  await h.message("/cron on daily"); assert.equal(last(h), text(locale, "cronOn", { id: "daily" }));
  await h.message("/cron run daily"); assert.equal(last(h), text(locale, "cronStarted", { id: "daily" })); await until(() => executions === 1);
  await h.message("/cron run daily"); assert.equal(last(h), text(locale, "cronBusy"));
  await h.message("/cron cancel daily"); assert.equal(last(h), text(locale, "cronCancelled", { id: "daily" }));
  await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("/cron cancel daily"); assert.equal(last(h), text(locale, "cronNotRunning"));
  await h.message("/cron show unknown"); assert.equal(last(h), text(locale, "cronMissing"));
  await h.message("/cron what"); assert.equal(last(h), text(locale, "cronUsage"));
  writeFileSync(resolve(h.cwd, "schedules.json"), "broken"); await h.message("/cron"); assert.ok(last(h).includes(text(locale, "cronInvalid")));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});
for (const locale of ["en", "zh"] as const) test("cron approval UI rejects corrupt state and unauthorized senders: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale }); config(h, [job(h)]);
  // Isolated fixture only; never touch real host state.
  mkdirSync(resolve(h.stateFile, ".."), { recursive: true });
  writeFileSync(resolve(h.stateFile, "..", "cron-state.json"), "corrupt");
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron show daily");
  assert.ok(last(h).includes(text(locale, "cronPendingApproval")));
  assert.ok(last(h).includes("/cron approve daily"));
  await h.message("/cron approve daily", 999); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!)); assert.equal(last(h), text(locale, "cronStateInvalid"));
  assert.equal(readFileSync(resolve(h.stateFile, "..", "cron-state.json"), "utf8"), "corrupt");
  assert.equal(h.launches(), 0);
});
test("fresh /cron and show do not write chat state, start ACP, flush inbound or invalidate recovery", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  config(h, [job(h)]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron"); await h.message("/cron show daily");
  assert.equal(existsSync(h.stateFile), false); assert.equal(h.launches(), 0);
  assert.equal(await h.manager.nativeCommand("1", "/CRON run daily"), false);
  await h.message("silent-hold");
  const snapshot = h.manager.snapshot("1"), turn = snapshot.turn!, watch = h.manager["watch"], entry = watch["entries"].get(turn.sessionId)!;
  const state = readFileSync(h.stateFile), activity = entry.activity, sent = h.sent.length;
  await h.message("/cron"); await h.message("/cron show daily");
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(h.sent.length, sent); assert.deepEqual(readFileSync(h.stateFile), state);
});
for (const source of ["scheduled", "manual"] as const) test("scheduled Markdown/table/files retain scheduled origin: " + source, async t => {
  const h = mockTelegram(t, {}, "normal"); writeFileSync(resolve(h.other, "report.txt"), "final report");
  const output = result(h, { cwd: h.other, text: result(h).text + "\n[[send-file: report.txt | Report]]" });
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), output, { source, signal: new AbortController().signal }), "ok");
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 22)); assert.ok(sends(h).some(c => c.payload.parse_mode === "HTML"));
  assert.ok(h.calls.some(c => c.method === "sendDocument" && c.payload.message_thread_id === 22));
  assert.doesNotMatch(JSON.stringify(sends(h)), /send-file:/);
  const dir = resolve(h.cwd, "history"), archive = JSON.parse(readFileSync(resolve(dir, readdirSync(dir)[0]!), "utf8").trim());
  assert.equal(archive.kind, "scheduled"); assert.equal(archive.origin, "scheduled"); assert.equal(archive.v, 2); assert.ok(archive.id);
  assert.equal(archive.chatKey, "1:22"); assert.equal(archive.threadId, 22);
  assert.equal(archive.sessionId, "temporary"); assert.equal(archive.cwd, h.other); assert.match(archive.text, /^\[cron: daily\]/);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
for (const locale of ["en", "zh"] as const) test("heartbeat silence, manual notice, sanitized failure and archive opt-out: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, historyArchiveEnabled: false });
  const silent = result(h, { status: "silent", text: "[[NO_NOTIFY]]" });
  assert.equal(await h.ui.deliverScheduledResult(job(h), silent, { source: "scheduled", signal: new AbortController().signal }), "silent"); assert.equal(h.calls.length, 0);
  await h.ui.deliverScheduledResult(job(h), silent, { source: "manual", sourceChatKey: "1:10", signal: new AbortController().signal });
  assert.equal(last(h), text(locale, "cronSilent", { name: "Daily" })); assert.equal(sends(h).at(-1)!.payload.message_thread_id, 10);
  for (const status of ["timeout", "error"] as const) {
    await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), result(h, { status, text: "/Users/private/token=do-not-show" }), { source: "scheduled", signal: new AbortController().signal });
    assert.equal(last(h), text(locale, status === "timeout" ? "cronTimeout" : "cronError", { name: "Daily" }));
  }
  await h.ui.deliverScheduledResult(job(h), result(h), { source: "scheduled", signal: new AbortController().signal }); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
for (const locale of ["en", "zh"] as const) test("empty scheduled output uses a completion notice rather than zero files: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale });
  for (const body of ["", " \n\t "]) {
    assert.equal(await h.ui.deliverScheduledResult(job(h), result(h, { text: body }), { source: "scheduled", signal: new AbortController().signal }), "ok");
    assert.ok(last(h).includes(text(locale, "cronEmptyOutput")));
    assert.ok(!last(h).includes(text(locale, "outboundCompleted", { count: 0 })));
  }
  assert.equal(existsSync(resolve(h.cwd, "history")), false);
  assert.ok(h.calls.every(c => c.method === "sendMessage"));
});
for (const locale of ["en", "zh"] as const) test("cron redaction preserves slash phrases while hiding path tokens: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale }), name = "早/晚报 CPU/内存 A/B 测试";
  const paths = ["/Users/private/file", "~/.ssh/id_rsa", "C:\\private\\file"];
  const prefixes = ["", "prefix ", '"', "'", "(", "[", "path=", "path:"];
  config(h, [job(h, { name, prompt: name + "\n" + paths.flatMap(path => prefixes.map(prefix => prefix + path)).join("\n") })]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron"); assert.ok(last(h).includes(name));
  await h.message("/cron show daily"); assert.ok(last(h).includes(name));
  for (const path of paths) assert.ok(!last(h).includes(path), path);
  for (const prefix of prefixes) assert.ok(last(h).includes(prefix + "[path hidden]"), prefix);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  await h.ui.deliverScheduledResult(job(h, { name }), result(h, { text: "done" }), { source: "scheduled", signal: new AbortController().signal });
  assert.ok(last(h).includes(name));
});
test("deleted topic and Telegram topic_not_found stop delivery without main-chat fallback", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: (method, payload) => {
    if (method === "sendMessage" && payload.message_thread_id === 22) throw { error_code: 400, description: "Bad Request: message thread not found" };
  } });
  await h.message("/topic delete", 1, "private", 10); const count = h.calls.length;
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 10 }), result(h), { source: "scheduled", signal: new AbortController().signal }), "topic_not_found"); assert.equal(h.calls.length, count);
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), result(h), { source: "scheduled", signal: new AbortController().signal }), "topic_not_found");
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 22)); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
test("file-only result reports completion; topic disappearance during upload returns topic_not_found", async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => { if (method === "sendDocument") throw { error_code: 400, description: "Bad Request: message thread not found" }; } });
  writeFileSync(resolve(h.cwd, "report.txt"), "report");
  const status = await h.ui.deliverScheduledResult(job(h, { threadId: 33 }), result(h, { text: "[[send-file: report.txt]]" }), { source: "scheduled", signal: new AbortController().signal });
  assert.equal(status, "topic_not_found"); assert.ok(sends(h).every(c => c.payload.message_thread_id === 33));
  assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
test("scheduler successful manual run asynchronously delivers configured destination", async t => {
  const h = mockTelegram(t, {}, "normal"); config(h, [job(h, { threadId: 22 })]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, { runIsolatedTask: async () => result(h) }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron run daily", 1, "private", 10); await until(() => scheduler.listJobs().jobs[0]?.lastStatus === "ok");
  assert.ok(sends(h).some(c => c.payload.message_thread_id === 10)); assert.ok(sends(h).some(c => c.payload.message_thread_id === 22));
  const store = new SchedulesStore({ ...h.manager.memoryOptions(), allowedIds: new Set([1]) }); assert.equal(store.read().kind, "ok");
});

for (const approval of ["button", "digest"] as const) test("review A cannot approve changed B; fresh snapshot approves via " + approval, async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", hasTopicsEnabled: true });
  config(h, [job(h, { mode: "plan", prompt: "reviewed A " + "text ".repeat(900) + "END_OF_DEFINITION" })]);
  let executions = 0;
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
    runIsolatedTask: async () => { executions++; return result(h); },
  }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  const card = () => ({
    token: (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data,
    messageId: h.lastId(), digest: /SHA-256: ([a-f0-9]{64})(?![a-f0-9])/.exec(last(h))![1]!,
  });
  await h.message("/cron show daily", 1, "private", 10); const a = card();
  assert.match(a.token, /^ca:[a-f0-9]{8}$/); assert.match(last(h), /END_OF_DEFINITION/);
  assert.match(sends(h).map(c => c.payload.text).join("\n"), /"mode": "plan"/);
  config(h, [job(h, { mode: "full", prompt: "unreviewed B" })]);
  await h.message("/cron approve daily", 1, "private", 10);
  assert.equal(last(h), text("en", "cronFingerprintRequired", { id: "daily" }));
  await h.message("/cron approve daily " + a.digest, 1, "private", 10);
  assert.equal(last(h), text("en", "cronDigestMismatch", { id: "daily" }));
  await h.callback(a.token, a.messageId, 1, undefined, 10);
  assert.equal(last(h), text("en", "cronDigestMismatch", { id: "daily" }));
  scheduler.tick(); assert.equal(executions, 0); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron show daily", 1, "private", 10); const b = card();
  assert.notEqual(a.digest, b.digest);
  // Neither cross-topic nor forged message callbacks may consume the authentic token.
  await h.callback(b.token, b.messageId, 1, undefined, 22);
  await h.callback(b.token, b.messageId + 1, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  if (approval === "button") await Promise.all([h.callback(b.token, b.messageId, 1, "first", 10), h.callback(b.token, b.messageId, 1, "duplicate", 10)]);
  else await h.message("/cron approve daily " + b.digest.toUpperCase(), 1, "private", 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
  assert.equal(scheduler.listJobs().jobs[0]!.approvedDigest, jobDigest(scheduler.listJobs().jobs[0]!));
  scheduler.tick(); await until(() => executions === 1);
});
test("cron confirmation expires, is bounded to 128 and is removed on topic deletion", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", hasTopicsEnabled: true });
  config(h, [job(h)]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  const cards: Array<{ token: string; messageId: number }> = [];
  for (let i = 0; i < 129; i++) {
    await h.message("/cron show daily", 1, "private", 10);
    cards.push({ token: (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data, messageId: h.lastId() });
  }
  const first = cards[0]!, latest = cards.at(-1)!;
  await h.callback(first.token, first.messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001);
  await h.callback(latest.token, latest.messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false); clock.mock.restore();
  await h.message("/cron show daily", 1, "private", 10);
  const token = (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data, messageId = h.lastId();
  await h.message("/topic delete", 1, "private", 10);
  await h.callback(token, messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
});
