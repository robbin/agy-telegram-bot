import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, validateCwd, within, type Config } from "../config.js";
import { log } from "../logger.js";
import { isSensitivePath } from "./outbound-files.js";
import { isValidTimeZone, matchesCron, nextCronRun, parseCronExpression, slotKeyAt } from "./cron-expr.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "./session-manager.js";

export const SCHEDULES_FILENAME = "schedules.json";
export const MAX_SCHEDULES_BYTES = 128 * 1024;
export const MAX_CRON_JOBS = 50;
export const AT_MISFIRE_GRACE_MS = 5 * 60 * 1000;
export const CRON_STATE_FILENAME = "cron-state.json";
export type CronRunStatus = "ok" | "silent" | "error" | "timeout" | "cancelled" | "topic_not_found";
export interface CronJobState {
  lastRunAt?: string; lastFinishedAt?: string; lastDurationMs?: number; lastStatus?: CronRunStatus;
  lastTriggeredSlot?: string; atCompletedAt?: string;
}
export interface CronOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; allowedIds: Set<number>;
}
const idSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  .refine(value => Number.isFinite(Date.parse(value)));
const jobSchema = z.object({
  id: idSchema, name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().default(true),
  cron: z.string().refine(value => { try { parseCronExpression(value); return true; } catch { return false; } }).optional(),
  everyMinutes: z.number().int().min(1).max(10080).optional(), at: timestamp.optional(),
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).default("full"),
  model: z.string().trim().min(1).max(120).optional(), effort: z.string().trim().min(1).max(64).optional(),
  timeoutSeconds: z.number().int().min(30).max(1800).default(300), heartbeat: z.boolean().default(false),
}).strict().refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1);
const schedulesSchema = z.object({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) }).strict()
  .refine(c => new Set(c.jobs.map(j => j.id.toLowerCase())).size === c.jobs.length);
export type CronJob = z.infer<typeof jobSchema> & { name: string; chatId: number; cwd: string };
export type SchedulesResult = { kind: "invalid" } | { kind: "ok"; config: { version: 1; jobs: CronJob[] }; exists: boolean };
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
function fail(): never { throw new Error("unsafe_cron_file"); }
function close(fd?: number): void { if (fd !== undefined) { try { closeSync(fd); } catch { /* No native diagnostics. */ } } }
function optionalStat(path: string): Stats | undefined { try { return lstatSync(path); } catch (e) { if (missing(e)) return; throw e; } }
// Snapshot the entire parent chain, including lexical symlink ancestors (e.g. macOS /var).
function directories(path: string) {
  const snapshots: Array<{ path: string; canonical: string; stat: Stats }> = [];
  for (let p = dirname(path);; p = dirname(p)) {
    const canonical = realpathSync(p), stat = lstatSync(p);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) fail();
    snapshots.push({ path: p, canonical, stat });
    if (dirname(p) === p) break;
  }
  if (snapshots[0]!.stat.isSymbolicLink()) fail();
  return snapshots;
}
function verifyDirectories(dirs: ReturnType<typeof directories>): void {
  for (const d of dirs) if (!same(lstatSync(d.path), d.stat) || realpathSync(d.path) !== d.canonical) fail();
}
function checkSchedulePath(options: CronOptions, path: string): void {
  const canonical = canonicalPath(path), roots = options.allowedRoots.map(canonicalPath);
  const lexical = [...options.allowedRoots.map(p => resolve(p)), ...roots];
  if (!lexical.some(r => within(path, r)) || !roots.some(r => within(canonical, r))) fail();
  const states = [resolve(options.stateFile), canonicalPath(options.stateFile),
    resolve(dirname(options.stateFile), CRON_STATE_FILENAME), canonicalPath(resolve(dirname(options.stateFile), CRON_STATE_FILENAME))];
  for (const name of [path, canonical]) for (let p = name;; p = dirname(p)) {
    if (isSensitivePath(p) || states.some(s => p === s || p.startsWith(s + "."))) fail();
    if (dirname(p) === p) break;
  }
}
function readSafe(path: string, limit: number): { data: Buffer; stat: Stats } {
  const dirs = directories(path), before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) fail();
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !same(stat, before)) fail();
    const data = Buffer.alloc(limit + 1); let length = 0, count;
    while (length < data.length && (count = readSync(fd, data, length, data.length - length, null)) > 0) length += count;
    verifyDirectories(dirs);
    const after = lstatSync(path), end = fstatSync(fd);
    if (!same(after, stat) || !after.isFile() || after.isSymbolicLink() || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs ||
      length > limit || data.subarray(0, length).includes(0)) fail();
    // Reject malformed UTF-8 rather than silently repairing JSON/prompt contents.
    new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
    return { data: data.subarray(0, length), stat };
  } finally { close(fd); }
}
function atomicWrite(path: string, data: string, dirs: ReturnType<typeof directories>, before?: Stats): void {
  const temp = path + ".tmp." + randomBytes(8).toString("hex");
  let fd: number | undefined, dir: number | undefined, created = false;
  const verify = () => {
    verifyDirectories(dirs);
    const current = optionalStat(path);
    if (before ? !current || !same(current, before) || !current.isFile() || current.isSymbolicLink() || current.mtimeMs !== before.mtimeMs || current.size !== before.size : current !== undefined) fail();
  };
  try {
    verify();
    dir = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(fstatSync(dir), dirs[0]!.stat)) fail();
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
    verify(); writeFileSync(fd, data); fsyncSync(fd);
    const tempStat = lstatSync(temp);
    if (!same(tempStat, fstatSync(fd)) || !tempStat.isFile() || tempStat.nlink !== 1) fail();
    verify(); renameSync(temp, path); created = false; fsyncSync(dir);
  } finally {
    close(fd); close(dir);
    if (created) { try { verifyDirectories(dirs); unlinkSync(temp); } catch { /* Never follow a changed parent to clean up. */ } }
  }
}
export class SchedulesStore {
  private signature = "";
  constructor(readonly options: CronOptions) {}
  private readCurrent(): { result: Extract<SchedulesResult, { kind: "ok" }>; raw?: { version: 1; jobs: Array<Record<string, unknown>> }; stat?: Stats } {
    const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME);
    checkSchedulePath(this.options, path);
    if (!optionalStat(path)) {
      this.signature = "missing";
      return { result: { kind: "ok", config: { version: 1, jobs: [] }, exists: false } };
    }
    const { data, stat } = readSafe(path, MAX_SCHEDULES_BYTES);
    checkSchedulePath(this.options, path);
    const signature = createHash("sha256").update(data).digest("hex");
    try {
      const raw = JSON.parse(data.toString("utf8")), parsed = schedulesSchema.parse(raw);
      const jobs = parsed.jobs.map(job => {
        const chatId = job.chatId ?? this.options.allowedIds.values().next().value;
        if (!chatId || !this.options.allowedIds.has(chatId)) fail();
        return { ...job, name: job.name ?? job.id, chatId,
          cwd: validateCwd(job.cwd ?? this.options.defaultCwd, this.options.allowedRoots, this.options.stateFile) };
      });
      this.signature = "ok:" + signature;
      return { result: { kind: "ok", config: { version: 1, jobs }, exists: true }, raw, stat };
    } catch { this.invalid(signature); throw new Error("invalid_cron_config_logged"); }
  }
  private invalid(signature: string): void {
    if (this.signature !== "invalid:" + signature) log("cron_config_invalid");
    this.signature = "invalid:" + signature;
  }
  read(): SchedulesResult {
    try { return this.readCurrent().result; }
    catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) {
        let signature = "unsafe";
        try { const s = lstatSync(resolve(this.options.defaultCwd, SCHEDULES_FILENAME)); signature += `:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`; } catch { /* Stable failure state. */ }
        this.invalid(signature);
      }
      return { kind: "invalid" };
    }
  }
  setEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" {
    try {
      const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME), dirs = directories(path);
      const current = this.readCurrent();
      if (!current.raw) return "missing";
      const job = current.raw.jobs.find(j => j.id === id.toLowerCase());
      if (!job) return "missing";
      job.enabled = enabled;
      checkSchedulePath(this.options, path); verifyDirectories(dirs);
      const data = JSON.stringify(current.raw, null, 2) + "\n";
      if (Buffer.byteLength(data) > MAX_SCHEDULES_BYTES) fail();
      atomicWrite(path, data, dirs, current.stat);
      return this.read().kind === "ok" ? "ok" : "invalid";
    } catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) this.invalid("write_failed");
      return "invalid";
    }
  }
}
const jobStateSchema = z.object({
  lastRunAt: timestamp.optional(), lastFinishedAt: timestamp.optional(), lastDurationMs: z.number().nonnegative().finite().optional(),
  lastStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled", "topic_not_found"]).optional(),
  lastTriggeredSlot: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/).optional(), atCompletedAt: timestamp.optional(),
}).strict();
const stateSchema = z.object({ version: z.literal(1), jobs: z.record(idSchema, jobStateSchema) }).strict();
export class CronStateStore {
  readonly file: string;
  private jobs: Record<string, CronJobState> = Object.create(null);
  private writable = true;
  constructor(stateFile: string) {
    this.file = resolve(dirname(stateFile), CRON_STATE_FILENAME);
    try {
      // ENOENT is normal only if the file itself is absent, not a broken symlink.
      if (canonicalPath(this.file) === canonicalPath(stateFile)) fail();
      if (!optionalStat(this.file)) return;
      this.jobs = stateSchema.parse(JSON.parse(readSafe(this.file, 1024 * 1024).data.toString("utf8"))).jobs;
    } catch { this.writable = false; log("cron_state_invalid"); }
  }
  get(id: string): CronJobState { return { ...(Object.hasOwn(this.jobs, id) ? this.jobs[id] : {}) }; }
  set(id: string, patch: CronJobState): void {
    this.jobs = { ...this.jobs, [id]: { ...this.get(id), ...patch } };
    if (!this.writable) return;
    let dir: number | undefined;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const dirs = directories(this.file);
      dir = openSync(dirname(this.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!same(fstatSync(dir), dirs[0]!.stat)) fail();
      verifyDirectories(dirs); fchmodSync(dir, 0o700);
      const before = optionalStat(this.file);
      if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) fail();
      atomicWrite(this.file, JSON.stringify({ version: 1, jobs: this.jobs }, null, 2) + "\n", dirs, before);
    } catch { this.writable = false; log("cron_state_invalid"); }
    finally { close(dir); }
  }
}
export interface CronJobView extends CronJob, CronJobState { running: boolean; queued: boolean; nextRunAt?: string; expired: boolean; completed: boolean }
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: { source: "manual" | "scheduled"; sourceChatKey?: string }) => Promise<CronRunStatus>;
interface PendingRun { job: CronJob; source: "manual" | "scheduled"; sourceChatKey?: string; controller: AbortController }
export class CronScheduler {
  private schedules: SchedulesStore;
  private state: CronStateStore;
  private now: () => Date;
  private startedAt: number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private queue: PendingRun[] = [];
  private running = new Map<string, { run: PendingRun; done: Promise<void> }>();
  constructor(private config: Pick<Config, "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency">,
    private manager: { runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> }, private deliver: CronDelivery,
    private options: { now?: () => Date; tickIntervalMs?: number } = {}) {
    this.now = options.now ?? (() => new Date()); this.startedAt = this.now().getTime();
    this.schedules = new SchedulesStore({ ...config, allowedRoots: config.allowedCwdRoots }); this.state = new CronStateStore(config.stateFile);
  }
  start(): void {
    if (this.timer || this.stopped) return;
    this.tick(); this.timer = setInterval(() => this.tick(), this.options.tickIntervalMs ?? 15000); this.timer.unref();
  }
  tick(): void {
    if (this.stopped || !this.config.cronEnabled) return;
    const current = this.schedules.read(); if (current.kind !== "ok") return;
    const now = this.now(), ms = now.getTime();
    for (const job of current.config.jobs) {
      if (!job.enabled) continue;
      const state = this.state.get(job.id);
      const slot = job.cron ? slotKeyAt(now, job.timezone) : undefined;
      const due = job.cron ? matchesCron(parseCronExpression(job.cron), now, job.timezone) && state.lastTriggeredSlot !== slot
        : job.everyMinutes !== undefined ? ms - (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) >= job.everyMinutes * 60000
        : !state.atCompletedAt && ms >= Date.parse(job.at!) && ms - Date.parse(job.at!) <= AT_MISFIRE_GRACE_MS;
      if (!due) continue;
      if (this.busy(job.id)) { log("cron_skipped_busy"); continue; }
      this.enqueue(job, "scheduled", undefined, slot);
    }
  }
  private busy(id: string): boolean { return this.running.has(id) || this.queue.some(r => r.job.id === id); }
  listJobs(): { enabled: boolean; configStatus: "ok" | "invalid"; jobs: CronJobView[] } {
    const current = this.schedules.read();
    return { enabled: this.config.cronEnabled, configStatus: current.kind, jobs: current.kind === "ok" ? current.config.jobs.map(j => this.view(j)) : [] };
  }
  private view(job: CronJob): CronJobView {
    const state = this.state.get(job.id), now = this.now();
    const completed = !!job.at && !!state.atCompletedAt, expired = !!job.at && !completed && now.getTime() - Date.parse(job.at) > AT_MISFIRE_GRACE_MS;
    let next: Date | undefined;
    if (job.enabled && this.config.cronEnabled && !completed && !expired) {
      next = job.cron ? nextCronRun(parseCronExpression(job.cron), now, job.timezone) : job.everyMinutes !== undefined
        ? new Date(Math.max(now.getTime(), (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) + job.everyMinutes * 60000))
        : new Date(Math.max(now.getTime(), Date.parse(job.at!)));
    }
    return { ...job, ...state, running: this.running.has(job.id), queued: this.queue.some(r => r.job.id === job.id), completed, expired, nextRunAt: next?.toISOString() };
  }
  getJob(id: string): { kind: "ok"; job: CronJobView } | { kind: "missing" | "invalid" } {
    const current = this.schedules.read(); if (current.kind !== "ok") return current;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    return job ? { kind: "ok", job: this.view(job) } : { kind: "missing" };
  }
  setJobEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" { return this.schedules.setEnabled(id, enabled); }
  triggerJob(id: string, sourceChatKey?: string): "started" | "busy" | "missing" | "invalid" | "stopped" {
    if (this.stopped) return "stopped";
    const current = this.getJob(id); if (current.kind !== "ok") return current.kind;
    if (this.busy(current.job.id)) return "busy";
    this.enqueue(current.job, "manual", sourceChatKey); return "started";
  }
  private enqueue(job: CronJob, source: "manual" | "scheduled", sourceChatKey?: string, slot?: string): void {
    const time = this.now().toISOString();
    // Persist acceptance before execution/queueing: restart must not replay accepted cron/at slots.
    this.state.set(job.id, { lastRunAt: time, ...(slot ? { lastTriggeredSlot: slot } : {}), ...(source === "scheduled" && job.at ? { atCompletedAt: time } : {}) });
    this.queue.push({ job, source, sourceChatKey, controller: new AbortController() }); this.drain();
  }
  private drain(): void {
    while (!this.stopped && this.queue.length && this.running.size < this.config.cronMaxConcurrency) {
      const run = this.queue.shift()!;
      const done = Promise.resolve().then(() => this.execute(run)).finally(() => { this.running.delete(run.job.id); this.drain(); });
      this.running.set(run.job.id, { run, done });
    }
  }
  private async execute(run: PendingRun): Promise<void> {
    const { job, controller } = run; log("cron_run_started");
    const start = this.now().getTime(); let status: CronRunStatus = "error", durationMs = 0;
    try {
      const result = await this.manager.runIsolatedTask({ ...job, source: run.source, now: this.now(), signal: controller.signal });
      durationMs = result.durationMs;
      status = controller.signal.aborted ? "cancelled" : await this.deliver(job, result, run);
    } catch { status = controller.signal.aborted ? "cancelled" : "error"; durationMs = Math.max(0, this.now().getTime() - start); }
    this.state.set(job.id, { lastFinishedAt: this.now().toISOString(), lastStatus: status, lastDurationMs: durationMs });
    log(status === "ok" ? "cron_run_completed" : status === "silent" ? "cron_run_silent" : status === "timeout" ? "cron_run_timeout" : status === "cancelled" ? "cron_run_cancelled" : "cron_run_failed");
  }
  cancelJob(id: string): boolean {
    id = id.toLowerCase(); const index = this.queue.findIndex(r => r.job.id === id);
    if (index >= 0) {
      this.queue.splice(index, 1); this.state.set(id, { lastFinishedAt: this.now().toISOString(), lastStatus: "cancelled", lastDurationMs: 0 });
      log("cron_run_cancelled"); return true;
    }
    const active = this.running.get(id); if (!active) return false;
    active.run.controller.abort(); return true;
  }
  async stop(): Promise<void> {
    this.stopped = true; clearInterval(this.timer); this.timer = undefined;
    for (const run of [...this.queue]) this.cancelJob(run.job.id);
    for (const { run } of this.running.values()) run.controller.abort();
    await Promise.allSettled([...this.running.values()].map(r => r.done));
  }
}
