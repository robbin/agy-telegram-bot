import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { safeLogs } from "../src/ops/service.js";
import { loadConfig } from "../src/config.js";
import { CronScheduler, CronStateStore, SchedulesStore, MAX_SCHEDULES_BYTES, AT_MISFIRE_GRACE_MS } from "../src/bridge/cron.js";
import { SessionManager, type IsolatedTaskOptions, type IsolatedTaskResult } from "../src/bridge/session-manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import type { AcpClient } from "../src/acp/client.js";
import type { AcpConfigOption, SessionUpdate, PermissionRequest, ElicitationRequest, PromptResult } from "../src/acp/types.js";
import { setup, temp, until } from "./helpers.js";

function files(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state", "state.json"); fs.mkdirSync(cwd);
  const options = { defaultCwd: cwd, allowedRoots: [root], allowedIds: new Set([1]), stateFile };
  const path = resolve(cwd, "schedules.json"), store = new SchedulesStore(options);
  const put = (jobs: unknown[], extra = {}) => fs.writeFileSync(path, JSON.stringify({ version: 1, jobs, ...extra }));
  return { root, cwd, stateFile, options, path, store, put };
}
const basic = { id: "daily", cron: "* * * * *", prompt: "Check" };
test("ops cron log whitelist strips arbitrary fields and diagnostics", () => {
  const events = ["cron_config_invalid", "cron_state_invalid", "cron_run_started", "cron_run_completed", "cron_run_silent", "cron_run_failed", "cron_run_timeout", "cron_run_cancelled", "cron_skipped_busy"];
  const logs = events.map(event => JSON.stringify({ event, prompt: "PRIVATE", error: "/private/stack", token: "PRIVATE" })).join("\n");
  assert.deepEqual(safeLogs(logs, 50).split("\n").map(line => JSON.parse(line)), events.map(event => ({ event })));
});
test("cron environment defaults, strict bounds and read-only loading", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: "offline", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const c = loadConfig(env, root, { readOnly: true });
  assert.equal(c.cronEnabled, true); assert.equal(c.cronMaxConcurrency, 1); assert.equal(fs.existsSync(c.defaultCwd), false);
  assert.equal(loadConfig({ ...env, CRON_ENABLED: "false", CRON_MAX_CONCURRENCY: "3" }, root, { readOnly: true }).cronMaxConcurrency, 3);
  for (const n of ["0", "4", "1.5", "01", "-1", "true"]) assert.throws(() => loadConfig({ ...env, CRON_MAX_CONCURRENCY: n }, root, { readOnly: true }));
  assert.throws(() => loadConfig({ ...env, CRON_ENABLED: "yes" }, root, { readOnly: true }));
});
test("missing schedules are empty, strict schema/defaults and updates preserve original fields", t => {
  const h = files(t);
  assert.deepEqual(h.store.read(), { kind: "ok", config: { version: 1, jobs: [] }, exists: false }); assert.equal(fs.existsSync(h.path), false);
  h.put([{ ...basic, name: " Daily ", prompt: " Check ", model: "test", timezone: "UTC" }]);
  const result = h.store.read(); assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
  assert.equal(result.config.jobs[0]!.mode, "full"); assert.equal(result.config.jobs[0]!.chatId, 1);
  assert.equal(result.config.jobs[0]!.timeoutSeconds, 300); assert.equal(result.config.jobs[0]!.cwd, h.cwd);
  const original = JSON.parse(fs.readFileSync(h.path, "utf8"));
  assert.equal(h.store.setEnabled("DAILY", false), "ok");
  assert.deepEqual(JSON.parse(fs.readFileSync(h.path, "utf8")), { ...original, jobs: [{ ...original.jobs[0], enabled: false }] });
  assert.equal(fs.statSync(h.path).mode & 0o777, 0o600); assert.equal(h.store.setEnabled("none", true), "missing");
  for (const jobs of [[{ ...basic, chatId: 2 }], [{ ...basic, cwd: h.root }], [{ ...basic, cwd: "/" }], [{ ...basic, everyMinutes: 1 }],
    [{ ...basic, cron: undefined }], [{ ...basic, at: "2026-01-01" }], [{ ...basic, threadId: 0 }], [{ ...basic, extra: true }],
    [{ ...basic, timezone: "nope" }], [{ ...basic, id: "UPPER" }], [basic, basic], Array.from({ length: 51 }, (_, i) => ({ ...basic, id: "job" + i }))]) {
    h.put(jobs); assert.equal(h.store.read().kind, "invalid");
  }
  h.put([basic], { unknown: true }); assert.equal(h.store.read().kind, "invalid");
});
test("unsafe schedules reject symlinks, roots, sensitive aliases, hardlinks, oversized/binary and directory inputs", t => {
  const h = files(t), other = resolve(h.root, "outside.json"); fs.writeFileSync(other, JSON.stringify({ version: 1, jobs: [basic] }));
  fs.symlinkSync(other, h.path); assert.equal(h.store.read().kind, "invalid"); assert.equal(h.store.setEnabled("daily", false), "invalid"); fs.unlinkSync(h.path);
  fs.linkSync(other, h.path); assert.equal(h.store.read().kind, "invalid"); fs.unlinkSync(h.path);
  for (const data of ["x".repeat(MAX_SCHEDULES_BYTES + 1), Buffer.from([0]), "{bad", Buffer.from([0xff])]) {
    fs.writeFileSync(h.path, data); assert.equal(h.store.read().kind, "invalid");
  }
  h.put([basic]); assert.equal(new SchedulesStore({ ...h.options, allowedRoots: [resolve(h.cwd, "other")] }).read().kind, "invalid");
  assert.equal(new SchedulesStore({ ...h.options, stateFile: h.path }).read().kind, "invalid");
  fs.unlinkSync(h.path); fs.mkdirSync(h.path); assert.equal(h.store.read().kind, "invalid");
});
test("invalid config logs once per failure/content transition without payload", t => {
  const logs: string[] = []; t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.join(" ")));
  const h = files(t); fs.writeFileSync(h.path, "secret prompt invalid");
  h.store.read(); h.store.read(); assert.equal(logs.length, 1);
  fs.writeFileSync(h.path, "other invalid"); h.store.read(); assert.equal(logs.length, 2);
  h.put([basic]); h.store.read(); fs.writeFileSync(h.path, "other invalid"); h.store.read(); assert.equal(logs.length, 3);
  assert.ok(logs.every(l => JSON.parse(l).event === "cron_config_invalid")); assert.doesNotMatch(logs.join(""), /secret|prompt|invalid\"\s*:/);
});
test("secure read and atomic update detect raced-in replacement", t => {
  const h = files(t); h.put([basic]); const original = fs.readFileSync(h.path);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", ((path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (String(path) === h.path) { fs.renameSync(h.path, h.path + ".saved"); fs.symlinkSync(h.path + ".saved", h.path); }
    return open(path, flags, mode);
  }) as typeof fs.openSync);
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(h.store.read().kind, "invalid"); assert.deepEqual(fs.readFileSync(h.path + ".saved"), original);
});
test("atomic schedule update rejects parent replacement before rename and preserves original bytes", t => {
  const h = files(t); h.put([basic]); const original = fs.readFileSync(h.path), moved = h.cwd + "-moved", fsync = fs.fsyncSync;
  let swapped = false;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fsync(fd);
    if (!swapped) { swapped = true; fs.renameSync(h.cwd, moved); fs.mkdirSync(h.cwd); }
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(h.store.setEnabled("daily", false), "invalid");
  assert.equal(fs.existsSync(h.path), false); assert.deepEqual(fs.readFileSync(resolve(moved, "schedules.json")), original);
});
test("bounded reads reject file growth after open", t => {
  const h = files(t); h.put([basic]); const fstat = fs.fstatSync; let grown = false;
  t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => {
    const stat = fstat(...args);
    if (!grown) { grown = true; fs.writeFileSync(h.path, "x".repeat(MAX_SCHEDULES_BYTES + 10)); }
    return stat;
  }) as typeof fs.fstatSync);
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(h.store.read().kind, "invalid");
});
test("cron state rejects symlinks and never overwrites the main state even with a conflicting filename", t => {
  const h = files(t), path = resolve(h.root, "state", "cron-state.json"); fs.mkdirSync(resolve(h.root, "state"));
  fs.writeFileSync(h.stateFile, "protected original"); fs.symlinkSync(h.stateFile, path);
  new CronStateStore(h.stateFile).set("daily", { lastStatus: "ok" }); assert.equal(fs.readFileSync(h.stateFile, "utf8"), "protected original");
  fs.unlinkSync(path); fs.writeFileSync(path, "also protected"); new CronStateStore(path).set("daily", { lastStatus: "ok" });
  assert.equal(fs.readFileSync(path, "utf8"), "also protected");
});
test("cron state persists privately and corrupt state is read-only without blocking", t => {
  const h = files(t), store = new CronStateStore(h.stateFile);
  store.set("daily", { lastRunAt: "2026-01-01T00:00:00.000Z", lastStatus: "ok", lastTriggeredSlot: "2026-01-01T00:00" });
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600); assert.equal(fs.statSync(resolve(h.root, "state")).mode & 0o777, 0o700);
  assert.deepEqual(new CronStateStore(h.stateFile).get("daily"), store.get("daily")); assert.equal(fs.existsSync(h.stateFile), false);
  fs.writeFileSync(store.file, "damaged private original"); const bad = new CronStateStore(h.stateFile);
  bad.set("daily", { lastStatus: "error" }); assert.equal(bad.get("daily").lastStatus, "error"); assert.equal(fs.readFileSync(store.file, "utf8"), "damaged private original");
});
function scheduling(t: TestContext, concurrency = 1, enabled = true) {
  const h = files(t); let now = new Date("2026-01-01T00:00:00Z");
  const starts: IsolatedTaskOptions[] = [], finishes: Array<() => void> = [], deliveries: IsolatedTaskResult[] = [];
  const config = { ...h.options, allowedCwdRoots: h.options.allowedRoots, cronEnabled: enabled, cronMaxConcurrency: concurrency };
  const manager = { runIsolatedTask: async (o: IsolatedTaskOptions): Promise<IsolatedTaskResult> => {
    starts.push(o); await new Promise<void>(done => { finishes.push(done); if (o.signal?.aborted) done(); else o.signal?.addEventListener("abort", () => done(), { once: true }); });
    return { status: o.signal?.aborted ? "cancelled" : "ok", text: "done", cwd: o.cwd, durationMs: 1 };
  } };
  const scheduler = new CronScheduler(config, manager, async (_j, result) => { deliveries.push(result); return result.status; }, { now: () => now });
  t.after(() => scheduler.stop());
  return { ...h, config, manager, starts, finishes, deliveries, scheduler, setTime: (value: string | number) => { now = new Date(value); } };
}
test("same-minute persisted dedupe, current-minute only after sleep, restart", async t => {
  const h = scheduling(t); h.put([basic]); h.scheduler.tick(); h.scheduler.tick(); await until(() => h.starts.length === 1);
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  h.scheduler.tick(); assert.equal(h.starts.length, 1); await h.scheduler.stop();
  const again = new CronScheduler(h.config, h.manager, async (_j, r) => r.status, { now: () => new Date("2026-01-01T00:00:45Z") });
  again.tick(); await new Promise(r => setImmediate(r)); assert.equal(h.starts.length, 1); await again.stop();
  const later = new CronScheduler(h.config, h.manager, async (_j, r) => r.status, { now: () => new Date("2026-01-01T08:00:00Z") });
  later.tick(); await until(() => h.starts.length === 2); later.tick(); assert.equal(h.starts.length, 2); await later.stop();
});
test("everyMinutes skips missed intervals, cron does not replay unmatched past minutes", async t => {
  const h = scheduling(t); h.put([{ id: "interval", everyMinutes: 2, prompt: "Check" }, { ...basic, cron: "5 0 * * *" }]);
  h.scheduler.tick(); assert.equal(h.starts.length, 0); h.setTime("2026-01-01T00:01Z"); h.scheduler.tick(); assert.equal(h.starts.length, 0);
  h.setTime("2026-01-01T08:00Z"); h.scheduler.tick(); await until(() => h.starts.length === 1);
  h.finishes.shift()!(); await until(() => h.deliveries.length === 1); h.scheduler.tick(); assert.equal(h.starts.length, 1);
});
test("at grace, expired/completed views and manual override while disabled", async t => {
  const h = scheduling(t); h.put([{ id: "once", at: "2025-12-31T23:55:00Z", prompt: "once" }, { id: "old", at: "2025-12-31T23:54:59Z", prompt: "old" }]);
  assert.equal(AT_MISFIRE_GRACE_MS, 300000); h.scheduler.tick(); await until(() => h.starts.length === 1);
  assert.equal(h.scheduler.listJobs().jobs[0]!.completed, true); assert.equal(h.scheduler.listJobs().jobs[1]!.expired, true);
  h.finishes.shift()!(); await until(() => h.deliveries.length === 1); h.scheduler.tick(); assert.equal(h.starts.length, 1);
  assert.equal(h.scheduler.setJobEnabled("old", false), "ok"); assert.equal(h.scheduler.triggerJob("old"), "started"); await until(() => h.starts.length === 2);
});
test("manual testing does not consume a future at trigger or its persisted completion", async t => {
  const h = scheduling(t); h.put([{ id: "once", at: "2026-01-01T01:00:00Z", prompt: "once" }]);
  assert.equal(h.scheduler.triggerJob("once"), "started"); await until(() => h.starts.length === 1);
  assert.equal(h.starts[0]!.source, "manual");
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  assert.equal(h.scheduler.listJobs().jobs[0]!.completed, false);
  assert.equal(new CronStateStore(h.stateFile).get("once").atCompletedAt, undefined);
  h.setTime("2026-01-01T01:00:00Z"); h.scheduler.tick(); await until(() => h.starts.length === 2);
  assert.equal(h.starts[1]!.source, "scheduled"); assert.equal(h.scheduler.listJobs().jobs[0]!.completed, true);
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  assert.equal(new CronStateStore(h.stateFile).get("once").atCompletedAt, "2026-01-01T01:00:00.000Z");
  h.scheduler.tick(); h.setTime("2026-01-01T01:01:00Z"); h.scheduler.tick();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.starts.length, 2);
});
test("FIFO, busy dedupe, concurrency 1–3, cancel queued/active and stop await", async t => {
  for (const max of [1, 2, 3]) {
    const h = scheduling(t, max); h.put(Array.from({ length: 5 }, (_, i) => ({ ...basic, id: "job" + i })));
    h.scheduler.tick(); await until(() => h.starts.length === max);
    assert.equal(h.scheduler.listJobs().jobs.filter(j => j.queued).length, 5 - max);
    assert.equal(h.scheduler.triggerJob("job0"), "busy"); assert.equal(h.scheduler.triggerJob("job4"), "busy");
    assert.equal(h.scheduler.cancelJob("job4"), true); assert.equal(h.scheduler.cancelJob("job4"), false);
    h.finishes.shift()!(); await until(() => h.starts.length === max + 1); assert.equal(h.starts.at(-1)!.id, "job" + max);
    await h.scheduler.stop(); assert.ok(h.scheduler.listJobs().jobs.every(j => !j.running && !j.queued));
    assert.equal(h.scheduler.triggerJob("job0"), "stopped");
  }
});
test("global pause permits manual work and cancelled work never delivers", async t => {
  const h = scheduling(t, 1, false); h.put([basic]); h.scheduler.start(); h.scheduler.tick(); assert.equal(h.starts.length, 0);
  assert.equal(h.scheduler.listJobs().enabled, false); assert.equal(h.scheduler.triggerJob("daily", "1:10"), "started"); await until(() => h.starts.length === 1);
  assert.equal(h.scheduler.cancelJob("daily"), true); await h.scheduler.stop(); assert.equal(h.deliveries.length, 0);
});

function isolated(t: TestContext) {
  const h = files(t), updates: Array<(id: string, update: SessionUpdate) => void> = [], permissions: Array<(req: PermissionRequest) => void> = [], questions: Array<(req: ElicitationRequest) => void> = [], disconnects: Array<(reason: string) => void> = [];
  const calls: Array<{ kind: string; value: unknown }> = [];
  let finish!: (value: PromptResult) => void, nextId = 0;
  const configOptions: AcpConfigOption[] = ["mode", "model", "thought_level"].map(id => ({ id, name: id, type: "select", currentValue: "default", options: ["auto", "plan", "test", "high"].map(value => ({ value, name: value })) }));
  const client: AcpClient = {
    ensureConnected: async () => {}, newSession: async () => ({ sessionId: "isolated" + (++nextId), configOptions }),
    resumeSession: async () => { throw new Error("must not resume"); }, listSessions: async () => [],
    closeSession: async id => { calls.push({ kind: "close", value: id }); },
    setConfigOption: async (_id, key, value) => { calls.push({ kind: key, value }); return configOptions; },
    prompt: (_id, content) => { calls.push({ kind: "prompt", value: content }); return { rpcId: nextId, promise: new Promise(resolve => { finish = resolve; }) }; },
    cancel: async id => { calls.push({ kind: "cancel", value: id }); }, forceReset: async () => { throw new Error("must not reset shared backend"); }, dispose: async () => {},
    respondPermission: async (_id, outcome) => { calls.push({ kind: "permission", value: outcome }); },
    respondElicitation: async (_id, outcome) => { calls.push({ kind: "question", value: outcome }); },
    onSessionUpdate: f => { updates.push(f); return () => {}; }, onPermissionRequest: f => { permissions.push(f); return () => {}; },
    onElicitationRequest: f => { questions.push(f); return () => {}; }, onDisconnect: f => { disconnects.push(f); return () => {}; },
  };
  const manager = new SessionManager(client, new StateStore(h.stateFile), { defaultCwd: h.cwd, allowedCwdRoots: [h.root], stateFile: h.stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0 });
  // The fake client has no socket/process handle; keep the fixture alive while production timers are unref'ed.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => { try { await manager.dispose(); } finally { clearInterval(keepAlive); } });
  const options: IsolatedTaskOptions = { id: "daily", name: "Daily", cwd: h.cwd, prompt: "check", source: "scheduled", mode: "full", timeoutSeconds: 30 };
  return { ...h, manager, client, calls, options, finish: () => finish({ stopReason: "end_turn" }),
    update: (text: string, kind = "agent_message_chunk") => updates.forEach(f => f("isolated" + nextId, { sessionUpdate: kind, content: { type: "text", text } })),
    permission: (kinds: string[]) => permissions.forEach(f => f({ rpcId: 1, sessionId: "isolated" + nextId, toolCall: { rawInput: {} }, options: kinds.map((kind, i) => ({ optionId: "o" + i, kind, name: kind })) })),
    question: () => questions.forEach(f => f({ rpcId: 2, sessionId: "isolated" + nextId, mode: "form", message: "Question", requestedSchema: {} })),
    disconnect: () => disconnects.forEach(f => f("test")),
  };
}
test("full prefers allow_once, falls back allow_always, never guesses; non-full declines; no interactive elicitation", async t => {
  const h = isolated(t);
  for (const mode of ["full", "auto"] as const) {
    const run = h.manager.runIsolatedTask({ ...h.options, mode, model: "test", effort: "high" });
    await until(() => h.manager["isolated"].size === 1 && h.calls.filter(c => c.kind === "prompt").length === (mode === "full" ? 1 : 2));
    h.permission(["reject_once", "allow_always", "allow_once"]); h.permission(["allow_always"]); h.permission(["reject_once"]); h.question();
    const outcomes = h.calls.filter(c => c.kind === "permission").slice(-3).map(c => c.value);
    assert.deepEqual(outcomes, mode === "full" ? [{ outcome: "selected", optionId: "o2" }, { outcome: "selected", optionId: "o0" }, { outcome: "cancelled" }] : Array(3).fill({ outcome: "cancelled" }));
    assert.deepEqual(h.calls.findLast(c => c.kind === "question")!.value, { action: "decline" });
    h.update("thought", "agent_thought_chunk"); h.update("Result"); h.finish(); assert.equal((await run).text, "Result");
  }
  assert.equal(h.calls.filter(c => c.kind === "close").length, 2);
  for (const value of ["[Telegram Bridge Session Instructions]", "[Scheduled Task Context]", "unattended", "check"]) assert.ok(String(h.calls.find(c => c.kind === "prompt")!.value).includes(value));
  assert.ok(h.calls.some(c => c.kind === "mode" && c.value === "auto"));
  assert.equal(h.manager["runtimes"].size, 0); assert.equal(h.manager["earlyMetadata"].size, 0); assert.equal(fs.existsSync(h.stateFile), false);
});
test("heartbeat silence is exact, heartbeat-only, and requires no outbound requests", async t => {
  const h = isolated(t); let count = 0;
  for (const [text, heartbeat, status] of [[" [[no_notify]] \n", true, "silent"], ["[[NO_NOTIFY]]", false, "ok"], ["extra [[NO_NOTIFY]]", true, "ok"], ["[[NO_NOTIFY]]\n[[send-file: report.txt]]", true, "ok"]] as const) {
    const run = h.manager.runIsolatedTask({ ...h.options, heartbeat }); await until(() => h.calls.filter(c => c.kind === "prompt").length === count + 1);
    h.update(text); h.finish(); assert.equal((await run).status, status); count++;
  }
});
test("hard deadline and abort do not wait forever for prompt/cancel/close or reset main client", async t => {
  const h = isolated(t);
  h.client.cancel = async () => new Promise(() => {}); h.client.closeSession = async () => new Promise(() => {});
  const result = await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 0.02 }); assert.equal(result.status, "timeout"); assert.equal(h.manager["isolated"].size, 0);
  const controller = new AbortController(); const run = h.manager.runIsolatedTask({ ...h.options, signal: controller.signal });
  await until(() => h.manager["isolated"].size === 1); controller.abort(); assert.equal((await run).status, "cancelled");
  const disconnected = h.manager.runIsolatedTask(h.options); await until(() => h.manager["isolated"].size === 1); h.disconnect(); assert.equal((await disconnected).status, "error");
  const disposed = h.manager.runIsolatedTask(h.options); await until(() => h.manager["isolated"].size === 1); await h.manager.dispose(); assert.equal((await disposed).status, "cancelled");
});
test("timeout during connection/new-session setup closes late sessions without prompting", async t => {
  const h = isolated(t), rejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onUnhandled); t.after(() => process.off("unhandledRejection", onUnhandled));
  let opened!: (session: { sessionId: string; configOptions: AcpConfigOption[] }) => void;
  h.client.newSession = () => new Promise(resolve => { opened = resolve; });
  const result = await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 0.02 }); assert.equal(result.status, "timeout");
  opened({ sessionId: "late", configOptions: [] }); await until(() => h.calls.some(c => c.kind === "close" && c.value === "late"));
  assert.equal(h.manager["isolated"].size, 0); assert.equal(h.calls.some(c => c.kind === "prompt"), false);
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  const controller = new AbortController(); controller.abort();
  const cancelled = await h.manager.runIsolatedTask({ ...h.options, signal: controller.signal }); assert.equal(cancelled.status, "cancelled");
  assert.equal(fs.existsSync(h.stateFile), false);
});
for (const reason of ["timeout", "cancelled"] as const) test("late prompt rejection is contained after " + reason, async t => {
  const h = isolated(t), rejections: unknown[] = [], controller = new AbortController();
  const onUnhandled = (error: unknown) => { rejections.push(error); };
  process.on("unhandledRejection", onUnhandled); t.after(() => process.off("unhandledRejection", onUnhandled));
  let rejectPrompt: ((reason: Error) => void) | undefined;
  h.client.prompt = () => ({ rpcId: 1, promise: new Promise((_resolve, reject) => { rejectPrompt = reject; }) });
  const run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: reason === "timeout" ? 0.02 : 30, signal: controller.signal });
  await until(() => rejectPrompt); if (reason === "cancelled") controller.abort();
  const outcome = await run; assert.equal(outcome.status, reason);
  rejectPrompt!(new Error("late offline prompt failure"));
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejections, []); assert.equal(outcome.status, reason);
  assert.equal(h.manager["isolated"].size, 0); assert.equal(h.manager["isolatedPending"].size, 0);
  assert.ok(h.calls.some(c => c.kind === "cancel")); assert.ok(h.calls.some(c => c.kind === "close"));
});
for (const stage of ["ensureConnected", "newSession"] as const) test("disconnect during isolated " + stage + " returns error", async t => {
  const h = isolated(t);
  let release: (() => void) | undefined;
  if (stage === "ensureConnected") h.client.ensureConnected = () => new Promise(resolve => { release = resolve; });
  else h.client.newSession = () => new Promise(resolve => { release = () => resolve({ sessionId: "late", configOptions: [] }); });
  const run = h.manager.runIsolatedTask(h.options); await until(() => release);
  assert.equal(h.manager["isolated"].size, 0); h.disconnect();
  assert.equal((await run).status, "error"); assert.equal(h.manager["isolatedPending"].size, 0);
  release!();
  if (stage === "newSession") await until(() => h.calls.some(c => c.kind === "close" && c.value === "late"));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.calls.some(c => c.kind === "prompt"), false);
});
test("isolated completion preserves active chat runtime, persisted state and recovery", async t => {
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 60000 }); await h.manager.prompt("1", "silent-hold");
  const state = fs.readFileSync(h.stateFile), runtime = h.manager["runtimes"].get("1"), recovery = h.manager["recovery"], events = h.events.length;
  const result = await h.manager.runIsolatedTask({ id: "daily", name: "Daily", cwd: h.cwd, prompt: "check", source: "manual", mode: "full", timeoutSeconds: 30 });
  assert.equal(result.status, "ok"); assert.deepEqual(fs.readFileSync(h.stateFile), state); assert.equal(h.manager["runtimes"].get("1"), runtime);
  assert.equal(h.manager["recovery"], recovery); assert.equal(h.events.length, events); assert.ok(h.manager.snapshot("1").turn);
  assert.ok(h.sent.some(f => f.method === "session/close" && (f.params as { sessionId: string }).sessionId === result.sessionId));
});
