import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { stopProcessGroup } from "../src/acp/process-group.js";
import { fixture, sleep } from "./helpers.js";
test("SIGTERM -> 1s -> liveness -> SIGKILL; ESRCH is idempotent", async () => {
  const calls: Array<number | string> = [];
  await stopProcessGroup(123, {
    kill: (pid, signal) => { assert.equal(pid, -123); calls.push(signal); },
    sleep: async ms => { calls.push(ms); },
  });
  assert.deepEqual(calls, ["SIGTERM", 1000, 0, "SIGKILL"]);
  await stopProcessGroup(123, { kill: () => { throw Object.assign(new Error(), { code: "ESRCH" }); } });
  await stopProcessGroup(undefined);
  await assert.rejects(stopProcessGroup(123, { kill: () => { throw Object.assign(new Error("sensitive"), { code: "EPERM" }); } }), /^Error: process_group_cleanup_failed$/);
});
test("macOS transient EPERM retries until reaped ESRCH; never signals a disappeared group again", async () => {
  const signals: Array<string | number> = [], waits: number[] = [];
  await stopProcessGroup(123, {
    kill: (_pid, signal) => {
      signals.push(signal);
      throw Object.assign(new Error(), { code: signals.length === 1 ? "EPERM" : "ESRCH" });
    },
    sleep: async ms => { waits.push(ms); },
  });
  assert.deepEqual(signals, ["SIGTERM", "SIGTERM"]); assert.deepEqual(waits, [25]);
});
for (const mode of ["group-term", "group-ignore", "group-tree"]) test("real detached fixture cleanup: " + mode, async t => {
  const child = spawn(process.execPath, [fixture, mode], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(async () => { await stopProcessGroup(child.pid, { graceMs: 10 }); });
  const [ready] = await once(child.stdout, "data");
  const worker = mode === "group-tree" ? (JSON.parse(String(ready)) as { worker: number }).worker : undefined;
  const exited = once(child, "exit");
  await stopProcessGroup(child.pid, { graceMs: 50 });
  const [, signal] = await exited;
  assert.equal(signal, mode === "group-ignore" ? "SIGKILL" : "SIGTERM");
  if (worker) {
    // A killed orphan can briefly remain a zombie; kill(0) alone cannot distinguish it.
    await sleep(50);
    const probe = spawn("ps", ["-o", "stat=", "-p", String(worker)]);
    let state = ""; probe.stdout.on("data", data => { state += data; });
    await once(probe, "close");
    assert.ok(!state.trim() || state.trim().startsWith("Z"), "worker must not remain running");
  }
});
