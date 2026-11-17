import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import net, { type Server } from "node:net";
import os from "node:os";
import path from "node:path";

type ControlAction = "status" | "pause" | "resume";
export interface DesktopControlStatus { paused: boolean; busy: boolean }
const PROTOCOL = "my-mate-desktop-control-v1";

function controlError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

// The OS owns this mutex, so a crashed process cannot leave an expiring lease
// that a suspended process could later resume using.
export class DesktopControl {
  private readonly directory: string;
  private readonly endpoint: string | { port: number; host: string; exclusive: boolean };
  private server: Server | null = null;
  private busy = false;
  private acquiring = false;
  private ownsMarker = false;
  private onTakeover: () => Promise<void> = async () => {};
  private controls: Promise<unknown> = Promise.resolve();

  constructor(options: { directory?: string } = {}) {
    this.directory = path.resolve(options.directory || process.env.MY_MATE_DESKTOP_CONTROL_DIR || path.join(os.homedir(), ".my-mate", "desktop-control"));
    const key = createHash("sha256").update(`${os.userInfo().username}\0${this.directory}`).digest("hex").slice(0, 24);
    this.endpoint = process.platform === "win32" ? `\\\\.\\pipe\\my-mate-desktop-${key}`
      : { host: "127.0.0.1", port: 30_000 + Number.parseInt(key.slice(0, 8), 16) % 20_000, exclusive: true };
  }

  private status(): DesktopControlStatus {
    return { paused: existsSync(path.join(this.directory, "paused")), busy: this.busy };
  }

  get pauseMarkerPath(): string { return path.join(this.directory, "paused"); }

  private markInterruptedOwner(): void {
    if (!this.busy && existsSync(path.join(this.directory, "active"))) {
      writeFileSync(this.pauseMarkerPath, "Previous Desktop controller exited without releasing its driver. Inspect Desktop before resuming.\n");
    }
  }

  assertActive(): void {
    if (this.status().paused) throw controlError("desktop_paused_for_user", "Desktop is paused for you. Resume Computer Use in automation settings before the model can act.");
    if (!this.server || !this.busy) throw controlError("desktop_control_lost", "Desktop control was released. Inspect Desktop with Snapshot again.");
  }

  private async listen(): Promise<void> {
    const server = net.createServer(socket => {
      socket.setTimeout(30_000, () => socket.destroy());
      socket.on("error", () => {});
      let received = "";
      socket.on("data", data => {
        received += data.toString();
        if (received.length > 256) { socket.destroy(); return; }
        if (!received.includes("\n")) return;
        socket.removeAllListeners("data");
        const action = received.trim();
        if (!["status", "pause", "resume"].includes(action)) { socket.destroy(); return; }
        this.apply(action as ControlAction).then(result => socket.end(`${JSON.stringify({ protocol: PROTOCOL, ...result })}\n`),
          () => socket.end(`${JSON.stringify({ protocol: PROTOCOL, error: "desktop_takeover_failed" })}\n`));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.endpoint, () => { server.removeListener("error", reject); resolve(); });
    }).catch(error => {
      server.close();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw controlError("desktop_control_busy", "Another conversation or local service owns Desktop control. Take control in automation settings to stop it.");
      throw error;
    });
    server.on("error", () => {});
    server.unref();
    this.server = server;
  }

  async acquire(onTakeover: () => Promise<void>): Promise<void> {
    if (this.server || this.acquiring) throw controlError("desktop_control_busy", "Desktop control is already acquired.");
    this.acquiring = true;
    try {
      await this.listen();
      this.markInterruptedOwner();
      if (this.status().paused) {
        this.release();
        throw controlError("desktop_paused_for_user", "Desktop is paused for you. Resume Computer Use in automation settings before the model can act.");
      }
      this.onTakeover = onTakeover;
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(this.directory, "active"), String(process.pid), { flag: "wx", mode: 0o600 });
      this.ownsMarker = true;
      this.busy = true;
    } catch (error) {
      this.release();
      throw error;
    } finally { this.acquiring = false; }
  }

  release(): void {
    if (this.ownsMarker) {
      try { unlinkSync(path.join(this.directory, "active")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.ownsMarker = false;
    }
    this.busy = false;
    this.onTakeover = async () => {};
    this.server?.close();
    this.server = null;
  }

  private apply(action: ControlAction): Promise<DesktopControlStatus> {
    const pending = this.controls.catch(() => {}).then(async () => {
      this.markInterruptedOwner();
      if (action === "pause") {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const marker = path.join(this.directory, "paused");
        const temporary = `${marker}.${process.pid}.tmp`;
        writeFileSync(temporary, "Paused by user\n", { mode: 0o600 });
        renameSync(temporary, marker);
        await this.onTakeover();
      } else if (action === "resume") {
        if (!this.busy) {
          try { unlinkSync(path.join(this.directory, "active")); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        try { unlinkSync(path.join(this.directory, "paused")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      return this.status();
    });
    this.controls = pending;
    return pending;
  }

  private remote(action: ControlAction): Promise<DesktopControlStatus> {
    return new Promise((resolve, reject) => {
      const socket = typeof this.endpoint === "string" ? net.connect(this.endpoint) : net.connect(this.endpoint);
      let response = "";
      socket.setTimeout(30_000, () => socket.destroy(controlError("desktop_control_timeout", "Desktop has not stopped yet. Wait and retry takeover.")));
      socket.once("connect", () => socket.write(`${action}\n`));
      socket.once("error", reject);
      socket.on("data", data => {
        response += data.toString();
        if (response.length > 1_024) socket.destroy(new Error("Desktop controller response is invalid."));
      });
      socket.once("end", () => {
        try {
          const result = JSON.parse(response) as DesktopControlStatus & { protocol: string; error?: string };
          if (result.protocol !== PROTOCOL || result.error || typeof result.paused !== "boolean" || typeof result.busy !== "boolean") throw new Error("Desktop takeover could not be confirmed.");
          resolve({ paused: result.paused, busy: result.busy });
        } catch (error) { reject(error); }
      });
    });
  }

  async control(action: ControlAction): Promise<DesktopControlStatus> {
    if (this.server) return this.apply(action);
    try { return await this.remote(action); }
    catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
    }
    try { await this.listen(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "desktop_control_busy") return this.remote(action);
      throw error;
    }
    try { return await this.apply(action); }
    finally { this.release(); }
  }
}
