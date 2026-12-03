export interface GroupStopOptions {
  graceMs?: number;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void>;
}
export async function stopProcessGroup(pid: number | undefined, options: GroupStopOptions = {}): Promise<void> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;
  const kill = options.kill ?? ((id, signal) => { process.kill(id, signal); });
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let gone = false;
  const signal = async (sig: NodeJS.Signals | 0): Promise<"ok" | "gone" | "denied"> => {
    if (gone) return "gone"; // Never signal a potentially reused numeric group after ESRCH.
    for (let attempt = 0; attempt < 3; attempt++) {
      try { kill(-pid, sig); return "ok"; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") { gone = true; return "gone"; }
        if (code !== "EPERM") return "denied";
        // macOS may report EPERM until SIGCHLD has reaped an exited leader.
        if (attempt < 2) await sleep(25);
      }
    }
    return "denied";
  };
  if (await signal("SIGTERM") === "gone") return;
  await sleep(options.graceMs ?? 1000);
  // Group leader may have exited while a worker is still alive.
  if (await signal(0) === "gone") return;
  if (await signal("SIGKILL") === "denied") throw new Error("process_group_cleanup_failed");
}
