import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** Only accepts the owned spawn handle; Windows wrappers must be stopped with their children. */
export async function stopHarnessProcess(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  if (process.platform === "win32") {
    try {
      await execute("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 });
    } catch (cause) {
      if (child.exitCode === null) throw Object.assign(new Error("Harness process tree cleanup failed.", { cause }), { code: "harness_process_cleanup_failed" });
    }
  } else child.kill();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([closed, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(Object.assign(new Error("Harness process cleanup could not be confirmed."), { code: "harness_process_cleanup_failed" }));
      }, 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
